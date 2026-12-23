import { Compile } from 'typebox/schema';
import type { Check, Explain, Schema } from '../types';

export { read } from './ajv-api';

export function check(schema: Schema): Check {
    const validator = Compile(schema);
    return data => validator.Check(data);
}

export function explain(schema: Schema): Explain {
    const validator = Compile(schema);
    return data => (validator.Check(data) ? undefined : validator.Errors(data)[1]);
}
