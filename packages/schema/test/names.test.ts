import { expect, test, vi } from 'vitest';

import { limitName, MAX_HASHED } from '../src/engine/meter';
import { Names } from '../src/engine/names';
import { keyOf } from '../src/engine/values';
import { Ajv2020 } from '../src/index';
import { SchemaValidator } from '../src/provider';

const NAMES = ['1', '1!', '1!!', '!1', '10', '', 'a', 'a!', '#1', '1073741824'];
const compile = (schema: object) => new SchemaValidator().getValidator(schema);

test('a table keeps names apart, and lists them as they were given', () => {
    const entries = [...NAMES, 1, true, {}].map((name, i): [unknown, number] => [name, i]);
    const table = new Names(entries);
    expect(table.list()).toEqual(entries);
    expect(entries.map(([name]) => [name, table.get(name)])).toEqual(entries);
    expect([table.delete('1'), table.has('1'), table.has('1!')]).toEqual([true, false, true]);
});

test('a table does not store a numeral as one', () => {
    expect([...new Names(NAMES.map(name => [name, 0])).keys()].filter(key => /^\d+$/.test(key))).toEqual([]);
});

test.each(['additionalProperties', 'unevaluatedProperties'])('a wide object can have numerals for names, with %s', keyword => {
    const names = [...NAMES, ...Array.from({ length: 5000 }, (_, i) => String(100 + 7 * i))];
    const validate = compile({ properties: Object.fromEntries(names.map(name => [name, { const: name }])), [keyword]: false });
    for (const name of NAMES) expect([validate({ [name]: name }).valid, validate({ [name]: 0 }).valid]).toEqual([true, false]);
    expect(validate(Object.fromEntries(names.filter((_, i) => i % 2).map(name => [name, name]))).errorMessage).toBeUndefined();
    expect([validate({ 101: '101' }).valid, validate({ '100!': '100' }).valid]).toEqual([false, false]);
});

test('a numeral can be an $id, an anchor or a pattern', () => {
    const provider = new SchemaValidator();
    provider.getValidator({ $id: '1', $defs: { a: { $id: '2', pattern: '2' }, b: { $id: '#3', pattern: '3' } } });
    const validate = provider.getValidator({ allOf: [{ $ref: '2' }, { $ref: '1#3' }] });
    expect(['23', '2', '3'].map(text => validate(text).valid)).toEqual([true, false, false]);
});

test('a reference to a scalar other than false accepts anything', () => {
    const outcome = (i: number) => compile({ examples: [0, 1, '', true, false], $ref: `#/examples/${i}` })(null).valid;
    expect([0, 1, 2, 3, 4].map(i => outcome(i))).toEqual([true, true, true, true, false]);
});

test.each<[string, (name: string) => object]>([
    ['properties', name => ({ properties: { [name]: {} } })],
    ['required', name => ({ required: [name] })],
    ['required, after a duplicate', name => ({ required: ['a', 'a', name] })],
    ['dependentRequired', name => ({ dependentRequired: { a: [name] } })],
    ['const', name => ({ const: { [name]: 0 } })]
])('a name in %s has a longest length, except in the classes', (_, schema) => {
    expect(() => compile(schema('k'.repeat(16_382)))).not.toThrow();
    expect(() => compile(schema('k'.repeat(16_383)))).toThrow('a property name is longer than 16382 characters');
    expect(() => new Ajv2020({ strict: false, validateSchema: false }).compile(schema('k'.repeat(16_384)))).not.toThrow();
});

test('the error for a type made of nested lists has their items', () => {
    expect(() => compile({ type: [0, [1, ['a']]] })).toThrow('type must be JSONType or JSONType[]: 0,1,a');
});

test('the error for a long list of types has only its start', () => {
    expect(() => compile({ type: Array.from({ length: 100 }, (_, i) => i) })).toThrow(/: 0,1,.*,15$/);
});

test('long required names are compared as quickly if they start with a digit', () => {
    const names = Array.from({ length: 8 }, (_, i) => `1${'a'.repeat(16_000)}${i}`);
    const x = JSON.parse(JSON.stringify({ required: names, additionalProperties: { type: 'integer' } }));
    const validate = compile({ items: { allOf: Array.from({ length: 20_000 }, () => ({ $ref: '#/$defs/x' })) }, $defs: { x } });
    const data = Array.from({ length: 20 }, () => Object.fromEntries(names.toReversed().map(name => [name, 0])));
    const start = performance.now();
    expect(validate(data).valid).toBe(true);
    expect(performance.now() - start).toBeLessThan(3000);
});

test('scalars have the same key only if they are equal', () => {
    const numbers = [1, -1, 0.1, 0.1 + 0.2, 0.3, 2 ** 31, -(2 ** 31), 2 ** 53, 1e300, 5e-324, Infinity, -Infinity, Number.NaN];
    const keys = [...numbers, ...numbers.map(n => keyOf(n)), ...numbers.map(String)].map(v => keyOf(v));
    expect(new Set(keys).size).toBe(keys.length);
    expect([keyOf(-0), keyOf(0.5), keyOf(Infinity - Infinity)]).toEqual([keyOf(0), keyOf(1 / 2), keyOf(Number.NaN)]);
    expect(keyOf(1.5e-300)).not.toContain('300');
});

test('a numeral is a valid pattern without being parsed natively', () => {
    const validate = compile({ format: 'regex' });
    const parse = vi.spyOn(globalThis, 'RegExp');
    const verdicts = [validate('1073741824').valid, compile({ pattern: '1073741824' })('1').valid];
    const sources = parse.mock.calls.map(([source]) => source);
    parse.mockRestore();
    expect(verdicts).toEqual([true, false]);
    expect(sources).not.toContain('1073741824');
});

test('a table never stores an allowed name as one that is too long to be hashed', () => {
    const name = '1'.repeat(MAX_HASHED - 1);
    expect([...new Names([[name, 0]]).keys()][0]).toHaveLength(MAX_HASHED);
    expect(() => limitName(name)).not.toThrow();
    expect(() => limitName(`${name}1`)).toThrow('a property name is longer');
});
