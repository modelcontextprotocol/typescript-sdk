import type { Check, Explain, Schema } from '../types';
import { compiler } from './ajv';

// Ajv compiles faster without its own optimisation pass.
const code = { optimize: false };

export const check: (schema: Schema) => Check = compiler({ messages: false, code });

const allErrors = compiler({ allErrors: true, code });

export function explain(schema: Schema): Explain {
    const validate = allErrors(schema);
    return data => (validate(data) ? undefined : validate.errors);
}
