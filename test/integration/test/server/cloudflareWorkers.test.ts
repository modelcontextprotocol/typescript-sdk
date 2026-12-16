/**
 * Cloudflare Workers integration test
 *
 * Verifies the MCP server package works in Cloudflare Workers
 * WITHOUT nodejs_compat, using runtime shims for cross-platform compatibility.
 * It also checks that `ctx.waitUntil(events.settled())` keeps a webhook retry
 * running after the response, which workerd cancels without it, that work
 * an ended request left behind does not block webhook delivery in later requests,
 * and that a later request can end poll and push subscriptions.
 */

import type { ChildProcess } from 'node:child_process';
import { execSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import * as net from 'node:net';
import * as os from 'node:os';
import path from 'node:path';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { VerifiedWebhookRequest } from '@modelcontextprotocol/client/ext/events';
import { generateWebhookSecret, verifyWebhookRequest } from '@modelcontextprotocol/client/ext/events';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { listenOnRandomPort } from '@modelcontextprotocol/test-helpers';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as z from 'zod/v4';

const READINESS_TIMEOUT_MS = 60_000;
const READINESS_POLL_INTERVAL_MS = 100;
const SHUTDOWN_GRACE_MS = 5000;

/**
 * Embedded in the worker's `serverInfo.version` and asserted by the readiness probe, so a
 * leftover server from an earlier run can never satisfy the probe for this run.
 */
const SERVER_VERSION_NONCE = randomUUID();

/** The skill the worker serves on `/skills`, from memory (Workers have no file system). */
const RELEASE_NOTES_MD = `---
name: release-notes
description: Write release notes from merged pull requests.
---
# Release notes
`;

/**
 * The workspace's own wrangler installation (pinned by pnpm-lock). Running it directly —
 * instead of `npm install`-ing wrangler into the temp project and going through `npx` —
 * keeps the wrangler version deterministic, avoids a ~90MB download per test run, and
 * removes two shell layers from the spawned process tree. Resolved through the package's
 * `bin` field rather than a hardcoded internal file path.
 */
const WRANGLER_BIN = (() => {
    const pkgPath = createRequire(import.meta.url).resolve('wrangler/package.json');
    const bin = (JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { bin: Record<string, string> }).bin.wrangler!;
    return path.resolve(path.dirname(pkgPath), bin);
})();

/**
 * Create an installable tarball of a workspace package without mutating the workspace.
 *
 * Running `pnpm pack` inside the package is not an option here: its `prepack` hook rebuilds
 * the package in place (tsdown with `clean: true`), deleting and rewriting `packages/server/dist`
 * while the rest of the test run is still going. Anything that node-resolves the workspace
 * packages at that moment — most notably suites that spawn child processes importing
 * `@modelcontextprotocol/server` — sees a half-written dist and fails. Instead, the bundle is
 * built into a staging directory under the test's temp dir and the tarball is created from that
 * staging copy, so shared, node-resolvable state never changes while tests are running.
 *
 * Returns the tarball's file name; the tarball itself is written into `tempDir`.
 */
function packWorkspacePackage(tempDir: string, packageDirName: string): string {
    const pkgPath = path.resolve(__dirname, `../../../../packages/${packageDirName}`);
    const stagingDir = path.join(tempDir, `package-staging-${packageDirName}`);
    fs.mkdirSync(stagingDir, { recursive: true });

    // Build the publishable bundle with its output redirected away from the workspace's
    // own dist/ (the CLI flag overrides `outDir` from tsdown.config.ts).
    execSync(`pnpm exec tsdown --out-dir "${path.join(stagingDir, 'dist')}"`, {
        cwd: pkgPath,
        stdio: 'pipe',
        timeout: 60_000
    });

    // Write a publish-shaped manifest into the staging dir: drop lifecycle scripts and
    // devDependencies, and resolve pnpm-only `catalog:`/`workspace:` specifiers to the versions
    // installed in the workspace — the same substitution `pnpm pack` performs when publishing.
    const manifest = JSON.parse(fs.readFileSync(path.join(pkgPath, 'package.json'), 'utf8')) as {
        scripts?: unknown;
        devDependencies?: unknown;
        dependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
    };
    delete manifest.scripts;
    delete manifest.devDependencies;
    for (const dependencies of [manifest.dependencies ?? {}, manifest.peerDependencies ?? {}]) {
        for (const [name, spec] of Object.entries(dependencies)) {
            if (spec.startsWith('catalog:') || spec.startsWith('workspace:')) {
                const installed = JSON.parse(fs.readFileSync(path.join(pkgPath, 'node_modules', name, 'package.json'), 'utf8')) as {
                    version: string;
                };
                dependencies[name] = installed.version;
            }
        }
    }
    fs.writeFileSync(path.join(stagingDir, 'package.json'), JSON.stringify(manifest, null, 2));

    // Pack the staging copy. The staged manifest carries no scripts, so this is a pure tar step;
    // npm is used because the staging dir lives outside the pnpm workspace.
    const packOutput = execSync(`npm pack --pack-destination "${tempDir}"`, {
        cwd: stagingDir,
        encoding: 'utf8',
        timeout: 60_000
    });
    return path.basename(packOutput.trim().split('\n').pop()!);
}

/** Ask the kernel for a currently-free port instead of hardcoding one. */
async function getFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.unref();
        probe.on('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address() as net.AddressInfo;
            probe.close(() => resolve(port));
        });
    });
}

/**
 * Kill the whole `wrangler dev` process tree.
 *
 * `wrangler dev` fans out into several processes (wrangler bin shim → wrangler CLI →
 * esbuild service + two workerd instances), and non-interactive wrangler installs no
 * SIGTERM handler that would dispose them. Signalling just `proc.pid` kills the top of
 * the tree and orphans workerd, which keeps running — and keeps its port bound —
 * indefinitely. So the process is spawned `detached` (own process group) and the whole
 * group is signalled here, with a SIGKILL sweep afterwards because a wedged workerd can
 * ignore SIGTERM. Orphaned workerd is a known recurring wrangler bug class (e.g.
 * cloudflare/workers-sdk#9193); Cloudflare's own CI harness likewise tree-kills rather
 * than trusting signal propagation.
 *
 * Caveat: if the test runner itself dies abruptly (`kill -9`, OOM), nothing here runs and
 * the detached tree is orphaned; a process 'exit' guard in beforeAll covers ordinary
 * fatal exits, and an orphan can't affect later runs (ephemeral port + readiness nonce).
 */
async function killWranglerTree(proc: ChildProcess): Promise<void> {
    if (proc.pid === undefined) {
        return;
    }
    if (process.platform === 'win32') {
        try {
            execSync(`taskkill /pid ${proc.pid} /T /F`, { stdio: 'ignore' });
        } catch {
            // Tree already gone
        }
        return;
    }
    try {
        process.kill(-proc.pid, 'SIGTERM');
    } catch {
        // Group already gone
    }
    // Wait on 'exit', not 'close': surviving grandchildren inherit the stdio pipes, so
    // 'close' can stay pending long after wrangler itself died.
    if (proc.exitCode === null && proc.signalCode === null) {
        await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, SHUTDOWN_GRACE_MS);
            proc.once('exit', () => {
                clearTimeout(timer);
                resolve();
            });
        });
    }
    try {
        process.kill(-proc.pid, 'SIGKILL');
    } catch {
        // Group already gone — the expected case after a clean SIGTERM shutdown
    }
}

/**
 * Wait until the worker can serve a real MCP `initialize` request.
 *
 * Wrangler's "Ready on …" stdout line is unreliable: miniflare can print it before the user
 * worker is actually wired, and subsequent POSTs come back as `500 Network connection lost` or
 * `ECONNREFUSED`. The only signal we can trust is "the server returned an MCP-shaped response
 * to a protocol request" — and specifically a response carrying this run's
 * {@link SERVER_VERSION_NONCE}, so a stale server from a previous run can't pass the probe.
 *
 * Polls the given port with an MCP `initialize` POST every {@link READINESS_POLL_INTERVAL_MS}ms
 * until either a matching JSON-RPC result body comes back, the wrangler process exits, or
 * {@link READINESS_TIMEOUT_MS} elapses. Each probe is individually bounded so a wedged server
 * that accepts connections but never responds can't stall the loop.
 */
async function waitForMcpReady(proc: ChildProcess, port: number): Promise<void> {
    let stderrTail = '';
    proc.stderr?.on('data', d => {
        stderrTail = (stderrTail + d.toString()).slice(-2048);
    });
    // Keep stdout flowing too: nothing reads it otherwise, and a full pipe buffer would make
    // wrangler queue log writes in memory for as long as the server runs.
    let stdoutTail = '';
    proc.stdout?.on('data', d => {
        stdoutTail = (stdoutTail + d.toString()).slice(-2048);
    });

    let processFailure: string | null = null;
    proc.on('exit', (code, signal) => {
        processFailure = signal === null ? `exited with code ${code ?? -1}` : `was killed by ${signal}`;
    });
    proc.on('error', error => {
        processFailure = `failed to spawn: ${error.message}`;
    });

    const deadline = Date.now() + READINESS_TIMEOUT_MS;
    let lastFailure = 'no attempts made';

    while (Date.now() < deadline) {
        if (processFailure !== null) {
            throw new Error(
                `wrangler dev ${processFailure} before becoming ready.\nstdout tail:\n${stdoutTail}\nstderr tail:\n${stderrTail}`
            );
        }

        try {
            const response = await fetch(`http://127.0.0.1:${port}/`, {
                method: 'POST',
                signal: AbortSignal.timeout(2000),
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json, text/event-stream'
                },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 'readiness-probe',
                    method: 'initialize',
                    params: {
                        protocolVersion: '2025-06-18',
                        capabilities: {},
                        clientInfo: { name: 'readiness-probe', version: '0' }
                    }
                })
            });
            const body = await response.text();
            if (response.ok && body.includes('"jsonrpc"') && body.includes('"result"') && body.includes(SERVER_VERSION_NONCE)) {
                return;
            }
            lastFailure = `status=${response.status} body=${body.slice(0, 200)}`;
        } catch (error) {
            lastFailure = (error as { cause?: { code?: string }; message: string }).cause?.code ?? (error as Error).message;
        }

        await new Promise(resolve => setTimeout(resolve, READINESS_POLL_INTERVAL_MS));
    }

    throw new Error(
        `Worker did not become ready within ${READINESS_TIMEOUT_MS}ms.\nLast probe: ${lastFailure}\nstdout tail:\n${stdoutTail}\nstderr tail:\n${stderrTail}`
    );
}

/** One POST the webhook receiver answered: its path, what it held, its `webhook-id`, the event's `n`, the status sent and when it arrived. */
interface WebhookPost {
    path: string;
    kind: VerifiedWebhookRequest['kind'];
    webhookId: string | undefined;
    n: number | undefined;
    status: number;
    at: number;
}

interface WebhookReceiver {
    origin: string;
    /** Secrets of subscribes still waiting for their id. */
    pending: Set<string>;
    posts: WebhookPost[];
    /** Events whose `n` is here are answered 503 at every attempt. */
    failing: Set<number>;
    /** How many requests reached `/stall`, which is never answered. */
    stalled(): number;
    /** Holds the answer to attempt 1 of each `webhook-id` of these kinds (all by default) until the returned function is called. */
    holdFirstAnswers(kinds?: ReadonlyArray<VerifiedWebhookRequest['kind']>): () => void;
    close(): Promise<void>;
}

/**
 * A webhook receiver on loopback, apart from the subscriber, built on `verifyWebhookRequest`. It binds a subscription
 * id to the pending secret its verification is signed with, then answers 503 to attempt 1 of each `webhook-id` and 200 after.
 * It never answers `/stall`, which the worker's stalling store fetches.
 */
async function startWebhookReceiver(): Promise<WebhookReceiver> {
    const pending = new Set<string>();
    const secretsById = new Map<string, string[]>();
    const attempts = new Map<string, number>();
    const posts: WebhookPost[] = [];
    const failing = new Set<number>();
    let stalls = 0;
    let gate: { readonly kinds: ReadonlySet<string> | undefined; readonly opened: Promise<void> } | undefined;
    const answer = async (request: Request, at: number): Promise<Response> => {
        const path = new URL(request.url).pathname;
        const result = await verifyWebhookRequest(request, { forSubscription: id => secretsById.get(id), pending: () => pending });
        if (result.kind === 'verification') {
            pending.delete(result.secret);
            secretsById.set(result.subscriptionId, [result.secret]);
        }
        if (result.kind === 'verification' || result.kind === 'rejected') {
            posts.push({ path, kind: result.kind, webhookId: undefined, n: undefined, status: result.response.status, at });
            return result.response;
        }
        const attempt = (attempts.get(result.webhookId) ?? 0) + 1;
        attempts.set(result.webhookId, attempt);
        const n = result.kind === 'event' ? (result.event.data as { n: number }).n : undefined;
        const status = attempt === 1 || (n !== undefined && failing.has(n)) ? 503 : 200;
        const held = gate;
        if (attempt === 1 && held !== undefined && (held.kinds?.has(result.kind) ?? true)) await held.opened;
        posts.push({ path, kind: result.kind, webhookId: result.webhookId, n, status, at });
        return new Response(null, { status });
    };
    const server: HttpServer = createServer(async (req, res) => {
        const at = Date.now();
        if (req.url === '/stall') {
            stalls += 1;
            return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const headers = Object.entries(req.headers).flatMap(([key, value]) =>
            typeof value === 'string' ? [[key, value] as [string, string]] : []
        );
        const response = await answer(
            new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers, body: Buffer.concat(chunks) }),
            at
        );
        // The worker may have cancelled a held request meanwhile.
        if (req.socket.destroyed) return;
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
    });
    const url = await listenOnRandomPort(server);
    return {
        origin: url.origin,
        pending,
        posts,
        failing,
        stalled: () => stalls,
        holdFirstAnswers: kinds => {
            let open!: () => void;
            const opened = new Promise<void>(resolve => {
                open = resolve;
            });
            gate = { kinds: kinds === undefined ? undefined : new Set(kinds), opened };
            return () => {
                gate = undefined;
                open();
            };
        },
        close: async () => {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
    };
}

describe('Cloudflare Workers compatibility (no nodejs_compat)', () => {
    let port = 0;
    let receiver: WebhookReceiver | null = null;
    let cleanup: (() => Promise<void>) | null = null;

    beforeAll(async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-worker-test-'));
        let proc: ChildProcess | null = null;
        let orphanGuard: (() => void) | null = null;

        // Registered before anything can fail (including a vitest hook timeout, which skips
        // the catch below but still runs afterAll): kill the process tree, the receiver, then the temp dir.
        cleanup = async () => {
            if (orphanGuard) {
                process.removeListener('exit', orphanGuard);
                orphanGuard = null;
            }
            if (proc) {
                await killWranglerTree(proc);
            }
            await receiver?.close();
            try {
                fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
            } catch {
                // Ignore cleanup errors
            }
        };

        try {
            // Pack the server package into the temp dir without touching the workspace's own
            // dist/ — see packWorkspacePackage for why the plain `pnpm pack` route is unsafe here.
            // Also pack @modelcontextprotocol/core from the workspace: the packed server resolves
            // `@modelcontextprotocol/core/internal` at runtime, and the registry copy of core may
            // not carry that subpath yet — the test must exercise the workspace pair together.
            const tarballName = packWorkspacePackage(tempDir, 'server');
            const coreTarballName = packWorkspacePackage(tempDir, 'core');

            // Write package.json
            const pkgJson = {
                name: 'cf-worker-test',
                private: true,
                type: 'module',
                dependencies: {
                    '@modelcontextprotocol/core': `file:./${coreTarballName}`,
                    '@modelcontextprotocol/server': `file:./${tarballName}`
                }
            };
            fs.writeFileSync(path.join(tempDir, 'package.json'), JSON.stringify(pkgJson, null, 2));

            // Write wrangler config
            const wranglerConfig = {
                name: 'cf-worker-test',
                main: 'server.ts',
                compatibility_date: '2025-01-01'
            };
            fs.writeFileSync(path.join(tempDir, 'wrangler.jsonc'), JSON.stringify(wranglerConfig, null, 2));

            // The webhook receiver runs before the worker source is written, which trusts its origin.
            receiver = await startWebhookReceiver();

            // Write server source. `/skills` also serves a skills catalog, loaded once at module scope
            // and passed in `extensions` to each per-request server (the shape the server guide recommends for
            // Workers); `/runtime` reports the globals the skills extension feature-detects; `/events`
            // reports the id of an events extension built at module scope with webhook delivery on.
            // `/events-mcp` serves a second events extension, `delivery`, whose webhooks go to the
            // receiver; `/emit?n=<n>` emits a `note` to it, and `&wait=1` passes `settled()` to `waitUntil`.
            // `/late-mcp` serves a third, `late`, for work an ended request left behind: see `/late/*` below.
            // `/leases-mcp` serves a fourth, `leases`, for poll and push subscriptions ended in a later request: see `/leases/*` below.
            const serverSource = `
import { createMcpHandler, McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { EventsError, EventsExtension, InMemoryWebhookSubscriptionStore } from '@modelcontextprotocol/server/ext/events';
import { memorySkillFiles, SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { z } from 'zod';

const skills = await SkillsExtension.load(memorySkillFiles({ 'release-notes/SKILL.md': ${JSON.stringify(RELEASE_NOTES_MD)} }));
const events = new EventsExtension({
    webhookTtlMs: 60000,
    webhookSender: async () => ({ error: 'connection_refused' }),
    getPrincipal: () => null
});
events.registerEvent('release.published', { emitOnly: true, payloadSchema: z.object({ tag: z.string() }) });

const receiverOrigin = ${JSON.stringify(receiver.origin)};
// Sends with fetch: nodeWebhookSender needs Node's DNS module, which Workers lack.
async function send({ url, headers, body, signal }) {
    try {
        const response = await fetch(url, { method: 'POST', headers, body, signal });
        return { status: response.status, body: await response.text() };
    } catch {
        return { error: 'connection_refused' };
    }
}
const delivery = new EventsExtension({
    webhookTtlMs: 60000,
    getPrincipal: () => 'tenant',
    trustedOrigins: [receiverOrigin],
    webhookRetryDelaysMs: [100],
    webhookSender: send
});
const note = delivery.registerEvent('note', { emitOnly: true, payloadSchema: z.object({ n: z.number() }) });
const eventsHandler = createMcpHandler(() => new McpServer({ name: 'events-server', version: '1.0.0' }, { extensions: [delivery] }));

// The next listing of the type named in stalling first waits on a fetch the receiver never answers.
const memory = new InMemoryWebhookSubscriptionStore();
let stalling;
const late = new EventsExtension({
    webhookTtlMs: 60000,
    getPrincipal: () => 'tenant',
    trustedOrigins: [receiverOrigin],
    webhookRetryDelaysMs: [100],
    webhookSender: send,
    webhookStore: {
        get: id => memory.get(id),
        put: record => memory.put(record),
        delete: id => memory.delete(id),
        async *listByName(name) {
            if (stalling === name) {
                stalling = undefined;
                await fetch(receiverOrigin + '/stall');
            }
            yield* memory.listByName(name);
        }
    }
});
// Gives up on stranded work after 2 s instead of 60 s.
late[Symbol.for('mcp.events.testHook')].strandAfter(2000);
const lateTypes = {};
for (const name of ['a', 'b', 'c']) lateTypes[name] = late.registerEvent(name, { emitOnly: true, payloadSchema: z.object({ n: z.number() }) });
const lateHandler = createMcpHandler(() => new McpServer({ name: 'late-server', version: '1.0.0' }, { extensions: [late] }));
// How each late.settled() the worker was asked to note ended, by label, and when.
const settledLog = [];
function noteSettled(label, within) {
    const options = within === null ? undefined : { signal: AbortSignal.timeout(Number(within)) };
    return late.settled(options).then(
        () => {
            settledLog.push({ label, outcome: 'resolved', at: Date.now() });
        },
        () => {
            settledLog.push({ label, outcome: 'rejected', at: Date.now() });
        }
    );
}

// Poll leases lapse 2 s after their last poll. The hooks log to /leases/log; an onSubscribe with \`hold: true\` waits for /leases/release?k=<k>.
const leaseLog = [];
const held = {};
const leases = new EventsExtension({ pollSubscriptionTtlMs: 2000 });
const lease = leases.registerEvent('lease', {
    inputSchema: z.object({ k: z.string(), hold: z.boolean().optional() }),
    payloadSchema: z.object({ n: z.number() }),
    check: () => ({ events: [], cursor: 'c0' }),
    onSubscribe: (ctx, args) => {
        leaseLog.push('subscribe ' + args.k);
        if (args.hold) return new Promise(resolve => (held[args.k] = resolve));
    },
    // Reads its signal, which throws in a request other than the one that made it.
    onUnsubscribe: (ctx, args) => {
        leaseLog.push('unsubscribe ' + args.k + ' ' + ctx.signal.aborted);
    }
});
const leasesHandler = createMcpHandler(() => new McpServer({ name: 'leases-server', version: '1.0.0' }, { extensions: [leases] }));

// A stateless transport serves one request: connect a new pair for each.
async function connectPair(withSkills) {
    const server = new McpServer({ name: "test-server", version: "${SERVER_VERSION_NONCE}" }, withSkills ? { extensions: [skills] } : {});

    server.registerTool("greet", {
        description: "Greet someone",
        inputSchema: z.object({ name: z.string() })
    }, async ({ name }) => ({
        content: [{ type: "text", text: "Hello, " + name + "!" }]
    }));

    const transport = new WebStandardStreamableHTTPServerTransport();
    await server.connect(transport);
    return transport;
}

export default {
    fetch: async (request, env, ctx) => {
        const { pathname, searchParams } = new URL(request.url);
        if (pathname === '/runtime') {
            return new Response(JSON.stringify({ weakRef: typeof WeakRef }), { headers: { 'content-type': 'application/json' } });
        }
        if (pathname === '/events') {
            return new Response(JSON.stringify({ id: events.id }), { headers: { 'content-type': 'application/json' } });
        }
        if (pathname === '/events-mcp') {
            return eventsHandler.fetch(request);
        }
        if (pathname === '/emit') {
            await note.emit({ data: { n: Number(searchParams.get('n')) } });
            if (searchParams.get('wait') === '1') ctx.waitUntil(delivery.settled());
            return new Response(null, { status: 202 });
        }
        if (pathname === '/late-mcp') {
            return lateHandler.fetch(request);
        }
        // /late/emit?type=<a|b|c>&n=<n>[&stall=1] emits, and both routes take &settle=<label>[&within=<ms>] (waitUntil a noted settled(), bounded by an abort after within ms) and &keep=<ms> (waitUntil a sleep).
        if (pathname === '/late/emit' || pathname === '/late/settle') {
            if (pathname === '/late/emit') {
                if (searchParams.get('stall') === '1') stalling = searchParams.get('type');
                await lateTypes[searchParams.get('type')].emit({ data: { n: Number(searchParams.get('n')) } });
            }
            const label = searchParams.get('settle');
            if (label !== null) ctx.waitUntil(noteSettled(label, searchParams.get('within')));
            const keep = searchParams.get('keep');
            if (keep !== null) ctx.waitUntil(new Promise(resolve => setTimeout(resolve, Number(keep))));
            return new Response(null, { status: 202 });
        }
        if (pathname === '/late/log') {
            return new Response(JSON.stringify(settledLog), { headers: { 'content-type': 'application/json' } });
        }
        if (pathname === '/leases-mcp') {
            return leasesHandler.fetch(request);
        }
        if (pathname === '/leases/log') {
            return new Response(JSON.stringify(leaseLog), { headers: { 'content-type': 'application/json' } });
        }
        // Terminates every subscription of \`lease\`, answering 500 with the error should terminate() reject.
        if (pathname === '/leases/terminate') {
            try {
                await lease.terminate(new EventsError('forbidden', 'Access revoked'));
                return new Response(null, { status: 204 });
            } catch (error) {
                return new Response(String(error), { status: 500 });
            }
        }
        if (pathname === '/leases/release') {
            held[searchParams.get('k')]?.();
            return new Response(null, { status: 204 });
        }
        const transport = await connectPair(pathname === '/skills');
        return transport.handleRequest(request);
    }
};
`;
            fs.writeFileSync(path.join(tempDir, 'server.ts'), serverSource);

            // Install dependencies (just the packed server tarball — wrangler comes from the
            // workspace, see WRANGLER_BIN)
            execSync('npm install --no-audit --no-fund --prefer-offline', { cwd: tempDir, stdio: 'pipe', timeout: 60_000 });

            // Start wrangler dev directly from the workspace installation, in its own process
            // group so the whole tree can be torn down — see killWranglerTree. Readiness is
            // determined by probing the MCP endpoint, not by parsing wrangler's stdout — see
            // waitForMcpReady for the reasoning.
            port = await getFreePort();
            proc = spawn(process.execPath, [WRANGLER_BIN, 'dev', '--local', '--port', String(port)], {
                cwd: tempDir,
                stdio: 'pipe',
                detached: process.platform !== 'win32'
            });

            // Best-effort orphan guard: if the runner dies without running afterAll
            // (process.exit, fatal error), take the detached tree down with it. Signal
            // deaths (SIGKILL, OOM) can't be intercepted — see killWranglerTree.
            if (process.platform !== 'win32' && proc.pid !== undefined) {
                const pgid = proc.pid;
                orphanGuard = () => {
                    try {
                        process.kill(-pgid, 'SIGKILL');
                    } catch {
                        // Tree already gone
                    }
                };
                process.once('exit', orphanGuard);
            }

            await waitForMcpReady(proc, port);
        } catch (error) {
            await cleanup();
            throw error;
        }
    }, 180_000);

    afterAll(async () => {
        await cleanup?.();
    }, 30_000);

    it('should handle MCP requests', async () => {
        const client = new Client({ name: 'test-client', version: '1.0.0' });
        const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/`));
        await client.connect(transport);

        const result = await client.callTool({ name: 'greet', arguments: { name: 'Workers' } });
        expect(result.content).toEqual([{ type: 'text', text: 'Hello, Workers!' }]);

        await client.close();
    }, 30_000);

    it('serves a skills catalog per request, on a compatibility date without WeakRef', async () => {
        // The premise: `enable_weak_ref` is on by default only from compatibility date 2025-05-05.
        const response = await fetch(`http://127.0.0.1:${port}/runtime`);
        expect(await response.json()).toEqual({ weakRef: 'undefined' });

        const client = new Client({ name: 'test-client', version: '1.0.0' });
        await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/skills`)));
        const skills = new SkillsClient(client);
        expect(skills.supported).toBe(true);

        const { skills: entries, invalid } = await skills.list();
        expect(invalid).toEqual([]);
        expect(entries.map(skill => skill.uri)).toEqual(['skill://release-notes/SKILL.md']);
        const manifest = await skills.read(entries[0]!);
        expect(manifest).toMatchObject({ verified: true, text: RELEASE_NOTES_MD });
        expect(manifest.frontmatter).toEqual({ name: 'release-notes', description: 'Write release notes from merged pull requests.' });

        await client.close();
    }, 30_000);

    it('loads the events extension subpath, whose extension the worker built with webhook delivery and an event type', async () => {
        const response = await fetch(`http://127.0.0.1:${port}/events`);
        expect(await response.json()).toEqual({ id: 'io.modelcontextprotocol/events' });
    }, 30_000);

    const Loose = z.looseObject({});

    // Sends one raw Events request to the worker's `route`, from a new client.
    async function eventsRequest(route: string, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
        const client = new Client({ name: 'events-client', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
        await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${route}`)));
        try {
            return await client.request({ method, params }, Loose);
        } finally {
            await client.close();
        }
    }

    // Subscribes `name` on `route` for webhook delivery to `url`, with a secret the receiver holds as pending.
    async function subscribeWebhook(route: string, name: string, url: string): Promise<void> {
        const secret = generateWebhookSecret();
        receiver!.pending.add(secret);
        await eventsRequest(route, 'events/subscribe', { name, delivery: { mode: 'webhook', url, secret } });
    }

    // workerd drops a request's pending I/O and timers once its response is sent, unless `ctx.waitUntil` holds the request open.
    describe('webhook retries after the response', () => {
        const postsOf = (n: number) => receiver!.posts.filter(post => post.n === n);
        const subscribeNote = (url: string) => subscribeWebhook('/events-mcp', 'note', url);

        // Runs first: the next case leaves an attempt in flight, which the engine recovers only after 60 s.
        it('with ctx.waitUntil(events.settled()), the retry runs after the response', async () => {
            const url = `${receiver!.origin}/hooks/wait`;
            await subscribeNote(url);
            // The worker gets its 503, and starts the retry timer, only once the client holds the 202.
            const open = receiver!.holdFirstAnswers();
            let respondedAt: number;
            try {
                const response = await fetch(`http://127.0.0.1:${port}/emit?n=2&wait=1`);
                respondedAt = Date.now();
                expect(response.status).toBe(202);
            } finally {
                open();
            }
            await vi.waitFor(() => expect(postsOf(2)).toHaveLength(2), { timeout: 5000 });
            const [first, second] = postsOf(2) as [WebhookPost, WebhookPost];
            expect(second.webhookId).toBe(first.webhookId);
            expect([first.status, second.status]).toEqual([503, 200]);
            expect(second.at - first.at).toBeGreaterThanOrEqual(100);
            expect(second.at - respondedAt).toBeGreaterThanOrEqual(100);

            // An unsubscribe in a later request than the subscribe answers an empty result, apart from `_meta`.
            const unsubscribed = await eventsRequest('/events-mcp', 'events/unsubscribe', { name: 'note', delivery: { url } });
            expect(Object.keys(unsubscribed).filter(key => key !== '_meta')).toEqual([]);
        }, 30_000);

        it('without waitUntil, a webhook retry scheduled after the response never runs', async () => {
            await subscribeNote(`${receiver!.origin}/hooks/no-wait`);
            const response = await fetch(`http://127.0.0.1:${port}/emit?n=1`);
            expect(response.status).toBe(202);
            await new Promise(resolve => setTimeout(resolve, 1000));
            // workerd lets the first attempt out, as it starts before the response is sent; nothing after the response runs, so no retry follows.
            expect(postsOf(1).map(post => post.status)).toEqual([503]);
        }, 30_000);
    });

    // workerd runs the continuations of a promise in the request that made it, and cancels them once that request has ended; it also cancels a request left waiting with no I/O or timer of its own.
    describe('work an ended request left behind', () => {
        const at = (path: string) => receiver!.posts.filter(post => post.path === path);
        const statusesOf = (path: string, kind: WebhookPost['kind'], n?: number) =>
            at(path)
                .filter(post => post.kind === kind && (n === undefined || post.n === n))
                .map(post => post.status);
        const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

        // Calls a `/late/*` route of the worker, which answers 202 at once.
        async function late(query: string): Promise<void> {
            const response = await fetch(`http://127.0.0.1:${port}/late/${query}`);
            expect(response.status).toBe(202);
        }

        // How the settled() the worker noted under `label` ended, once it has.
        async function outcomeOf(label: string): Promise<string | undefined> {
            const response = await fetch(`http://127.0.0.1:${port}/late/log`);
            const log = (await response.json()) as Array<{ label: string; outcome: string }>;
            return log.find(entry => entry.label === label)?.outcome;
        }

        async function settles(label: string, outcome: 'resolved' | 'rejected', timeout = 5000): Promise<void> {
            await vi.waitFor(async () => expect(await outcomeOf(label), label).toBe(outcome), { timeout, interval: 100 });
        }

        it('settled() resolves in each of two overlapping requests', async () => {
            await subscribeWebhook('/late-mcp', 'a', `${receiver!.origin}/hooks/a`);
            // Each request's first answer comes only once both requests wait in settled().
            const open = receiver!.holdFirstAnswers();
            try {
                await late('emit?type=a&n=11&settle=r1');
                await late('emit?type=a&n=12&settle=r2');
            } finally {
                open();
            }
            await settles('r1', 'resolved');
            await settles('r2', 'resolved');
            expect(statusesOf('/hooks/a', 'event', 11)).toEqual([503, 200]);
            expect(statusesOf('/hooks/a', 'event', 12)).toEqual([503, 200]);
        }, 30_000);

        it("a settled() that gave up, and whose request ended, does not keep a later request's settled() from resolving", async () => {
            const open = receiver!.holdFirstAnswers();
            try {
                // This request stays open for its POSTs, without settled().
                await late('emit?type=a&n=13&keep=5000');
                await late('settle?settle=r3&within=300');
                await settles('r3', 'rejected');
                await late('settle?settle=r4');
            } finally {
                open();
            }
            await settles('r4', 'resolved');
            expect(statusesOf('/hooks/a', 'event', 13)).toEqual([503, 200]);
        }, 30_000);

        it('a gap resent by recovery and answered in a later request does not block a later gap', async () => {
            await subscribeWebhook('/late-mcp', 'c', `${receiver!.origin}/hooks/c`);
            const gaps = () => new Set(at('/hooks/c').flatMap(post => (post.kind === 'gap' ? [post.webhookId] : []))).size;
            receiver!.failing.add(31).add(34);
            // An abandoned event marks a loss, and the next acknowledged event sends a gap; that gap's request ends before its answer.
            await late('emit?type=c&n=31&settle=r31');
            await settles('r31', 'resolved');
            const open = receiver!.holdFirstAnswers(['gap']);
            try {
                await late('emit?type=c&n=32&keep=1500');
                await vi.waitFor(() => expect(statusesOf('/hooks/c', 'event', 32)).toEqual([503, 200]), { timeout: 5000 });
                await sleep(1500);
            } finally {
                open();
            }
            // Past the 2 s the worker gives stranded work: recovery in this request sends the gap again, and it is answered here.
            await sleep(3500);
            await late('settle?settle=r33');
            await settles('r33', 'resolved');
            expect(gaps()).toBe(1);

            // Another loss, then an acknowledged event: a new gap goes out.
            await late('emit?type=c&n=34&settle=r34');
            await settles('r34', 'resolved');
            await late('emit?type=c&n=35&settle=r35');
            await settles('r35', 'resolved');
            expect(statusesOf('/hooks/c', 'event', 35)).toEqual([503, 200]);
            expect(gaps()).toBe(2);
        }, 30_000);

        it('a later emit is delivered after a pass stranded on a store read', async () => {
            await subscribeWebhook('/late-mcp', 'b', `${receiver!.origin}/hooks/b`);
            const stalls = receiver!.stalled();
            // No waitUntil: the pass's store read is dropped with the request.
            await late('emit?type=b&n=21&stall=1');
            await vi.waitFor(() => expect(receiver!.stalled()).toBe(stalls + 1), { timeout: 5000 });
            // Past the 2 s the worker gives stranded work, and recovery's once-a-second pace.
            await sleep(3500);
            await late('emit?type=b&n=22&settle=r22');
            await settles('r22', 'resolved', 10_000);
            expect(statusesOf('/hooks/b', 'event')).toEqual([503, 200]);
            // The stranded pass lost n=21, so the next pass gave the subscription a gap.
            expect(statusesOf('/hooks/b', 'gap')).toEqual([503, 200]);
        }, 30_000);
    });

    // workerd ties an AbortController to the request that made it: abort() or a read of its signal throws in any other request.
    describe('poll and push subscriptions ended in a later request', () => {
        const poll = (args: Record<string, unknown>) => eventsRequest('/leases-mcp', 'events/poll', { name: 'lease', arguments: args });

        async function leaseLog(): Promise<string[]> {
            const response = await fetch(`http://127.0.0.1:${port}/leases/log`);
            return (await response.json()) as string[];
        }

        async function terminate(): Promise<void> {
            const response = await fetch(`http://127.0.0.1:${port}/leases/terminate`);
            expect([response.status, await response.text()]).toEqual([204, '']);
        }

        it("runs a lapsed poll lease's onUnsubscribe when a later request expires it", async () => {
            await poll({ k: 'lapsed' });
            // Past the 2 s TTL; the runtime dropped the lease's timer with the poll's request, so the next count of the leases expires it.
            await new Promise(resolve => setTimeout(resolve, 2500));
            await poll({ k: 'later' });
            expect(await leaseLog()).toContain('unsubscribe lapsed true');
        }, 30_000);

        it('terminate() ends every poll lease, one whose onSubscribe still runs included', async () => {
            await poll({ k: 'live' });
            const starting = poll({ k: 'starting', hold: true });
            // Awaited below; this keeps a failure before then from leaving its rejection unhandled.
            starting.catch(() => {});
            await vi.waitFor(async () => expect(await leaseLog()).toContain('subscribe starting'), { timeout: 5000, interval: 100 });
            await terminate();
            expect(await leaseLog()).toContain('unsubscribe live true');

            await fetch(`http://127.0.0.1:${port}/leases/release?k=starting`);
            await expect(starting).rejects.toMatchObject({ code: -32_024 });
            expect(await leaseLog()).toContain('unsubscribe starting true');
        }, 30_000);

        it('terminate() ends a push stream with its terminated notification', async () => {
            const client = new Client({ name: 'events-client', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
            await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/leases-mcp`)));
            const methods: string[] = [];
            client.fallbackNotificationHandler = async notification => {
                methods.push(notification.method);
            };
            try {
                const streaming = client.request({ method: 'events/stream', params: { name: 'lease', arguments: { k: 'push' } } }, Loose);
                streaming.catch(() => {});
                await vi.waitFor(() => expect(methods).toContain('notifications/events/active'), { timeout: 5000 });
                await terminate();
                await streaming;
                expect(methods).toContain('notifications/events/terminated');
                expect(await leaseLog()).toContain('unsubscribe push true');
            } finally {
                await client.close();
            }
        }, 30_000);
    });
});
