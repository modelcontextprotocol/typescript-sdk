// Bundles an adapter and runs it in Node, Bun or workerd.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import type { Plugin } from 'esbuild';
import { build } from 'esbuild';
import { alias, fetched } from './competitors';
import type { Job, Metrics } from './types';

export const root = join(import.meta.dirname, '..');
const work = join(root, 'bench/.work');
mkdirSync(work, { recursive: true });

// The server bundles this package, so it cannot also be a dependency of it.
const SERVER = '@modelcontextprotocol/server';
const server = join(root, '../server');

export function installedVersion(name: string): string | undefined {
    const file = join(fetched[name] ?? (name === SERVER ? server : join(root, 'node_modules', name)), 'package.json');
    if (!existsSync(file)) return undefined;
    return (JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version;
}

const competitors: Plugin = {
    name: 'competitors',
    setup({ onResolve }) {
        for (const [filter, path] of alias) onResolve({ filter }, () => ({ path }));
    }
};

/** Bundles `bench/<entry>.ts` into one file, as a Worker is deployed. */
export async function bundle(entry: string, minify: boolean): Promise<string> {
    const outfile = join(work, entry + '.js');
    await build({
        entryPoints: [join(root, 'bench', entry + '.ts')],
        outfile,
        bundle: true,
        format: 'esm',
        platform: 'neutral',
        mainFields: ['module', 'main'],
        external: ['node:*', 'fs', 'path', '@datadog/pprof'],
        // Ignores the tsconfig's paths, so that workspace packages are measured as built.
        tsconfigRaw: {},
        alias: {
            [SERVER + '/validators/ajv']: join(server, 'dist/validators/ajv.mjs'),
            [SERVER + '/validators/cf-worker']: join(server, 'dist/validators/cfWorker.mjs')
        },
        plugins: [competitors],
        minify
    });
    return outfile;
}

export function writeJob(job: Job): string {
    const file = join(work, 'job.json');
    writeFileSync(file, JSON.stringify(job));
    return file;
}

/** Undefined when Bun is not installed. */
export const bunVersion = spawnSync('bun', ['--version']).stdout?.toString().trim() || undefined;

type Runtime = 'node' | 'bun';

export function inProcess(runtime: Runtime, task: 'verify', adapter: string, job: Job): string[];
export function inProcess(runtime: Runtime, task: 'speed' | 'cold' | 'setup' | 'gateway', adapter: string, job: Job): Metrics;
export function inProcess(runtime: Runtime, task: string, adapter: string, job: Job): unknown {
    const [command, ...flags] = runtime === 'bun' ? ['bun'] : [process.execPath, '--expose-gc'];
    const args = [...flags, join(work, 'child.js'), task, adapter, writeJob(job)];
    return JSON.parse(execFileSync(command!, args, { encoding: 'utf8', stdio: 'pipe', maxBuffer: 1e8 }));
}

const workerd = createRequire(import.meta.url)('workerd') as {
    default: string;
    compatibilityDate: string;
};

const main = `import * as adapter from "adapter.js";
import job from "job.json";
import { createWorker } from "worker.js";
export default createWorker(adapter, JSON.parse(job));`;

const config = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  v8Flags = ["--expose-gc"],
  services = [(name = "bench", worker = (
    compatibilityDate = "${workerd.compatibilityDate}",
    modules = [
      (name = "main.js", esModule = embed "main.js"),
      (name = "worker.js", esModule = embed "worker.js"),
      (name = "adapter.js", esModule = embed "adapter.js"),
      (name = "job.json", text = embed "job.json")]))],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "bench")]);`;

async function connect(inspector: string) {
    const socket = new WebSocket(inspector);
    await once(socket, 'open', { signal: AbortSignal.timeout(30_000) });
    let id = 0;
    return async (method: string, params: object) => {
        socket.send(JSON.stringify({ id: ++id, method, params }));
        for (;;) {
            const [{ data }] = (await once(socket, 'message', { signal: AbortSignal.timeout(30_000) })) as [{ data: string }];
            const reply = JSON.parse(data) as { id?: number; result?: Record<string, unknown> };
            if (reply.id === id) return reply.result;
        }
    };
}

/** Starts workerd with a fresh isolate. `run` sends it a request, which runs the job. `send` and `heap` need `inspect`. */
export async function startWorker(adapter: string, job: Job, inspect = false) {
    writeJob(job);
    copyFileSync(adapter, join(work, 'adapter.js'));
    writeFileSync(join(work, 'main.js'), main);
    writeFileSync(join(work, 'config.capnp'), config);
    const args = ['serve', 'config.capnp', '--control-fd=3'];
    if (inspect) args.push('--inspector-addr=127.0.0.1:0');
    const start = performance.now();
    const child = spawn(workerd.default, args, {
        cwd: work,
        stdio: ['ignore', 'ignore', 'pipe', 'pipe']
    });
    let log = '';
    child.stderr!.on('data', chunk => (log += String(chunk)));

    const ports: Record<string, number> = {};
    for await (const line of createInterface(child.stdio[3] as Readable)) {
        const { event, port } = JSON.parse(line) as { event: string; port: number };
        ports[event] = port;
        if (!ports.listen || (inspect && !ports['listen-inspector'])) continue;
        const startupMs = performance.now() - start;
        const url = `http://127.0.0.1:${ports.listen}`;
        let connection: ReturnType<typeof connect> | undefined;
        const send = async (method: string, params = {}) =>
            (await (connection ??= connect(`ws://127.0.0.1:${ports['listen-inspector']}/bench`)))(method, params);
        return {
            startupMs,
            send,
            stop: () => child.kill('SIGKILL'),
            async run(): Promise<Metrics> {
                const response = await fetch(url);
                if (!response.ok) throw new Error(await response.text());
                return (await response.json()) as Metrics;
            },
            /** The isolate's heap after a garbage collection. */
            async heap(): Promise<number> {
                await (await fetch(`${url}/gc`)).text();
                return (await send('Runtime.getHeapUsage'))!.usedSize as number;
            }
        };
    }
    throw new Error(`workerd did not start:\n${log}`);
}

// Bundled so that Node's TypeScript loader stays out of the time and memory readings.
await bundle('child', false);
await bundle('worker', false);
