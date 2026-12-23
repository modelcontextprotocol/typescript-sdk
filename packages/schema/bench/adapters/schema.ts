import { compile } from '@modelcontextprotocol/schema';
import { formats } from '@modelcontextprotocol/schema/formats';
import type { Check, Explain, Schema } from '../types.ts';

export const check = (schema: Schema): Check => compile(schema, { formats }).check;

export function explain(schema: Schema): Explain {
    const validator = compile(schema, { formats });
    return data => {
        const result = validator.validate(data);
        return result.valid ? undefined : result.errors;
    };
}
