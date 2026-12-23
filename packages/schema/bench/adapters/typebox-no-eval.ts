import { Check as accepts, Errors } from 'typebox/schema';
import type { Check, Explain, Schema } from '../types.ts';

export function check(schema: Schema): Check {
    return data => accepts(schema, data);
}

export function explain(schema: Schema): Explain {
    return data => {
        const [valid, errors] = Errors(schema, data);
        return valid ? undefined : errors;
    };
}
