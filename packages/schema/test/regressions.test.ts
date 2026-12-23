import { describe, expect, it } from 'vitest';
import { formats } from '../src/formats';
import { compile, type Options, type Schema, SchemaError } from '../src/index';
import { SchemaValidator } from '../src/mcp';
import { ENGINES, promptly } from './support/helpers';

const DRAFT_07 = 'http://json-schema.org/draft-07/schema#';
const times = <T>(n: number, item: (i: number) => T) => Array.from({ length: n }, (_, i) => item(i));
const nest = (n: number, leaf: unknown, wrap: (inner: unknown) => unknown) => times(n, () => 0).reduce(wrap, leaf);

/** A small schema that reaches the leaf in 2^n different dynamic scopes. */
function multiplied(n: number, leaf: object) {
    const $defs: Record<string, object> = { [`n${n}`]: leaf };
    for (let i = 0; i < n; i++) {
        const next = `#/$defs/n${i + 1}`;
        $defs[`n${i}`] = { properties: { a: { $ref: `r${i}` }, b: { $ref: next } } };
        $defs[`r${i}`] = { $id: `r${i}`, $dynamicAnchor: `a${i}`, $ref: `root${next}` };
    }
    const properties = { z: { $dynamicRef: '#z' } };
    return { $id: 'root', $dynamicAnchor: 'z', $ref: '#/$defs/n0', properties, $defs };
}

describe.each(ENGINES)('%s', engine => {
    const make = (schema: Schema, options?: Options) => promptly(() => compile(schema, { engine, ...options }));
    const verdicts = (schema: Schema, values: unknown[]) => {
        const { validate } = make(schema);
        return promptly(() => values.map(value => validate(value).valid));
    };

    describe('a keyword for a type that its branch excludes', () => {
        it('evaluates no properties', () => {
            const anyOf = [
                { type: 'object', properties: { a: true } },
                { type: 'null', additionalProperties: false }
            ];
            const schema = { allOf: [{ anyOf }], unevaluatedProperties: false };
            expect(verdicts(schema, [{ a: 1 }, null, { b: 1 }])).toEqual([true, true, false]);
        });

        it('evaluates no items', () => {
            const anyOf = [{ type: 'array' }, { type: 'string', items: { type: 'string' } }];
            const schema = { allOf: [{ anyOf }], unevaluatedItems: false };
            expect(verdicts(schema, [[], 'a', [1]])).toEqual([true, true, false]);
        });
    });

    describe('$id', () => {
        it('resolves in each resource that a pointer finds under an unknown keyword', () => {
            const list = ($id: string) => ({ $id, type: 'array', items: { $ref: $id } });
            const schema = {
                properties: { a: { $ref: '#/components/A' }, b: { $ref: '#/components/B' } },
                components: { A: list('A'), B: list('B') }
            };
            expect(verdicts(schema, [{ a: [[]], b: [[]] }, { b: [1] }])).toEqual([true, false]);
        });

        it('is an anchor in draft-07 when it adds a fragment to the base URI', () => {
            const schema = {
                $schema: DRAFT_07,
                $id: 'https://example.com/root',
                properties: { a: { $ref: '#list' } },
                definitions: {
                    list: { $id: 'https://example.com/root#list', items: { $ref: '#/definitions/item' } },
                    item: { type: 'string' }
                }
            };
            expect(verdicts(schema, [{ a: ['x'] }, { a: [1] }])).toEqual([true, false]);
        });
    });

    describe('limits', () => {
        const resources = (n: number, $id: string) => ({
            $id,
            $ref: '0',
            $defs: { all: { anyOf: times(n, i => ({ $id: String(i) })) } }
        });
        const tower = times(16, i => (i === 0 ? { type: 'object' } : { allOf: times(2, () => ({ $ref: `#/$defs/${i - 1}` })) }));
        const refused: Record<string, Schema> = {
            'a deeply nested pattern': { pattern: '(|a'.repeat(500) + ')*'.repeat(500) },
            'nesting disguised by literals': { pattern: '(\\)[)]'.repeat(500) + ')'.repeat(500) },
            'a long pattern': { pattern: '.'.repeat(10_000) },
            'too many Unicode properties': { pattern: '\\p{L}'.repeat(500) },
            'too many long patterns': { allOf: times(200, i => ({ pattern: i + '.'.repeat(4000) })) },
            'a long base URI': resources(2000, `https://example.com/${'a'.repeat(17_000)}/`),
            'too many resources': resources(20_000, 'https://example.com/'),
            'multiplied unknown keywords': multiplied(13, Object.fromEntries(times(5000, i => [`k${i}`, 0]))),
            'a multiplied type list': multiplied(13, { type: times(5000, () => 'null') }),
            'fan-out below a property': {
                $defs: Object.fromEntries(tower.entries()),
                properties: { a: { allOf: times(300, () => ({ $ref: '#/$defs/15' })) } }
            }
        };

        it.each(Object.keys(refused))('refuses %s', name => {
            expect(() => make(refused[name]!)).toThrow(SchemaError);
        });

        it('does not count literal parentheses as nesting', () => {
            const pattern = `^${'\\([(\\]]'.repeat(100)}$`;
            expect(verdicts({ pattern }, ['('.repeat(200), '('])).toEqual([true, false]);
        });

        it('does not copy a long string for each use', () => {
            const text = 'x'.repeat(30_000);
            const values = [text, 'x'].map(leaf => nest(10, leaf, b => ({ b })));
            expect(verdicts(multiplied(10, { const: text }), values)).toEqual([true, false]);
        });
    });

    it('matches long names and tags', () => {
        const [name, a, b] = ['n', 'a', 'b'].map(char => char.repeat(1000)) as [string, string, string];
        const branch = (tag: string, additionalProperties: Schema) => ({
            type: 'object',
            properties: { [name]: { const: tag } },
            required: [name],
            additionalProperties
        });
        const schema = { oneOf: [branch(a, false), branch(b, { type: 'number' })] };
        const values = [{ [name]: a }, { [name]: b, c: 1 }, { [name]: a, c: 1 }, { [name]: name }, {}];
        expect(verdicts(schema, values)).toEqual([true, true, false, false, false]);
    });

    it('fails data when a regex runs out of stack as it compiles', () => {
        const fail = (reason: string) => () => {
            throw new SyntaxError(`Invalid regular expression: /a/: ${reason}`);
        };
        const run = (reason: string) => make({ format: 'a' }, { formats: { a: fail(reason) } }).validate('');
        expect(run('Stack overflow')).toMatchObject({ errors: [{ keyword: 'depth' }] });
        expect(() => run('Invalid escape')).toThrow(SyntaxError);
    });

    describe('uniqueItems in a long array', () => {
        const filler = times(16, v => ({ v }));

        it('compares items that only differ deep down', () => {
            const { check } = make({ uniqueItems: true });
            for (let depth = 0; depth < 20; depth++) {
                const item = (leaf: unknown) => nest(depth, leaf, a => (depth % 2 ? [a] : { a }));
                const leaves = [1, '1', '?', [], {}, { a: 1, b: 2 }];
                const items = [...filler, ...leaves.map(item)];
                expect(check(items)).toBe(true);
                for (const leaf of [...leaves, { b: 2, a: 1 }]) expect(check([...items, item(structuredClone(leaf))])).toBe(false);
            }
        });

        it('does not reread a subtree at every level', () => {
            let reads = 0;
            const leaf = Object.defineProperty({}, 'v', { enumerable: true, get: () => -++reads });
            const tree = nest(200, leaf, child => ({ children: [child, ...filler] }));
            const schema = { properties: { children: { uniqueItems: true, items: { $ref: '#' } } } };
            expect(make(schema).check(tree)).toBe(true);
            expect(reads).toBeLessThan(10);
        });
    });

    it('does not recheck a subtree for every enclosing union when explaining', () => {
        let reads = 0;
        const leaf = Object.defineProperty({}, 'f', { enumerable: true, get: () => ++reads });
        const branch = (name: string, value: Schema) => ({
            required: [name],
            properties: { [name]: value }
        });
        const schema = { anyOf: [branch('or', { $ref: '#' }), branch('f', { type: 'string' })] };
        const tree = nest(300, leaf, or => ({ or }));
        expect(make(schema, { maxErrors: Infinity }).validate(tree).valid).toBe(false);
        expect(reads).toBeLessThan(150);
    });
});

it('interprets a schema whose generated code would be huge', () => {
    const schema = multiplied(11, { enum: times(16, i => i + 'x'.repeat(190)) });
    expect(compile(schema).engine).toBe('interpreter');
    expect(() => compile(schema, { engine: 'codegen' })).toThrow(SchemaError);
});

describe('the regex format', () => {
    it('is quick on many Unicode properties', () => {
        expect(promptly(() => formats.regex!('\\p{L}'.repeat(200_000)))).toBe(true);
    });

    it.each([
        ['\\p{L}+\\P{sc=Grek}', true],
        ['[\\p{L}\\p{N}-]', true],
        ['\\\\\\p{L}', true],
        ['\\\\p{2}', true],
        ['\\\\p{L}', false],
        ['\\p{Unknown}', false],
        ['\\p{L', false],
        ['[a-\\p{L}]', false]
    ])('judges %s', (source, valid) => {
        expect(formats.regex!(source)).toBe(valid);
    });
});

it.each(['https://json-schema.org/draft/2020-12/schema', DRAFT_07])('the MCP provider resolves a reference to %s', $ref => {
    for (const provider of [new SchemaValidator(), new SchemaValidator({ schemas: {} })]) {
        const validate = provider.getValidator({ properties: { schema: { $ref } } });
        expect(validate({ schema: { type: 'string' } }).valid).toBe(true);
        expect(validate({ schema: { type: 1 } }).valid).toBe(false);
    }
});

it('registers duplicate $id subtrees once', () => {
    let chain: object = { examples: times(10000, () => 0) };
    for (let i = 0; i < 600; i++) chain = { $id: 'i' + i, not: chain };
    const text = JSON.stringify({ $defs: { a: chain, b: chain, x: { $id: 'x' } }, $ref: 'x' });
    expect(promptly(() => compile(JSON.parse(text))).check(1)).toBe(true);
});

it("finds a caller's document beside their own copy of a meta-schema", () => {
    const schemas = {
        'meta.json': { $id: DRAFT_07, title: 'A copy' },
        'b.json': { $id: 'https://example.com/b', type: 'string' }
    };
    const validate = new SchemaValidator({ schemas }).getValidator({
        $ref: 'https://example.com/b'
    });
    expect([validate('').valid, validate(1).valid]).toEqual([true, false]);
});
