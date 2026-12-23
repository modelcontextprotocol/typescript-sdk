import { Builder } from './build';
import type { Resource, SchemaDocument } from './document';
import { locate } from './document';
import { Place } from './extensions';
import { ALL, FIRST } from './kinds';
import type { Rule } from './rule';
import { sharedValidator } from './share';
import type { AnySchema, DataValidationCxt, Host, Validator } from './types';
import { validator } from './validator';
import { effort } from './walk';

export { builtInKeywords } from './build';
export { MissingRefError, SchemaDocument } from './document';
export { Settlement } from './settle';
export { isMetaUri, normalizeId, resolveUri } from './uri';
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
    const ordinary = () => (host.mayShare?.() === false ? validator(rule, host.opts) : sharedValidator(rule, host.opts, builder.borrowed));
    const validate = (builder.contextual ? contextualValidator(rule, builder, host) : ordinary()) as Validator;
    validate.errors = null;
    validate.schema = schema;
    return validate;
}

function contextualValidator(
    rule: Rule,
    { size: rules, effects, hooked }: Builder,
    { draft, self, Settlement, opts: { ...opts } }: Host
): unknown {
    // Without a keyword or option that words them differently, the errors are those of the shared loops.
    const plainErrors = !hooked && !opts.verbose && opts.messages !== false && !opts.jsPropertySyntax && !opts.discriminator;
    const settles = !hooked && (effects > 0 || opts.coerceTypes || opts.removeAdditional);
    const ordinary = effects === 0 || plainErrors ? (validator(rule, opts) as Validator) : null;
    return function validate(this: unknown, data: unknown, context?: DataValidationCxt) {
        let valid: boolean | undefined = effects === 0 && ordinary!(data, context);
        if (!valid && settles && Settlement) {
            const settlement = new Settlement(opts, draft);
            valid = settlement.attempt(rule, data, context);
            if (valid === false && plainErrors && ((effects === 0 && !settlement.changes) || !ordinary!(settlement.value, context))) {
                (validate as Validator).errors = ordinary!.errors;
                return false;
            }
            if (!valid) settlement.undo();
        }
        if (valid) {
            (validate as Validator).errors = null;
            return true;
        }
        const { instancePath = '', parentData, parentDataProperty, rootData = data } = context ?? {};
        const run = { opts, draft, self: opts.passContext ? this : self, rootData, rules, fuel: 2_000_000, errors: 0 };
        effort.errors = 0;
        const place = new Place(run, data, parentData, parentDataProperty, instancePath);
        const errors = place.apply(rule, opts.allErrors ? ALL : FIRST, false);
        (validate as Validator).errors = errors;
        return errors === null;
    };
}
