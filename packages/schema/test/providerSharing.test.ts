// Instances of SchemaValidator share validators for equal schemas. Nobody may be able to tell, and nearly equal ones must stay apart.
import type { SchemaValidatorOptions } from '../src/provider';
import { SchemaValidator } from '../src/provider';

const compile = (schema: object, options?: SchemaValidatorOptions) => new SchemaValidator(options).getValidator(structuredClone(schema));
// Sharing starts from a schema's second sighting.
const thrice = <T>(make: () => T) => [make(), make(), make()] as const;

beforeAll(() => {
    for (let i = 0; i < 1000; i++) compile({});
});

test('equal schemas get one validator, unless the options differ', () => {
    const schema = { properties: { a: { type: 'string', pattern: '^a' } }, $id: 'urn:example:equal' };
    const [, second, third] = thrice(() => compile(schema));
    expect(third).toBe(second);
    expect(thrice(() => compile(schema, { eval: false }))).not.toContain(second);
    expect(thrice(() => compile(schema, { allowance: 2 }))).not.toContain(second);
});

test('schemas of the same size and shape stay apart', () => {
    const pairs = [
        [{ const: 1 }, { const: 2 }],
        [{ const: null }, { const: false }],
        [{ const: 'a' }, { const: 'b' }],
        [{ const: [] }, { const: {} }],
        [{ const: [[], 1] }, { const: [[1]] }],
        [{ const: new Date(0) }, { const: new Date(1) }],
        [{ minimum: 1 }, { maximum: 1 }],
        [{ properties: { a: false, b: false } }, { properties: { b: false, a: false } }]
    ];
    for (const pair of pairs) {
        const validators = pair.map(schema => thrice(() => compile(schema))[2]);
        const [one, other] = validators.map(validate => [0, { a: 1, b: 1 }, new Date(0)].map(data => validate(data)));
        expect(one).not.toEqual(other);
    }
});

test('editing a schema reaches neither its validator nor those of others', () => {
    const [, schema] = thrice(() => ({ enum: ['kept', 'too'] }));
    const validators = [compile(schema), new SchemaValidator().getValidator(schema), compile(schema)];
    schema.enum[0] = 'edit';
    expect(validators.map(validate => validate('kept').valid)).toEqual([true, true, true]);
    expect(new SchemaValidator().getValidator(schema)('kept').valid).toBe(false);
});

test('each instance resolves references among its own schemas', () => {
    const fallback = { $id: 'urn:example:target', type: 'null' };
    const verdicts = (type?: string) => {
        const provider = new SchemaValidator();
        if (type) provider.getValidator({ $id: 'urn:example:target', type });
        const validate = provider.getValidator({ $ref: 'urn:example:target', components: { fallback } });
        return [validate, ['', 0, null].map(data => validate(data).valid)] as const;
    };
    const results = [undefined, 'string', 'number'].map(type => thrice(() => verdicts(type))[2]);
    expect(results.map(([, found]) => found.indexOf(true))).toEqual([2, 0, 1]);
});
