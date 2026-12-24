// Every option on schemas that it affects, then malformed schemas and data that JSON cannot express.
import { cases, oracle, script, SDK, type Case } from '../harness';

const str = { type: 'string' };
const quick = { strict: false, validateSchema: false };
const tagged = (tag: object, rest?: object) => ({ properties: { tag, n: { type: 'number', default: 1 } }, ...rest });
const union = (oneOf: unknown, rest?: object) => ({
    type: 'object',
    discriminator: { propertyName: 'tag' },
    required: ['tag'],
    oneOf,
    ...rest
});
const grid = (name: string, optionSets: object[], schemas: unknown[], data: unknown[], dialects: Case['dialect'][] = [7, 2020]) =>
    cases(
        name,
        dialects.flatMap(dialect =>
            optionSets.flatMap(options => schemas.map(schema => ({ dialect, options: { ...quick, ...options }, schema, data })))
        )
    );
const bothModes = (...sets: object[]) => sets.flatMap(options => [options, { ...options, allErrors: true }]);

const TYPES = ['string', 'number', 'integer', 'boolean', 'null', 'array', 'object'];
const DATA_KEYWORDS =
    'const enum format pattern required uniqueItems multipleOf minimum maximum exclusiveMinimum exclusiveMaximum minLength maxLength minItems maxItems minProperties maxProperties'.split(
        ' '
    );
const KEYWORDS = [
    ...DATA_KEYWORDS,
    ...'type nullable id $id $ref $defs definitions $anchor $comment $schema title default examples deprecated not allOf anyOf oneOf if then items prefixItems additionalItems unevaluatedItems contains minContains properties patternProperties additionalProperties unevaluatedProperties propertyNames dependencies dependentRequired dependentSchemas'.split(
        ' '
    )
];
const malformed = KEYWORDS.flatMap(keyword => [null, true, -1, 'a', [], ['a'], [str], { a: 'a' }].map(value => ({ [keyword]: value })));

export const checks = [
    grid(
        'strict mode',
        [
            ...['strict', 'strictSchema', 'strictTypes', 'strictTuples', 'strictRequired', 'strictNumbers'].flatMap(name =>
                [true, 'log'].map(value => ({ [name]: value, useDefaults: true }))
            ),
            { strict: undefined },
            { strict: true, allowUnionTypes: true, allowMatchingProperties: true, validateFormats: false },
            { strict: 'log', logger: false }
        ],
        [
            { typo: 1 },
            { ...str, format: 'typo' },
            { if: str },
            { then: str },
            { else: str },
            { default: 1 },
            { minimum: 1 },
            { type: 'number' },
            { discriminator: {} },
            { type: ['string', 'number'] },
            { type: ['string', 'null'] },
            { type: 'integer', anyOf: [{ type: 'number' }] },
            { $defs: { unused: { typo: 1 } } },
            { $anchor: 'a' },
            ...[
                { additionalItems: false },
                { items: [str] },
                { prefixItems: [str] },
                { prefixItems: [str], minItems: 1, items: false },
                { minContains: 1 },
                { contains: str, minContains: 0 },
                { contains: str, minContains: 2, maxContains: 1 }
            ].map(s => ({ type: 'array', ...s })),
            ...[
                { required: ['a'] },
                { properties: { a: str }, patternProperties: { a: str } },
                { anyOf: [{ properties: { a: { default: 1 } } }] }
            ].map(s => ({
                type: 'object',
                ...s
            }))
        ],
        [1, NaN, Infinity, [1], {}]
    ),
    grid(
        'coerceTypes',
        [{ coerceTypes: true }, { coerceTypes: 'array', strictNumbers: true }],
        [...TYPES, ['number', 'string'], ['boolean', 'null'], ['null', 'integer'], ['array', 'boolean'], ['object', 'number']].map(
            type => ({ items: { type } })
        ),
        [
            '',
            ' ',
            '1',
            '1.5',
            '1.0',
            '0x10',
            '1e3',
            'Infinity',
            'a',
            'true',
            'false',
            'null',
            0,
            1,
            1.5,
            true,
            false,
            null,
            [],
            ['1'],
            [1],
            [null],
            [true],
            [1, 2],
            [[1]],
            [{}],
            {}
        ].map(x => [x]),
        [2020]
    ),
    grid(
        'useDefaults',
        bothModes({ useDefaults: true }, { useDefaults: 'empty' }),
        [
            { properties: { b: { default: null }, a: { default: {}, properties: { c: { default: [1] } } } }, required: ['a'] },
            { properties: { a: { ...str, default: 1 } } },
            { properties: { a: { $ref: '#/$defs/a' } }, $defs: { a: { default: 1 } } },
            {
                allOf: [{ properties: { a: { default: 1 } } }],
                if: { required: ['a'] },
                then: { properties: { b: { default: 2 } } },
                maxProperties: 1
            },
            { items: [{ default: 1 }, { default: 2 }] },
            { prefixItems: [{ default: 1 }] }
        ],
        [{}, { a: null }, { a: '' }, { a: undefined }, { a: 0 }, [], [null]]
    ),
    script('defaults are copied', ({ make }) => [
        (v = make({ useDefaults: true }).compile({ type: 'object', properties: { a: { default: [] } } }), one: any = {}, two = {}) => [
            v(one),
            one.a.push(1),
            v(two),
            two
        ]
    ]),
    grid(
        'removeAdditional',
        bothModes(...[true, 'all', 'failing'].map(removeAdditional => ({ removeAdditional }))),
        [
            { type: 'object' },
            { properties: { a: str } },
            { unevaluatedProperties: false },
            ...[true, false, str].map(additionalProperties => ({
                properties: { a: str },
                patternProperties: { b: {} },
                additionalProperties
            }))
        ],
        [
            { a: '', b: 1, c: '', d: 1 },
            { a: 1, d: 1 }
        ]
    ),
    grid(
        'awkward property names',
        bothModes({}),
        ['a/b~c', '%25 é', '0', '__proto__', 'toString', '\'"\\\n\u2028`${x}*/'].flatMap(key => [
            { properties: { [key]: str } },
            { required: [key] },
            { additionalProperties: str, propertyNames: { const: key } }
        ]),
        [{}, { 'a/b~c': 1, '%25 é': 1 }, { 0: 1 }, { ['__proto__']: 1, toString: 1 }, { '\'"\\\n\u2028`${x}*/': 1 }],
        [2020]
    ),
    grid(
        'nullable',
        bothModes({}, { coerceTypes: true }),
        [
            { ...str, nullable: true },
            { ...str, nullable: false },
            { type: ['string'], nullable: true },
            { ...str, nullable: true, enum: ['a'] },
            { nullable: true },
            { type: 'null', nullable: false }
        ],
        [null, 'a', {}]
    ),
    grid(
        'discriminator',
        bothModes({}, { discriminator: true }, { discriminator: true, useDefaults: true, removeAdditional: 'all' }),
        [
            union([tagged({ const: 'a' }), { $ref: '#/$defs/b' }], { $defs: { b: tagged({ enum: ['b', 'c'] }) } }),
            union([tagged({ const: 'a' }, { required: ['tag'] })], { required: [] }),
            union([tagged({ const: 'a' })], { required: [] }),
            union([tagged({ const: 'a' }), tagged({ const: 'a' })]),
            union([tagged({ const: 1 })]),
            union([tagged(str)]),
            union([{}]),
            union(undefined),
            union([tagged({ const: 'a' })], { discriminator: { propertyName: 'tag', mapping: {} } }),
            union([{}], { discriminator: {} })
        ],
        [{ tag: 'a', x: 1 }, { tag: 'c', n: '' }, { tag: 'z' }, { tag: 1 }, {}, null]
    ),
    grid(
        '$data',
        bothModes({ $data: true }),
        [...DATA_KEYWORDS.map(k => ({ [k]: { $data: '1/b' } })), ...['/b', '0#', '2/b', 'b'].map($data => ({ const: { $data } }))].map(
            a => ({
                properties: { a }
            })
        ),
        [2, 'a', [1, 1], { b: 1 }].flatMap(a => [{ a }, ...[0, 3, 'date', true, ['a']].map(b => ({ a, b }))]),
        [2020]
    ),
    grid(
        'the smaller options',
        [
            { messages: false },
            { verbose: true },
            { validateFormats: false },
            { unicodeRegExp: false },
            { unicode: false },
            { multipleOfPrecision: 6 },
            { $comment: true },
            { jsPropertySyntax: true },
            { ignoreKeywordsWithRef: true },
            { inlineRefs: false },
            { inlineRefs: 1 },
            { loopRequired: 1, loopEnum: 1 },
            { meta: false },
            { validateSchema: 'log', $data: true },
            { code: { es5: true, lines: true, esm: true, optimize: false } }
        ].map(options => ({ ...options, allErrors: true })),
        [
            {
                properties: {
                    'a b': { format: 'date', pattern: '^.$', maxLength: 1, minItems: -1, $comment: 'hello' },
                    n: { items: { multipleOf: 0.1, enum: [1, 2] } }
                },
                required: ['x', 'y']
            },
            {
                properties: { n: { $ref: '#/$defs/n', maxItems: 0 } },
                dependentRequired: { n: ['x'] },
                unevaluatedProperties: false,
                $defs: { n: { ...str, const: '' } }
            }
        ],
        [{ 'a b': '😀', n: [0.3] }]
    ),
    // A script, because the allowed differences for unevaluatedProperties would excuse either verdict.
    script(
        'a branch still counts as evaluated after it removes a property that it requires',
        ({ make }) =>
            ['anyOf', 'oneOf']
                .map(keyword => ({ [keyword]: [{ properties: { a: {} }, required: ['b'] }], unevaluatedProperties: str }))
                .flatMap(schema => [schema, { not: schema }])
                .map(schema => () => make({ ...SDK, removeAdditional: 'all' }).validate(schema, { b: null, a: [] })),
        [2019, 2020]
    ),
    script('error details that depend on the surroundings', ({ make }) => {
        const errors = (schema: object, data: unknown, options?: object, ajv = make({ ...quick, ...options })) =>
            ajv.validate(schema, data) || ajv.errors;
        const [x, y] = [{ $ref: '#/$defs/x' }, { $ref: '#/$defs/y' }];
        return [
            () => errors({ propertyNames: { if: x, else: y }, $defs: { x: { const: 1 }, y: { ...x, minimum: 1 } } }, { a: 1 }),
            () => errors({ anyOf: [{ patternProperties: { a: str }, properties: {} }] }, { a: 1, ab: 1 }, { removeAdditional: 'all' })
        ];
    }),
    script('dependencies of the wrong kind', ({ make }) =>
        [
            { dependentRequired: { a: 'b' } },
            { dependentRequired: { a: false } },
            { dependentRequired: { a: [{ toString: 0 }] } },
            { dependentSchemas: { a: ['b'] } }
        ].map(schema => () => {
            let validate;
            try {
                validate = make(quick).compile(schema);
            } catch {
                return 'refused';
            }
            return validate({ a: 1 });
        })
    ),
    script('older and rarer ways to define keywords', ({ make }) => {
        const errors = (ajv: any) => ajv.validate({ k: 5 }, 1) || ajv.errors;
        const validate = () => false;
        const seen: Record<string, unknown> = {};
        const compile = (value: number, _: unknown, it: any) => ((seen[value] = it.compositeRule), validate);
        return [
            () => errors(make({ ...quick, keywords: { k: { validate } } })),
            () => errors(make(quick).addKeyword({ keyword: 'k', validate, error: { message: 'no', params: { a: 1 } } })),
            () =>
                errors(
                    make(quick).addKeyword({
                        keyword: 'k',
                        validate,
                        error: { message: (c: any) => `not ${c.schema}`, params: (c: any) => ({ a: c.schema }) }
                    })
                ),
            () =>
                make({ ...quick, keywords: [{ keyword: 'k', compile }] }).compile({
                    k: 0,
                    properties: { not: { k: 1, oneOf: [{ items: { k: 2 } }] } },
                    allOf: [{ k: 3 }]
                }) && seen
        ];
    }),
    script('an asynchronous schema resolves to the coerced root', ({ make }) => [
        () => make({ ...quick, coerceTypes: true }).compile({ $async: true, type: 'number' })('1'),
        () =>
            make({ ...quick, coerceTypes: true })
                .compile({ $async: true, type: 'number' })('a')
                .catch((error: any) => error.errors)
    ]),
    script('patterns that match a property, under removeAdditional', ({ make }) => [
        () => make({ removeAdditional: 'all' }).compile({ type: 'object', properties: { a: {} }, patternProperties: { a: true } })
    ]),
    script('a default that is not JSON', ({ make }) => {
        const data = {};
        return [
            () =>
                make({ ...quick, useDefaults: true }).validate(
                    { properties: { a: { default: new Date(0) }, b: { default: { c: [new Date(0)], d: undefined } } } },
                    data
                ) && data
        ];
    }),
    script('uriResolver', ({ make }) => {
        const usual = new oracle.Ajv().opts.uriResolver;
        const resolve = (base: string, ref: string) =>
            usual.resolve(base, ref.replace('@types/', 'http://a/').replace('#/old/', '#/$defs/'));
        const loadSchema = async (uri: string) => ({ const: uri });
        const ajv = make({ ...quick, loadSchema, uriResolver: { ...usual, resolve }, schemas: { 'http://a/b': str, '@types/b': false } });
        const schemas = ['@types/b', '#/old/a', '@types/missing', 'http://a/b'].map($ref => ({ $ref, $defs: { a: str } }));
        return [
            ...schemas.map(schema => () => [ajv.validate(schema, 1), ajv.errors]),
            async () => (await ajv.compileAsync({ $ref: '@types/c' }))('http://a/c')
        ];
    }),
    script('options that change nothing in Ajv either', ({ make, dialect }) =>
        [
            { dynamicRef: true },
            { next: dialect > 7, unevaluated: dialect > 7 },
            { next: false, unevaluated: false, dynamicRef: false },
            { int32range: false, parseDate: true, timestamp: 'date' }
        ].map(options => () => {
            const ajv = make({ ...SDK, ...options });
            const schema = {
                $dynamicAnchor: 'a',
                type: 'object',
                properties: { a: { $dynamicRef: '#a' } },
                unevaluatedProperties: false,
                dependentRequired: { a: ['c'] }
            };
            return [ajv.validate(schema, { a: 1, b: 1 }), ajv.errors];
        })
    ),
    script('a target is checked wherever it is used, and a typo cannot hide its own branch', ({ make }) => {
        const ref = { $ref: '#/$defs/a' };
        return [
            { if: ref, then: {}, properties: { a: ref }, $defs: { a: { typo: 1 } } },
            { if: ref, then: {}, properties: { a: ref }, $defs: { a: { typo: 1, items: ref } } },
            { ...ref, oneOf: [ref], $defs: { a: { properties: { a: { default: 1 } } } } },
            { oneOf: [{ items: ref }, ref], $defs: { a: { const: { $data: '1/a' } } } },
            { anyOf: [str, { tpye: 'number' }] },
            { anyOf: [{ ...str, typo: 1 }, true] }
        ].map(schema => () => make({ useDefaults: true, $data: true, strictTypes: false }).compile(schema));
    }),
    script('options that take objects and functions', ({ make, ajv }) => [
        () =>
            make({ formats: { a: /a/, any: true }, keywords: ['k', { keyword: 'no', validate: () => false }] }).validate(
                { ...str, format: 'a', k: 1, no: 1 },
                'a'
            ),
        () => [make({ schemas: [{ $id: 'a', ...str }] }).validate('a', 1), make({ schemas: { b: str } }).validate({ $ref: 'b' }, 1)],
        () => make({ ...quick, $comment: (...args: unknown[]) => ajv.logger.log(...args) }).validate({ ...str, $comment: 'hello' }, ''),
        () => make({ logger: {} }),
        () => make({ meta: { $id: 'm', type: 'object', required: ['title'] } }).compile({}),
        () =>
            make({ defaultMeta: 'm' })
                .addMetaSchema({ $id: 'm', type: 'object', required: ['title'] }, undefined, false)
                .compile({}),
        (a = make({ addUsedSchema: false })) => [a.compile({ $id: 'a' }), a.compile({ $id: 'a' }), a.getSchema('a')],
        () =>
            make({ ...quick, code: { regExp: Object.assign((p: string) => new RegExp(p, 'i'), { code: 'engine' }) } }).validate(
                { pattern: 'a' },
                'A'
            ),
        () => make({ nullable: true, jsonPointers: true, unknownFormats: 'ignore', format: 'full' })
    ]),
    grid('malformed schemas, as the SDK compiles them', [SDK], malformed, [1, 'b', [1, 1], { a: 1 }]),
    script('malformed schemas, against the meta-schema', ({ ajv }) =>
        malformed.map(schema => () => [ajv.validateSchema(schema), ajv.errors])
    ),
    grid(
        'values that are not JSON',
        bothModes({}),
        [
            ...TYPES.map(type => ({ type })),
            { minimum: 0 },
            { const: 0 },
            { required: ['a'] },
            { properties: { a: str } },
            { additionalProperties: false },
            { maxProperties: 0 },
            { items: str },
            { uniqueItems: true },
            { type: undefined, minimum: undefined }
        ],
        [undefined, NaN, -Infinity, -0, new Date(0), { a: undefined }, [undefined], [0, -0], [new Date(0), new Date(1)]],
        [2020]
    ),
    script(
        'ownProperties, class instances and frozen data',
        ({ make }) =>
            [true, false].flatMap(ownProperties =>
                [{ required: ['a'] }, { properties: { a: str } }, { additionalProperties: false }].flatMap(schema =>
                    [
                        Object.create({ a: 1 }),
                        new (class {
                            get a() {
                                return 1;
                            }
                        })(),
                        Object.assign(Object.create(null), { a: 1 }),
                        Object.freeze({ a: 1 })
                    ].map(data => (ajv = make({ ...SDK, ownProperties })) => [ajv.validate(schema, data), ajv.errors])
                )
            ),
        [2020]
    )
];
