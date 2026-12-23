// Every public method. Each script runs on Ajv, Ajv2019 and Ajv2020 unless it lists dialects.
import { cases, require, script, SDK, type Case } from '../harness';

const str = { type: 'string' };
const obj = (properties: object, rest?: object) => ({ type: 'object', properties, ...rest });
const doc = ($id: string) => ({ $id, ...obj({ a: { $ref: '#/$defs/a' } }), $defs: { a: str } });
const run = (validate: any, data: unknown) => [validate(data), validate.errors, data];
const notes =
    (ajv: any) =>
    (...args: unknown[]) =>
        ajv.logger.log(...args);

const methods = [
    script('constructor', ({ ajv, Class, make }) => [
        () => [Class.name, ajv instanceof Class, new Class().validate(str, 1), new ajv.constructor().validate(str, '')],
        () =>
            new (class extends Class {
                compile(s: object) {
                    return super.compile({ ...s, maxLength: 0 });
                }
            })().compile(str)('a'),
        () => [ajv.errors, ajv.defaultMeta(), new Class().logger === console],
        ...[{}, SDK, { strict: 'log', custom: 1 }].map(
            options => () =>
                Object.entries(make(options).opts).filter(
                    ([name]) => !/^(code|uriResolver|loop.*|schemaId|int32range|next|unevaluated|dynamicRef)$/.test(name)
                )
        ),
        () => [typeof ajv.opts.code, Object.keys(new Class(Object.freeze({ allErrors: true })).formats)]
    ]),
    script('compile', ({ ajv }) => [
        () => [ajv.compile(str) === ajv.compile(str), ajv.compile(str) === ajv.compile({ ...str }), ajv.compile(str).schema === str],
        () => [run(ajv.compile(true), 1), run(ajv.compile(false), 1), run(ajv.compile({}), undefined)],
        ...[undefined, null, 1, 'a', []].map(schema => () => ajv.compile(schema)),
        () => ajv.compile(doc('http://x/a')) === ajv.getSchema('http://x/a'),
        () => ajv.compile(doc('http://x/a')),
        () => run(ajv.compile({ $ref: 'http://x/a' }), { a: 1 }),
        () => ajv.compile({ $id: 'http://x/b', $ref: 'c#/d' }),
        () => ajv.compile({ $defs: { a: { $id: 'http://x/same', const: 1 }, b: { $id: 'http://x/same' } } }),
        () => ajv.compile({ $schema: 'http://json-schema.org/draft-04/schema#' })
    ]),
    script('the validate function', ({ ajv, make, lib }) => {
        const v = ajv.compile(obj({ a: str }));
        const context = (parentData: object) => ({ parentData, parentDataProperty: 'body' });
        return [
            () => [v.errors, v.$async, v.schemaEnv.schema === v.schema],
            () => [run(v, { a: 1 }), run(v, 1), run(v, {}), ajv.errors],
            () => [v(1), JSON.stringify(v.errors), v.errors === v.errors],
            () => [v(1), (v.errors[0].message = 'edited'), (v.errors[0].params.more = 1), ajv.errorsText(v.errors), run(v, 1)],
            () => [v(1), (v.errors = null), v.errors, run(v, 1)],
            (data: any = { a: 1 }) => [v(data), (data.a = 'fixed afterwards'), v.errors],
            () => [[{}, 1].filter(v), v.errors],
            () => [v({ a: 1 }, { instancePath: '/body' }), v.errors],
            (request = { body: '1' }) => [make({ coerceTypes: true }).compile({ type: 'number' })('1', context(request)), request],
            (schema = { type: 'string' }, compiled = ajv.compile(schema)) => [(schema.type = 'number'), run(compiled, 1)],
            () =>
                Promise.resolve()
                    .then(() => ajv.compile({ $ref: 'nope' }))
                    .catch(e => [e instanceof lib.Ajv.MissingRefError, e instanceof Error])
        ];
    }),
    script('validate and errorsText', ({ ajv }) => [
        () => [ajv.errorsText(), ajv.errorsText(null), ajv.errorsText([])],
        () => [ajv.validate(obj({ a: str }), { a: 1 }), ajv.errors, ajv.errorsText(), ajv.errorsText(null)],
        () => ajv.errorsText([...ajv.errors, { instancePath: '/b' }], { separator: '\n', dataVar: 'body' }),
        () => [ajv.validate(str, ''), ajv.errors],
        () => [ajv.addSchema(doc('a'), 'key').validate('key', 1), ajv.validate('a#/$defs/a', 1), ajv.errors],
        () => ajv.validate('nope', 1)
    ]),
    script('addSchema and getSchema', ({ ajv }) => [
        () =>
            ajv
                .addSchema(doc('http://x/a'), 'key')
                .addSchema([doc('urn:x:b'), doc('c.json#')])
                .addSchema(str, 'bare')
                .addSchema(false, 'no'),
        ...[
            'key',
            'key#',
            'key#/$defs/a',
            'http://x/a',
            'http://x/a#',
            'http://x/a#/$defs/a',
            'http://x/a#/nope',
            'urn:x:b',
            'c.json',
            'bare',
            'no',
            'nope'
        ].flatMap(ref => [
            () =>
                ajv.getSchema(ref) && [
                    ajv.getSchema(ref).schema,
                    run(ajv.getSchema(ref), { a: 1 }),
                    ajv.getSchema(ref) === ajv.getSchema(ref)
                ],
            () => run(ajv.compile({ $ref: ref }), { a: 1 })
        ]),
        () => ajv.addSchema({}, 'key'),
        () => ajv.addSchema(doc('http://x/a')),
        () => ajv.addSchema({ type: 'nope' }, 'invalid'),
        () => ajv.addSchema({ $id: 1 }),
        () => ajv.addSchema({ $id: 'http://x/p', ...obj({ q: { $ref: 'q' } }) }),
        () => ajv.getSchema('http://x/p'),
        () => run(ajv.addSchema({ $id: 'http://x/q', ...obj({ p: { $ref: 'p' } }) }).getSchema('http://x/p'), { q: { p: 1 } }),
        () => [ajv.schemas.key.schema, 'http://x/a' in ajv.refs],
        () => run(ajv.getSchema(ajv.defaultMeta()), { type: 1 })
    ]),
    script('removeSchema', ({ make }) => [
        ...['key', 'http://x/a', 'http://x/b', /x\/b/, undefined, doc('http://x/b'), 'nope', 1].map(what => () => {
            const ajv = make({ validateSchema: false }).addSchema(doc('http://x/a'), 'key').addSchema(doc('http://x/b'));
            const before = ajv.compile({ $ref: 'http://x/b' });
            return [
                ajv.removeSchema(what),
                ['key', 'http://x/a', 'http://x/b', ajv.defaultMeta()].map(k => !!ajv.getSchema(k)),
                run(before, { a: 1 })
            ];
        }),
        (ajv = make()) => ajv.compile(str) === ajv.removeSchema(str).compile(str),
        (ajv = make().addSchema(str, 'k')) => [ajv.validate('k', 1), ajv.removeSchema('k').addSchema({}, 'k').validate('k', 1)]
    ]),
    script('addMetaSchema and validateSchema', ({ ajv, make }) => [
        () => [ajv.validateSchema(str), ajv.errors, ajv.validateSchema(true), ajv.validateSchema({ minLength: -1 }), ajv.errors],
        () => ajv.validateSchema({ minLength: -1 }, true),
        () => ajv.validateSchema({ $schema: 1 }),
        () => ajv.addMetaSchema({ $id: 'http://x/meta', type: 'object', required: ['title'] }).compile({ $schema: 'http://x/meta' }),
        () => ajv.compile({ $schema: 'http://x/meta', title: 't' }),
        () =>
            make()
                .addMetaSchema(require('ajv/dist/refs/json-schema-draft-07.json'))
                .validate({ $schema: 'http://json-schema.org/draft-07/schema#', ...str }, 1),
        () => ajv.$dataMetaSchema(obj({ minimum: { type: 'number' } }), ['/properties'])
    ]),
    script('addFormat', ({ make }) => {
        const formats = [
            true,
            '^a',
            /^a/,
            (s: string) => s === 'a',
            { validate: /^a/ },
            { type: 'number', validate: (n: number) => n > 1 }
        ];
        return formats.map(
            format =>
                (ajv = make().addFormat('f', format)) =>
                    ['a', 'b', 1, 2].map(data => run(ajv.compile({ type: typeof data, format: 'f' }), data))
        );
    }),
    script('addKeyword, addVocabulary, getKeyword and removeKeyword', ({ ajv }) => [
        () =>
            ajv
                .addKeyword('a')
                .addKeyword({ keyword: ['b', 'x-c:d'] })
                .addVocabulary(['e', { keyword: 'f' }])
                .validate({ a: 1, b: 1, 'x-c:d': 1, e: 1, f: 1 }, 1),
        ...['a', 'type', '1st', { keyword: [] }, 1, { keyword: 'g', $data: true }, { keyword: 'h', type: 'nope' }].map(
            definition => () => ajv.addKeyword(definition)
        ),
        () => ajv.addKeyword('old', { validate: () => false }).validate({ old: 1 }, 1),
        () => [ajv.getKeyword('f'), ajv.getKeyword('nope'), !!ajv.getKeyword('minimum')],
        () => ajv.removeKeyword('a').removeKeyword('nope').compile({ a: 1 }),
        () =>
            run(
                ajv
                    .removeKeyword('minimum')
                    .addKeyword({ keyword: 'minimum', validate: () => false })
                    .compile({ minimum: 0 }),
                1
            ),
        () => ajv.removeKeyword('id').addKeyword('id').validate({ id: 'a' }, 1)
    ]),
    script('compileAsync and loadSchema', ({ ajv, make }) => {
        const remote: any = { 'http://x/a': { $ref: 'b' }, 'http://x/b': doc('http://x/b'), 'http://x/meta': {} };
        const loading = make({ loadSchema: async (uri: string) => notes(ajv)(uri) && (remote[uri] ?? Promise.reject(new Error('404'))) });
        const schemas = [str, { $ref: 'http://x/a' }, { $ref: 'http://x/b#/nope' }, { $ref: 'http://x/c' }, { $schema: 'http://x/meta' }];
        return [() => ajv.compileAsync(str), ...schemas.map(schema => async () => run(await loading.compileAsync(schema), { a: 1 }))];
    }),
    script('$async', ({ make, Class }) => {
        const v = make({ allErrors: true, useDefaults: true }).compile(obj({ a: str, b: { ...str, default: 'b' } }, { $async: true }));
        return [
            () => v(1).catch((e: unknown) => [v.$async, e instanceof Class.ValidationError]),
            ...[{ a: 'a' }, { a: 1, b: 0 }].map(data => () => v(data))
        ];
    }),
    script('unsupported: asynchronous formats and keywords', ({ ajv }) => [
        () => ajv.addFormat('slow', { async: true, validate: async () => true }).compile({ $async: true, ...str, format: 'slow' }),
        () => ajv.addKeyword({ keyword: 'later', async: true, validate: async () => true }).compile({ $async: true, later: true })
    ])
];

function reporting(): any {
    const validate: any = (_: unknown, data: unknown) =>
        data === 1 || !(validate.errors = [{ keyword: 'mine', message: 'custom', params: { data } }]);
    return validate;
}
const definitions: ((note: ReturnType<typeof notes>) => object)[] = [
    () => ({ validate: (schema: unknown, data: unknown) => schema === data }),
    () => ({ type: 'number', schema: false, errors: false, error: { message: 'must be one' }, validate: (data: number) => data === 1 }),
    note => ({
        validate: (s: unknown, d: unknown, parent: unknown, at: any) =>
            note(s, d, parent, at.instancePath, at.parentData, at.parentDataProperty, at.rootData) && d === 1
    }),
    note => ({ compile: (s: unknown, parent: unknown) => note(s, parent) && ((data: unknown) => data === s) }),
    () => ({ validate: reporting() }),
    () => ({ validate: reporting(), errors: 'full' }),
    () => ({ macro: (maximum: number) => ({ maximum }) }),
    () => ({
        modifying: true,
        valid: true,
        before: 'enum',
        validate: (_: unknown, __: unknown, ___: unknown, at: any) => void (at.parentData[at.parentDataProperty] = 1)
    }),
    () => ({ post: true, validate: () => false }),
    () => ({ implements: ['other'], validate: () => true }),
    () => ({ schemaType: 'string', validate: () => true }),
    () => ({ metaSchema: str, validate: () => true }),
    () => ({ dependencies: ['other'], validate: () => true })
];
const keywordCases = (list: typeof definitions, mine: unknown, extra = {}) =>
    list.flatMap(define =>
        [SDK, { strictTypes: false }, { ...SDK, verbose: true }].map(
            (options): Case => ({
                dialect: 2020,
                options: { ...options, ...extra },
                setup: Object.assign((ajv: any) => ajv.addKeyword({ keyword: 'mine', ...define(notes(ajv)) }), {
                    definition: String(define)
                }),
                schema: obj({ a: { mine, enum: [1, 2], maximum: 2 }, b: { anyOf: [{ mine }, str] } }),
                data: [{ a: 1 }, { a: 3, c: 3 }, { a: 'x', b: 2 }, { b: 'x' }]
            })
        )
    );

export const checks = [
    ...methods,
    cases('custom keywords', [
        ...keywordCases(definitions, 1),
        ...keywordCases([() => ({ ...definitions[0]!(() => 0), $data: true })], { $data: '1/c' }, { $data: true })
    ]),
    script('passContext', ({ make }) =>
        [true, false].map(passContext => () => {
            const keywords = [
                {
                    keyword: 'k',
                    validate(this: any) {
                        return this.ok === true;
                    }
                }
            ];
            return make({ passContext, keywords }).compile({ k: 1 }).call({ ok: true }, 1);
        })
    ),
    script(
        'unsupported: the code generator and some options',
        ({ make }, { _ } = require('ajv')) => [
            () =>
                run(
                    make()
                        .addKeyword({ keyword: 'even', code: (cxt: any) => cxt.fail(_`${cxt.data} % 2`) })
                        .compile({ even: true }),
                    1
                ),
            () =>
                run(
                    make()
                        .addKeyword({ keyword: 'k', validate: () => false, error: { message: 'm', params: () => _`{a: 1}` } })
                        .compile({ k: 1 }),
                    1
                ),
            () => make({ schemaId: 'id', meta: false }),
            () => make({ next: true }),
            () => make({ unevaluated: true }),
            () => typeof make({ code: { source: true } }).compile(str).source.validateCode,
            (ajv = make({ code: { source: true } })) => typeof require('ajv/dist/standalone')(ajv, ajv.compile(str)),
            (called = new Set()) => [make({ code: { process: (code: string) => called.add(1) && code } }).validate(str, 1), called.size]
        ],
        [7]
    )
];
