// One measurement of one library, in a process of its own.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Adapter, Job, Metrics } from './types';
import { compileAll, compilers, isCorrect, measure, sink, slice } from './workloads';

const [task, bundle, file] = process.argv.slice(2) as [string, string, string];
const job = JSON.parse(readFileSync(file, 'utf8')) as Job;

const beforeImport = performance.now();
const adapter = (await import(pathToFileURL(bundle).href)) as Adapter;
const importMs = performance.now() - beforeImport;

function verify(): string[] {
    const failed = job.cases.filter(c => {
        try {
            return !compileAll(adapter, [c]).every(isCorrect);
        } catch {
            return true;
        }
    });
    return failed.map(c => c.name);
}

function heap(): number {
    gc!();
    gc!();
    const { heapUsed, external } = process.memoryUsage();
    return heapUsed + external;
}

/** Compiles each schema once and calls it once, so lazy work is counted too. */
function firstUse() {
    const start = performance.now();
    const library = compilers(adapter);
    const validators = job.cases.map(c => library.explain(c.schema));
    job.cases.forEach((c, i) => validators[i]!(c.valid[0]));
    return { validators, ms: performance.now() - start };
}

function cold(): Metrics {
    return { cold: (importMs + firstUse().ms) * 1e6 };
}

function setup(): Metrics {
    const count = job.cases.length;
    const empty = heap();
    const { validators, ms } = firstUse();
    const pass = () => {
        job.cases.forEach((c, i) => [...c.valid, ...c.invalid].forEach(data => validators[i]!(data)));
        return 1;
    };
    job.cases.forEach((c, i) => c.valid.forEach(data => validators[i]!(data)));
    const memory = (heap() - empty) / count;
    pass();
    const errorMemory = (heap() - empty) / count;
    slice(pass, 1500);
    const hotMemory = (heap() - empty) / count;
    sink.last = validators;
    return { compile: (ms * 1e6) / count, memory, errorMemory, hotMemory };
}

const speed = () => measure(job, adapter, compileAll(adapter, job.cases));
const tasks: Record<string, () => unknown> = { verify, cold, setup, speed };
console.log(JSON.stringify(tasks[task]!()));
