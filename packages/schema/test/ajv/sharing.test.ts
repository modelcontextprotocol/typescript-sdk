// Equal schemas share one validator, across instances. Nobody may be able to tell, and nearly equal ones must stay apart.
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

import { generate } from './checks/fuzz';
import { compare, failure, observe, ours, SDK, type Case } from './harness';

const slow = { timeout: 120_000 };
const compile = (schema: object, options?: object) => new ours.Ajv2020({ ...SDK, ...options }).compile(structuredClone(schema));
/** Sharing starts from a schema's second sighting, so the third is a borrower. */
const thrice = <T>(make: () => T) => [make(), make(), make()] as const;

function countEvals() {
    const construct = vi.fn(Reflect.construct);
    vi.stubGlobal('Function', new Proxy(Function, { construct, apply: (target, _, args) => construct(target, args) }));
    return () => construct.mock.calls.length;
}

beforeAll(() => {
    for (let i = 0; i < 1000; i++) compile({ const: i });
});
afterEach(() => void vi.unstubAllGlobals());

test('sharing is on, so the other tests here mean something', () => {
    const evals = countEvals();
    Array.from({ length: 20 }, () => compile({ properties: { on: { minimum: 1 } } }, { eval: 'always' }));
    expect(evals()).toBe(2);
});

test('eval: false never evaluates, whatever the owners of equal schemas allow', () => {
    const schema = { properties: { never: { minimum: 1 } } };
    const others = ['hot', 'eager', undefined].flatMap(mode => thrice(() => compile(schema, { eval: mode })));
    const evals = countEvals();
    const heat = (validate: (data: unknown) => unknown) => Array.from({ length: 5000 }, (_, never) => validate({ never }));
    thrice(() => compile(schema, { eval: false })).forEach(heat);
    expect(evals()).toBe(0);
    others.forEach(heat);
    expect(evals()).toBeGreaterThan(0);
});

const [str, num] = [{ type: 'string' }, { type: 'number' }];
const subschemas = [true, false, {}, str, num, { $ref: '#/$defs/a' }, { $ref: '#/$defs/b' }, { $ref: '#/$defs/%61' }];
const constants = [
    null,
    true,
    0,
    1,
    '1',
    'null',
    [],
    {},
    [1],
    [[1]],
    [[], 1],
    { 0: 1 },
    { a: 1 },
    { b: 1 },
    ['a', 1],
    { a: {}, b: 1 },
    { a: { b: 1 } }
];
const operands: Record<string, unknown[]> = {
    type: ['string', ['string'], 'number', 'integer', ['string', 'null'], ['null', 'string']],
    const: constants,
    enum: [...constants.map(value => [value]), [0, 1], [1, 0]],
    'minimum maximum exclusiveMinimum exclusiveMaximum multipleOf': [1, 1.000_000_1, 2, 2 ** 32 + 2],
    'minLength maxLength minItems maxItems minProperties maxProperties': [0, 1, 2],
    pattern: ['a', 'A', '^.$'],
    format: ['date', 'email', 'int32', 'int64'],
    uniqueItems: [true, false],
    required: [[], ['a'], ['b'], ['a', 'b'], ['b', 'a']],
    'not items contains propertyNames additionalProperties unevaluatedProperties unevaluatedItems': subschemas,
    'allOf anyOf oneOf prefixItems': [[str], [num], [str, num], [num, str], [str, str], [true, str]],
    'properties patternProperties dependentSchemas dependencies': [
        { a: str },
        { a: num },
        { b: str },
        { a: true },
        { a: str, b: str },
        { b: str, a: str }
    ],
    'dependentRequired dependencies': [{ a: ['b'] }, { a: ['c'] }, { b: ['c'] }, { a: ['b', 'c'] }]
};
const neighbours = [
    ...Object.entries(operands).flatMap(([keywords, values]) =>
        keywords.split(' ').flatMap(keyword => values.map(value => ({ [keyword]: value })))
    ),
    ...[true, false].flatMap(flag => [
        { ...str, nullable: flag },
        { if: str, [flag ? 'then' : 'else']: false },
        { if: flag, then: num },
        { contains: num, [flag ? 'minContains' : 'maxContains']: 2 }
    ]),
    ...['a', 'b'].flatMap(name => [
        { properties: { a: true, b: true }, required: [name] },
        { required: ['a', 'b'], properties: { [name]: true }, additionalProperties: false },
        { required: ['a', 'b'], properties: { [name]: {} }, unevaluatedProperties: false }
    ]),
    ...['#', '#/properties/a', '#/$defs/loop'].map($ref => ({
        maxProperties: 1,
        properties: { a: { minProperties: 1, properties: { b: { $ref } } } }
    }))
];
const data = [
    ...constants,
    1.5,
    2,
    3,
    NaN,
    2 ** 32,
    '',
    'a',
    'AB',
    '😀',
    '2024-02-29',
    [1, 1, 1],
    ['a'],
    { a: 1, b: 1 },
    { a: { b: { x: 1, y: 1 } } },
    { a: { b: {} } }
];
const $defs = { a: str, b: num, loop: { required: ['z'], items: { $ref: '#/$defs/loop' } } };
const simple = (schema: object, rest?: Partial<Case>): Case => ({
    dialect: 2020,
    options: SDK,
    schema: { ...schema, $defs },
    data,
    ...rest
});

/** Each case meets the shared validators of all the earlier ones, and then its own. */
function expectAjvsResults(list: Case[]) {
    for (const c of list) {
        observe(ours, { ...c, data: [] });
        observe(ours, { ...c, data: [] });
        expect(failure(compare(ours, c))?.detail?.()).toBeUndefined();
    }
}

test('schemas that differ in one thing', slow, () => {
    expectAjvsResults(neighbours.map(schema => simple(schema)));
});

test('one schema with different settings', slow, () => {
    const options = [
        { allErrors: false },
        { messages: false },
        { verbose: true },
        { strictNumbers: true },
        { validateFormats: false },
        { unicodeRegExp: false },
        { unicode: false },
        { multipleOfPrecision: 1 },
        { multipleOfPrecision: 9 },
        { jsPropertySyntax: true },
        { inlineRefs: false },
        { ownProperties: true },
        { coerceTypes: true },
        { removeAdditional: 'all' },
        ...['i', 'm'].map(flags => ({ code: { regExp: Object.assign((pattern: string) => new RegExp(pattern, flags), { code: flags }) } }))
    ];
    const settings: Partial<Case>[] = [
        {},
        { dialect: 7 },
        { dialect: 2019 },
        ...options.map(extra => ({ options: { ...SDK, ...(extra as object) } })),
        ...[/a/, /a/i, 'B', true as const, (text: string) => text === '', (text: string) => text !== ''].map(
            (format): Partial<Case> => ({ setup: ajv => ajv.addFormat('date', format) })
        ),
        ...[true, false].map((valid): Partial<Case> => ({ setup: ajv => ajv.addKeyword({ keyword: 'custom', validate: () => valid }) })),
        { setup: ajv => ajv.removeKeyword('maxLength') },
        { setup: ajv => ajv.removeSchema('other').addSchema(num, 'other') }
    ];
    const schemas = [
        num,
        { pattern: '^(a|ab|.)$', maxLength: 1 },
        { format: 'date', custom: true },
        { multipleOf: 0.99 },
        { properties: { a: { $ref: 'other' } } },
        { prefixItems: [str], dependentRequired: { a: ['c'] } }
    ];
    expectAjvsResults(schemas.flatMap(schema => settings.map(setting => simple(schema, { external: { other: str }, ...setting }))));
});

test('values that JSON cannot tell apart', () => {
    for (const values of [
        [new Date(0), new Date(1), {}],
        [null, NaN, Infinity]
    ]) {
        const validators = values.map(value => thrice(() => compile({ const: [value] }))[2]);
        expect(validators.map(validate => !validate(0) && validate.errors![0]!.params.allowedValue[0])).toEqual(values);
    }
});

const swaps = new Map(Object.entries({ a: 'b', b: 'a', string: 'number', number: 'integer', object: 'array', '^a': 'b$' }));

/** Every value with one member changed, renamed, moved or removed. */
function* edits(v: any): Generator<unknown> {
    if (typeof v === 'number') yield v + 1;
    if (typeof v === 'boolean') yield !v;
    if (typeof v === 'string') yield swaps.get(v) ?? v.replace(/x$/, 'y');
    if (typeof v !== 'object' || v === null) return;
    const entries = Object.entries(v);
    const build = (list: [string, unknown][]) => (Array.isArray(v) ? list.map(([, x]) => x) : Object.fromEntries(list));
    if (entries.length > 1) yield build(entries.toReversed());
    for (const [i, [key, member]] of entries.entries()) {
        yield build(entries.toSpliced(i, 1));
        const renamed = key.replace(/^min|^any|^then|^c$/, start => ({ min: 'max', any: 'one', then: 'else' })[start] ?? 'ab');
        if (renamed !== key) yield build(entries.with(i, [renamed, member]));
        for (const edit of edits(member)) yield build(entries.with(i, [key, edit]));
    }
}

test('random schemas, each followed by every small edit of it', slow, () => {
    const first = Number(process.env.FUZZ_SEED ?? 1);
    for (let seed = first; seed < first + Number(process.env.FUZZ_RUNS ?? 250); seed++) {
        const c: Case = { ...generate(seed), options: { ...SDK, allErrors: seed % 4 > 0 }, warm: 0 };
        if (JSON.stringify(c.schema).includes('$data')) continue;
        expectAjvsResults([c]);
        for (const schema of edits(c.schema)) {
            // A regular expression engine of its own keeps a validator from being shared, and is much quicker than asking Ajv.
            const regExp = Object.assign((pattern: string, flags: string) => new RegExp(pattern, flags), { code: '' });
            const alone = observe(ours, { ...c, schema, options: { ...c.options, code: { regExp } } });
            const shared = observe(ours, { ...c, schema });
            if (JSON.stringify(shared) !== JSON.stringify(alone)) expect(shared, `FUZZ_SEED=${seed}`).toEqual(alone);
        }
    }
});

function vandalise(v: any) {
    if (typeof v !== 'object' || v === null) return;
    for (const key of Object.keys(v)) {
        vandalise(v[key]);
        v[key] = 'edited';
    }
    v[Array.isArray(v) ? v.length : 'extra'] = 'edited';
}

test.for(['always', false])('eval: %s, editing errors or the schema does not reach another owner', slow, mode => {
    for (const schema of neighbours.map(neighbour => ({ anyOf: [{ propertyNames: neighbour, ...neighbour }, false], $defs }))) {
        if (/"#(\/properties.*)?"/.test(JSON.stringify(schema))) continue;
        const [, vandal, victim] = thrice(() => compile(schema, { eval: mode, logger: false }));
        const results = () => structuredClone(data.map(value => [victim(value), victim.errors, victim.schema]));
        const before = results();
        const kept = [victim.errors, structuredClone(victim.errors)];
        for (const value of data) if (!vandal(value)) vandalise(vandal.errors);
        vandalise(vandal.schema);
        expect([victim.errors === kept[0], victim.errors]).toEqual([true, kept[1]]);
        expect(results()).toEqual(before);
    }
});

test('a format can call another borrower of the validator that is running', () => {
    const formats = { inner: (text: string): boolean => text !== 'outer' || validators[1]({ a: 'inner', b: 1 }) };
    const validators = thrice(() => compile({ properties: { a: { format: 'inner' }, b: str } }, { formats }));
    validators[2]({ a: 'outer', b: '' });
    expect(validators.map(validate => validate.errors?.map(error => error.instancePath))).toEqual([undefined, ['/b'], ['/a']]);
});

test('instances keep their own formats and keywords after addFormats', () => {
    const [changed, removed, untouched] = thrice(() => ours.addFormats(new ours.Ajv(SDK)));
    changed.addKeyword({ keyword: 'no', validate: () => false }).addFormat('date', { validate: () => true, compare: () => 1 });
    removed.removeKeyword('formatMinimum');
    const verdicts = (schema: object) => [changed, removed, untouched].map(ajv => ajv.validate(schema, '2019-01-01'));
    expect(verdicts({ format: 'date', formatMinimum: '2020-01-01' })).toEqual([true, true, false]);
    expect(verdicts({ no: true })).toEqual([false, true, true]);
    for (const passContext of [true, false]) {
        const validate = ours
            .addFormats(new ours.Ajv({ ...SDK, $data: true, passContext }))
            .compile({ items: { format: 'date', formatMinimum: { $data: '/0' } } });
        expect(
            [
                ['2019-01-01', '2020-01-01'],
                ['2020-01-01', '2019-01-01']
            ].map(dates => validate.call({}, dates))
        ).toEqual([true, false]);
    }
});
