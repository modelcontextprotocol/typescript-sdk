import type { Loose } from '../engine/types';
import { FORMAT_LIMITS } from '../formatLimits';
import type { FormatMode, FormatName } from '../formats';
import { fullFormats } from '../formats';
import { fastFormats } from './fastFormats';
import { formatLimit } from './formatLimits';
import type { Format } from './types';

export interface FormatOptions {
    mode?: FormatMode;
    formats?: FormatName[];
    keywords?: boolean;
}
export type FormatsPluginOptions = FormatName[] | FormatOptions;
export type FormatsPlugin = typeof addFormats;

const formatFor = (name: FormatName, mode?: FormatMode) => (mode === 'fast' ? fastFormats : fullFormats)[name] as Format;

/** The equivalent of the ajv-formats plugin. With no options, it adds every format, `formatMinimum` and its siblings. */
export function addFormats<T extends Record<'formats' | 'addFormat' | 'addKeyword', Loose>>(ajv: T, options?: FormatsPluginOptions): T {
    const { mode, formats, keywords }: FormatOptions = Array.isArray(options) ? { formats: options } : (options ?? { keywords: true });
    if (formats === undefined) Object.assign(ajv.formats, mode === 'fast' ? fastFormats : fullFormats);
    else for (const name of formats) ajv.addFormat(name, formatFor(name, mode));
    // Only Ajv itself has RULES. This package's addKeyword recognises the names, as it does when ajv-formats adds them.
    if (keywords && 'RULES' in ajv) for (const name in FORMAT_LIMITS) ajv.addKeyword(formatLimit(ajv as Loose, name));
    else if (keywords) ajv.addKeyword({ keyword: Object.keys(FORMAT_LIMITS), code: undefined });
    return ajv;
}

addFormats.default = addFormats;

// Fastify looks for this name, so as not to add the formats a second time.
Object.defineProperty(addFormats, 'name', { value: 'formatsPlugin' });

addFormats.get = (name: FormatName, mode?: FormatMode): Format => {
    const format = formatFor(name, mode);
    if (!format) throw new Error(`Unknown format "${name}"`);
    return format;
};
