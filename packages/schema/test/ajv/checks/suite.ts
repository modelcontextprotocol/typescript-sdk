// The official test suite in every dialect, under each set of options.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Options } from 'ajv';
import { cases, oracle, paths, SDK, type Case, type Dialect } from '../harness';

// Compiling a meta-schema takes Ajv ten times as long as a typical schema, so only one row does it.
const quick = { strict: false, validateSchema: false };
export const matrix: Record<string, Options> = {
    sdk: SDK,
    defaults: {},
    'first error': quick,
    verbose: { ...SDK, verbose: true, strict: 'log' },
    fastify: {
        ...quick,
        coerceTypes: 'array',
        useDefaults: true,
        removeAdditional: true,
        addUsedSchema: false,
        uriResolver: new oracle.Ajv().opts.uriResolver
    },
    mutating: { ...SDK, coerceTypes: true, useDefaults: 'empty', removeAdditional: 'failing' }
};

function compatible(range: string | undefined, dialect: Dialect) {
    let result = true;
    for (const term of range?.split(',') ?? []) {
        const version = Number(term.replace(/\D/g, ''));
        result = term[0] === '<' ? dialect <= version : term[0] === '=' ? dialect === version : dialect >= version;
        if (dialect <= version) break;
    }
    return result;
}

export const groups = readdirSync(paths.suite, { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('.json'))
    .sort()
    .flatMap(file => JSON.parse(readFileSync(join(paths.suite, file), 'utf8')).tests.map((group: any) => ({ ...group, file })));

export const suiteCases = (dialect: Dialect, options: Options, from = groups): Case[] =>
    from
        .filter(group => compatible(group.compatibility, dialect))
        .map(({ schema, tests, tags, externalSchemas }) => ({
            dialect,
            options: tags?.includes('format-annotation') ? { ...options, validateFormats: false } : options,
            schema:
                dialect === 6 && typeof schema === 'object' ? { $schema: 'http://json-schema.org/draft-06/schema#', ...schema } : schema,
            ...(externalSchemas && { external: externalSchemas }),
            data: tests.map((test: any) => test.data),
            expected: tests.map((test: any) => test.valid),
            ...(options === SDK && dialect === 2020 && { warm: 1200 })
        }));

export const checksFor = (dialect: Dialect) =>
    Object.entries(matrix).map(([name, options]) =>
        cases(`${dialect > 7 ? dialect : `draft-0${dialect}`}, ${name}`, suiteCases(dialect, options))
    );
export const checks = checksFor(2020);
