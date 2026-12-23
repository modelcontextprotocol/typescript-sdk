import type { Job } from './types.ts';

export interface Library {
    /** The file name in `adapters/`. */
    id: string;
    label: string;
    kind: 'library' | 'provider' | 'baseline';
    /** When it compiles in the workerd scenarios. */
    phases: Job['phase'][];
    /** The library is left out, and reported as missing, unless this is installed or fetched. */
    package?: string;
}

const both: Job['phase'][] = ['startup', 'request'];
const request: Job['phase'][] = ['request'];
const sdk = '@modelcontextprotocol/server';

const rows: [Library['id'], Library['label'], Library['kind'], Library['phases'], string?][] = [
    ['schema', 'schema', 'library', both],
    ['ajv', 'Ajv', 'library', both, 'ajv'],
    ['ata', 'ata', 'library', [], 'ata-validator'],
    ['typebox', 'TypeBox', 'library', both, 'typebox'],
    ['schema-no-eval', 'schema (no eval)', 'library', []],
    ['pi-schema', 'pi-schema (no eval)', 'library', request, '@earendil-works/pi-schema'],
    ['ata-no-eval', 'ata (no eval)', 'library', request, 'ata-validator'],
    ['cfworker', 'cfworker (no eval)', 'library', request, '@cfworker/json-schema'],
    ['typebox-no-eval', 'TypeBox (no eval)', 'library', [], 'typebox'],
    ['schema-mcp', '@modelcontextprotocol/schema/mcp', 'provider', both],
    ['sdk-ajv', 'SDK Ajv provider', 'provider', request, sdk],
    ['sdk-cfworker', 'SDK cfworker provider', 'provider', request, sdk],
    ['none', 'no validation', 'baseline', request]
];

export const libraries: Library[] = rows.map(([id, label, kind, phases, name]) => ({
    id,
    label,
    kind,
    phases,
    package: name
}));
