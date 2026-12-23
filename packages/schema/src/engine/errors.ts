// Ajv's error objects. Their constant text is built when a keyword first fails.
import { cache } from './growth';
import { charge, meter } from './meter';
import type { Rule } from './rule';
import type { ErrorObject, Loose } from './types';
import { escapeKey } from './values';
import { effort } from './walk';

// Null means valid. Paths are relative to the value that was checked.
export type Result = ErrorObject[] | null;
export type Params = Record<string, Loose>;

// What every failure returns in QUIET mode. It stays empty.
export const FAILED: ErrorObject[] = [];

export interface Site {
    keyword: string;
    schemaPath: string;
    message: string;
    next: Site | null;
}

export function pathOf({ parent, keyword, key }: Rule): string {
    if (parent === null) return keyword;
    // A metered validator's paths are never shown, and all of them together can be far longer than the schema.
    if (meter.running) return '#';
    return `${pathOf(parent)}/${keyword}${keyword.endsWith('/') ? encodeURIComponent(escapeKey(key).toWellFormed()) : ''}`;
}

const MESSAGES: Record<string, string | ((params: Params) => string)> = {
    type: p => `must be ${p.type}`,
    required: p => `must have required property '${p.missingProperty}'`,
    additionalProperties: 'must NOT have additional properties',
    unevaluatedProperties: 'must NOT have unevaluated properties',
    const: 'must be equal to constant',
    enum: 'must be equal to one of the allowed values',
    not: 'must NOT be valid',
    anyOf: 'must match a schema in anyOf',
    oneOf: 'must match exactly one schema in oneOf',
    if: p => `must match "${p.failingKeyword}" schema`,
    $ref: 'must match the referenced schema',
    'false schema': 'boolean schema is false',
    multipleOf: p => `must be multiple of ${p.multipleOf}`,
    pattern: p => `must match pattern "${p.pattern}"`,
    format: p => `must match format "${p.format}"`,
    propertyNames: 'property name must be valid',
    uniqueItems: p => `must NOT have duplicate items (items ## ${p.j} and ${p.i} are identical)`,
    contains: p => `must contain at least ${p.minContains}${'maxContains' in p ? ` and no more than ${p.maxContains}` : ''} valid item(s)`,
    discriminator: p => (p.error === 'tag' ? `tag "${p.tag}" must be string` : `value of tag "${p.tag}" must be in oneOf`)
};

export function describe(keyword: string, p: Params): string {
    const message = MESSAGES[keyword];
    if (message !== undefined) return typeof message === 'string' ? message : message(p);
    if (p.comparison) return `must be ${p.comparison} ${p.limit}`;
    if (p.depsCount) return `must have ${p.depsCount === 1 ? 'property' : 'properties'} ${p.deps} when property ${p.property} is present`;
    const unit = keyword.endsWith('Length') ? 'characters' : keyword.endsWith('Properties') ? 'properties' : 'items';
    return `must NOT have ${keyword.startsWith('min') ? 'fewer' : 'more'} than ${p.limit} ${unit}`;
}

function addSite(rule: Rule, keyword: string, params: Params): Site {
    const site = { keyword, schemaPath: `${pathOf(rule)}/${keyword}`, message: describe(keyword, params), next: rule.sites };
    return cache(rule, 'sites', site, 8 + (site.message.length >> 3));
}

export function error(schemaPath: string, keyword: string, params: Params, message: string): ErrorObject {
    effort.errors++;
    charge(6);
    return { instancePath: '', schemaPath, keyword, params, message };
}

// Copying is much quicker than deleting the property.
export function withoutMessage({ instancePath, schemaPath, keyword, params, propertyName }: ErrorObject): ErrorObject {
    return propertyName === undefined
        ? { instancePath, schemaPath, keyword, params }
        : { instancePath, schemaPath, keyword, params, propertyName };
}

export function siteOf(rule: Rule, keyword: string, params: Params): Site {
    let site = rule.sites;
    while (site !== null && site.keyword !== keyword) site = site.next;
    return site ?? addSite(rule, keyword, params);
}

// One error. Its message is the one that the keyword first failed with.
export function fail(rule: Rule, keyword: string, params: Params): ErrorObject[] {
    const site = siteOf(rule, keyword, params);
    return [error(site.schemaPath, keyword, params, site.message)];
}

export function append(errors: Result, more: Result): Result {
    if (errors === null) return more;
    if (more === null || surplus(more)) return errors;
    charge(more.length >> 2);
    for (let i = 0; i !== more.length; i++) errors.push(more[i]!);
    return errors;
}

// Whether to leave errors out of a list that has others. If so, they no longer count.
export function surplus({ length }: ErrorObject[]): boolean {
    if (effort.errors - length <= meter.maxErrors) return false;
    effort.errors -= length;
    return true;
}

const LONG = 16;
// Each error is visited at every level above it, so many errors in deep data are cut short too.
const MOVES_PER_ERROR = 30;

// Moves errors from a member of a value up to the value.
export function under(segment: string, errors: ErrorObject[]): ErrorObject[] {
    if (errors.length > LONG && (effort.moves += errors.length) > MOVES_PER_ERROR * meter.maxErrors) errors.length = LONG;
    for (let i = 0; i !== errors.length; i++) {
        const error = errors[i]!;
        error.instancePath = error.instancePath.length === 0 ? segment : segment + error.instancePath;
    }
    return errors;
}

const indexSegments: string[] = [];
for (let i = 0; i < 32; i++) indexSegments.push(`/${i}`);

export const underIndex = (i: number, errors: ErrorObject[]): ErrorObject[] => under(i < 32 ? indexSegments[i]! : `/${i}`, errors);
export const underKey = (key: string, errors: ErrorObject[]): ErrorObject[] =>
    errors === FAILED ? errors : under(`/${escapeKey(key)}`, errors);
