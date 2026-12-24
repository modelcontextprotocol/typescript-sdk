// What stays in memory once validators have been dropped, and how often the ones in use are compiled again.
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { SchemaValidator } from '../src/provider';
import { Compiled, mayKeep } from '../src/provider/budget';

vi.setConfig({ testTimeout: 120_000 });
setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');

const times = <T>(count: number, make: (i: number) => T) => Array.from({ length: count }, (_, i) => make(i));
const named = (count: number, value: unknown) => Object.fromEntries(times(count, i => [`k${i}`, value]));
const strings = (count: number) => ({ properties: named(count, { type: 'string' }) });
// Parsing gives each schema strings of its own, as it has when it comes from a peer.
const parsed = (schema: object): object => JSON.parse(JSON.stringify(schema));
const long = (length: number) => '\u20AC'.repeat(length);
const id = (n: number) => `urn:example:${n}`;
const part = (n: number) => ({ $ref: `${id(n)}#/$defs/part` });

// Just large enough to be heavy whatever its text.
const HEAVY = strings(2600);

async function heap(): Promise<number> {
    // A WeakRef holds on until the caller yields.
    await new Promise(resolve => setTimeout(resolve));
    gc();
    return process.memoryUsage().heapUsed;
}

function flush(): void {
    const properties = named(60_000, true);
    for (let i = 0; i < 3; i++) new SchemaValidator().getValidator({ properties });
}

const revive = vi.spyOn(Compiled.prototype, 'revive');

function rebuildsIn(run: () => unknown): number {
    revive.mockClear();
    run();
    return revive.mock.calls.length;
}

beforeAll(() => {
    // Uses up what an isolate keeps for good, and starts the sharing of equal schemas.
    for (let i = 0; i < 10_000; i++) mayKeep(33, 0);
    for (let i = 0; i < 1000; i++) new SchemaValidator().getValidator({});
});

describe('dropped validators', () => {
    let empty: number;
    beforeAll(async () => void (empty = await heap()));

    test.each<[string, number, (n: number) => object[]]>([
        ['the documents that they refer to', 100, n => [{ $id: id(n), description: long(400_000), $defs: { part: strings(20) } }, part(n)]],
        ['their text', 30, () => [{ ...HEAVY, description: long(1_500_000) }]],
        ['their literals', 30, () => [{ ...HEAVY, not: { const: long(1_500_000) } }]],
        ['literals that have a description', 30, () => [{ ...HEAVY, not: { enum: [{ description: long(1_500_000) }] } }]],
        [
            'the literals of other documents',
            100,
            n => [
                { $id: id(n), $defs: { part: { ...strings(20), not: { const: { description: long(400_000) } } } } },
                { ...part(n), title: long(600) }
            ]
        ],
        [
            'the documents that the first with an $id refer to',
            100,
            n => [
                { $id: id(n), description: long(400_000), $defs: { part: strings(20) } },
                { $id: id(-1 - n), ...part(n) }
            ]
        ]
    ])('do not pile up %s', async (_, count, schemasFor) => {
        flush();
        const provider = new SchemaValidator();
        const data = named(20, 1);
        for (let n = 0; n < count; n++) {
            for (const schema of schemasFor(n)) provider.getValidator(parsed(schema))(data);
            await Promise.resolve();
        }
        expect((await heap()) - empty).toBeLessThan(45_000_000);
        // Keeps the instance alive until it has been measured.
        expect(provider.getValidator({})(0).valid).toBe(true);
    });

    test('do not pile up a chain of documents', async () => {
        const provider = new SchemaValidator();
        const compile = (n: number, link?: object) =>
            provider.getValidator(parsed({ $id: id(n), ...link, description: long(150_000), $defs: { part: HEAVY } }));
        let last = compile(0);
        for (let n = 1; n < 200; n++) {
            await Promise.resolve();
            last = compile(n, part(n - 1));
        }
        expect((await heap()) - empty).toBeLessThan(45_000_000);
        expect([last({}).valid, provider.getValidator({})(0).valid]).toEqual([true, true]);
    });

    test('count what they are compared by, if they are shared', async () => {
        const text = (n: number) => JSON.stringify({ title: long(n), default: times(5000, () => ({})), ...strings(250) });
        flush();
        const shared = times(200, n => {
            const [, validate] = times(2, () => new SchemaValidator().getValidator(JSON.parse(text(n))));
            validate!(named(250, 1));
            return new WeakRef(validate!);
        });
        await heap();
        const kept = shared.filter(ref => ref.deref()).length;
        expect(kept).toBeGreaterThan(0);
        expect(kept).toBeLessThan(80);
    });
});

test.each([253, 254, 255, 256])('schemas that refer to each other compile again after %i others with an $id', count => {
    const provider = new SchemaValidator();
    const list = () => [{ $id: id(-1), type: 'string' }, { $id: id(-2), $ref: id(-1) }, { $ref: id(-2) }];
    const verdicts = () => list().map(schema => provider.getValidator(schema)(1).valid);
    times(256, n => provider.getValidator({ $id: id(n) }));
    verdicts();
    times(count, n => provider.getValidator({ $id: id(256 + n) }));
    expect(verdicts()).toEqual([false, false, false]);
});

test('a shared document is not pushed out early by the schemas that refer to it', () => {
    const provider = new SchemaValidator();
    for (const n of [-1, -2]) provider.getValidator({ $id: id(n), description: long(300_000), $defs: { part: { type: 'string' } } });
    expect(times(300, n => provider.getValidator({ $id: id(n), ...part(-2) })(1).valid)).not.toContain(true);
});

test('every part of a schema that refers to another can be referred to', () => {
    const provider = new SchemaValidator();
    provider.getValidator({ $id: id(0), type: 'number' });
    const schema = { $id: id(1), $ref: id(0), $anchor: 'top', 7: { const: 7 }, ['__proto__']: { const: 8 }, x: { $id: id(2), const: 9 } };
    provider.getValidator(Object.freeze(Object.defineProperty(schema, 'hidden', { value: { const: 6 } })));
    const refs = [id(1), ...['top', '/hidden', '/7', '/__proto__'].map(fragment => `${id(1)}#${fragment}`), id(2)];
    const accepted = refs.map($ref => ['', 6, 7, 8, 9].filter(data => provider.getValidator({ $ref })(data).valid));
    expect(accepted).toEqual([[6, 7, 8, 9], [6, 7, 8, 9], [6], [7], [8], [9]]);
});

test('integer keys in schemas that refer to each other do not take a slot for each integer that they skip', async () => {
    const provider = new SchemaValidator();
    provider.getValidator({ $id: id(0), ...strings(20) });
    const before = await heap();
    const all = times(4000, n => {
        provider.getValidator(JSON.parse(`{"$id":"${id(n + 1)}","$ref":"${id(0)}","1023":0,"2000":0}`));
        return provider.getValidator({ $ref: id(n + 1) });
    });
    expect((await heap()) - before).toBeLessThan(45_000_000);
    expect(all[0]!({ k0: 1 }).valid).toBe(false);
});

describe('a validator in use', () => {
    test('is compiled again from the document that it first referred to', async () => {
        const provider = new SchemaValidator();
        for (const n of [1, 0]) provider.getValidator({ $id: id(n), description: long(400_000), $defs: { part: strings(20) } });
        const validate = provider.getValidator(part(0));
        provider.getValidator({ $id: id(2), description: long(400_000) });
        provider.getValidator({ $id: id(0), $defs: { part: false } });
        expect(provider.getValidator(part(0))({}).valid).toBe(false);
        flush();
        await heap();
        expect(rebuildsIn(() => expect(validate({ k0: '' }).valid).toBe(true))).toBe(1);
        expect(validate({ k0: 1 }).errorMessage).toBe('data/k0 must be string');
    });

    test('is not compiled again because of the descriptions that it reaches', () => {
        const provider = new SchemaValidator();
        provider.getValidator({ $id: id(0), description: long(400_000), ...strings(20) });
        const all = times(200, () => provider.getValidator({ $ref: id(0) }));
        expect(rebuildsIn(() => all.map(validate => validate({})))).toBe(0);
    });

    test('is not compiled again because of how much text it reaches', () => {
        const provider = new SchemaValidator();
        let nested: object = { title: long(400_000) };
        for (let i = 0; i < 20; i++) nested = { items: nested };
        provider.getValidator({ $id: id(0), ...nested });
        const validate = provider.getValidator({ allOf: times(20, i => ({ $ref: `${id(0)}#${'/items'.repeat(i)}` })) });
        expect(rebuildsIn(() => times(5, () => expect(validate([]).valid).toBe(true)))).toBe(0);
    });

    test('is not compiled again because of what its own calls add', () => {
        const validate = new SchemaValidator().getValidator({ allOf: times(12_000, () => ({ uniqueItems: true, contains: {} })) });
        expect(rebuildsIn(() => times(5, () => expect(validate([1, 1]).errorMessage).toMatch(/^data must NOT have duplicate/)))).toBe(0);
        expect(validate([1, 2]).valid).toBe(true);
    });

    test('is not evicted by an instance with a smaller allowance', () => {
        const validate = new SchemaValidator({ allowance: 4 }).getValidator({ properties: named(150_000, true) });
        flush();
        expect(rebuildsIn(() => validate({}))).toBe(0);
    });

    test('is evicted by other instances with the same allowance', () => {
        const properties = named(60_000, true);
        const [first] = times(5, () => new SchemaValidator({ allowance: 2 }).getValidator({ properties }));
        expect(rebuildsIn(() => first!({}))).toBe(1);
    });
});
