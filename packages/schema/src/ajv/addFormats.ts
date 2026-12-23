import type { FormatMode, FormatName } from '../formats';
import { fastFormats, formatNames, fullFormats } from '../formats';
import type { AjvCore } from './core';
import { FORMAT_LIMITS } from './formatLimits';
import type { Format, KeywordDefinition } from './types';

export interface FormatOptions {
    mode?: FormatMode;
    formats?: FormatName[];
    keywords?: boolean;
}
export type FormatsPluginOptions = FormatName[] | FormatOptions;
export type FormatsPlugin = typeof addFormats;

const formatFor = (name: FormatName, mode?: FormatMode) => (mode === 'fast' ? fastFormats : fullFormats)[name] as Format;

/** The equivalent of the ajv-formats plugin. With no options, it adds every format, `formatMinimum` and its siblings. */
export function addFormats<T extends AjvCore>(ajv: T, options?: FormatsPluginOptions): T {
    const {
        mode,
        formats = formatNames,
        keywords
    }: FormatOptions = Array.isArray(options) ? { formats: options } : (options ?? { keywords: true });
    if (formats === formatNames) Object.assign(ajv.formats, mode === 'fast' ? fastFormats : fullFormats);
    else for (const name of formats) ajv.addFormat(name, formatFor(name, mode));
    // Added the way ajv-formats adds them, which addKeyword recognises.
    if (keywords) ajv.addKeyword({ keyword: Object.keys(FORMAT_LIMITS), code: undefined } as KeywordDefinition);
    return ajv;
}

addFormats.default = addFormats;

addFormats.get = (name: FormatName, mode?: FormatMode): Format => {
    const format = formatFor(name, mode);
    if (!format) throw new Error(`Unknown format "${name}"`);
    return format;
};
