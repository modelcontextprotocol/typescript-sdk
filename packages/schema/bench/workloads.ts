// Shared by Node and workerd, so both time the same code.
import type { Adapter, Case, Check, Explain, Job, Metrics, Schema, Workload } from './types.ts';

export interface Compiled extends Case {
    check: Check;
    explain: Explain;
}

/** Runs a workload once and returns how many operations that was. */
export type Pass = () => number;

/** Results land here so that the JIT cannot skip building them. */
export const sink: { last: unknown } = { last: undefined };

export function compilers(adapter: Adapter): Extract<Adapter, { check: unknown }> {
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

export function compileAll(adapter: Adapter, cases: Case[]): Compiled[] {
    const library = compilers(adapter);
    return cases.map(c => ({
        ...c,
        check: library.check(clone(c.schema)),
        explain: library.explain(clone(c.schema))
    }));
}

export function isCorrect({ check, explain, valid, invalid }: Compiled): boolean {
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

/** Every payload, in a fixed random order, as calls to a server would arrive. */
function traffic(cases: Compiled[], kind: 'valid' | 'invalid') {
    const calls = cases.flatMap(({ check, explain, [kind]: payloads }) =>
        payloads.map(payload => {
            const text = JSON.stringify(payload);
            return { check, explain, text, data: JSON.parse(text) as unknown };
        })
    );
    for (let i = calls.length - 1, seed = 1; i > 0; i--) {
        seed = (seed * 48271) % 2147483647;
        const j = seed % (i + 1);
        [calls[i], calls[j]] = [calls[j], calls[i]];
    }
    return calls;
}

function wrong(): never {
    throw new Error('wrong verdict while timing');
}

export function createPass(workload: Workload, adapter: Adapter, cases: Compiled[]): Pass {
    const calls = traffic(cases, workload === 'invalid' || workload === 'errors' ? 'invalid' : 'valid');
    switch (workload) {
        case 'burst':
            return () => {
                let ops = 0;
                for (const { check, valid } of cases) {
                    for (let repeat = 0; repeat < 25; repeat++) {
                        for (let i = 0; i < valid.length; i++) if (!check(valid[i])) wrong();
                    }
                    ops += 25 * valid.length;
                }
                return ops;
            };
        case 'valid':
            return () => {
                for (let i = 0; i < calls.length; i++) {
                    const { check, data } = calls[i];
                    if (!check(data)) wrong();
                }
                return calls.length;
            };
        case 'invalid':
            return () => {
                for (let i = 0; i < calls.length; i++) {
                    const { check, data } = calls[i];
                    if (check(data)) wrong();
                }
                return calls.length;
            };
        case 'errors':
            return () => {
                for (let i = 0; i < calls.length; i++) {
                    const { explain, data } = calls[i];
                    if ((sink.last = explain(data)) === undefined) wrong();
                }
                return calls.length;
            };
        case 'parse':
            return () => {
                for (let i = 0; i < calls.length; i++) {
                    const { check, text } = calls[i];
                    if (!check(JSON.parse(text))) wrong();
                }
                return calls.length;
            };
        case 'compile':
            // For profiling only: V8 caches repeated source, which flatters code generators.
            return () => {
                for (const c of cases) sink.last = compilers(adapter).explain(clone(c.schema))(c.valid[0]);
                return cases.length;
            };
        default: {
            // One request to a stateless MCP server: register every tool, then call one.
            if (!('provider' in adapter)) throw new Error(`"${workload}" needs an SDK provider`);
            let request = 0;
            return () => {
                const provider = adapter.provider();
                const tools = cases.map(({ schema }) => provider.getValidator(workload === 'rebuild' ? clone(schema) : schema));
                const called = request++ % cases.length;
                if (!tools[called](cases[called].valid[0]).valid) wrong();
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
    for (let batch = 1; elapsed < ms;) {
        for (let i = 0; i < batch; i++) ops += pass();
        elapsed = performance.now() - start;
        if (elapsed < 1 && batch < 64) batch *= 2;
    }
    return (elapsed * 1e6) / ops;
}

export function median(values: number[]): number {
    const sorted = values.toSorted((a, b) => a - b);
    return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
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
    // Get every validator hot on both outcomes, so that none is timed straight after a deopt.
    for (const c of cases) {
        const until = performance.now() + 10;
        for (let i = 0; i < 300 && performance.now() < until; i++) {
            for (let j = 0; j < 10; j++) isCorrect(c);
        }
    }
    return Object.fromEntries(job.workloads.map(w => [w, steadyState(createPass(w, adapter, cases))]));
}
