// Bundles an adapter and runs it in Node or workerd.
import { execFileSync, spawn } from 'node:child_process';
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

export function installedVersion(name: string): string | undefined {
    const file = join(fetched[name] ?? join(root, 'node_modules', name), 'package.json');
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
        external: ['node:*', '@datadog/pprof'],
        // Ignores the tsconfig's paths, so that workspace packages are measured as built.
        tsconfigRaw: {},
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

export function inNode(task: 'verify', adapter: string, job: Job): string[];
export function inNode(task: 'speed' | 'cold' | 'setup', adapter: string, job: Job): Metrics;
export function inNode(task: string, adapter: string, job: Job): unknown {
    const args = ['--expose-gc', join(work, 'child.js'), task, adapter, writeJob(job)];
    return JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8', stdio: 'pipe', maxBuffer: 1e8 }));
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
  services = [(name = "bench", worker = (
    compatibilityDate = "${workerd.compatibilityDate}",
    modules = [
      (name = "main.js", esModule = embed "main.js"),
      (name = "worker.js", esModule = embed "worker.js"),
      (name = "adapter.js", esModule = embed "adapter.js"),
      (name = "job.json", text = embed "job.json")]))],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "bench")]);`;

/** Starts workerd with a fresh isolate. `run` sends it a request, which runs the job. */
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
        return {
            startupMs: performance.now() - start,
            inspector: `ws://127.0.0.1:${ports['listen-inspector']}/bench`,
            stop: () => child.kill('SIGKILL'),
            async run(): Promise<Metrics> {
                const response = await fetch(`http://127.0.0.1:${ports.listen}`);
                if (!response.ok) throw new Error(await response.text());
                return (await response.json()) as Metrics;
            }
        };
    }
    throw new Error(`workerd did not start:\n${log}`);
}

// Bundled so that Node's TypeScript loader stays out of the time and memory readings.
await bundle('child', false);
await bundle('worker', false);
