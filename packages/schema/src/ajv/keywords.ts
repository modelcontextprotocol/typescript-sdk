// The keywords that each class knows, and what addKeyword hands to the engine.
import type { Host, Keyword } from '../engine/types';
import { unsupported } from './errors';
import type { AddedKeywordDefinition, JSONType, Options } from './types';

const ANNOTATIONS = new Set(
    '$schema $id $defs definitions $vocabulary $async title description default deprecated readOnly writeOnly examples contentMediaType contentEncoding contentSchema'.split(
        ' '
    )
);
const SINCE_2019 = /^(\$dynamic|\$recursive|dependent|unevaluated|m..Contains)/;

// Each built-in keyword with its place in Ajv's order of evaluation, the types it applies to and the drafts that have it.
export const BUILT_IN = new Map<string, { rank: number; types: string[]; from: number; to: number }>();
for (const [types, names] of [
    [
        [],
        '$dynamicAnchor $dynamicRef $recursiveAnchor $recursiveRef $comment id $ref type nullable const enum not anyOf oneOf allOf if then else'
    ],
    [['number'], 'maximum minimum exclusiveMaximum exclusiveMinimum multipleOf'],
    [['string'], 'maxLength minLength pattern'],
    [['number', 'string'], 'format'],
    [['array'], 'maxItems minItems additionalItems prefixItems items contains uniqueItems maxContains minContains unevaluatedItems'],
    [
        ['object'],
        'maxProperties minProperties required propertyNames additionalProperties dependencies properties patternProperties dependentRequired dependentSchemas unevaluatedProperties discriminator'
    ]
] as [string[], string][]) {
    for (const name of names.split(' ')) {
        const from = name === 'prefixItems' ? 2020 : SINCE_2019.test(name) ? 2019 : 7;
        BUILT_IN.set(name, { rank: BUILT_IN.size, types, from, to: name === 'additionalItems' ? 2019 : 2020 });
    }
}

export const TYPES: ReadonlySet<unknown> = new Set(['string', 'number', 'integer', 'boolean', 'null', 'object', 'array']);

export const isAnnotation = (name: string): boolean => ANNOTATIONS.has(name);

export function isBuiltIn(name: string, draft: Host['draft'], opts: Options): boolean {
    const keyword = BUILT_IN.get(name);
    return keyword !== undefined && draft >= keyword.from && draft <= keyword.to && (name !== 'discriminator' || !!opts.discriminator);
}

export function typeList(type: JSONType | JSONType[] = []): JSONType[] {
    const types = Array.isArray(type) ? type : [type];
    if (!types.every(name => TYPES.has(name))) throw new Error(`type must be JSONType or JSONType[]: ${types}`);
    return types;
}

// Plugins add many keywords at once, so one that cannot work here only throws when a schema uses it.
export function engineKeyword(definition: AddedKeywordDefinition): Keyword {
    const { async }: Keyword = definition;
    if (!('code' in definition) && !async) return definition;
    // Fastify's serializer, fast-json-stringify, only compiles this one while it answers a request.
    if (definition.keyword === 'fjs_type') return { ...definition, validate: (_, data) => typeof data.toJSON === 'function' };
    return {
        compile() {
            throw unsupported(`Keyword "${definition.keyword}" ${async ? 'is asynchronous' : "uses Ajv's code generator"}, which`);
        }
    };
}
