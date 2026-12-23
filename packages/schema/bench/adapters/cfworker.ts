import { type OutputUnit, Validator } from '@cfworker/json-schema';
import type { Check, Explain, Schema } from '../types';

const draft = (schema: Schema) => (/draft-0[67]/.test(String(schema.$schema)) ? '7' : '2020-12');

export function check(schema: Schema): Check {
    const validator = new Validator(schema, draft(schema), true);
    return data => validator.validate(data).valid;
}

export function explain(schema: Schema): Explain {
    const validator = new Validator(schema, draft(schema), false);
    return data => {
        const result = validator.validate(data);
        return result.valid ? undefined : result.errors;
    };
}

export const read = (e: OutputUnit): number => e.error.length + e.instanceLocation.length + e.keyword.length + e.keywordLocation.length;
