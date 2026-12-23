// Shared by Node, Bun and workerd, so that they all time the same code.
import type { Adapter, Case, Check, Compilers, Explain, Job, Metrics, Schema, Workload } from './types';

export interface Compiled extends Case {
    validate: Check | Explain;
}

/** Runs a workload once and returns how many operations that was. */
export type Pass = () => number;

/** Results land here so that the JIT cannot skip building them. */
export const sink: { last: unknown } = { last: undefined };

export function compilers(adapter: Adapter): Compilers {
    if ('check' in adapter) return adapter;
    const provider = adapter.provider();
    return {
        check(schema) {
            const validate = provider.getValidator(schema);
            return data => (sink.last = validate(data)).valid;
        },
        explain(schema) {
            const validate = provider.getValidator(schema);
            return data => validate(data).errorMessage;
        }
    };
}

/** Compiles in one mode only, as an application would. */
export function compileAll(adapter: Adapter, { cases, workloads }: Job): Compiled[] {
    const compile = compilers(adapter)[workloads.some(w => w === 'mixed' || w === 'errors') ? 'explain' : 'check'];
    return cases.map(c => ({ ...c, validate: compile(clone(c.schema)) }));
}

export function isCorrect(adapter: Adapter, { schema, valid, invalid }: Case): boolean {
    const library = compilers(adapter);
    const check = library.check(clone(schema));
    const explain = library.explain(clone(schema));
    return (
        valid.every(data => check(data) && explain(data) === undefined) &&
        invalid.every(data => !check(data) && explain(data) !== undefined)
    );
}

/** New objects with shared strings, like evaluating an object literal again. */
function clone<T>(value: T): T {
    if (typeof value !== 'object' || value === null) return value;
    if (Array.isArray(value)) return value.map(clone) as T;
    const copy = { ...value } as Schema;
    for (const key in copy) if (typeof copy[key] === 'object') copy[key] = clone(copy[key]);
    return copy as T;
}

/** A copy that no other copy equals, because it has an optional property of its own. */
export function variant(schema: Schema, n: number): Schema {
    const copy = clone(schema);
    return { ...copy, properties: { ...(copy.properties as Schema), [`tenant${n}`]: { type: 'string' } } };
}

/** Hands out 30,000 calls in a fixed random order, or fewer of large payloads. A short order would be learnt by the CPU's branch predictor. */
function traffic(cases: Compiled[], invalidShare: number) {
    const [valid, invalid] = (['valid', 'invalid'] as const).map(kind =>
        cases.flatMap(({ validate, [kind]: payloads }) =>
            payloads.map(payload => {
                const text = JSON.stringify(payload);
                return { validate, text, data: JSON.parse(text) as unknown, ok: kind === 'valid' };
            })
        )
    );
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const pick = () => {
        const pool = (random() < invalidShare ? invalid : valid)!;
        return pool[Math.floor(random() * pool.length)]!;
    };
    const meanSize = valid!.reduce((sum, call) => sum + call.text.length, 0) / valid!.length;
    const length = Math.min(1000, Math.ceil(2e6 / meanSize));
    const batches = Array.from({ length: 30 }, () => Array.from({ length }, pick));
    let turn = 0;
    return () => batches[turn++ % batches.length]!;
}

function wrong(): never {
    throw new Error('wrong verdict while timing');
}

export function createPass(workload: Workload, adapter: Adapter, cases: Compiled[]): Pass {
    const next = traffic(cases, workload === 'invalid' || workload === 'errors' ? 1 : workload === 'mixed' ? 0.2 : 0);
    switch (workload) {
        case 'valid':
        case 'invalid':
            return () => {
                const calls = next();
                for (let i = 0; i < calls.length; i++) {
                    const { validate, data, ok } = calls[i]!;
                    if (validate(data) !== ok) wrong();
                }
                return calls.length;
            };
        case 'parse':
            return () => {
                const calls = next();
                for (let i = 0; i < calls.length; i++) {
                    const { validate, text } = calls[i]!;
                    if (!validate(JSON.parse(text))) wrong();
                }
                return calls.length;
            };
        case 'burst':
            return () => {
                let ops = 0;
                for (const { validate, valid } of cases) {
                    for (let repeat = 0; repeat < 25; repeat++) {
                        for (let i = 0; i < valid.length; i++) if (!validate(valid[i])) wrong();
                    }
                    ops += 25 * valid.length;
                }
                return ops;
            };
        case 'mixed':
        case 'errors': {
            const read = 'check' in adapter ? adapter.read : undefined;
            return () => {
                const calls = next();
                let characters = 0;
                for (let i = 0; i < calls.length; i++) {
                    const { validate, data, ok } = calls[i]!;
                    const errors = (sink.last = validate(data)) as unknown[] | undefined;
                    if ((errors === undefined) !== ok) wrong();
                    if (errors && read) for (let j = 0; j < errors.length; j++) characters += read(errors[j]);
                }
                sink.last = characters;
                return calls.length;
            };
        }
        case 'compile':
            // For profiling only: V8 caches repeated source, which flatters code generators.
            return () => {
                for (const c of cases) sink.last = compilers(adapter).explain(clone(c.schema))(c.valid[0]);
                return cases.length;
            };
        case 'rebuild': {
            // One request to a handler that declares every tool's schema inline, then calls one tool.
            if (!('provider' in adapter)) throw new Error(`"${workload}" needs an SDK provider`);
            const provider = adapter.provider();
            let request = 0;
            return () => {
                const tools = cases.map(({ schema }) => provider.getValidator(clone(schema)));
                const called = request++ % cases.length;
                if (!tools[called]!(cases[called]!.valid[0]).valid) wrong();
                return 1;
            };
        }
    }
}

/** Nanoseconds per operation over `ms`. Starts on a tick, as workerd's clock counts whole ms. */
export function slice(pass: Pass, ms: number): number {
    const before = performance.now();
    let start = before;
    while (start === before) start = performance.now();
    let ops = 0;
    let elapsed = 0;
    for (let batch = 1; elapsed < ms; ) {
        for (let i = 0; i < batch; i++) ops += pass();
        elapsed = performance.now() - start;
        if (elapsed < 1 && batch < 64) batch *= 2;
    }
    return (elapsed * 1e6) / ops;
}

export function median(values: number[]): number {
    const sorted = values.toSorted((a, b) => a - b);
    return (sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2;
}

/** Runs until the last third of the run, at least 250 ms, brings no 2% gain, and takes its median. */
export function steadyState(pass: Pass): number {
    const start = performance.now();
    let best = Infinity;
    let improved = start;
    let stable: number[] = [];
    while (stable.length < 2 || performance.now() - improved < Math.max(250, (improved - start) / 2)) {
        const time = slice(pass, 50);
        if (time < best * 0.98) {
            best = time;
            improved = performance.now();
            stable = [];
        } else stable.push(time);
    }
    return median(stable);
}

export function measure(job: Job, adapter: Adapter, cases: Compiled[]): Metrics {
    // Some of the warm-up is invalid, so that nothing is timed straight after a deopt.
    const next = traffic(cases, 0.05);
    const until = performance.now() + 1500;
    for (let done = 0; done < 8000 * cases.length && performance.now() < until; ) {
        const calls = next();
        for (const { validate, data } of calls) validate(data);
        done += calls.length;
    }
    return Object.fromEntries(job.workloads.map(w => [w, steadyState(createPass(w, adapter, cases))]));
}
