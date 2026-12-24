// Checking a schema against its meta-schema: the shortcut for ordinary schemas, and the $data extension.
import { TYPES } from '../engine/kinds';
import type { Loose } from '../engine/types';
import type { Host } from './host';
import type { SchemaObject } from './types';

const isObject = (value: unknown) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isString = (value: unknown) => typeof value === 'string';
const isScalar = (value: unknown) => typeof value !== 'object' || value === null;
const isType = (value: unknown) => TYPES.has(value);

function isSetOf(list: unknown, test: (item: unknown) => boolean): boolean {
    if (!Array.isArray(list)) return false;
    for (const item of list) if (!test(item)) return false;
    return list.length < 2 || new Set(list).size === list.length;
}

function allPlainlyValid(schemas: Loose, draft: Host['draft']): boolean {
    for (const key in schemas) if (!isPlainlyValid(schemas[key], draft)) return false;
    return true;
}

// True only if the draft's meta-schema accepts the schema. False means that the meta-schema has to be compiled and asked.
export function isPlainlyValid(schema: Loose, draft: Host['draft']): boolean {
    if (!isObject(schema)) return typeof schema === 'boolean';
    for (const keyword in schema) if (schema[keyword] !== undefined && !accepts(keyword, schema[keyword], draft)) return false;
    return true;
}

function accepts(keyword: string, value: Loose, draft: Host['draft']): boolean {
    const test = TESTS.get(keyword);
    return test === undefined || test(value, draft);
}

const isSchemaList = (value: Loose, draft: Host['draft']) => Array.isArray(value) && value.length > 0 && allPlainlyValid(value, draft);

type Test = (value: Loose, draft: Host['draft']) => boolean;
const TESTS = new Map<string, Test>();
for (const [keywords, test] of Object.entries<Test>({
    '$schema $ref $comment title description pattern format contentMediaType contentEncoding $dynamicRef $recursiveRef': isString,
    'uniqueItems readOnly writeOnly deprecated': value => typeof value === 'boolean',
    'minimum maximum exclusiveMinimum exclusiveMaximum': value => Number.isFinite(value),
    'minLength maxLength minItems maxItems minProperties maxProperties minContains maxContains': value =>
        Number.isInteger(value) && value >= 0,
    'not if then else additionalItems unevaluatedItems contains additionalProperties unevaluatedProperties propertyNames contentSchema':
        isPlainlyValid,
    '$defs definitions properties patternProperties dependentSchemas': (value, draft) => isObject(value) && allPlainlyValid(value, draft),
    'allOf anyOf oneOf prefixItems': isSchemaList,
    '$anchor $dynamicAnchor $recursiveAnchor $vocabulary dependencies dependentRequired': () => false,
    $id: value => isString(value) && !/#[^]/.test(value),
    type: value => isType(value) || (isSetOf(value, isType) && value.length > 0),
    items: (value, draft) => isPlainlyValid(value, draft) || (draft < 2020 && isSchemaList(value, draft)),
    required: value => isSetOf(value, isString),
    enum: (value, draft) => (draft > 7 ? Array.isArray(value) : isSetOf(value, isScalar) && value.length > 0),
    multipleOf: value => Number.isFinite(value) && value > 0,
    examples: value => Array.isArray(value)
})) {
    for (const keyword of keywords.split(' ')) TESTS.set(keyword, test);
}

const DATA_ID = 'https://raw.githubusercontent.com/ajv-validator/ajv/master/lib/refs/data.json#';
export const TAKES_DATA =
    /^(const|enum|format|pattern|required|uniqueItems|multipleOf|(m|exclusiveM)(in|ax)imum|m(in|ax)(Length|Items|Properties))$/;

// Edits the part of a meta-schema that describes keywords.
export function allowData(described: Record<string, unknown>, custom: Host['keywords']): void {
    for (const name in described) {
        if (TAKES_DATA.test(name) || (custom?.get(name) || undefined)?.$data)
            described[name] = { anyOf: [described[name], { $ref: DATA_ID }] };
    }
}

export function withData(metaSchemas: SchemaObject[]): SchemaObject[] {
    const copies = structuredClone(metaSchemas);
    for (const copy of copies) allowData(copy.properties, null);
    return [
        { $id: DATA_ID, type: 'object', required: ['$data'], properties: { $data: { type: 'string' } }, additionalProperties: false },
        ...copies
    ];
}
