// formatMinimum and its three siblings, from ajv-formats.
import { charge } from './engine/meter';
import type { Loose } from './engine/types';

export const FORMAT_LIMITS: Record<string, string> = {
    formatMaximum: '<=',
    formatMinimum: '>=',
    formatExclusiveMaximum: '<',
    formatExclusiveMinimum: '>'
};

export function limitTest(keyword: string, name: string, format: Loose, limit: string): (text: string) => boolean {
    if (format && format !== true && !format.compare) throw new Error(`"${keyword}": format "${name}" does not define "compare" function`);
    return text => {
        // The limit is parsed anew for each comparison.
        charge(32 + ((limit.length + text.length) >> 1));
        const order = format?.compare?.(text, limit);
        return order === undefined || FORMAT_LIMITS[keyword]!.includes(order < 0 ? '<' : order > 0 ? '>' : '=');
    };
}
