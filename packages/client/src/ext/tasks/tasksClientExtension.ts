/**
 * `TasksClientExtension` — the client side of the MCP Tasks extension
 * (`io.modelcontextprotocol/tasks`) as a {@linkcode ClientExtension}. On a
 * 2026-07-28 connection, which the extension needs, it advertises the
 * capability on every request, lets `tools/call` answer with a
 * task handle, and wraps the extension's methods: `get`, `update`, `cancel`,
 * and a `waitFor` that polls at the server's suggested interval until the
 * task is terminal. With it installed, `client.callTool` waits for a task's result.
 *
 * ```ts
 * const tasks = new TasksClientExtension();
 * const client = new Client(info, { versionNegotiation: { mode: 'auto' }, extensions: [tasks] });
 * await client.connect(transport);
 *
 * const outcome = await tasks.callTool({ name: 'send_report', arguments: { to: 'ops' } });
 * if (outcome.kind === 'task') {
 *     const done = await tasks.waitFor(outcome.task.taskId);
 *     if (done.status === 'completed') console.log(done.result);
 * }
 * ```
 *
 * One extension instance serves one client: `setup` binds it.
 */

import type { CreateTaskResult, DetailedTask } from '@modelcontextprotocol/core/ext/tasks';
import { CreateTaskResultSchema, DetailedTaskSchema, TASKS_EXTENSION_ID } from '@modelcontextprotocol/core/ext/tasks';
import type {
    CallToolRequestParams,
    CallToolResult,
    FollowedResultFlow,
    InputResponses,
    RequestOptions,
    Result
} from '@modelcontextprotocol/core-internal';
import {
    CallToolResultSchema,
    dispatchInputRequest,
    HEADER_MISMATCH_ERROR_CODE,
    inputRequiredRoundsExceededMessage,
    linkedRoundAbort,
    ProtocolError,
    ProtocolErrorCode,
    SdkError,
    SdkErrorCode,
    validateStandardSchema
} from '@modelcontextprotocol/core-internal';
import * as z from 'zod/v4';

import type { CallToolRequestOptions, Client } from '../../client/client';
import { clientInternals } from '../../client/client';
import type { ClientExtension, ClientExtensionContext } from '../../client/extension';

/**
 * How a task-capable `tools/call` settled: a task handle to follow, or the ordinary result.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type CallToolOutcome = { kind: 'task'; task: CreateTaskResult } | { kind: 'result'; result: CallToolResult };

/**
 * Options for {@link TasksClientExtension.waitFor}.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export interface WaitForOptions {
    /** Aborting stops polling; the task itself is untouched. */
    signal?: AbortSignal;
    /** Overrides the server's `pollIntervalMs` hint, ms. */
    pollIntervalMs?: number;
    /** Fallback when the task carries no `pollIntervalMs`, ms. Default 1_000. */
    defaultPollIntervalMs?: number;
    /** Called with every snapshot, terminal one included; polling waits for a returned promise. */
    onUpdate?: (task: DetailedTask) => void | Promise<void>;
}

/**
 * A task in a terminal status.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type TerminalTask = Extract<DetailedTask, { status: 'completed' | 'failed' | 'cancelled' }>;

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

// setTimeout fires at once for a longer delay.
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * The `Client` consumes `resultType` before a caller schema runs for every
 * kind it knows, so the neutral `DetailedTask` shape is what `tasks/get`
 * answers arrive as; a task handle arrives raw, discriminator included.
 */
const CallToolOutcomeSchema = z.union([CreateTaskResultSchema, CallToolResultSchema]);
const AckSchema = z.looseObject({});

/**
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export class TasksClientExtension implements ClientExtension {
    readonly id = TASKS_EXTENSION_ID;
    #client: Client | undefined;
    // The output check of the tool behind each task this instance started, applied to the task's final result.
    readonly #outputChecks = new Map<string, (result: CallToolResult) => void>();

    /**
     * Binds this instance to the client and lets `tools/call` answer with a
     * task handle. The client calls this for each entry in `extensions`.
     *
     * Experimental: may change in a minor release while the extensions SEPs settle.
     *
     * @experimental
     */
    setup(ctx: ClientExtensionContext): void {
        if (this.#client !== undefined) throw new Error('TasksClientExtension is already set up on a client');
        this.#client = ctx.client;
        ctx.acceptResultType('tools/call', 'task');
        ctx.client['_resultFollowers'].set('tools/call task', (handle, flow) => this.#follow(handle, flow).catch(rethrowWithoutRetry));
    }

    get client(): Client {
        if (this.#client === undefined) throw new SdkError(SdkErrorCode.NotConnected, 'TasksClientExtension is not set up on a client');
        return this.#client;
    }

    /**
     * Calls a tool that may answer with a task handle. The ordinary result
     * comes back as `{ kind: 'result' }` for tools that answer synchronously.
     * It does what `client.callTool` does around the request: it mirrors
     * `x-mcp-header` arguments into `Mcp-Param-*` headers, and checks an
     * ordinary result's `structuredContent` against the tool's `outputSchema`.
     * For a task, that check runs on the final result, when {@link get} or
     * {@link waitFor} on this instance sees it completed.
     */
    async callTool(params: CallToolRequestParams, options?: CallToolRequestOptions): Promise<CallToolOutcome> {
        const { result: raw, validateOutput } = await clientInternals.callToolSteps(this.client, params, options, sendOptions =>
            this.client.request({ method: 'tools/call', params }, CallToolOutcomeSchema, sendOptions)
        );
        if ((raw as { resultType?: unknown }).resultType === 'task') {
            const task = CreateTaskResultSchema.parse(raw);
            this.#outputChecks.set(task.taskId, validateOutput);
            return { kind: 'task', task };
        }
        const result = raw as CallToolResult;
        validateOutput(result);
        return { kind: 'result', result };
    }

    /**
     * `tasks/get`: the task's current snapshot, results and input requests
     * inlined. A completed task this instance started through {@link callTool}
     * has its result checked against the tool's `outputSchema`; a mismatch
     * throws, as it does from `client.callTool`.
     */
    async get(taskId: string, options?: RequestOptions): Promise<DetailedTask> {
        const task: DetailedTask = await this.client.request({ method: 'tasks/get', params: { taskId } }, DetailedTaskSchema, options);
        const check = this.#outputChecks.get(taskId);
        if (task.status === 'completed' && check !== undefined) {
            const result = CallToolResultSchema.safeParse(task.result);
            if (!result.success)
                throw new SdkError(SdkErrorCode.InvalidResult, `Task "${taskId}" completed with a result that is not a tool result`);
            // A completed task's result is the tool's output, whatever `resultType` it carries.
            const { content, structuredContent, isError } = result.data;
            check({ content, structuredContent, isError });
        }
        if (TERMINAL.has(task.status)) this.#outputChecks.delete(taskId);
        return task;
    }

    /** `tasks/update`: answers outstanding input requests. Partial answers are accepted. */
    async update(taskId: string, inputResponses: InputResponses, options?: RequestOptions): Promise<void> {
        await this.client.request({ method: 'tasks/update', params: { taskId, inputResponses } }, AckSchema, options);
    }

    /** `tasks/cancel`: cooperative; resolves on acknowledgement, the task may still settle. */
    async cancel(taskId: string, options?: RequestOptions): Promise<void> {
        await this.client.request({ method: 'tasks/cancel', params: { taskId } }, AckSchema, options);
    }

    /**
     * Polls `tasks/get` at the task's suggested interval until the task is
     * terminal. `input_required` snapshots are reported through `onUpdate`,
     * and polling resumes once it settles; answer them with {@link update}
     * there. A rejection from `onUpdate` rejects `waitFor`.
     */
    async waitFor(taskId: string, options?: WaitForOptions): Promise<TerminalTask> {
        return this.#poll(taskId, options);
    }

    async #poll(taskId: string, options?: WaitForOptions, send?: RequestOptions): Promise<TerminalTask> {
        for (;;) {
            options?.signal?.throwIfAborted();
            const task = await this.get(taskId, { ...send, signal: options?.signal });
            await options?.onUpdate?.(task);
            if (TERMINAL.has(task.status)) return task as TerminalTask;
            const delay = options?.pollIntervalMs ?? task.pollIntervalMs ?? options?.defaultPollIntervalMs ?? 1000;
            await sleep(Math.min(delay, MAX_TIMEOUT_MS), options?.signal);
        }
    }

    // Settles `client.callTool` as if the tool had answered directly.
    async #follow(handle: Result, flow: FollowedResultFlow): Promise<unknown> {
        const created = CreateTaskResultSchema.safeParse(handle);
        if (!created.success) throw new SdkError(SdkErrorCode.InvalidResult, `Invalid result for tools/call: ${created.error.message}`);
        const task = await this.#drive(created.data.taskId, flow);
        if (task.status === 'failed') throw ProtocolError.fromError(task.error.code, task.error.message, task.error.data);
        if (task.status === 'cancelled') throw new ProtocolError(ProtocolErrorCode.InternalError, `Task "${task.taskId}" was cancelled`);
        const { result } = task;
        delete result['resultType'];
        const parsed = await validateStandardSchema(flow.resultSchema, result);
        if (!parsed.success) throw new SdkError(SdkErrorCode.InvalidResult, `Invalid result for tools/call: ${parsed.error}`);
        return parsed.data;
    }

    async #drive(taskId: string, { codec, options = {}, flowStartedAt }: FollowedResultFlow): Promise<TerminalTask> {
        const { client } = this;
        const { transport } = client;
        const { timeout, maxTotalTimeout } = options;
        const headers = Object.fromEntries(Object.entries(options.headers ?? {}).filter(([name]) => !/^mcp-param-/i.test(name)));
        const { signal, abort, dispose } = linkedRoundAbort(options.signal);
        const unwatch = clientInternals.onClose(client, () => abort(new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed')));
        const expire = () => abort(new SdkError(SdkErrorCode.RequestTimeout, 'Maximum total timeout exceeded', { maxTotalTimeout }));
        const timer =
            maxTotalTimeout === undefined
                ? undefined
                : setTimeout(expire, Math.min(Math.max(flowStartedAt + maxTotalTimeout - Date.now(), 0), MAX_TIMEOUT_MS));

        const { autoFulfill, maxRounds } = client['_inputRequiredDriverConfig'];
        const answered = new Set<string>();
        let rounds = 0;
        const onUpdate = async (task: DetailedTask) => {
            if (task.status !== 'input_required') return;
            if (!autoFulfill) {
                throw new SdkError(
                    SdkErrorCode.UnsupportedResultType,
                    'The task needs input: enable inputRequired.autoFulfill or use tasks.callTool',
                    { resultType: 'task', method: 'tools/call' }
                );
            }
            const pending = Object.entries(task.inputRequests).filter(([key]) => !answered.has(key));
            if (pending.length > 0 && ++rounds > maxRounds) {
                throw new SdkError(SdkErrorCode.InputRequiredRoundsExceeded, inputRequiredRoundsExceededMessage('tools/call', maxRounds), {
                    rounds: maxRounds,
                    lastResult: { inputRequests: task.inputRequests }
                });
            }
            for (const [key, request] of pending) {
                answered.add(key);
                const response = await dispatchInputRequest(client['_inputRequestHost'](), codec, key, request, signal);
                await this.update(taskId, { [key]: response } as InputResponses, { timeout, headers, signal });
            }
        };

        try {
            return await new Promise<TerminalTask>((resolve, reject) => {
                signal.addEventListener('abort', () =>
                    reject(
                        signal.reason instanceof SdkError ? signal.reason : new SdkError(SdkErrorCode.RequestTimeout, String(signal.reason))
                    )
                );
                this.#poll(taskId, { signal, onUpdate }, { timeout, headers }).then(resolve, reject);
            });
        } catch (error) {
            // The caller never saw the task id, so nothing else can stop the work.
            if (client.transport === transport) this.cancel(taskId, { timeout, headers }).catch(() => {});
            throw error;
        } finally {
            clearTimeout(timer);
            unwatch();
            dispose();
        }
    }
}

// `callTool` resends on a header mismatch, which would run the tool again now that its task exists.
function rethrowWithoutRetry(error: unknown): never {
    const retried = error instanceof ProtocolError && error.code === HEADER_MISMATCH_ERROR_CODE;
    throw retried ? new ProtocolError(ProtocolErrorCode.InternalError, error.message, error.data) : error;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
