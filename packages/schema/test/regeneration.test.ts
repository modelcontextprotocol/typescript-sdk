// Limits on how much code a schema gets, and on how often it gets it again.
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { evaluation } from '../src/engine/emit';
import { traffic } from '../src/engine/validator';
import { SchemaValidator } from '../src/provider';
import { key, named, nest, times } from './helpers';

vi.setConfig({ testTimeout: 60_000 });
setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');

// One call with this data makes a schema with this member busy.
const list = { items: { type: 'integer' } };
const DATA = { list: times(2 * traffic.work, () => 0) };

const compile = (schema: object) => new SchemaValidator().getValidator(schema);
const members = (count: number) => ({ properties: named(count, () => ({ type: 'string', maxLength: 9 })) });
const models = (i: number) => ({ title: key(i), properties: { list, ...named(100, () => members(16)) } });

let lengths: number[];
beforeEach(() => {
    lengths = [];
    traffic.owed = 0;
    vi.stubGlobal(
        'Function',
        new Proxy(Function, { construct: (target, args) => (lengths.push(args.at(-1).length), new target(...args)) })
    );
});
afterEach(() => void vi.unstubAllGlobals());

test('names that are only required do not multiply the code', () => {
    const inner = nest<object>(3, rest => ({ required: times(28, key), additionalProperties: rest }), members(1));
    compile({ properties: { list, inner } })(DATA);
    expect(lengths).toHaveLength(1);
    expect(lengths[0]).toBeLessThan(10_000);
});

test('rules with long code do not add up to much more than a megabyte', () => {
    const type = ['string', 'number', 'null', 'array', 'object'];
    const leaf = { type, minLength: 1, pattern: 'a', minimum: 1, minItems: 1, minProperties: 1, additionalProperties: false };
    compile({ properties: { list, ...named(100, () => ({ properties: named(16, () => leaf) })) } })(DATA);
    expect(lengths).toHaveLength(1);
    expect(lengths[0]).toBeLessThan(1_200_000);
});

test('rules that are not printed do not make a schema evict its own code', () => {
    const wide = { prefixItems: times(1000, () => ({})) };
    const validate = compile({ properties: { list, ...named(40, () => ({ $ref: '#/$defs/wide' })) }, $defs: { wide } });
    times(20, () => validate(DATA));
    expect([lengths.length, traffic.owed]).toEqual([1, 0]);
});

test.each([
    [
        'are kept',
        (i: number) => ({ title: key(i), properties: { list, ...named(20, () => ({ $ref: '#/$defs/a' })) }, $defs: { a: members(200) } })
    ],
    ['are compiled again', models]
])('schemas that evict each other and %s get code again only in proportion to their calls', (_, make) => {
    const all = times(16, i => compile(make(i)));
    const data = { list: times(20_000, () => 0) };
    traffic.owed = 0;
    const printedIn = (calls: number) => {
        const { printed } = evaluation;
        for (let i = 0; i < calls; i++) expect(all[i % all.length]!(data).valid).toBe(true);
        return evaluation.printed - printed;
    };
    expect(printedIn(16)).toBeGreaterThan(0);
    expect(printedIn(200)).toBeLessThan(5000);
});

test('a schema gets code again once what was evicted is paid for', () => {
    for (let i = 0; traffic.owed === 0 && i < 100; i++) compile(models(i))(DATA);
    const validate = compile({ properties: { list } });
    lengths = [];
    times(10, () => validate(DATA));
    expect(lengths).toHaveLength(0);
    times(10_000, () => validate(DATA));
    expect(lengths).toHaveLength(1);
});

test('stamped code does not keep what has been evicted', () => {
    const provider = new SchemaValidator({ eval: false });
    const all = times(300, i =>
        provider.getValidator({
            description: key(i).padEnd(4000),
            properties: { list, ...named(1000, () => ({})) },
            dependentRequired: { x: ['y'] }
        })
    );
    gc();
    const before = process.memoryUsage().heapUsed;
    for (const validate of all) validate(DATA);
    gc();
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(30_000_000);
    expect(all.every(validate => !validate({ x: 0 }).valid)).toBe(true);
});
