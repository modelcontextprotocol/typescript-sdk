import { traffic } from '../src/engine/validator';
import { Ajv2020 } from '../src/index';

const named = (n: number, make: (i: number) => unknown) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, make(i)]));

function sources(): string[] {
    const seen: string[] = [];
    vi.stubGlobal('Function', new Proxy(Function, { construct: (target, args) => (seen.push(args.at(-1)), new target(...args)) }));
    return seen;
}

afterEach(() => void vi.unstubAllGlobals());

test("'eager' passes over a huge schema, which leaves room for small ones", () => {
    const seen = sources();
    const ajv = new Ajv2020({ eval: 'eager', strict: false });
    ajv.compile({ properties: named(100, i => ({ properties: named(20, j => ({ maxLength: i + j })) })) });
    expect(seen).toHaveLength(0);
    for (let i = 0; i < 200; i++) ajv.compile({ properties: named(2, j => ({ maxLength: i + j })) });
    expect(seen.length).toBeGreaterThan(20);
    expect(seen.length).toBeLessThan(60);
});

test('large payloads make a schema busy after fewer calls', () => {
    const seen = sources();
    const validate = new Ajv2020().compile({ type: 'array', items: { type: 'integer' } });
    validate([1]);
    expect(seen).toHaveLength(0);
    validate(Array.from({ length: traffic.work }, (_, i) => i));
    expect(seen).toHaveLength(1);
});

test('only short, plain text from a schema reaches the source', () => {
    const seen = sources();
    const texts = ['odd"', 'odd\\', 'odd\n', 'odd\u2028', 'odd`', 'odd'.repeat(20)];
    const properties = Object.fromEntries(texts.map(text => [text, { enum: texts }]));
    for (const required of [[], texts]) {
        const validate = new Ajv2020({ eval: 'always' }).compile({ type: 'object', properties, required, additionalProperties: false });
        expect(validate(Object.fromEntries(texts.map(text => [text, text])))).toBe(true);
        expect(validate(Object.fromEntries(texts.map(text => [text, 'odd'])))).toBe(false);
    }
    expect(seen).toHaveLength(2);
    expect(seen.join('')).not.toMatch('odd');
});

test('a combination with an unevaluated keyword tells integers from fractions', () => {
    const schema = { type: 'number', allOf: [{ type: 'integer' }], unevaluatedProperties: false };
    const validate = new Ajv2020({ eval: 'always', strict: false }).compile(schema);
    expect([validate(2), validate(2.5)]).toEqual([true, false]);
});
