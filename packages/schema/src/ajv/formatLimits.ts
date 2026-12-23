// The format limits as custom keywords.
import type { Loose } from '../engine/types';
import { FORMAT_LIMITS, limitTest } from '../formatLimits';
import type { Host } from './host';
import type { DataValidateFunction, KeywordDefinition, SchemaValidateFunction } from './types';

type Owner = Pick<Host, 'opts' | 'formats'>;

// Without an owner, the keyword uses the instance that it is called on.
export function formatLimit(owner: Owner | undefined, keyword: string): KeywordDefinition {
    const comparison = FORMAT_LIMITS[keyword]!;
    function compile(this: Owner, limit: unknown, { format }: Loose) {
        const ajv = owner ?? this;
        const test = limitTest(keyword, format, ajv.opts.validateFormats && ajv.formats[format], limit as string);
        const check: DataValidateFunction = data => {
            if (typeof limit === 'string' ? test(data) : limit === undefined) return true;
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
