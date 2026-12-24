// Errors are found as faults, and become objects or text only at the end of a call.
import { cache } from './growth';
import { charge, meter } from './meter';
import type { Rule, Slot } from './rule';
import type { ErrorObject, Loose } from './types';
import { escapeKey, intern } from './values';
import { effort, PATIENCE } from './walk';

export type Params = Record<string, Loose>;

// The constant parts of an error, made when a keyword first fails.
export interface Site {
    keyword: string;
    schemaPath: string;
    message: string;
    // For a slot's site, the path from the object to the property.
    segment: string;
    // The provider's wording, without the path and with `segment` as the path.
    text: string | null;
    line: string;
    next: Site | null;
}

// One error, and through `earlier` a list that ends with it. A list changes as it is passed on, so it can be used only once.
export interface Fault {
    site: Site;
    params: Params;
    // Relative to the value that was checked.
    path: string;
    earlier: Result;
    // The rest is kept up only at the end of a list.
    length: number;
    // Which property the list is about, and where that property's errors start.
    rank: number;
    oldest: Result;
}

// Null means valid.
export type Result = Fault | null;

export function faultAt(site: Site, params: Params, path: string, rank: number): Fault {
    return { site, params, path, earlier: null, length: 1, rank, oldest: null };
}

function newSite(keyword: string, schemaPath: string, message: string, segment: string, next: Site | null): Site {
    return { keyword, schemaPath, message, segment, text: null, line: '', next };
}

// The site of a fault whose `params` is a whole error object.
export const GIVEN = newSite('', '', '', '', null);

// What every failure returns in QUIET mode. It never changes.
export const FAILED = faultAt(GIVEN, {}, '', 0);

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
    contains: p => `must contain at least ${p.minContains}${'maxContains' in p ? ` and no more than ${p.maxContains}` : ''} valid item(s)`
};

export function describe(keyword: string, p: Params): string {
    const message = MESSAGES[keyword];
    if (message !== undefined) return typeof message === 'string' ? message : message(p);
    if (p.comparison) return `${keyword.startsWith('format') ? 'should' : 'must'} be ${p.comparison} ${p.limit}`;
    if (p.depsCount) return `must have ${p.depsCount === 1 ? 'property' : 'properties'} ${p.deps} when property ${p.property} is present`;
    const unit = keyword.endsWith('Length') ? 'characters' : keyword.endsWith('Properties') ? 'properties' : 'items';
    return `must NOT have ${keyword.startsWith('min') ? 'fewer' : 'more'} than ${p.limit} ${unit}`;
}

// Puts a site for one of the rule's keywords at the start of a chain.
function addSite<K extends string>(
    holder: Record<K, Site | null>,
    key: K,
    rule: Rule,
    keyword: string,
    params: Params,
    segment = ''
): Site {
    const site = newSite(keyword, intern(`${pathOf(rule)}/${keyword}`), intern(describe(keyword, params)), segment, holder[key]);
    const units = 12 + ((segment.length + site.message.length) >> 2);
    charge(units);
    return cache(holder, key, site, units);
}

const PLACED_UNITS = 16;

export function placeItems(rule: Rule): Rule {
    const items = rule.items!;
    return items.keyword === '' ? cache(rule, 'items', items.placed(rule, 'items', ''), PLACED_UNITS) : items;
}

export function addSlotSite(rule: Rule, slot: Slot): Site {
    const placed = slot.rule.placed(rule, 'properties/', slot.key);
    // Errors hand out the list of types, so it must not be one that other schemas share.
    if (Array.isArray(placed.type)) cache(slot, 'rule', placed, PLACED_UNITS);
    return addSite(slot, 'site', placed, 'type', placed, intern(segmentOf(slot.key)));
}

export function missingFault(rule: Rule, slot: Slot): Fault {
    const site = slot.site ?? addSlotSite(rule, slot);
    const params = { missingProperty: slot.key };
    return faultAt(site.next ?? addSite(site, 'next', rule, 'required', params), params, '', 0);
}

// One error. Unless it `varies` with the data, its message is the one that the keyword first failed with.
export function fail(rule: Rule, keyword: string, params: Params, varies?: boolean): Fault {
    let site = rule.sites;
    while (site !== null && site.keyword !== keyword) site = site.next;
    site ??= addSite(rule, 'sites', rule, keyword, params);
    return faultAt(varies ? newSite(keyword, site.schemaPath, describe(keyword, params), '', null) : site, params, '', 0);
}

export const append = (errors: Result, more: Result): Result => (errors === null ? more : extend(errors, more));

function extend(errors: Fault, more: Result): Fault {
    if (more === null || errors === FAILED || surplus(more)) return errors;
    let oldest = more;
    while (oldest.earlier !== null) oldest = oldest.earlier;
    oldest.earlier = errors;
    more.length += errors.length;
    return more;
}

// Counts errors as they join others, and says whether to leave them out.
export function surplus({ length }: Fault): boolean {
    charge(6 + (length >> 2));
    if (++effort.errors - length < meter.maxErrors) return false;
    effort.errors -= length;
    if ((effort.full = meter.running)) effort.steps = Math.max(effort.steps, PATIENCE);
    return true;
}

// A metered call shows no more of a path than this, so it keeps little more.
export const MAX_SHOWN = 1000;
// Joined strings are linked, and each link takes memory. In a metered call, a path is made into one piece this often.
const PIECE = 64;

const segmentOf = (key: string) => `/${escapeKey(key.length > MAX_SHOWN && meter.running ? key.slice(0, MAX_SHOWN) : key)}`;

function prefixed(segment: string, path: string): string {
    const { length } = path;
    if (length === 0) return segment;
    return (length % PIECE) + segment.length < PIECE || !meter.running ? segment + path : inOnePiece(segment, path);
}

function inOnePiece(segment: string, path: string): string {
    charge((segment.length + path.length) >> 4);
    return [segment, path].join('').slice(0, MAX_SHOWN + 1);
}

// Each error is visited at every level above it, so lists in deep data are cut to a few errors, and in the end to one.
const MOVES_PER_ERROR = 30;
const MAX_MOVES_PER_ERROR = 40;
const FEW = 16;

// Moves errors from a member of a value up to the value.
export function under(segment: string, errors: Fault, rank = 0): Fault {
    if (errors === FAILED) return errors;
    if (errors.earlier === null) errors.path = prefixed(segment, errors.path);
    else errors = allUnder(segment, errors);
    errors.rank = rank;
    return errors;
}

function allUnder(segment: string, errors: Fault): Fault {
    if ((effort.moves += errors.length) > MOVES_PER_ERROR * meter.maxErrors) errors = cut(errors);
    for (let fault: Result = errors; fault !== null; fault = fault.earlier) {
        fault.path = prefixed(segment, fault.path);
        errors.oldest = fault;
    }
    return errors;
}

function cut(errors: Fault): Fault {
    const most = effort.moves > MAX_MOVES_PER_ERROR * meter.maxErrors ? 1 : FEW;
    let { length } = errors;
    for (; length > most; length--) errors = errors.earlier!;
    errors.length = length;
    return errors;
}

const indexSegments: string[] = [];
for (let i = 0; i < 32; i++) indexSegments.push(`/${i}`);

export const underIndex = (i: number, errors: Fault): Fault => under(i < 32 ? indexSegments[i]! : `/${i}`, errors);
export const underKey = (key: string, errors: Fault): Fault => (errors === FAILED ? errors : under(segmentOf(key), errors));

export function listOf(faults: Fault): Fault[] {
    // eslint-disable-next-line unicorn/no-new-array -- Array.from() takes many times as long.
    const list = new Array<Fault>(faults.length);
    for (let i = list.length; i !== 0; faults = faults.earlier!) list[--i] = faults;
    return list;
}

// Ajv's object for the last error of a list. A terse one has no message.
export function errorOf({ site, params, path: instancePath }: Fault, terse?: boolean): ErrorObject {
    const { schemaPath, keyword, message } = site;
    if (site !== GIVEN)
        return terse ? { instancePath, schemaPath, keyword, params } : { instancePath, schemaPath, keyword, params, message };
    if (terse) delete params.message;
    params.instancePath = instancePath;
    return params as ErrorObject;
}

export const errorsOf = (faults: Fault, terse?: boolean): ErrorObject[] =>
    faults.earlier === null ? [errorOf(faults, terse)] : allErrorsOf(faults, terse);

function allErrorsOf(faults: Fault, terse?: boolean): ErrorObject[] {
    // eslint-disable-next-line unicorn/no-new-array -- Array.from() takes many times as long.
    const list = new Array<ErrorObject>(faults.length);
    for (let i = list.length; i !== 0; faults = faults.earlier!) list[--i] = errorOf(faults, terse);
    return list;
}
