// Shared by this package and Ajv, so that both get the same calls and options.
import type { Compilers, Schema } from '../types';

export interface AjvError {
    instancePath: string;
    schemaPath: string;
    keyword: string;
    params: object;
    message: string;
}

interface Instance {
    compile(schema: Schema): { (data: unknown): boolean; errors?: unknown };
}

// Shared instances, no meta-schemas and no schema validation.
const base = { strict: false, meta: false, validateSchema: false, addUsedSchema: false, logger: false } as const;

type Options = typeof base & { messages?: boolean; allErrors?: boolean };

export function adapt(create: (draft07: boolean, options: Options) => Instance): Compilers {
    function compiler(options: Options) {
        let legacy: Instance | undefined;
        let modern: Instance | undefined;
        return (schema: Schema) =>
            (/draft-0[67]/.test(String(schema.$schema)) ? (legacy ??= create(true, options)) : (modern ??= create(false, options))).compile(
                schema
            );
    }
    const allErrors = compiler({ ...base, allErrors: true });
    return {
        check: compiler({ ...base, messages: false }),
        explain(schema) {
            const validate = allErrors(schema);
            return data => (validate(data) ? undefined : validate.errors);
        }
    };
}

export const read = (e: AjvError): number =>
    e.message.length + e.instancePath.length + e.keyword.length + e.schemaPath.length + (e.params ? 1 : 0);
