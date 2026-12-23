// pnpm bench [--quick] [--only schema,ajv] [--suite github] [--rounds 3] [--corpus dir]
import { readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { loadCorpus } from './corpus/index';
import { bundle, bunVersion, inProcess, installedVersion, root, startWorker } from './hosts';
import { libraries, type Library } from './libraries';
import { publish, report } from './report';
import type { Case, Job, Metrics, Results, Workload } from './types';
import { useCases } from './use-cases';
import { variant } from './workloads';

const { values: args } = parseArgs({
    options: {
        quick: { type: 'boolean' },
        only: { type: 'string' },
        suite: { type: 'string' },
        rounds: { type: 'string' },
        corpus: { type: 'string' }
    }
});
const rounds = Number(args.rounds ?? (args.quick ? 1 : 2));
const onlySuites = (args.suite ?? (args.quick ? 'github' : undefined))?.split(',');

const corpus = loadCorpus(args.corpus ? pathToFileURL(`${args.corpus}/`) : undefined).filter(s => onlySuites?.includes(s.id) ?? true);
const selected = libraries.filter(l => args.only?.split(',').includes(l.id) ?? true);
if (!corpus.length || !selected.length) throw new Error('no such suite or library');

const runtimes = bunVersion ? (['node', 'bun'] as const) : (['node'] as const);

const results: Results = {
    date: new Date().toISOString().slice(0, 10),
    machine: `${cpus()[0]!.model.trim()}, ${cpus().length} cores, ${process.platform}`,
    rounds,
    focus: (corpus.find(s => s.id === 'github') ?? corpus[0]!).id,
    distinct: 0,
    versions: { node: process.versions.node, ...(bunVersion && { bun: bunVersion }), workerd: installedVersion('workerd')! },
    suites: [],
    libraries: [],
    missing: [],
    samples: {},
    failures: {}
};

const everything = corpus.flatMap(s => s.cases.map(c => ({ ...c, name: `${s.id}: ${c.name} (${c.kind})`, suite: s.id })));
const contenders = [];
for (const library of selected) {
    if (library.package) {
        const version = installedVersion(library.package);
        if (!version) {
            if (!results.missing.includes(library.package)) results.missing.push(library.package);
            continue;
        }
        results.versions[library.package] = version;
    }
    const file = await bundle(`adapters/${library.id}`, true);
    const job = { cases: library.kind === 'baseline' ? [] : (everything as Case[]), workloads: [] };
    const wrong = [...new Set(runtimes.flatMap(runtime => inProcess(runtime, 'verify', file, job)))];
    if (wrong.length && library.id.startsWith('schema')) throw new Error(`${library.id} is wrong on:\n${wrong.join('\n')}`);
    results.libraries.push({
        id: library.id,
        label: library.label,
        gzip: gzipSync(readFileSync(file)).length,
        wrong
    });
    contenders.push({ ...library, file });
}

// A schema that any library gets wrong is timed for none, so that all of them do the same work.
const excluded = new Set(results.libraries.flatMap(l => l.wrong));
const timed = everything.filter(c => !excluded.has(c.name) && c.valid.length);
const casesOf = (id: string) => timed.filter(c => c.suite === id) as Case[];
results.suites = corpus
    .map(({ id, name, cases }) => ({
        id,
        name,
        tools: cases.every(c => c.kind !== 'protocol'),
        schemas: casesOf(id).length,
        payloads: casesOf(id).reduce((sum, c) => sum + c.valid.length + c.invalid.length, 0)
    }))
    .filter(s => s.schemas);

function record(key: string, metrics: Metrics) {
    for (const [metric, value] of Object.entries(metrics)) {
        (results.samples[`${key}/${metric}`] ??= []).push(Number(value.toPrecision(4)));
    }
}

async function inWorker(key: string, file: string, job: Job) {
    const worker = await startWorker(file, job);
    try {
        const launched = performance.now() - worker.startupMs;
        const metrics = await worker.run();
        if (job.workloads.length) return record(key, metrics);
        const coldOne = (performance.now() - launched) * 1e6;
        await worker.run();
        record(key, { coldOne, coldAll: (performance.now() - launched) * 1e6 });
    } catch (error) {
        if (key.includes('/schema') || !String(error).includes('EvalError')) throw error;
        results.failures[key] = 'EvalError';
    } finally {
        worker.stop();
    }
}

const cases = casesOf(results.focus);
const cold: Job = {
    cases: cases.map(c => ({ ...c, valid: [c.valid[0]], invalid: [] })),
    workloads: []
};
// Distinct, because V8 caches repeated source.
const tools = results.suites.flatMap(s => (s.tools || results.suites.length === 1 ? casesOf(s.id) : []));
const distinct = [...new Map(tools.map(c => [JSON.stringify(c.schema), c])).values()];
// Each list gets its own process. Bursts come last, because they can change which code a library runs.
const verdicts: Workload[] = ['valid', 'invalid', 'burst'];
const messages: Workload[] = ['mixed', 'errors'];
const sdk: Workload[][] = [['valid'], messages];
// GitHub has the most schemas, which favours some designs, so workerd also runs a small server.
const small = casesOf('playwright');
results.distinct = distinct.length;

// To keep the run short, Bun times only the fastest libraries, and Ajv's `optimize` option is timed only in workerd.
const inBun = ['schema', 'schema-no-eval', 'ajv', 'ata', 'pi-schema'];
const runtimesOf = (id: string) => runtimes.filter(runtime => runtime === 'node' || inBun.includes(id));
const isTimed = ({ id, kind }: Pick<Library, 'id' | 'kind'>) => kind === 'library' && id !== 'ajv-unoptimized';

// Libraries take turns within each scenario, so that a noisy minute hits all of them.
for (let round = 1; round <= rounds; round++) {
    for (const suite of results.suites) {
        console.error(`round ${round}/${rounds}: ${suite.id}`);
        for (const { id, file } of contenders.filter(isTimed)) {
            for (const runtime of runtimesOf(id)) {
                if (runtime === 'bun' && !suite.tools) continue;
                for (const workloads of [verdicts, messages]) {
                    record(`${runtime}:${suite.id}/${id}`, inProcess(runtime, 'speed', file, { cases: casesOf(suite.id), workloads }));
                }
            }
        }
        for (const { id, kind, file } of contenders) {
            if (kind !== 'provider' || !suite.tools) continue;
            for (const workloads of sdk)
                record(`sdk:${suite.id}/${id}`, inProcess('node', 'speed', file, { cases: casesOf(suite.id), workloads }));
        }
    }
    console.error(`round ${round}/${rounds}: setup cost, workerd and SDK providers`);
    for (const { id, kind, phases, file } of contenders) {
        const inNode = (workloads: Workload[]) => inProcess('node', 'speed', file, { cases, workloads });
        if (kind === 'baseline' || isTimed({ id, kind })) record(`node:${results.focus}/${id}`, inNode(['parse']));
        if (kind !== 'library') record(`sdk:${results.focus}/${id}`, inNode(['rebuild']));
        if (kind === 'baseline') {
            await inWorker(`sdk-request/${id}`, file, { cases, workloads: ['rebuild'] });
            for (let i = 0; i < 3; i++) await inWorker(`workerd/${id}`, file, cold);
            continue;
        }
        for (const runtime of runtimesOf(id)) {
            for (let i = 0; i < 3; i++) record(`${runtime}-setup/${id}`, inProcess(runtime, 'cold', file, cold));
        }
        record(`node-setup/${id}`, inProcess('node', 'setup', file, { cases: distinct, workloads: [] }));
        for (const phase of phases) {
            const key = `${kind === 'provider' ? 'sdk' : 'workerd'}-${phase}/${id}`;
            if (kind === 'provider' && phase !== 'startup') {
                await inWorker(key, file, { cases, workloads: ['rebuild'], phase });
                continue;
            }
            for (const workloads of kind === 'provider' ? sdk : [verdicts, messages]) {
                await inWorker(key, file, { cases, workloads, phase });
                if (small.length)
                    await inWorker(`small-${kind === 'provider' ? 'sdk' : phase}/${id}`, file, { cases: small, workloads, phase });
            }
            for (let i = 0; i < 3; i++) await inWorker(key, file, { ...cold, phase });
        }
    }
}

// The rest is slow or does not vary, so it runs once.
console.error('memory in workerd, and other use cases');

/** Sends a Worker some requests, and measures its heap before the first and after each. */
async function heaps(file: string, job: Job, requests: number) {
    const worker = await startWorker(file, job, true);
    try {
        const sizes = [await worker.heap()];
        let metrics: Metrics = {};
        for (let i = 0; i < requests; i++) {
            metrics = await worker.run();
            sizes.push(await worker.heap());
        }
        return { sizes, metrics };
    } finally {
        worker.stop();
    }
}

const loaded: Job = { cases, workloads: ['mixed'] };
const [empty] = (await heaps(await bundle('adapters/none', true), loaded, 0)).sizes;
const tenants = Array.from({ length: 10_000 }, (_, i) => {
    const { name, schema, valid, invalid } = distinct[i % distinct.length]!;
    return { name, schema, valid: valid.slice(0, 1), invalid: invalid.slice(0, 1) };
});
const gateways = { duplicated: tenants, distinct: tenants.map((c, i) => ({ ...c, schema: variant(c.schema, i) })) };

for (const { id, kind, phases, file } of args.quick || args.corpus ? [] : contenders) {
    if (phases.includes('startup')) {
        const [idle, busy] = (await heaps(file, { ...loaded, phase: 'startup' }, 1)).sizes;
        record(`workerd-heap/${id}`, { memory: idle! - empty!, hotMemory: busy! - empty! });
    }
    if (results.failures[`${kind === 'provider' ? 'sdk' : 'workerd'}-request/${id}`]) results.failures[`churn/${id}`] = 'EvalError';
    else if (phases.includes('request')) {
        const { sizes, metrics } = await heaps(file, { ...cold, churn: 10_000 }, 2);
        record(`churn/${id}`, { ...metrics, memory: sizes[1]! - sizes[0]!, hotMemory: sizes[2]! - sizes[0]! });
    }
    if (!isTimed({ id, kind })) continue;
    for (const [name, cases] of Object.entries(gateways)) {
        record(`gateway-${name}/${id}`, inProcess('node', 'gateway', file, { cases, workloads: ['mixed'] }));
    }
    for (const useCase of useCases) {
        for (const workload of ['valid', 'errors'] as const) {
            record(`${useCase.name}/${id}`, inProcess('node', 'speed', file, { cases: [useCase], workloads: [workload] }));
        }
    }
}

if (onlySuites || args.only || args.corpus) console.log(report(results));
else {
    writeFileSync(join(root, 'bench/results.json'), `${JSON.stringify(results)}\n`);
    publish(results);
    console.error('wrote BENCHMARKS.md, bench/results.json and the table in README.md');
}
