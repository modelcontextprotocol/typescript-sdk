import { inspect, isDeepStrictEqual } from 'node:util';
import { compile, type Validator } from '../../src/index.ts';
import type { Dialect } from '../suite/load.ts';
import { deepFreeze, ENGINES } from '../support/helpers.ts';
import { generator } from './generate.ts';
import { reference } from './reference.ts';

export type Oracle = (schema: any, dialect: Dialect) => (data: unknown) => boolean;

export interface FuzzOptions {
    dialect: Dialect;
    seed: number;
    schemas: number;
    /** Replaces the reference validator, and limits schemas to the features every validator gets right. */
    oracle?: Oracle;
}

const VALUES_PER_SCHEMA = 30;

// Unlike a JSON round trip, this keeps -0.
function asJson(data: any): unknown {
    if (Array.isArray(data)) return data.map(asJson);
    if (typeof data !== 'object' || data === null) return data;
    return Object.fromEntries(
        Object.entries(data)
            .filter(([, item]) => item !== undefined)
            .map(([key, item]) => [key, asJson(item)])
    );
}

function pointsInto(data: any, pointer: string): boolean {
    const [head, ...tokens] = pointer.split('/');
    for (const token of tokens) {
        const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
        if (typeof data !== 'object' || data === null || !Object.hasOwn(data, key)) return false;
        data = data[key];
    }
    return head === '' && data !== undefined;
}

function disagreement(validators: Validator[], data: unknown, valid: boolean): string | undefined {
    const results = [];
    for (const validator of validators) {
        if (validator.check(data) !== valid) return `${validator.engine} check() should be ${valid}`;
        const result = validator.validate(data);
        if (result.valid !== valid) return `${validator.engine} validate() should be ${valid}`;
        if (!result.valid) {
            if (result.errors.length === 0) return 'rejected without an error';
            for (const { instancePath, keyword, message } of result.errors) {
                if (!keyword || !message) return 'an error has no keyword or message';
                if (!pointsInto(data, instancePath)) return `the path of a ${keyword} error is not in the data`;
            }
        }
        results.push(result);
    }
    return isDeepStrictEqual(results[0], results[1]) ? undefined : 'the engines report different errors';
}

const compileBoth = (schema: any, dialect: Dialect) => ENGINES.map(engine => compile(schema, { dialect, engine }));

function* smaller(value: any): Generator<unknown> {
    if (typeof value !== 'object' || value === null) return;
    const entries = Object.entries(value);
    const build = (list: [string, unknown][]) => (Array.isArray(value) ? list.map(([, item]) => item) : Object.fromEntries(list));
    if (entries.length > 1 || !Array.isArray(value)) {
        for (const i of entries.keys()) yield build(entries.toSpliced(i, 1));
    }
    for (const [i, [key, item]] of entries.entries()) {
        for (const replacement of smaller(item)) yield build(entries.with(i, [key, replacement]));
    }
}

function shrink(value: unknown, fails: (candidate: unknown) => boolean): unknown {
    for (const candidate of smaller(value)) if (fails(candidate)) return shrink(candidate, fails);
    return value;
}

export function fuzz({ dialect, seed, schemas, oracle }: FuzzOptions) {
    const judge = oracle ?? reference;
    const report = { valid: 0, invalid: 0, failures: [] as string[] };

    function replay(schema: unknown, data: unknown): string | undefined {
        try {
            return disagreement(compileBoth(schema, dialect), data, judge(schema, dialect)(asJson(data)));
        } catch (error) {
            return String(error);
        }
    }

    for (let current = seed; current < seed + schemas && report.failures.length < 5; current++) {
        const source = generator(current, dialect, oracle !== undefined);
        let schema = deepFreeze(source.schema);
        let data: unknown = null;
        let problem: string | undefined;
        try {
            const validators = compileBoth(schema, dialect);
            const expected = judge(schema, dialect);
            for (let i = 0; i < VALUES_PER_SCHEMA && !problem; i++) {
                const json = source.data();
                data = i % 5 === 4 ? deepFreeze(source.disguise(json)) : json;
                const valid = expected(json);
                report[valid ? 'valid' : 'invalid']++;
                problem = disagreement(validators, data, valid);
                // Validators adapt to the data they see, so the used ones may no longer run their first path.
                if (i % 10 === 4) problem ??= disagreement(compileBoth(schema, dialect), data, valid);
            }
        } catch (error) {
            problem = String(error);
        }
        if (!problem) continue;
        for (let round = 0; round < 2; round++) {
            schema = shrink(schema, candidate => replay(candidate, data) === problem);
            data = shrink(data, candidate => replay(schema, candidate) === problem);
        }
        const shown = inspect(data, { depth: null, breakLength: Infinity, compact: true });
        report.failures.push(`${dialect} seed ${current}: ${problem}\n  schema ${JSON.stringify(schema)}\n  data ${shown}`);
    }
    return report;
}
