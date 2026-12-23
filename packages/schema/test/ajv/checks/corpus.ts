// Real MCP schemas and payloads, under each set of options.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cases, paths, SDK, type Case } from '../harness';
import { matrix } from './suite';

/** The part of a file's shared definitions that a schema uses. */
function reached(schema: unknown, $defs: any, found: any = {}) {
    for (const [, name = ''] of JSON.stringify(schema).matchAll(/"#\/\$defs\/([^"/]+)/g)) {
        if (!found[name]) reached((found[name] = $defs[name]), $defs, found);
    }
    return found;
}

export const corpus: { schema: any; valid: unknown[]; invalid: unknown[] }[] = readdirSync(paths.corpus)
    .filter(file => file.endsWith('.json'))
    .map(file => JSON.parse(readFileSync(join(paths.corpus, file), 'utf8')))
    .flatMap(({ cases, $defs }) => cases.map((c: any) => ($defs ? { ...c, schema: { ...c.schema, $defs: reached(c.schema, $defs) } } : c)));

export const corpusCases = (options: Case['options']) =>
    corpus.map(
        ({ schema, valid, invalid }): Case => ({
            dialect: /draft-07/.test(schema.$schema) ? 7 : 2020,
            options,
            schema,
            data: [...valid, ...invalid],
            ...(options === SDK && { warm: 1200 })
        })
    );

export const checks = Object.entries(matrix).map(([name, options]) => cases(name, corpusCases(options)));
