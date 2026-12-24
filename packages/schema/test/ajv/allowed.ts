// The only differences from Ajv that the tests accept. Rarer ones are pinned in rare.test.ts, and fail the fuzzer on other seeds.
import { isDeepStrictEqual as equal } from 'node:util';
import { observe, oracle, SDK, type Case, type Dialect, type Seen } from './harness';
import { isObject, referee, type Visit } from './spec';

interface Bug {
    id: string;
    // What this package does.
    why: string;
    // The self-check confirms that the verdicts differ on this.
    example: [Dialect, schema: object, data: unknown, setting?: Partial<Case>];
    // Matches Ajv's message when the bug makes it refuse a valid schema.
    refuses?(message: string, c: Case, error: Seen): unknown;
    // Whether applying subschema s to value v reaches the bug.
    when?(visit: Visit, context: { c: Case; visits: Visit[]; ajvIsWrong: boolean }): unknown;
}

const inherited = (key: unknown) => typeof key === 'string' && key in Object.prototype;
const uses = ({ inPlace }: Visit, keywords: RegExp) => inPlace.some(s => Object.keys(s).some(k => keywords.test(k)));
const dependencies = (s: any) => [s.dependencies, s.dependentRequired, s.dependentSchemas].flatMap(map => Object.entries(map ?? {}));
const required = (s: any) => [s.required, ...dependencies(s).map(([, list]) => list)].flat();
const names = (s: any) => [...required(s), ...Object.keys(s.properties ?? {}), ...dependencies(s).map(([k]) => k)];
const ajvAccepts = (c: Case, schema: object, v: unknown): boolean =>
    observe(oracle, { dialect: c.dialect, formats: c.formats, options: SDK, schema, data: [v] }).calls[0]?.valid;
const wrongAlone = (c: Case, schema: object, v: unknown) => ajvAccepts(c, schema, v) !== referee({ ...c, schema }, v, () => true).valid;

// On input that reaches one of these, the errors may differ, and the verdict must be the spec's.
export const bugs: Bug[] = [
    {
        id: 'prototype-names',
        why: 'toString, constructor and __proto__ are ordinary property names',
        example: [2020, { required: ['toString'] }, {}],
        when: ({ s, v }) =>
            isObject(v) &&
            (names(s).some(k => inherited(k) && (k === '__proto__' || !Object.hasOwn(v, k))) ||
                ('unevaluatedProperties' in s && Object.keys(v).some(inherited)))
    },
    {
        id: 'equality',
        why: 'const, enum and uniqueItems compare all values as JSON',
        example: [2020, { items: { type: 'string' }, uniqueItems: true }, ['__proto__', '__proto__']],
        when: ({ s, v }, { c }) =>
            ['const', 'enum', 'uniqueItems'].some(
                k => k in s && !s[k]?.$data && typeof v === 'object' && wrongAlone(c, { [k]: s[k] }, v)
            ) ||
            (s.uniqueItems &&
                s.items?.type &&
                Array.isArray(v) &&
                (s.prefixItems || v.includes('__proto__')) &&
                !ajvAccepts(c, { uniqueItems: true }, v))
    },
    {
        id: 'empty-name',
        why: 'the empty string is an ordinary property name',
        example: [2020, { required: [''] }, {}],
        when: ({ s, v }, { c, visits }) =>
            isObject(v) &&
            required(s).includes('') &&
            !Object.hasOwn(v, '') &&
            (!c.options.allErrors || visits.some(at => uses(at, /^(not|if)$/)))
    },
    {
        id: 'short-array',
        why: 'contains and uniqueItems apply to arrays of every length',
        example: [2020, { items: { contains: { const: 1 } } }, [[1], []]],
        when: ({ s, v }, { visits }) =>
            Array.isArray(v) &&
            (('contains' in s && !v.length && visits.some(at => at.s === s && at.v?.length)) ||
                (('contains' in s || s.uniqueItems) && v.length < (s.prefixItems ?? s.items)?.length))
    },
    {
        id: 'unevaluated-items',
        why: 'unevaluatedItems counts the items that the spec says were evaluated',
        example: [2020, { anyOf: [{ items: {} }], unevaluatedItems: false }, [1, 2]],
        when: at =>
            'unevaluatedItems' in at.s &&
            Array.isArray(at.v) &&
            at.v.length &&
            uses(at, /^(contains|anyOf|oneOf|if|dependentSchemas|dependencies)$/)
    },
    {
        id: 'unevaluated-properties',
        why: 'unevaluatedProperties counts the properties that the spec says were evaluated',
        example: [2020, { if: { properties: { a: {} } }, unevaluatedProperties: false }, { a: 1 }],
        when: (at, { c, ajvIsWrong }) =>
            'unevaluatedProperties' in at.s &&
            isObject(at.v) &&
            Object.keys(at.v).length &&
            (uses(at, /^(if|dependentSchemas|dependencies)$/) ||
                (c.options.discriminator && uses(at, /^discriminator$/)) ||
                (uses(at, /^(anyOf|oneOf)$/) && (ajvIsWrong || uses(at, /^patternProperties$/))))
    },
    {
        id: 'dynamic-ref',
        why: '$dynamicRef and $recursiveRef resolve through the dynamic scope',
        example: [2020, { properties: { a: { $dynamicRef: '#/$defs/no' } }, $defs: { no: false } }, { a: 1 }],
        refuses: message => /^"\$(dynamic|recursive)Ref" only supports hash fragment reference$/.test(message),
        when: ({ s }, { c, ajvIsWrong }) =>
            (s.$recursiveRef && (ajvIsWrong || c.options.coerceTypes)) ||
            (s.$dynamicRef && (ajvIsWrong || s.$dynamicRef !== `#${c.schema.$dynamicAnchor}`))
    },
    {
        id: 'vocabulary',
        why: "a custom meta-schema's $vocabulary counts",
        example: [
            2020,
            { $schema: 'http://a/', minimum: 2 },
            1,
            { external: { 'http://a/': { $vocabulary: { 'https://json-schema.org/draft/2020-12/vocab/core': true } } } }
        ],
        when: ({ s }, { c }) => c.external?.[s.$schema]?.$vocabulary
    },
    {
        id: 'multiple-of',
        why: 'multipleOf divides in decimal',
        example: [2020, { multipleOf: 0.1 }, 0.3],
        when: ({ s, v }, { c }) =>
            s.multipleOf > 0 && Number.isFinite(v) && !c.options.multipleOfPrecision && wrongAlone(c, { multipleOf: s.multipleOf }, v)
    },
    {
        id: 'empty-enum',
        why: 'an empty enum is legal',
        example: [2020, { enum: [] }, 1],
        refuses: message => message === 'enum must have non-empty array'
    },
    {
        id: 'strict-anchor',
        why: 'strict mode does not know $anchor',
        example: [2020, { $anchor: 'a' }, 1, { options: { strict: true } }],
        refuses: (message, c) => c.dialect > 7 && message === 'strict mode: unknown keyword: "$anchor"'
    },
    {
        id: 'own-id',
        why: 'with addUsedSchema: false, a schema cannot refer to its own root',
        example: [2020, { $id: 'http://a/', items: { $ref: 'http://a/' } }, 1, { options: { addUsedSchema: false, strict: false } }],
        refuses: (_, c, { missingRef }) => c.options.addUsedSchema === false && missingRef === (c.schema.$id ?? '')
    },
    {
        id: 'id-outside-schema',
        why: '$id inside an unknown keyword is not an identifier',
        example: [2020, { x: { $id: 'http://a/', const: 1 }, $defs: { a: { $id: 'http://a/' } } }, 1],
        refuses: message => /^reference "(http:\/\/a\/|.*unknownKeyword.*)" resolves to more than one schema$/.test(message)
    }
];

// Differences that are not tied to one keyword. The functions below apply them.
export const other = {
    'no-answer': 'there is no verdict to compare with, so the verdict is judged as it is for a listed bug',
    unrefereed:
        'a listed bug is reached, and the data differs or an option such as $data leaves the verdict without a referee; at most 1% of a test',
    'generator-in-warnings': 'Ajv repeats a warning each time it generates code for a keyword, and names its variables (data1.a) in one',
    'fault-order': 'when a schema has several faults or warnings, they may come in another order, so another one may be thrown',
    'dead-subschema': 'a broken reference or keyword throws even in a subschema that has no effect, and strict mode may warn about one',
    'warning-location': 'in a schema with several $ids, a warning may spell its location in another way',
    'strict-required': 'strictRequired counts the properties that neighbouring subschemas define; Ajv sometimes loses track of them',
    'option-advice': 'messages about old options leave out the advice',
    unsupported: "scripts named 'unsupported: ...' use features that this package does not have; every step must throw and say so"
};

const formats = new Map<string, (v: unknown) => boolean>();
export function hasFormat(format: string, v: unknown) {
    if (!formats.has(format)) formats.set(format, oracle.addFormats(new oracle.Ajv({ ...SDK, logger: false })).compile({ format }));
    return formats.get(format)!(v);
}

const unanswered = (ajv: Seen) => /^(Type|Range|Reference)Error$/.test(ajv.threw?.name) || /^Missing initializer/.test(ajv.threw?.message);

// The spec's verdict for c.data[i], where the options leave the spec in charge, and the listed bugs that the input reaches.
export function assess(c: Case, i: number, ajv: Seen) {
    const o = c.options;
    const mutating = o.coerceTypes || o.useDefaults || o.removeAdditional;
    const extended =
        Number.isNaN(c.data[i]) ||
        c.setup ||
        o.multipleOfPrecision ||
        o.unicode === false ||
        o.unicodeRegExp === false ||
        ((o.$data || o.discriminator) && /"(\$data|discriminator)":/.test(JSON.stringify(c.schema)));
    const schema = o.$data ? JSON.parse(JSON.stringify(c.schema, (key, value) => (key && value?.$data ? undefined : value))) : c.schema;
    const run = (data: unknown) => referee({ ...c, schema }, data, hasFormat);
    const { valid, visits } = run(c.data[i]);
    if (mutating && !ajv.threw) visits.push(...run(ajv.data).visits);
    const spec = extended || mutating ? undefined : (valid ?? c.expected?.[i]);
    const context = { c, visits, ajvIsWrong: ajv.valid === !(spec ?? (mutating ? valid : ajv.valid)) };
    const reaches = (bug: Bug) =>
        !c.setup && (bug.refuses?.(ajv.threw?.message, c, ajv.threw ?? {}) || visits.some(at => bug.when?.(at, context)));
    const verdictOn = (data: unknown) => (extended ? undefined : run(data).valid);
    return { spec, verdictOn, bug: () => (unanswered(ajv) ? 'no-answer' : bugs.find(reaches)?.id) };
}

// Agreeing with Ajv is a failure where a listed bug makes Ajv wrong.
export function sharedBug(c: Case, i: number, ajv: Seen, got: Seen) {
    if (got.threw || got.valid !== ajv.valid) return undefined;
    const { spec, bug } = assess(c, i, ajv);
    return spec === !got.valid ? bug() : undefined;
}

// Coercing the root or a property name leaves no trace in the data.
const hidesCoercion = ({ options, schema }: Case, data: any) =>
    options.coerceTypes && (Object(data) !== data || data.length === 1 || JSON.stringify(schema).includes('"propertyNames":'));

export function excuseCall(c: Case, i: number, ajv: Seen, got: Seen) {
    const { spec, verdictOn, bug } = assess(c, i, ajv);
    const id = bug();
    if (got.threw) return id === 'no-answer' && spec === undefined ? 'unrefereed' : undefined;
    const coherent = got.valid ? got.valid === true && got.errors === null : got.valid === false && got.errors?.length > 0;
    if (!id || !coherent) return undefined;
    const unchanged = equal(got.data, c.data[i]);
    if (spec !== undefined) return got.valid === spec && unchanged ? id : undefined;
    // An option may have changed the data. A verdict other than Ajv's must then be the spec's for the data as it was left.
    const verdict = verdictOn(got.data);
    const after = verdict !== got.valid && hidesCoercion(c, c.data[i]) ? undefined : verdict;
    if (after === !got.valid && (got.valid !== ajv.valid || (unchanged && !c.options.coerceTypes))) return undefined;
    const sameData = ajv.threw ? unchanged : equal(got.data, ajv.data);
    return sameData && (got.valid === ajv.valid || after !== undefined) ? id : 'unrefereed';
}

const MAY_BE_DEAD = /"(if|anyOf|contains|unevaluated\w+|additionalProperties)":/;
const FAULT = /^(strict mode: |unknown format |can't resolve |Cannot access |discriminator: |\w+ value must be |"nullable" )/;
const tidy = (message = '') => message.replace(/(default is ignored for: )[a-z]+\d*/, '$1data').replace(/(: option \w+\.).*/, '$1');
const messages = (seen: Seen) =>
    [...new Set<string>(seen.logs?.map((log: string[]) => tidy(log.join(' '))))].filter(
        message => !message.includes('$ref: keywords ignored')
    );
const wording = (ajv: Seen) => (/: option \w+\./.test(String(ajv.logs)) ? 'option-advice' : 'generator-in-warnings');

export function excuseCompile(c: Case, ajv: Seen, got: Seen) {
    const listed = (message = '') => bugs.find(bug => bug.refuses?.(message, c, ajv.threw ?? {}))?.id;
    const refusal = unanswered(ajv) ? 'no-answer' : listed(ajv.threw?.message);
    // Past the point where Ajv gave up, strict mode or a malformed schema can still be a reason to throw.
    if (refusal) return got.threw && c.expected && c.options.strict === false ? undefined : refusal;
    const text = JSON.stringify(c.schema) ?? '';
    const thrown = (seen: Seen) => ({ ...seen.threw, message: tidy(seen.threw?.message) });
    if (!equal(thrown(ajv), thrown(got))) {
        if (!c.generated) return undefined;
        if (!ajv.threw)
            return /^(can't resolve|Cannot access|\w+ value must be)/.test(got.threw.message) && MAY_BE_DEAD.test(text)
                ? 'dead-subschema'
                : undefined;
        return [ajv, got].every(seen => FAULT.test(seen.threw?.message)) && thrown(ajv).message !== thrown(got).message
            ? 'fault-order'
            : undefined;
    }

    const [want = [], have = []] = [ajv, got].map(seen => messages(seen).filter(message => !listed(message.replace('warn ', ''))));
    if (equal(want, have)) return ajv.logs.map((log: string[]) => listed(log[1])).find(Boolean) ?? wording(ajv);
    if (ajv.threw || equal(new Set(want), new Set(have))) return 'fault-order';
    const anywhere = (list: string[]) => new Set(list.map(message => message.replace(/ at ".*/, '')));
    if (text.split('"$id":').length > 2 && equal(anywhere(want), anywhere(have))) return 'warning-location';

    const extra = have.filter(message => !want.includes(message));
    const missing = want.filter(message => !have.includes(message));
    const dead = (message: string) =>
        /\/(unevaluated|__proto__)|keyword: "(constructor|toString|__proto__)"/.test(message) ||
        (c.generated && message.includes('unknown format') && MAY_BE_DEAD.test(text));
    if (missing.length === 0 && extra.every(dead)) return 'dead-subschema';
    const required = (message: string) => message.endsWith('(strictRequired)');
    const neighbours = c.generated && /"(...Of|if|dependen\w+|\$ref)":/.test(text);
    return neighbours &&
        missing.every(required) &&
        extra.every(message => dead(message) || (required(message) && message.includes('/dependentSchemas/')))
        ? 'strict-required'
        : undefined;
}

export function excuseStep(name: string, field: string, ajv: Seen, got: Seen) {
    if (name.startsWith('unsupported: ')) return /is not supported by/.test(got.threw?.message) ? 'unsupported' : undefined;
    if (field === 'logs' && equal(messages(ajv), messages(got)) && got.logs.every(([level]: string[]) => level !== 'log'))
        return wording(ajv);
    return unanswered(ajv) && got.threw ? 'no-answer' : undefined;
}
