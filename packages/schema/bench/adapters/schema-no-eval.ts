import { compile } from '@modelcontextprotocol/schema';
import { formats } from '@modelcontextprotocol/schema/formats';
import type { Check, Explain, Schema } from '../types.ts';

export const check = (schema: Schema): Check => compile(schema, { formats, engine: 'interpreter' }).check;

export function explain(schema: Schema): Explain {
    const validator = compile(schema, { formats, engine: 'interpreter' });
    return data => {
        const result = validator.validate(data);
        return result.valid ? undefined : result.errors;
    };
}
