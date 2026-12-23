import { generated, interpreted, tryGenerated } from './engines.ts';
import { explain, MAX_ERRORS } from './errors.ts';
import { lower } from './frontend.ts';
import type { Options, Schema, Validator } from './types.ts';

export type { Dialect, Engine, Format, Options, Schema, ValidationError, ValidationResult, Validator } from './types.ts';
export { SchemaError } from './types.ts';

/**
 * Compiles a schema into a validator.
 *
 * In Cloudflare Workers, call this in global scope to get generated code that lasts as long as the
 * isolate. During a request, where Workers forbid eval, it uses the interpreter instead.
 *
 * @throws {SchemaError} If the schema is malformed, unresolvable or too complex.
 */
export function compile<T = unknown>(schema: Schema, options: Options = {}): Validator<T> {
    const { engine, maxErrors = MAX_ERRORS } = options;
    const program = lower(schema, options);
    const { root } = program;
    const code = engine === 'interpreter' ? null : engine === 'codegen' ? generated(program) : tryGenerated(program);
    const check = (code ?? interpreted(program)) as Validator<T>['check'];
    return {
        check,
        validate: data => (check(data) ? { valid: true, data } : { valid: false, errors: explain(root, data, maxErrors) }),
        engine: code ? 'codegen' : 'interpreter'
    };
}
