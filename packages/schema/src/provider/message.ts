// The text of a failed validation.
import type { Fault, Params, Site } from '../engine/errors';
import { listOf, MAX_SHOWN } from '../engine/errors';
import { intern, isContainer } from '../engine/values';

const MAX_MESSAGE = 10_000;
export const MAX_TEXT = 1000;
const MAX_QUOTE = 100;
const MAX_CHOICES = 25;

// Copies what it keeps, because a slice would hold on to the whole text.
export const clip = (text: string, length: number): string =>
    text.length > length ? [...text.slice(0, length).toWellFormed(), '...'].join('') : text;

function quote(v: unknown): string {
    return clip(typeof v === 'string' ? JSON.stringify(v.slice(0, MAX_QUOTE)) : isContainer(v) ? JSON.stringify(v) : String(v), MAX_QUOTE);
}

function choices(values: unknown[]): string {
    const more = values.length > MAX_CHOICES ? `, and ${values.length - MAX_CHOICES} more` : '';
    return ` (${values
        .slice(0, MAX_CHOICES)
        .map(value => quote(value))
        .join(', ')}${more})`;
}

// Ajv's message leaves out the offending name and the allowed values, which a model needs in order to correct its call.
function nameIn({ keyword }: Site, params: Params): string | undefined {
    if (keyword === 'additionalProperties') return params.additionalProperty;
    return keyword === 'unevaluatedProperties' ? params.unevaluatedProperty : keyword === 'propertyNames' ? params.propertyName : undefined;
}

function word(site: Site, params: Params, name: string | undefined): string {
    const values = site.keyword === 'const' ? [params.allowedValue] : params.allowedValues;
    site.text = intern(` ${clip(site.message, MAX_TEXT)}${name === undefined ? (values ? choices(values) : '') : ' ("'}`);
    site.line = intern(`data${site.segment}${site.text}`);
    // Reading a long message has made a copy of it.
    site.message = '';
    return site.text;
}

function lineOf({ site, params, path }: Fault): string {
    const name = nameIn(site, params);
    const text = site.text ?? word(site, params, name);
    // Joined from the long end, because V8 links long strings and copies short ones.
    const line = path.length === site.segment.length && path.length <= MAX_SHOWN ? site.line : 'data' + (clip(path, MAX_SHOWN) + text);
    return name === undefined ? line : line + clip(name, MAX_QUOTE) + '")';
}

function linesOf(faults: Fault[]): string {
    let text = lineOf(faults[0]!);
    for (let i = 1; i !== faults.length; i++) {
        if (text.length > MAX_MESSAGE) return `${text}, and ${faults.length - i} more`;
        text = text + ', ' + lineOf(faults[i]!);
    }
    return text;
}

export const messageOf = (faults: Fault): string => (faults.earlier === null ? lineOf(faults) : linesOf(listOf(faults)));
