import { Ajv, type Options } from 'ajv';
import ajvFormats from 'ajv-formats';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { Check, Explain, Schema } from '../types.ts';

// Ajv at its cheapest: shared instances, no meta-schemas and no schema validation.
const base: Options = {
    strict: false,
    meta: false,
    validateSchema: false,
    addUsedSchema: false,
    logger: false
};

function compiler(options: Options) {
    const create = (Class: typeof Ajv | typeof Ajv2020) => ajvFormats(new Class({ ...base, ...options }));
    let legacy: Ajv | undefined;
    let modern: typeof legacy;
    return (schema: Schema) =>
        /draft-0[67]/.test(String(schema.$schema))
            ? (legacy ??= create(Ajv)).compile(schema)
            : (modern ??= create(Ajv2020)).compile(schema);
}

export const check: (schema: Schema) => Check = compiler({ messages: false });

const allErrors = compiler({ allErrors: true });

export function explain(schema: Schema): Explain {
    const validate = allErrors(schema);
    return data => (validate(data) ? undefined : validate.errors);
}
