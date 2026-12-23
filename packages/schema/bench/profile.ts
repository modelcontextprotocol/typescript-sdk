// pnpm run profile <tool> [--lib schema] [--suite github] [--workload valid] [--phase startup]
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { HeapProfiler, Profiler, Runtime } from 'node:inspector';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { loadCorpus } from './corpus/index';
import { bundle, root, startWorker, writeJob } from './hosts';
import { type Case, type Job, workloads } from './types';

const { values: args, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        lib: { type: 'string', default: 'schema' },
        suite: { type: 'string', default: 'github' },
        workload: { type: 'string', default: 'valid' },
        phase: { type: 'string', default: 'startup' }
    }
});
const tool = positionals[0] ?? 'cpu';
const tools: Record<string, () => unknown> = { cpu, alloc, pprof, deopt, perf, workerd };
if (!Object.hasOwn(tools, tool)) throw new Error(`pick a tool: ${Object.keys(tools).join(', ')}`);

const job: Job = {
    cases: loadCorpus()
        .filter(s => args.suite === 'all' || args.suite.split(',').includes(s.id))
        .flatMap(s => s.cases as Case[]),
    workloads: workloads.filter(w => w === args.workload),
    phase: args.phase === 'request' ? 'request' : 'startup'
};
if (!job.cases.length) throw new Error('no such suite');
if (!job.workloads.length) throw new Error(`pick a workload: ${workloads.join(', ')}`);

process.chdir(root);
mkdirSync('profiles', { recursive: true });
const stem = `profiles/${args.lib}-${args.suite}-${args.workload}`;
const adapter = await bundle(`adapters/${args.lib}`, false);
const profiled = await bundle('profiled', false);

function exec([command, ...rest]: string[]): string {
    return execFileSync(command!, rest, { encoding: 'utf8', maxBuffer: 1e9 });
}

function node(flags: string[], output = stem): string[] {
    return [process.execPath, ...flags, profiled, tool, adapter, writeJob(job), output];
}

const frame = ({ functionName, url, lineNumber }: Runtime.CallFrame) =>
    `${functionName || '(anonymous)'} ${url && `${basename(url)}:${lineNumber + 1}`}`;

function top(title: string, entries: [string, number][]) {
    const totals = new Map<string, number>();
    for (const [name, weight] of entries) totals.set(name, (totals.get(name) ?? 0) + weight);
    const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
    console.log(`${total} ${title}`);
    for (const [name, weight] of [...totals].toSorted((a, b) => b[1] - a[1]).slice(0, 20)) {
        if (weight) console.log(`${((100 * weight) / total).toFixed(1).padStart(6)}%  ${name}`);
    }
}

function showCpu(file: string) {
    const { nodes } = JSON.parse(readFileSync(file, 'utf8')) as Profiler.Profile;
    top(
        'samples, by self time',
        nodes.map(n => [frame(n.callFrame), n.hitCount ?? 0])
    );
    console.log(`Open ${file} in Chrome DevTools for a flame chart.`);
}

function cpu() {
    exec(node([], `${stem}.cpuprofile`));
    showCpu(`${stem}.cpuprofile`);
}

function allocations(n: HeapProfiler.SamplingHeapProfileNode): [string, number][] {
    return [[frame(n.callFrame), n.selfSize], ...n.children.flatMap(allocations)];
}

function alloc() {
    const file = `${stem}.heapprofile`;
    exec(node([], file));
    const { head } = JSON.parse(readFileSync(file, 'utf8')) as HeapProfiler.SamplingHeapProfile;
    top('bytes allocated in 3 s', allocations(head));
    console.log(`Open ${file} in the Memory tab of Chrome DevTools.`);
}

function pprof() {
    exec(node(['--expose-gc']));
    for (const kind of ['cpu', 'heap']) console.log(`go tool pprof -http : -ignore external ${stem}.${kind}.pb.gz`);
}

function deopt() {
    const log = exec(node(['--trace-deopt']));
    writeFileSync(`${stem}.deopt.log`, log);
    const bailouts = [...log.matchAll(/reason: (.*?)\): begin\. deoptimizing .*?<JSFunction (\S*?) ?\(sfi/g)];
    top(
        "deoptimisations, Node's own included",
        bailouts.map(([, reason, name]) => [`${name || '(anonymous)'}: ${reason}`, 1])
    );
    console.log(`The full trace is in ${stem}.deopt.log.`);
}

function perf() {
    const bin = process.env.PERF ?? 'perf';
    const file = `${stem}.perf.data`;
    const flags = ['--perf-basic-prof', '--logfile=profiles/v8.log', '--no-logfile-per-isolate'];
    exec([bin, 'record', '-q', '-g', '-o', file, '--', ...node(flags)]);
    const lines = exec([bin, 'report', '-i', file, '--stdio', '--no-children', '-g', 'none', '--sort', 'symbol']).split('\n');
    for (const line of lines.filter(l => /^ +\d/.test(l)).slice(0, 25)) console.log(line.replace(/ +- +- *$/, '').slice(0, 140));
    console.log(`perf report -i ${file}`);
}

async function workerd() {
    const worker = await startWorker(adapter, job, true);
    const socket = new WebSocket(worker.inspector);
    let id = 0;
    async function send(method: string, params = {}) {
        socket.send(JSON.stringify({ id: ++id, method, params }));
        for (;;) {
            const [{ data }] = (await once(socket, 'message', {
                signal: AbortSignal.timeout(30_000)
            })) as [{ data: string }];
            const reply = JSON.parse(data) as { id?: number; result?: { profile?: unknown } };
            if (reply.id === id) return reply.result;
        }
    }
    try {
        await once(socket, 'open', { signal: AbortSignal.timeout(30_000) });
        await worker.run();
        await send('Profiler.enable');
        await send('Profiler.setSamplingInterval', { interval: 200 });
        await send('Profiler.start');
        for (let i = 0; i < 5; i++) await worker.run();
        writeFileSync(`${stem}.workerd.cpuprofile`, JSON.stringify((await send('Profiler.stop'))?.profile));
        showCpu(`${stem}.workerd.cpuprofile`);
    } finally {
        worker.stop();
    }
}

await tools[tool]!();
