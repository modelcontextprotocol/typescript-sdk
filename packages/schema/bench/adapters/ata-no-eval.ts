import { Validator } from 'ata-validator/edge';
import type { Check, Explain, Schema } from '../types';

export { read } from './ajv-api';

const options = { useDefaults: false, richErrors: false };

export function check(schema: Schema): Check {
    const validator = new Validator(schema, options);
    return data => validator.isValidObject(data);
}

export function explain(schema: Schema): Explain {
    const validator = new Validator(schema, options);
    return data => {
        const result = validator.validate(data);
        return result.valid ? undefined : result.errors;
    };
}
