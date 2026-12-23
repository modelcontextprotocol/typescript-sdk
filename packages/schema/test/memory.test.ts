// A stateless server compiles fresh schema objects for every request. That must not make the heap grow.
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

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
            // Enough calls for combinations to be fused.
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
