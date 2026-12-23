// Runs the same thing through Ajv and the implementation, and compares everything a caller can observe.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { inspect, isDeepStrictEqual as equal } from 'node:util';
import { Ajv, type Options } from 'ajv';
import addFormats, { type FormatsPlugin, type FormatsPluginOptions } from 'ajv-formats';
import { Ajv2019 } from 'ajv/dist/2019.js';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { expect, test } from 'vitest';
import * as library from '../../src/index';
import { sharedBug, excuseCall, excuseCompile, excuseStep } from './allowed';

const path = (to: string) => fileURLToPath(new URL(to, import.meta.url));
export const paths = { suite: path('../suite/vendor'), corpus: path('../../bench/corpus/data') };
export const require = createRequire(import.meta.url);
export const oracle = { Ajv, Ajv2019, Ajv2020, addFormats: addFormats as unknown as FormatsPlugin };
export const ours = library as unknown as Lib;
export const SDK: Options = { strict: false, validateFormats: true, validateSchema: false, allErrors: true };

export type Lib = typeof oracle;
export type Dialect = 6 | 7 | 2019 | 2020;
export interface Case {
    dialect: Dialect;
    options: Options;
    schema: any;
    data: unknown[];
    external?: Record<string, any>;
    // The official suite's verdict for each item of data.
    expected?: boolean[];
    // Options for addFormats, or "plugin" to use the real ajv-formats on both sides.
    formats?: FormatsPluginOptions | 'plugin';
    setup?: (ajv: Ajv) => unknown;
    // Observe a second time after this many calls, in case hot validators take another path.
    warm?: number;
    // Random schemas have dead parts and several faults at once, so some differences are only allowed for them.
    generated?: boolean;
}
export type Seen = Record<string, any>;
// The label is the allowed difference's id, or the first field that differed.
export type Outcome = { status: 'same' | 'allowed' | 'failed'; label?: string; detail?: () => string };
export type Check = { name: string; run(lib: Lib, stopAtFailure?: boolean): Promise<Outcome[]> };

// Copies a value as it is now. Function identity and instance internals are not part of the contract.
export function snapshot(v: any): any {
    if (typeof v === 'function') return '[function]';
    if (typeof v !== 'object' || v === null || v instanceof RegExp || v instanceof Date) return v;
    if (typeof v.errorsText === 'function') return '[ajv]';
    if (Array.isArray(v)) return Array.from(v, snapshot);
    const own = v instanceof Error ? { ...v, name: v.name, message: v.message } : v;
    return Object.fromEntries(Object.entries(own).map(([k, x]) => [k, snapshot(x)]));
}
export const show = (v: unknown) => inspect(v, { depth: null, breakLength: 150, compact: 6 }).slice(0, 3000);
const recorder = (logs: unknown[]): any =>
    Object.fromEntries(['log', 'warn', 'error'].map(level => [level, (...args: unknown[]) => logs.push([level, ...snapshot(args)])]));
export const classFor = (lib: Lib, dialect: Dialect) => (dialect === 2020 ? lib.Ajv2020 : dialect === 2019 ? lib.Ajv2019 : lib.Ajv);

export function observe(lib: Lib, c: Case): { compile: Seen; calls: Seen[]; schema: unknown } {
    const logs: unknown[] = [];
    const schema = structuredClone(c.schema);
    const compile: Seen = {};
    const calls: Seen[] = [];
    let ajv: Ajv, validate: any;
    try {
        ajv = new (classFor(lib, c.dialect))({ logger: recorder(logs), ...c.options });
        if (c.formats === 'plugin') oracle.addFormats(ajv);
        else lib.addFormats(ajv, c.formats);
        if (c.dialect === 6) ajv.addMetaSchema(require('ajv/dist/refs/json-schema-draft-06.json'));
        for (const [uri, s] of Object.entries(c.external ?? {})) ajv.addSchema(structuredClone(s), uri);
        c.setup?.(ajv);
        validate = ajv.compile(schema);
    } catch (error) {
        return { compile: { threw: snapshot(error), logs }, calls, schema };
    }
    compile.logs = logs.splice(0);
    const call = (input: unknown) => {
        const data = structuredClone(input);
        try {
            // Errors are kept by reference, so reusing an array or an error object in a later call shows up too.
            calls.push({
                valid: validate(data),
                errors: validate.errors,
                text: ajv.errorsText(validate.errors),
                data,
                keyOrder: JSON.stringify(data),
                logs: logs.splice(0)
            });
        } catch (error) {
            calls.push({ threw: snapshot(error), logs: logs.splice(0) });
        }
    };
    c.data.forEach(call);
    if (c.warm) {
        const hot = structuredClone(c.data.filter((_, i) => !calls[i]!.threw));
        try {
            for (let i = 0; i < c.warm && hot.length; i++) validate(hot[i % hot.length]);
        } catch {
            // Data that was mutated by an earlier call can throw; the second observation is what counts.
        }
        logs.length = 0;
        c.data.forEach(call);
    }
    return { compile, calls, schema };
}

function judge(want: Seen, got: Seen, where: () => unknown, excuse: (field: string) => string | undefined): Outcome {
    const field = ['threw', ...Object.keys(want)].find(k => !equal(want[k], got[k]));
    if (!field) return { status: 'same' };
    const id = excuse(field);
    if (id) return { status: 'allowed', label: id };
    return {
        status: 'failed',
        label: field,
        detail: () => `"${field}" differs for ${show(where())}\n  Ajv: ${show(want[field])}\n  got: ${show(got[field])}`
    };
}

export function compare(lib: Lib, c: Case): Outcome[] {
    const want = observe(oracle, c);
    const got = observe(lib, c);
    const { data, expected: _, ...setting } = c;
    const outcomes = [
        judge(
            want.compile,
            got.compile,
            () => setting,
            () => excuseCompile(c, want.compile, got.compile)
        )
    ];
    if (failure(outcomes)) return outcomes;
    got.calls.forEach((call, n) => {
        const i = n % data.length;
        const ajv = want.calls[n] ?? want.compile;
        const bug = sharedBug(c, i, ajv, call);
        if (bug)
            outcomes.push({
                status: 'failed',
                label: bug,
                detail: () => `shares Ajv's bug "${bug}" for ${show({ data: data[i], ...setting })}`
            });
        outcomes.push(
            judge(
                ajv,
                call,
                () => ({ data: data[i], ...setting }),
                () => excuseCall(c, i, ajv, call)
            )
        );
    });
    // Whether eval is used must make no difference at all, even where a difference from Ajv is allowed.
    for (const mode of ['always', false]) {
        const options = { ...c.options, eval: mode };
        const other = observe(lib, { ...c, options });
        [other.compile, ...other.calls].forEach((seen, n) => {
            const usual = n === 0 ? got.compile : (got.calls[n - 1] ?? {});
            const where = () => ({ data: data[(n - 1) % data.length], ...setting, options });
            if (!equal(usual, seen))
                outcomes.push({
                    status: 'failed',
                    label: 'eval',
                    detail: () => `"eval" differs for ${show(where())}\n  default: ${show(usual)}\n  got: ${show(seen)}`
                });
        });
    }
    if (!equal(got.schema, c.schema))
        outcomes.push(
            judge(
                { schema: want.schema },
                got,
                () => setting,
                () => undefined
            )
        );
    return outcomes;
}

export const failure = (outcomes: Outcome[]) => outcomes.find(outcome => outcome.status === 'failed');

export const cases = (name: string, list: Case[]): Check => ({
    name,
    async run(lib, stopAtFailure) {
        const outcomes: Outcome[] = [];
        for (const c of list) {
            const result = compare(lib, c);
            outcomes.push(...result);
            if (stopAtFailure && failure(result)) break;
        }
        return outcomes;
    }
});

// A script returns steps. They run in order, and each one's result or exception, and its log output, is compared.
export type Script = (t: { ajv: any; make(options?: any): any; Class: any; lib: any; dialect: Dialect }) => (() => unknown)[];

export const script = (name: string, steps: Script, dialects: Dialect[] = [7, 2019, 2020]): Check => ({
    name,
    async run(lib) {
        async function play(lib: Lib, dialect: Dialect) {
            const logs: unknown[] = [];
            const seen: Seen[] = [];
            const Class = classFor(lib, dialect);
            const make = (options?: Options) => new Class({ logger: recorder(logs), ...options });
            for (const step of steps({ ajv: make(), make, Class, lib, dialect })) {
                const record: Seen = { step: String(step).replace(/\s+/g, ' '), async: false };
                try {
                    const result = step();
                    record.async = result instanceof Promise;
                    record.result = snapshot(await result);
                } catch (error) {
                    record.threw = snapshot(error);
                }
                seen.push({ ...record, logs: logs.splice(0) });
            }
            return seen;
        }
        const outcomes: Outcome[] = [];
        for (const dialect of dialects) {
            const want = await play(oracle, dialect);
            const got: Seen[] = await play(lib, dialect).catch(error => want.map(() => ({ threw: snapshot(error) })));
            want.forEach((step, i) =>
                outcomes.push(
                    judge(
                        step,
                        got[i]!,
                        () => ({ dialect, step: step.step }),
                        field => excuseStep(name, field, step, got[i]!)
                    )
                )
            );
        }
        return outcomes;
    }
});

// Registers one test for each check. SHOW=20 prints more of the differences, and TALLY=1 counts the outcomes.
export function conform(checks: Check[]) {
    for (const check of checks)
        test(check.name, { timeout: 120_000 }, async () => {
            const outcomes = await check.run(ours);
            const tally: Record<string, number> = {};
            for (const { status, label = '' } of outcomes) tally[`${status} ${label}`] = (tally[`${status} ${label}`] ?? 0) + 1;
            if (process.env.TALLY) console.log('TALLY', JSON.stringify(tally));

            const failed = outcomes.filter(outcome => outcome.status === 'failed');
            const details = failed
                .filter(outcome => outcome.detail)
                .slice(0, Number(process.env.SHOW ?? 3))
                .map(outcome => outcome.detail!());
            if (failed.length)
                throw new Error(`${failed.length} of ${outcomes.length} comparisons differ from Ajv\n\n${details.join('\n\n')}`);
            expect(outcomes.length).toBeGreaterThan(0);
            expect(tally['allowed unrefereed'] ?? 0).toBeLessThanOrEqual(Math.ceil(outcomes.length / 100));
        });
}
