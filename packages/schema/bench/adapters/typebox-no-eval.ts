import { Check as accepts, Errors } from 'typebox/schema';
import type { Check, Explain, Schema } from '../types';

export { read } from './ajv-api';

export function check(schema: Schema): Check {
    return data => accepts(schema, data);
}

export function explain(schema: Schema): Explain {
    return data => (accepts(schema, data) ? undefined : Errors(schema, data)[1]);
}
