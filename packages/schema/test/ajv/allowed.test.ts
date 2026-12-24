// Keeps the list of allowed differences honest: every entry is real, none is missing, and together they hide little.
import { expect, test } from 'vitest';
import { assess, bugs, excuseCall, hasFormat } from './allowed';
import { corpusCases } from './checks/corpus';
import { generate } from './checks/fuzz';
import { groups, suiteCases } from './checks/suite';
import { observe, oracle, ours, SDK, type Case } from './harness';
import { referee } from './spec';

const calls = (list: Case[]) =>
    list.flatMap(c => {
        const seen = observe(oracle, { ...c, warm: 0 });
        return c.data.map((data, i) => ({ c, i, data, ajv: seen.calls[i] ?? seen.compile }));
    });
const dialects = [6, 7, 2019, 2020] as const;
// Ajv departs from the spec on purpose in its formats, and in applying keywords next to $ref.
const inScope = groups.filter(
    ({ file, description }) => !/^(optional|format-)/.test(file) && !/ref (overrides any|prevents a) sibling/.test(description)
);
const answer = (valid: unknown, data: unknown) => ({ valid, errors: valid ? null : [{}], data });

test('the referee passes the suite', () => {
    for (const c of dialects.flatMap(dialect => suiteCases(dialect, SDK, inScope))) {
        const verdicts = c.data.map(data => referee(c, data, hasFormat).valid);
        expect(verdicts, JSON.stringify(c)).toEqual(c.expected);
    }
});

test('Ajv compiles the whole corpus, so no case passes just because both sides throw', { timeout: 120_000 }, () => {
    expect(corpusCases(SDK).flatMap(c => observe(oracle, { ...c, data: [] }).compile.threw ?? [])).toEqual([]);
});

test.for(bugs)("$id is a real bug, and excuses the spec's verdict only", ({ id, example: [dialect, schema, data, setting] }) => {
    const { c, ajv } = calls([{ dialect, schema, data: [data], options: { strict: false }, ...setting }])[0]!;
    const { spec } = assess(c, 0, ajv);
    expect(ajv.valid).not.toBe(spec);
    expect(excuseCall(c, 0, ajv, answer(spec, data))).toBe(id);
    expect(excuseCall(c, 0, ajv, answer(!spec, data))).toBeUndefined();
});

test('an option that changes data does not excuse a wrong verdict', () => {
    const schema = { properties: { a: { default: 1 } }, if: { required: ['a'] }, then: { required: ['a'] }, unevaluatedProperties: false };
    for (const options of [{ useDefaults: true }, { coerceTypes: true }, { removeAdditional: true }]) {
        const { c, ajv } = calls([{ dialect: 2020, schema, data: [{ other: 1 }], options: { strict: false, ...options } }])[0]!;
        expect(ajv.valid).toBe(false);
        expect(excuseCall(c, 0, ajv, answer(true, ajv.data))).toBeUndefined();
        expect(observe(ours, c).calls[0]).toEqual(ajv);
    }
});

test.for([
    {
        name: 'suite',
        limit: 0.12,
        list: () => dialects.flatMap(dialect => [true, false].flatMap(allErrors => suiteCases(dialect, { ...SDK, allErrors }, inScope)))
    },
    { name: 'corpus', limit: 0, list: () => corpusCases(SDK) },
    { name: 'fuzzer', limit: 0.03, list: () => Array.from({ length: 500 }, (_, seed) => generate(seed)) }
])("on the $name, the list covers each of Ajv's wrong verdicts and little else", { timeout: 120_000 }, ({ list, limit }) => {
    const all = calls(list())
        .filter(({ c, ajv }) => c.expected || !ajv.threw)
        .map(call => {
            const { spec, bug } = assess(call.c, call.i, call.ajv);
            return { ...call, spec, id: bug() };
        });
    const unlisted = all.filter(({ spec, ajv, id }) => spec !== undefined && spec !== ajv.valid && !id);
    expect(unlisted.map(({ c, data }) => JSON.stringify([c.dialect, c.schema, data]))).toEqual([]);
    const reached = all.filter(({ id }) => id).length;
    expect(reached / all.length).toBeLessThanOrEqual(limit);
});
