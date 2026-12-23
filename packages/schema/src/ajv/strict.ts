// Ajv's strict mode. Findings are collected while the engine reads a schema, and reported afterwards in Ajv's order.
import { isMetaUri, resolveUri } from '../engine/index';
import type { Host, Loose, SchemaObject } from '../engine/types';
import { BUILT_IN, isBuiltIn } from './keywords';
import type { Logger, Options } from './types';

interface Place {
    schema: SchemaObject;
    parent: Place | undefined;
    keyword: string;
    key: string | undefined;
    // The types that the value can have here. Empty if nothing has said.
    types: string[];
    // Counts up in the order that the engine reads subschemas, which follows lists and maps.
    order: number;
    path?: string;
    // For strictRequired: the subschemas with `properties` that describe this same value.
    describing?: Place[];
    hasTrivialBranch?: boolean;
    // Tells the engine to read the target of this `$ref` again, because its defaults are ignored here.
    optional?: boolean;
}

interface Finding {
    place: Place;
    // The keyword that Ajv is compiling when it notices. Empty if it notices on entering the subschema.
    keyword: string;
    mode: true | 'log';
    message: string;
    // Asked once the whole schema has been read.
    unless?: () => unknown;
}

const NO_TYPES: string[] = [];
// In place of a keyword, for unknown keywords, which Ajv notices before anything else in their subschema.
const UNKNOWN = '?';
const IN_PLACE = new Set(['allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else', 'dependencies', 'dependentSchemas']);
// Ajv reports missing types in this order, after those for numbers and strings and before custom keywords.
const REPORT_ORDER =
    'maxProperties minProperties required maxItems minItems uniqueItems propertyNames additionalProperties dependencies properties patternProperties additionalItems prefixItems items contains format dependentRequired dependentSchemas maxContains minContains unevaluatedProperties unevaluatedItems discriminator'.split(
        ' '
    );
const reportRank = (name: string) => (REPORT_ORDER.includes(name) ? 100 + REPORT_ORDER.indexOf(name) : (BUILT_IN.get(name)?.rank ?? 200));

export const unknownFormat = (name: string, path: string): string => `unknown format "${name}" ignored in schema at path "${path}"`;

const allows = (types: string[], type: string) => types.includes(type) || (type === 'integer' && types.includes('number'));

function overlaps(wanted: string[], possible: string[]): boolean {
    for (const type of possible) if (allows(wanted, type)) return true;
    return false;
}

function refers(value: Loose): boolean {
    return (
        typeof value === 'object' &&
        Object.keys(value ?? {}).some(key => /^\$(ref|(dynamic|recursive)(Ref|Anchor))$/.test(key) || refers(value[key]))
    );
}

function pathOf(place: Place): string {
    const { schema, parent, keyword, key } = place;
    if (!parent) return '#';
    if (keyword === '$ref') return (place.path ??= refers(schema) ? '#' : key!);
    const step = key === undefined ? '' : `/${encodeURIComponent(key.toWellFormed().replaceAll('~', '~0').replaceAll('/', '~1'))}`;
    return (place.path ??= `${pathOf(parent)}/${keyword}${step}`);
}

// Whether Ajv makes a separate function for this subschema, where paths start again.
const standsAlone = (place: Place) => !place.parent || (place.keyword === '$ref' && pathOf(place) === '#');

// The root's key is its base URI.
function baseOf({ schema, parent, keyword, key }: Place): string {
    if (!parent) return key!;
    const uri = keyword === '$ref' ? key : schema.$id;
    return typeof uri === 'string' ? resolveUri(baseOf(parent), uri).split('#')[0]! : baseOf(parent);
}

function locationOf(place: Place, start = place): string {
    return standsAlone(start) ? baseOf(start) + pathOf(place) : locationOf(place, start.parent);
}

// A string that sorts in the order in which Ajv compiles keywords and their subschemas.
function position(place: Place, keyword: string): string {
    const name = keyword === 'oneOf' && place.schema.discriminator ? 'discriminator' : keyword;
    const rank = name === UNKNOWN ? 0 : name ? 2 + (BUILT_IN.get(name) ?? BUILT_IN.get('else')!).rank : 1;
    return (place.parent ? position(place.parent, place.keyword) : '') + String.fromCodePoint(place.order >> 12, place.order % 4096, rank);
}

// Whether a failure here can leave the whole value valid, in which case defaults are not applied.
function isOptional(place: Place): boolean {
    const { parent, keyword } = place;
    if (!parent || standsAlone(place)) return false;
    return (
        (/^(anyOf|oneOf|not|if|contains|propertyNames)$/.test(keyword) && !(keyword === 'oneOf' && parent.schema.discriminator)) ||
        isOptional(parent)
    );
}

// Whether a subschema has no keyword that could fail.
function isTrivial({ keywords, draft, opts }: Host, schema: Loose = true): boolean {
    for (const name in schema) if (keywords?.get(name) ?? isBuiltIn(name, draft, opts as Options)) return false;
    return schema !== false;
}

export class Strict {
    private readonly _findings: Finding[] = [];
    private _count = 0;

    constructor(
        private readonly _host: Host,
        private readonly _opts: Options,
        private readonly _baseId: string,
        private readonly _knows: (keyword: string) => boolean
    ) {}

    // Returns null for a subschema that Ajv would not compile, and for everything inside it.
    readonly visit = (schema: SchemaObject, parent: Place | null | undefined, keyword: string, key: string | undefined): Place | null => {
        if (parent === null || (parent && this._skips(parent, keyword, key))) return null;
        const inherits = IN_PLACE.has(keyword) || this._host.keywords?.has(keyword);
        const place: Place = {
            schema,
            parent,
            keyword,
            key: parent ? key : this._baseId,
            order: this._count++,
            types: inherits ? parent!.types : keyword === 'propertyNames' ? ['string'] : NO_TYPES
        };
        const { strictTypes, strictRequired, useDefaults } = this._opts;
        if (useDefaults && schema.$ref) place.optional = isOptional(place);
        if (strictRequired) {
            place.describing = inherits || (keyword === '$ref' && !standsAlone(place)) ? parent!.describing! : [];
            if (schema.properties) place.describing.push(place);
        }
        if (useDefaults && schema.default !== undefined && standsAlone(place) && !isTrivial(this._host, schema))
            this._add(place, '', 'default is ignored in the schema root');
        if (strictTypes && schema.type) this._narrow(place);
        let untyped: string[] | undefined;
        for (const name in schema) {
            const custom: Loose = this._host.keywords?.get(name);
            if (!this._knows(name)) {
                if (name !== '$anchor' || this._host.draft === 7) this._add(place, UNKNOWN, `unknown keyword: "${name}"`);
            } else if (schema[name] !== undefined) {
                const types: string[] | undefined = custom ? custom.definition.type : BUILT_IN.get(name)?.types;
                if (strictTypes && types?.length && !overlaps(types, place.types)) (untyped ??= []).push(name);
                const check = !custom && CHECKS.get(name);
                if (check) this._run(check, place, name);
            }
        }
        if (untyped) this._reportUntyped(place, untyped);
        return place;
    };

    report(logger: Logger): void {
        if (this._findings.length === 0) return;
        const findings = this._findings
            .filter(finding => !finding.unless?.())
            .map(finding => ({ ...finding, position: position(finding.place, finding.keyword) }))
            .toSorted((a, b) => Number(a.position > b.position) - Number(a.position < b.position));
        for (const [message, mode] of new Map(findings.map(finding => [finding.message, finding.mode]))) {
            if (mode === true) throw new Error(message);
            logger.warn(message);
        }
    }

    // Ajv does not look inside meta-schemas, or subschemas that it can see have no effect.
    private _skips(parent: Place, keyword: string, key = ''): boolean {
        const { schema } = parent;
        if (keyword === '$ref') return key !== schema.$ref || isMetaUri(key);
        if (keyword === 'if') return isTrivial(this._host, schema.then) && isTrivial(this._host, schema.else);
        if (keyword === 'anyOf' && this._host.draft === 7) {
            return (parent.hasTrivialBranch ??= schema.anyOf.some((branch: Loose) => {
                // A misspelt keyword may be what makes a branch trivial.
                for (const name in branch) if (!this._knows(name)) this._add(parent, keyword, `unknown keyword: "${name}"`);
                return isTrivial(this._host, branch);
            }));
        }
        if (keyword === 'contains')
            return (
                this._host.draft > 7 &&
                (schema.maxContains === undefined ? schema.minContains === 0 : (schema.minContains ?? 1) > schema.maxContains)
            );
        if (keyword === 'additionalProperties') return this._opts.removeAdditional === 'all';
        if (keyword === 'unevaluatedProperties')
            return schema.additionalProperties !== undefined || (!!schema.properties && this._opts.removeAdditional === 'all');
        return keyword === 'unevaluatedItems' && (Array.isArray(schema.items) ? schema.additionalItems : schema.items) !== undefined;
    }

    private _add(place: Place, keyword: string, message: string, mode = this._opts.strictSchema, unless?: () => unknown): void {
        if (mode)
            this._findings.push({ place, keyword, mode, unless, message: keyword === 'format' ? message : `strict mode: ${message}` });
    }

    private _run(check: Check, place: Place, name: string): void {
        check(
            place.schema,
            this._opts,
            (message, mode, at = name, unless) => this._add(place, at, message, mode, unless),
            place,
            this._host
        );
    }

    private _addTypeFinding(place: Place, problem: string): void {
        this._add(place, '', `${problem} at "${locationOf(place)}" (strictTypes)`, this._opts.strictTypes);
    }

    private _narrow(place: Place): void {
        const { schema, types: context } = place;
        const own: string[] = Array.isArray(schema.type) ? [...schema.type] : [schema.type];
        if (schema.nullable === true && !own.includes('null')) own.push('null');
        if (context.length > 0) {
            for (const type of own)
                if (!allows(context, type)) this._addTypeFinding(place, `type "${type}" not allowed by context "${context}"`);
            place.types = context.flatMap(type =>
                allows(own, type) ? type : type === 'number' && own.includes('integer') ? 'integer' : []
            );
        } else place.types = own;
        if (own.length > (own.includes('null') ? 2 : 1) && !this._opts.allowUnionTypes)
            this._addTypeFinding(place, 'use allowUnionTypes to allow union type keyword');
    }

    private _reportUntyped(place: Place, keywords: string[]): void {
        for (const name of keywords.toSorted((a, b) => reportRank(a) - reportRank(b))) {
            const types = (this._host.keywords?.get(name) as Loose)?.definition.type ?? BUILT_IN.get(name)!.types;
            this._addTypeFinding(place, `missing type "${types}" for keyword "${name}"`);
        }
    }
}

type Add = (message: string, mode?: boolean | 'log', keyword?: string, unless?: () => unknown) => void;
type Check = (schema: SchemaObject, opts: Options, add: Add, place: Place, host: Host) => void;

const needs =
    (keyword: string, other: string): Check =>
    (schema, _, add) => {
        if (schema[other] === undefined) add(`"${keyword}" without "${other}" is ignored`);
    };

const tuple =
    (keyword: string, rest: string): Check =>
    (schema, opts, add, place, { draft }) => {
        const items = schema[keyword];
        if (!Array.isArray(items) || (keyword === 'items' && draft === 2020)) return;
        if (keyword === 'items') checkDefaults(items, opts, message => add(message, undefined, 'maxItems'), place);
        if (items.length !== schema.minItems || (items.length !== schema.maxItems && schema[rest] !== false)) {
            add(
                `"${keyword}" is ${items.length}-tuple, but minItems or maxItems/${rest} are not specified or different at path "${pathOf(place)}"`,
                opts.strictTuples
            );
        }
    };

function checkDefaults(members: SchemaObject, opts: Options, add: Add, place: Place): void {
    if (!opts.useDefaults || !isOptional(place)) return;
    for (const key in members) {
        const access = /^[a-z$_][\w$]*$/i.test(key) ? `.${key}` : `[${Array.isArray(members) ? key : JSON.stringify(key)}]`;
        if (members[key]?.default !== undefined) add(`default is ignored for: data${access}`);
    }
}

const CHECKS = new Map(
    Object.entries<Check>({
        // eslint-disable-next-line unicorn/no-thenable -- the JSON Schema keyword
        then: needs('then', 'if'),
        else: needs('else', 'if'),
        minContains: needs('minContains', 'contains'),
        maxContains: needs('maxContains', 'contains'),
        prefixItems: tuple('prefixItems', 'items'),
        items: tuple('items', 'additionalItems'),
        $recursiveAnchor(schema, _, add) {
            if (!schema.$recursiveAnchor) add('$recursiveAnchor: false is ignored');
        },
        if(schema, _, add) {
            if (schema.then === undefined && schema.else === undefined) add('"if" without "then" and "else" is ignored');
        },
        format({ format }, opts, add, place, host) {
            if (typeof format === 'string' && opts.validateFormats && !host.formats[format])
                add(unknownFormat(format, pathOf(place)), opts.strictSchema ? true : 'log');
        },
        additionalItems(schema, _, add) {
            if (!Array.isArray(schema.items)) add('"additionalItems" is ignored when "items" is not an array of schemas');
        },
        contains({ minContains = 1, maxContains }, _, add, _place, { draft }) {
            if (draft === 7) return;
            if (minContains === 0 && maxContains === undefined) add('"minContains" == 0 without "maxContains": "contains" keyword ignored');
            if (minContains > maxContains) add('"minContains" > "maxContains" is always invalid');
        },
        required({ required, properties }, { strictRequired }, add, place) {
            if (!strictRequired || !Array.isArray(required)) return;
            for (const name of required) {
                if (properties?.[name] !== undefined) continue;
                add(
                    `required property "${name}" is not defined at "${locationOf(place)}" (strictRequired)`,
                    strictRequired,
                    'required',
                    () =>
                        place.describing!.some(
                            other =>
                                Object.hasOwn(other.schema.properties, name) && position(other, 'properties') < position(place, 'required')
                        )
                );
            }
        },
        properties(schema, opts, add, place) {
            checkDefaults(schema.properties, opts, message => add(message, undefined, 'maxProperties'), place);
        },
        patternProperties(schema, opts, add, _, host) {
            if (!opts.strictSchema || opts.allowMatchingProperties) return;
            const annotates = host.draft > 7 && schema.additionalProperties === undefined && opts.removeAdditional !== 'all';
            if (!annotates && Object.values(schema.patternProperties ?? {}).every(member => isTrivial(host, member))) return;
            for (const pattern in schema.patternProperties) {
                for (const name in schema.properties)
                    if (new RegExp(pattern).test(name)) add(`property ${name} matches pattern ${pattern} (use allowMatchingProperties)`);
            }
        }
    })
);
