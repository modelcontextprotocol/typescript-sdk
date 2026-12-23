// formatMinimum and its three siblings, from ajv-formats.
import { charge } from '../engine/meter';
import type { Host, Loose } from '../engine/types';
import type { DataValidateFunction, KeywordDefinition, SchemaValidateFunction } from './types';

export const FORMAT_LIMITS: Record<string, string | undefined> = {
    formatMaximum: '<=',
    formatMinimum: '>=',
    formatExclusiveMaximum: '<',
    formatExclusiveMinimum: '>'
};

type Owner = Pick<Host, 'opts' | 'formats'>;

// Without an owner, the keyword uses the instance that it is called on.
export function formatLimit(owner: Owner | undefined, keyword: string): KeywordDefinition {
    const comparison = FORMAT_LIMITS[keyword]!;
    function compile(this: Owner, limit: unknown, { format }: Loose) {
        const ajv = owner ?? this;
        const definition: Loose = ajv.opts.validateFormats && ajv.formats[format];
        if (definition && definition !== true && !definition.compare)
            throw new Error(`"${keyword}": format "${format}" does not define "compare" function`);
        const check: DataValidateFunction = data => {
            // The limit is parsed anew for each comparison.
            if (typeof limit === 'string') charge(32 + ((limit.length + data.length) >> 1));
            const order = typeof limit === 'string' ? definition?.compare?.(data, limit) : null;
            if (
                order === undefined ||
                limit === undefined ||
                (order !== null && comparison.includes(order < 0 ? '<' : order > 0 ? '>' : '='))
            )
                return true;
            check.errors = [
                { keyword, params: { comparison, limit }, ...(ajv.opts.messages && { message: `should be ${comparison} ${limit}` }) }
            ];
            return false;
        };
        return check;
    }
    // For a limit that comes from a $data reference.
    const validate: SchemaValidateFunction = function (this: Owner, limit, data, parentSchema) {
        const check = compile.call(this, limit, parentSchema);
        const valid = check(data);
        validate.errors = check.errors;
        return valid;
    };
    return { keyword, type: 'string', schemaType: 'string', dependencies: ['format'], $data: true, compile, validate };
}
