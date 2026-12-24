// A stateless server compiles fresh schema objects for every request. That must not make the heap grow.
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { evaluation } from '../src/engine/emit';
import { traffic } from '../src/engine/validator';
import type { Options, SchemaObject } from '../src/index';
import { Ajv2020 } from '../src/index';
import { SchemaValidator } from '../src/provider';

vi.setConfig({ testTimeout: 120_000 });
setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');

/** Enough for the bounded tables in the engine and in V8 to fill and be cleared. */
const REQUESTS = 25_000;
/** Enough to fill the window of schemas that SchemaValidator keeps. */
const WARM_UP = 15_000;
/** The tables fill and are cleared in turn, so the heap is taken at its lowest over this many requests. */
const CYCLE = 10_000;
/** In bytes. A retained schema costs over twenty times this. */
const NOISE = 100;

let serial = 0;
const tool = (n: number): SchemaObject => ({
    type: 'object',
    properties: { [`a${n}`]: { anyOf: [{ const: `c${n}` }, { type: 'string', pattern: `^p${n}` }] }, b: { $ref: '#/$defs/b' } },
    required: [`a${n}`],
    $defs: { b: { type: ['string', 'null'] } }
});
const SHAPES = {
    equal: () => tool(0),
    unique: tool,
    'one $id': (n: number) => ({ ...tool(n), $id: 'urn:example:tool' }),
    'unique $id': (n: number) => ({ ...tool(n), $id: `urn:example:${n}` }),
    'embedded $id': (n: number) => ({ allOf: [{ ...tool(n), $id: `urn:example:${n}` }] })
};

/** The shapes take turns. */
function growthPerRequest(
    shapes: (keyof typeof SHAPES)[],
    compile: (schema: SchemaObject) => (data: unknown) => unknown,
    requests = REQUESTS
): number {
    function heapAfter(count: number) {
        let lowest = Infinity;
        for (let request = 1; request <= count; request++) {
            const shape = shapes[request % shapes.length]!;
            const n = shape === 'equal' ? 0 : ++serial;
            const validate = compile(SHAPES[shape](n));
            const valid = { [`a${n}`]: `c${n}` };
            // Enough calls for unions to be indexed.
            for (let call = 0; call < 30; call++) validate(call % 10 ? valid : { b: 1 });
            if (request % 500 !== 0 || request <= count - CYCLE) continue;
            // V8 keeps generated code and regular expressions through a few collections.
            for (let i = 0; i < 3; i++) gc();
            lowest = Math.min(lowest, process.memoryUsage().heapUsed);
        }
        return lowest;
    }
    // The last request keeps whatever compiles alive until it has been measured.
    const [before, after] = [heapAfter(Math.min(requests, WARM_UP)), heapAfter(requests), heapAfter(1)];
    return (after - before) / requests;
}

describe.each([false, 'always'] as const)('eval %s', mode => {
    const instance = (options?: Options) => new Ajv2020({ ...options, eval: mode, allErrors: true });

    test('SchemaValidator frees schemas of every shape', () => {
        const provider = new SchemaValidator({ eval: mode });
        const shapes = Object.keys(SHAPES) as (keyof typeof SHAPES)[];
        expect(growthPerRequest(shapes, schema => provider.getValidator(schema))).toBeLessThan(NOISE);
    });

    test('an instance frees schemas without an $id of their own', () => {
        const ajv = instance();
        expect(growthPerRequest(['equal', 'unique', 'embedded $id'], schema => ajv.compile(schema))).toBeLessThan(NOISE);
    });

    test('an instance keeps a schema with an $id', () => {
        const ajv = instance();
        expect(growthPerRequest(['unique $id'], schema => ajv.compile(schema), 2000)).toBeGreaterThan(20 * NOISE);
    });

    test('unless addUsedSchema is false', () => {
        const ajv = instance({ addUsedSchema: false });
        expect(growthPerRequest(['unique $id'], schema => ajv.compile(schema))).toBeLessThan(NOISE);
    });

    test('or it is removed', () => {
        const ajv = instance();
        expect(growthPerRequest(['unique $id'], schema => ajv.removeSchema().compile(schema))).toBeLessThan(NOISE);
    });
});

function keptBy(run: () => void): number {
    gc();
    const before = process.memoryUsage().heapUsed;
    run();
    gc();
    return process.memoryUsage().heapUsed - before;
}

test('unions do not each keep a copy of the long literals that they refer to', () => {
    const a = { $ref: '#/$defs/a' };
    const literals = [1, 2, 3].map(i => `${i}\u20AC${'x'.repeat(16_000)}`);
    const allOf = Array.from({ length: 3000 }, () => ({ anyOf: [a, a] }));
    const validate = new SchemaValidator().getValidator({ $defs: { a: { enum: [0, ...literals] } }, items: { allOf } });
    const data = Array.from({ length: 30 }, () => 0);
    const kept = keptBy(() => {
        for (let call = 0; call < 10; call++) validate(data);
    });
    expect(kept).toBeLessThan(25_000_000);
    expect(validate([0]).valid).toBe(true);
});

test('without WeakRef, a small schema cannot make room in the table for a large one with the same hash', async () => {
    vi.stubGlobal('WeakRef', undefined);
    vi.resetModules();
    const { twinOf } = await import('../src/provider/measure');
    vi.unstubAllGlobals();
    for (let i = 0; i < 300; i++) twinOf([{}], 0, 0);
    const kept = keptBy(() => {
        for (let hash = 1; hash <= 100; hash++) {
            for (let sighting = 0; sighting < 2; sighting++) twinOf([{ constructor: 0 }], 16, hash);
            twinOf([{ default: Array.from({ length: 90_000 }, () => ({})) }], 180_000 + hash, hash);
        }
    });
    expect(kept).toBeLessThan(25_000_000);
});

test('one call cannot add tables for thousands of unions', () => {
    const a = { $ref: '#/$defs/a' };
    const literals = Array.from({ length: 30 }, (_, i) => `${i}\u20AC${'x'.repeat(90)}`);
    const allOf = Array.from({ length: 10_000 }, () => ({ anyOf: [a, a] }));
    const validate = new SchemaValidator().getValidator({
        $defs: { a: { enum: [0, 1, ...literals] } },
        properties: { list: { items: { allOf } }, last: { type: 'number' } }
    });
    const list = Array.from({ length: 30 }, (_, i) => i % 2);
    let peak = 0;
    const data = {
        padding: 'x'.repeat(1_000_000),
        list,
        get last() {
            gc();
            return (peak = Math.max(peak, process.memoryUsage().heapUsed));
        }
    };
    gc();
    const before = process.memoryUsage().heapUsed;
    expect(validate(data).valid).toBe(true);
    expect(peak - before).toBeLessThan(25_000_000);
});

test('schemas that have grown just past their free units are not kept alive for less than they hold', () => {
    const provider = new SchemaValidator({ eval: false });
    const kept = keptBy(() => {
        for (let n = 0; n < 200; n++) {
            const keys = Array.from({ length: 20 }, (_, i) => `k${n}_${i}${'x'.repeat(10_000)}`);
            const validate = provider.getValidator({ properties: Object.fromEntries(keys.map(key => [key, { type: 'string' }])) });
            for (const key of keys) validate({ [key]: 1 });
        }
    });
    expect(kept).toBeLessThan(25_000_000);
});

test('a run of schemas that are each busy once does not pile up before the caller yields', () => {
    const data = Array.from({ length: traffic.work }, () => 0);
    const ajv = new Ajv2020({ strict: false, validateSchema: false });
    const { printed } = evaluation;
    const kept = keptBy(() => {
        for (let n = 0; n < 5000; n++)
            ajv.compile({ items: { minimum: 0 }, not: { enum: Array.from({ length: 1000 }, (_, i) => n + i) } })(data);
    });
    expect(evaluation.printed - printed).toBeGreaterThan(5000);
    expect(kept).toBeLessThan(15_000_000);
});
