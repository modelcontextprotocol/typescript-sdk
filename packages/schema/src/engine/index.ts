import { Builder } from './build';
import type { Resource, SchemaDocument } from './document';
import { locate } from './document';
import { Place } from './extensions';
import { ALL, FIRST } from './kinds';
import type { Rule } from './rule';
import { sharedValidator } from './share';
import type { AnySchema, DataValidationCxt, Host, Validator } from './types';
import { validator } from './validator';

export { builtInKeywords } from './build';
export { MissingRefError, SchemaDocument } from './document';
export { normalizeId, resolveUri } from './uri';
export { equal } from './values';

export function compile(host: Host, document: SchemaDocument): Validator {
    return build(host, document, document.schema, null);
}

// Compiles what a URI points to. Returns undefined if there is nothing there.
export function compileRef(host: Host, ref: string): Validator | undefined {
    const found = locate(host, null, ref);
    return found && build(host, found[1].document, ...found);
}

function build(host: Host, document: SchemaDocument, schema: AnySchema, resource: Resource | null): Validator {
    const builder = new Builder(host, document);
    const rule = builder.root(schema, resource);
    const validate = (builder.contextual ? contextualValidator(rule, builder, host) : sharedValidator(rule, host.opts)) as Validator;
    validate.errors = null;
    validate.schema = schema;
    return validate;
}

function contextualValidator(rule: Rule, { size: rules, effects }: Builder, { draft, self, opts: { ...opts } }: Host): unknown {
    const quick = effects === 0 ? validator(rule, { eval: opts.eval }) : null;
    return function validate(this: unknown, data: unknown, context?: DataValidationCxt) {
        if (quick?.(data)) {
            (validate as Validator).errors = null;
            return true;
        }
        const { instancePath = '', parentData, parentDataProperty, rootData = data } = context ?? {};
        const run = { opts, draft, self: opts.passContext ? this : self, rootData, rules, fuel: 2_000_000, errors: 0 };
        const place = new Place(run, data, parentData, parentDataProperty, instancePath);
        const errors = place.apply(rule, opts.allErrors ? ALL : FIRST, false);
        (validate as Validator).errors = errors;
        return errors === null;
    };
}
