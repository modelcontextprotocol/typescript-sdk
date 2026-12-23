// pnpm bench [--quick] [--only schema,ajv] [--suite github] [--rounds 3] [--corpus dir]
import { readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { loadCorpus } from './corpus/index';
import { bundle, inNode, installedVersion, root, startWorker } from './hosts';
import { libraries } from './libraries';
import { publish, report } from './report';
import type { Case, Job, Metrics, Results, Workload } from './types';

const { values: args } = parseArgs({
    options: {
        quick: { type: 'boolean' },
        only: { type: 'string' },
        suite: { type: 'string' },
        rounds: { type: 'string' },
        corpus: { type: 'string' }
    }
});
const rounds = Number(args.rounds ?? (args.quick ? 1 : 3));
const onlySuites = (args.suite ?? (args.quick ? 'github' : undefined))?.split(',');

const corpus = loadCorpus(args.corpus ? pathToFileURL(`${args.corpus}/`) : undefined).filter(s => onlySuites?.includes(s.id) ?? true);
const selected = libraries.filter(l => args.only?.split(',').includes(l.id) ?? true);
if (!corpus.length || !selected.length) throw new Error('no such suite or library');

const results: Results = {
    date: new Date().toISOString().slice(0, 10),
    machine: `${cpus()[0]!.model.trim()}, ${cpus().length} cores, ${process.platform}`,
    rounds,
    focus: (corpus.find(s => s.id === 'github') ?? corpus[0]!).id,
    distinct: 0,
    versions: { node: process.versions.node, workerd: installedVersion('workerd')! },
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
    const wrong = library.kind === 'baseline' ? [] : inNode('verify', file, { cases: everything as Case[], workloads: [] });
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
const verdicts: Workload[] = ['burst', 'valid', 'invalid', 'errors'];
const sdk: Workload[] = ['valid', 'errors'];
// GitHub has the most schemas, which favours some designs, so workerd also runs a small server.
const small = casesOf('playwright');
results.distinct = distinct.length;

// Libraries take turns within each scenario, so that a noisy minute hits all of them.
for (let round = 1; round <= rounds; round++) {
    for (const suite of results.suites) {
        console.error(`round ${round}/${rounds}: ${suite.id}`);
        for (const { id, kind, file } of contenders) {
            if (kind !== 'library') continue;
            const workloads: Workload[] = suite.id === results.focus ? [...verdicts, 'parse'] : verdicts;
            record(`node:${suite.id}/${id}`, inNode('speed', file, { cases: casesOf(suite.id), workloads }));
        }
    }
    console.error(`round ${round}/${rounds}: setup cost, workerd and SDK providers`);
    for (const { id, kind, phases, file } of contenders) {
        if (kind === 'baseline') {
            record(`node:${results.focus}/${id}`, inNode('speed', file, { cases, workloads: ['parse'] }));
            record(`sdk-node/${id}`, inNode('speed', file, { cases, workloads: ['rebuild'] }));
            await inWorker(`sdk-request/${id}`, file, { cases, workloads: ['rebuild'] });
            for (let i = 0; i < 3; i++) await inWorker(`workerd/${id}`, file, cold);
            continue;
        }
        for (let i = 0; i < 3; i++) record(`setup/${id}`, inNode('cold', file, cold));
        record(`setup/${id}`, inNode('setup', file, { cases: distinct, workloads: [] }));
        if (kind === 'provider') record(`sdk-node/${id}`, inNode('speed', file, { cases, workloads: [...sdk, 'rebuild'] }));
        for (const phase of phases) {
            const key = `${kind === 'provider' ? 'sdk' : 'workerd'}-${phase}/${id}`;
            if (kind === 'provider' && phase !== 'startup') {
                await inWorker(key, file, { cases, workloads: ['rebuild'], phase });
                continue;
            }
            await inWorker(key, file, { cases, workloads: kind === 'provider' ? sdk : verdicts, phase });
            for (let i = 0; i < 3; i++) await inWorker(key, file, { ...cold, phase });
            if (kind === 'library' && small.length)
                await inWorker(`small-${phase}/${id}`, file, { cases: small, workloads: verdicts, phase });
        }
    }
}

if (onlySuites || args.only || args.corpus) console.log(report(results));
else {
    writeFileSync(join(root, 'bench/results.json'), `${JSON.stringify(results)}\n`);
    publish(results);
    console.error('wrote BENCHMARKS.md, bench/results.json and the table in README.md');
}
