import type { Resource, SchemaDocument } from '../engine/document';
import { errorsOf } from '../engine/errors';
import { ALL, FIRST } from '../engine/kinds';
import type { Rule } from '../engine/rule';
import type { DataValidationCxt, Validator } from '../engine/types';
import { validator } from '../engine/validator';
import { effort } from '../engine/walk';
import { AjvBuilder } from './builder';
import type { Host } from './host';
import { Place } from './place';
import { sharedValidator } from './share';

// Compiles a document, or a schema in one of its resources.
export function compile(host: Host, document: SchemaDocument, schema = document.schema, resource?: Resource): Validator {
    const builder = new AjvBuilder(host, document);
    const rule = builder.root(schema, resource);
    const validate = (
        builder.contextual ? contextualValidator(rule, builder, host) : sharedValidator(rule, host.opts, builder.borrowed)
    ) as Validator;
    validate.errors = null;
    validate.schema = schema;
    return validate;
}

function contextualValidator(rule: Rule, { rules, effects, hooked }: AjvBuilder, { draft, self, opts: { ...opts } }: Host): unknown {
    const ordinary = effects === 0 ? (validator(rule, opts) as Validator) : null;
    const stepwise = !!(hooked || opts.ownProperties);
    return function validate(this: unknown, data: unknown, context?: DataValidationCxt) {
        if (ordinary?.(data, context)) {
            (validate as Validator).errors = null;
            return true;
        }
        const { instancePath = '', parentData, parentDataProperty, rootData = data } = context ?? {};
        const call = { opts, draft, self: opts.passContext ? this : self, rootData, stepwise, rules, fuel: 2_000_000, errors: 0 };
        effort.errors = 0;
        const errors = new Place(call, data, parentData, parentDataProperty, instancePath).apply(rule, opts.allErrors ? ALL : FIRST);
        (validate as Validator).errors = errors && errorsOf(errors);
        return errors === null;
    };
}
