// The text of a failed validation.
import type { ErrorObject } from '../engine/types';
import { isContainer } from '../engine/values';

const MAX_MESSAGE = 10_000;
export const MAX_TEXT = 1000;
const MAX_QUOTE = 100;
const MAX_CHOICES = 25;

// Copies what it keeps, because a slice would hold on to the whole text.
export const clip = (text: string, length: number): string =>
    text.length > length ? [...text.slice(0, length).toWellFormed(), '...'].join('') : text;

const quoted = new WeakMap<object, string>();

function quote(v: unknown): string {
    if (!isContainer(v)) return clip(typeof v === 'string' ? JSON.stringify(v.slice(0, MAX_QUOTE)) : String(v), MAX_QUOTE);
    if (!quoted.has(v)) quoted.set(v, clip(JSON.stringify(v), MAX_QUOTE));
    return quoted.get(v)!;
}

const quotedChoices = new WeakMap<unknown[], string>();

function choices(values: unknown[]): string {
    let text = quotedChoices.get(values);
    if (text === undefined) {
        text = values
            .slice(0, MAX_CHOICES)
            .map(value => quote(value))
            .join(', ');
        if (values.length > MAX_CHOICES) text += `, and ${values.length - MAX_CHOICES} more`;
        quotedChoices.set(values, (text = ` (${text})`));
    }
    return text;
}

const named = (key: string) => ` ("${clip(key, MAX_QUOTE)}")`;

// What Ajv's message leaves out, and a model needs in order to correct its call.
function detail(error: ErrorObject): string {
    const { keyword } = error;
    if (keyword === 'enum') return choices(error.params.allowedValues);
    if (keyword === 'const') return ` (${quote(error.params.allowedValue)})`;
    if (keyword === 'additionalProperties') return named(error.params.additionalProperty);
    if (keyword === 'unevaluatedProperties') return named(error.params.unevaluatedProperty);
    return keyword === 'propertyNames' ? named(error.params.propertyName) : '';
}

export function messageOf(errors: ErrorObject[]): string {
    let text = '';
    for (let i = 0; i !== errors.length; i++) {
        if (text.length > MAX_MESSAGE) return `${text}, and ${errors.length - i} more`;
        const error = errors[i]!;
        // Joined from the long end, because V8 links long strings and copies short ones.
        text +=
            (i === 0 ? 'data' : ', data') + (clip(error.instancePath, MAX_TEXT) + (' ' + clip(error.message!, MAX_TEXT) + detail(error)));
    }
    return text;
}
