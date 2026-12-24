import { evaluation } from '../src/engine/emit';
import { allowing } from '../src/engine/meter';
import { traffic } from '../src/engine/validator';
import { Ajv2020 } from '../src/index';
import { SchemaValidator } from '../src/provider';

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

test('generated code finds an unmet dependency, whatever its names', () => {
    const ajv = new Ajv2020({ eval: 'always', strict: false });
    for (const name of ['b', '', '0', 'constructor', '__proto__', 'odd"']) {
        const [alone, both] = [{ [name]: 1 }, { a: 1, [name]: 1 }];
        const [needed, needing] = [{ a: [name] }, { [name]: ['a'] }].map(dependentRequired => ajv.compile({ dependentRequired }));
        expect([{}, { a: 1 }, alone, both].map(data => needed!(data))).toEqual([true, false, true, true]);
        expect([{}, { a: 1 }, alone, both].map(data => needing!(data))).toEqual([true, true, false, true]);
    }
});

describe('code goes to the schemas that are busy', () => {
    const tools = (count: number) =>
        Array.from({ length: count }, () => new Ajv2020().compile({ type: 'array', items: { type: 'integer', maximum: ++serial } }));
    let serial = 1e6;

    function getsCode(calls: number, call: (i: number) => unknown): boolean {
        const { printed } = evaluation;
        for (let i = 0; i < calls; i++) call(i);
        return evaluation.printed > printed;
    }

    test.each([
        [100, true],
        [300, false]
    ])('of %d that are used evenly: %s', (count, expected) => {
        const all = tools(count);
        expect(getsCode(count * 2 * traffic.work, i => all[i % count]!([1]))).toBe(expected);
    });

    test('a rare one counts if its payloads are large', () => {
        const all = tools(300);
        const large = Array.from({ length: 1000 }, () => 1);
        expect(getsCode(3000, i => all[i % 300]!(i % 300 ? [1] : large))).toBe(true);
    });

    test('an idle one gives its code up, and keeps it for longer when it comes back', () => {
        const [idle, steady] = tools(2);
        const heat = (validate = idle!) => getsCode(3 * traffic.work, () => validate([1]));
        function pause() {
            for (const next of tools(2)) {
                expect(getsCode(300_000, () => steady!([1]))).toBe(false);
                expect(heat(next)).toBe(true);
            }
        }
        expect([heat(steady), heat(), heat()]).toEqual([true, true, false]);
        pause();
        expect([idle!([1]), idle!(['1']), heat()]).toEqual([true, false, true]);
        pause();
        expect(heat()).toBe(false);
    });

    test('a large one that comes back gets all its code again', () => {
        const properties = named(10, () => ({ properties: named(30, () => ({ maximum: ++serial })) }));
        const validate = new Ajv2020({ strict: false }).compile({ properties });
        const [first, second] = [0, 1].map(() => {
            const [steady, next] = tools(2);
            getsCode(300_000, () => steady!([1]));
            getsCode(3 * traffic.work, () => next!([1]));
            const { printed } = evaluation;
            for (let i = 0; i < 3 * traffic.work && evaluation.printed === printed; i++) validate({});
            return evaluation.printed - printed;
        });
        expect(first).toBeGreaterThan(300);
        expect(second).toBe(first);
    });
});

test.each([true, false])('generated code reports what the shared loops do, with allErrors: %s', allErrors => {
    const text = { type: 'string' };
    const long = 'k'.repeat(100);
    const hidden = (key: string) => Object.defineProperty({ p0: '', p2: 1 }, key, { value: 1 });
    for (const size of [3, 20, 40]) {
        const fitting = named(size, () => '');
        const reversed = Object.fromEntries(Object.entries(named(size, () => 1)).toReversed());
        const values = [{}, fitting, reversed, { ...fitting, x: 1 }, { y: 1, x: 1, p1: undefined }, hidden('p1'), hidden('p0')];
        for (const needed of [0, 2, size - 1, size]) {
            for (const additionalProperties of [true, false, text]) {
                const required = Object.keys(fitting).slice(0, needed).toReversed();
                const inner = { type: 'object', properties: named(size, () => text), required, additionalProperties };
                const properties = { 'a/b': inner, [long]: inner, list: { items: { anyOf: [inner, { type: 'null' }] } } };
                const [shared, own] = ([false, 'always'] as const).map(when => {
                    const validate = new Ajv2020({ eval: when, allErrors, strict: false }).compile({ properties });
                    return values.flatMap(v =>
                        [{ 'a/b': v }, { [long]: v }, { list: [null, v, v] }].map(data => validate(data) || validate.errors)
                    );
                });
                expect(own).toEqual(shared);
            }
        }
    }
});

test('errors that generated code gives up on do not count towards the limit', () => {
    const items = { properties: named(30, () => ({ type: 'string' })), required: Object.keys(named(30, () => 0)) };
    const validate = new Ajv2020({ eval: 'always', allErrors: true, strict: false }).compile({ items });
    validate(Array.from({ length: 3000 }, () => ({})));
    expect(validate.errors).toHaveLength(90_000);
});

test('generated code is charged for what it leaves to the shared loops', () => {
    const allOf = Array.from({ length: 10 }, (_, i) => ({ enum: [0], minimum: -i }));
    const validate = new Ajv2020({ eval: 'always', strict: false }).compile({ items: { allOf } });
    const data = Array.from({ length: 100 }, () => 0);
    expect(allowing({ units: 2000 }, () => validate(data))).toBe(true);
    expect(() => allowing({ units: 900 }, () => validate(data))).toThrow('too many steps');
});

test('SchemaValidator generates no code for a schema that applies many rules to one value', () => {
    const seen = sources();
    const compile = (length: number) =>
        new SchemaValidator({ eval: 'always' }).getValidator({ items: { allOf: Array.from({ length }, (_, i) => ({ minimum: -i })) } });
    expect(compile(40)([0, -1]).valid).toBe(false);
    expect(seen).toHaveLength(0);
    expect(compile(20)([0, -1]).valid).toBe(false);
    expect(seen).toHaveLength(1);
});

test('SchemaValidator counts the dependencies that generated code would read', () => {
    const seen = sources();
    const compile = (length: number) =>
        new SchemaValidator({ eval: 'always' }).getValidator({
            items: { allOf: Array.from({ length }, (_, i) => ({ dependentRequired: { [`k${i}`]: ['a'] } })) }
        });
    expect(compile(7)([{ k0: 0 }]).valid).toBe(false);
    expect(seen).toHaveLength(0);
    expect(compile(3)([{ k0: 0 }]).valid).toBe(false);
    expect(seen).toHaveLength(1);
});
