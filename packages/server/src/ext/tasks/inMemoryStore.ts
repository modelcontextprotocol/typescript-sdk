/**
 * `InMemoryTaskStore` — the reference {@link TaskStore}: task records in a
 * `Map`, TTL purge on a timer, and a writer {@link TaskHandle} the server's
 * own execution uses to report progress, request input, and settle the task.
 * State does not survive the process; the shape of every method is the row
 * write a persistent store would make instead.
 */

import type { DetailedTask, Task, TaskStatus } from '@modelcontextprotocol/core/ext/tasks';
import type { CallToolResult, ClientCapabilities, InputRequests, InputResponses } from '@modelcontextprotocol/core-internal';
import {
    codecForVersion,
    missingClientCapabilities,
    MODERN_WIRE_REVISION,
    ProtocolError,
    ProtocolErrorCode,
    requiredClientCapabilitiesForInputRequest
} from '@modelcontextprotocol/core-internal';

import type { CreateTaskParams, TaskAccess, TaskStore } from './store';

interface PendingInput {
    requests: InputRequests;
    responses: InputResponses;
    resolve: (responses: InputResponses) => void;
    reject: (error: Error) => void;
}

interface TaskRecord {
    taskId: string;
    principal?: string;
    context?: Record<string, unknown>;
    clientCapabilities?: ClientCapabilities;
    status: TaskStatus;
    statusMessage?: string;
    createdAt: number;
    lastUpdatedAt: number;
    ttlMs: number | null;
    pollIntervalMs?: number;
    result?: CallToolResult;
    error?: { code: number; message: string; data?: unknown };
    pendingInput?: PendingInput;
    /** Every input request key the task has used; a key is never reused over its lifetime. */
    usedInputKeys: Set<string>;
    abort: AbortController;
    ttlTimer?: ReturnType<typeof setTimeout>;
}

const TERMINAL: ReadonlySet<TaskStatus> = new Set(['completed', 'failed', 'cancelled']);

const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * The writer side of a task, for the code that does the work. Obtained from
 * {@link InMemoryTaskStore.handle}; a persistent store exposes its own
 * equivalent (or none, when the work reports through the store directly).
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export interface TaskHandle {
    readonly taskId: string;
    /** Aborted when `tasks/cancel` is acknowledged, the TTL expires, or the store closes; `signal.reason` says which. */
    readonly signal: AbortSignal;
    /** Writes `statusMessage` for pollers. */
    status(message: string): Promise<void>;
    /**
     * Moves the task to `input_required` with `requests` outstanding and
     * resolves once `tasks/update` has answered every key (partial updates
     * accumulate). Rejects if the task is cancelled, purged or settled while
     * waiting, when another `requireInput` is already outstanding, when a
     * key was used earlier in the task, and when a request needs a client
     * capability the creating request did not declare.
     */
    requireInput(requests: InputRequests): Promise<InputResponses>;
    /** Settles the task `completed` with the tool's result; a tool-level failure is a result with `isError: true`. */
    complete(result: CallToolResult): Promise<void>;
    /** Settles the task `failed` with a JSON-RPC error, whose message becomes `statusMessage`; not for tool-level failures, which `complete`. */
    fail(error: { code: number; message: string; data?: unknown }): Promise<void>;
}

/**
 * Options for {@link InMemoryTaskStore}.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export interface InMemoryTaskStoreOptions {
    /** Task id factory. Default `crypto.randomUUID()`. */
    createTaskId?: () => string;
    /** Clock, for tests. Default `Date.now`. */
    now?: () => number;
}

/**
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export class InMemoryTaskStore implements TaskStore {
    readonly #tasks = new Map<string, TaskRecord>();
    readonly #createTaskId: () => string;
    readonly #now: () => number;

    constructor(options?: InMemoryTaskStoreOptions) {
        this.#createTaskId = options?.createTaskId ?? (() => crypto.randomUUID());
        this.#now = options?.now ?? (() => Date.now());
    }

    /** Clears every timer and forgets every task. For tests and shutdown. */
    close(): void {
        for (const record of this.#tasks.values()) {
            if (record.ttlTimer !== undefined) clearTimeout(record.ttlTimer);
            record.abort.abort(new Error(`Task "${record.taskId}" was dropped: the store closed`));
        }
        this.#tasks.clear();
    }

    async create(params: CreateTaskParams): Promise<Task> {
        if (params.ttlMs !== null && (!Number.isSafeInteger(params.ttlMs) || params.ttlMs < 0)) {
            throw new RangeError(`ttlMs must be a non-negative integer or null, got ${params.ttlMs}`);
        }
        if (params.pollIntervalMs !== undefined && (!Number.isSafeInteger(params.pollIntervalMs) || params.pollIntervalMs < 0)) {
            throw new RangeError(`pollIntervalMs must be a non-negative integer, got ${params.pollIntervalMs}`);
        }
        const now = this.#now();
        const record: TaskRecord = {
            taskId: this.#createTaskId(),
            ...(params.principal !== undefined && { principal: params.principal }),
            ...(params.context !== undefined && { context: params.context }),
            ...(params.clientCapabilities !== undefined && { clientCapabilities: params.clientCapabilities }),
            status: 'working',
            createdAt: now,
            lastUpdatedAt: now,
            ttlMs: params.ttlMs,
            ...(params.pollIntervalMs !== undefined && { pollIntervalMs: params.pollIntervalMs }),
            usedInputKeys: new Set(),
            abort: new AbortController()
        };
        if (record.ttlMs !== null) this.#schedulePurge(record, record.ttlMs);
        this.#tasks.set(record.taskId, record);
        return this.#snapshot(record);
    }

    async get(taskId: string, access?: TaskAccess): Promise<DetailedTask | undefined> {
        const record = this.#lookup(taskId, access);
        return record === undefined ? undefined : this.#detailed(record);
    }

    async update(taskId: string, inputResponses: InputResponses, access?: TaskAccess): Promise<boolean> {
        const record = this.#lookup(taskId, access);
        if (record === undefined) return false;
        const pending = record.pendingInput;
        if (pending === undefined || TERMINAL.has(record.status)) return true;
        // Unknown keys are ignored; the first answer to a key wins. Every answer is checked before any is kept.
        const accepted: InputResponses = {};
        for (const [key, response] of Object.entries(inputResponses)) {
            if (!Object.hasOwn(pending.requests, key) || Object.hasOwn(pending.responses, key)) continue;
            const method = pending.requests[key]!.method;
            const outcome = codecForVersion(MODERN_WIRE_REVISION).validateInputResponse(method, response);
            if (!outcome.ok && outcome.reason === 'invalid') {
                throw new ProtocolError(ProtocolErrorCode.InvalidParams, `inputResponses["${key}"] is not a valid ${method} result`);
            }
            accepted[key] = response;
        }
        Object.assign(pending.responses, accepted);
        this.#touch(record);
        if (Object.keys(pending.requests).every(key => Object.hasOwn(pending.responses, key))) {
            record.pendingInput = undefined;
            record.status = 'working';
            pending.resolve(pending.responses);
        }
        return true;
    }

    async cancel(taskId: string, access?: TaskAccess): Promise<boolean> {
        const record = this.#lookup(taskId, access);
        if (record === undefined) return false;
        if (TERMINAL.has(record.status)) return true;
        record.status = 'cancelled';
        record.pendingInput = undefined;
        this.#touch(record);
        record.abort.abort(new Error(`Task "${taskId}" was cancelled`));
        return true;
    }

    /** The context recorded at creation, for the server's execution to pick the work up. */
    context(taskId: string): Record<string, unknown> | undefined {
        return this.#tasks.get(taskId)?.context;
    }

    /** The writer handle for a task the store holds. Throws for an unknown task. */
    handle(taskId: string): TaskHandle {
        const record = this.#tasks.get(taskId);
        if (record === undefined) throw new Error(`Task "${taskId}" not found`);
        const live = (): TaskRecord | undefined => {
            const current = this.#tasks.get(taskId);
            return current === undefined || TERMINAL.has(current.status) ? undefined : current;
        };
        return {
            taskId,
            signal: record.abort.signal,
            status: async message => {
                const current = live();
                if (current === undefined) return;
                current.statusMessage = message;
                this.#touch(current);
            },
            requireInput: requests => {
                const current = live();
                if (current === undefined) return Promise.reject(new Error(`Task "${taskId}" is no longer running`));
                if (Object.keys(requests).length === 0) return Promise.resolve({});
                if (current.pendingInput !== undefined) {
                    return Promise.reject(new Error(`Task "${taskId}" is already waiting for input`));
                }
                const reused = Object.keys(requests).find(key => current.usedInputKeys.has(key));
                if (reused !== undefined) {
                    return Promise.reject(
                        new Error(`Task "${taskId}" already used the input request key "${reused}"; keys are unique per task`)
                    );
                }
                // The creating request's capabilities bound what the task may ask for, as on an in-band input request.
                if (current.clientCapabilities !== undefined) {
                    for (const [key, request] of Object.entries(requests)) {
                        const required = requiredClientCapabilitiesForInputRequest(request);
                        if (required !== undefined && missingClientCapabilities(required, current.clientCapabilities) !== undefined) {
                            return Promise.reject(
                                new Error(
                                    `Task "${taskId}" cannot request input "${key}" (${request.method}): the client did not declare the capability for it`
                                )
                            );
                        }
                    }
                }
                return new Promise<InputResponses>((resolve, reject) => {
                    const signal = current.abort.signal;
                    const onAbort = () => reject(signal.reason as Error);
                    signal.addEventListener('abort', onAbort, { once: true });
                    current.pendingInput = {
                        requests,
                        responses: {},
                        resolve: responses => {
                            signal.removeEventListener('abort', onAbort);
                            resolve(responses);
                        },
                        reject: error => {
                            signal.removeEventListener('abort', onAbort);
                            reject(error);
                        }
                    };
                    for (const key of Object.keys(requests)) current.usedInputKeys.add(key);
                    current.status = 'input_required';
                    this.#touch(current);
                });
            },
            complete: async result => {
                const current = live();
                if (current === undefined) return;
                current.status = 'completed';
                current.result = result;
                this.#settlePendingInput(current);
                this.#touch(current);
            },
            fail: async error => {
                const current = live();
                if (current === undefined) return;
                current.status = 'failed';
                // Copied by field: an Error's message is not enumerable, so JSON would drop it.
                current.error = { code: error.code, message: error.message, ...(error.data !== undefined && { data: error.data }) };
                current.statusMessage = error.message;
                this.#settlePendingInput(current);
                this.#touch(current);
            }
        };
    }

    // ------------------------------------------------------------- internals --

    #lookup(taskId: string, access: TaskAccess | undefined): TaskRecord | undefined {
        const record = this.#tasks.get(taskId);
        if (record === undefined) return undefined;
        if (record.principal !== undefined && record.principal !== access?.principal) return undefined;
        return record;
    }

    #settlePendingInput(record: TaskRecord): void {
        const pending = record.pendingInput;
        record.pendingInput = undefined;
        pending?.reject(new Error(`Task "${record.taskId}" settled while waiting for input`));
    }

    #touch(record: TaskRecord): void {
        record.lastUpdatedAt = this.#now();
    }

    // setTimeout fires at once for a delay above MAX_TIMEOUT_MS, so a longer TTL is waited out in steps.
    #schedulePurge(record: TaskRecord, remainingMs: number): void {
        const delay = Math.min(remainingMs, MAX_TIMEOUT_MS);
        record.ttlTimer = setTimeout(
            () => (remainingMs > delay ? this.#schedulePurge(record, remainingMs - delay) : this.#purge(record)),
            delay
        );
        record.ttlTimer.unref?.();
    }

    #purge(record: TaskRecord): void {
        record.abort.abort(new Error(`Task "${record.taskId}" expired`));
        this.#tasks.delete(record.taskId);
    }

    #snapshot(record: TaskRecord): Task {
        return {
            taskId: record.taskId,
            status: record.status,
            ...(record.statusMessage !== undefined && { statusMessage: record.statusMessage }),
            createdAt: new Date(record.createdAt).toISOString(),
            lastUpdatedAt: new Date(record.lastUpdatedAt).toISOString(),
            ttlMs: record.ttlMs,
            ...(record.pollIntervalMs !== undefined && { pollIntervalMs: record.pollIntervalMs })
        };
    }

    #detailed(record: TaskRecord): DetailedTask {
        const base = this.#snapshot(record);
        switch (record.status) {
            case 'working': {
                return { ...base, status: 'working' };
            }
            case 'input_required': {
                const pending = record.pendingInput;
                const inputRequests: InputRequests = {};
                for (const [key, request] of Object.entries(pending?.requests ?? {})) {
                    if (!Object.hasOwn(pending?.responses ?? {}, key)) inputRequests[key] = request;
                }
                return { ...base, status: 'input_required', inputRequests };
            }
            case 'completed': {
                return { ...base, status: 'completed', result: (record.result ?? { content: [] }) as { [key: string]: unknown } };
            }
            case 'failed': {
                return { ...base, status: 'failed', error: record.error ?? { code: -32_603, message: 'Task failed' } };
            }
            case 'cancelled': {
                return { ...base, status: 'cancelled' };
            }
        }
    }
}
