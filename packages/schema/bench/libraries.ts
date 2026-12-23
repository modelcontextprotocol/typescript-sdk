import type { Job } from './types';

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
const startup: Job['phase'][] = ['startup'];
const sdk = '@modelcontextprotocol/server';

const rows: [Library['id'], Library['label'], Library['kind'], Library['phases'], string?][] = [
    ['schema', 'schema', 'library', both],
    ['ajv', 'Ajv', 'library', both, 'ajv'],
    ['ajv-unoptimized', 'Ajv (`optimize: false`)', 'library', startup, 'ajv'],
    ['ata', 'ata', 'library', [], 'ata-validator'],
    ['typebox', 'TypeBox', 'library', both, 'typebox'],
    ['schema-no-eval', 'schema (no eval)', 'library', startup],
    ['pi-schema', 'pi-schema (no eval)', 'library', both, '@earendil-works/pi-schema'],
    ['ata-no-eval', 'ata (no eval)', 'library', both, 'ata-validator'],
    ['cfworker', 'cfworker (no eval)', 'library', both, '@cfworker/json-schema'],
    ['typebox-no-eval', 'TypeBox (no eval)', 'library', startup, 'typebox'],
    ['schema-mcp', '@modelcontextprotocol/schema/mcp', 'provider', [...both, 'precompile']],
    ['sdk-ajv', 'SDK Ajv provider', 'provider', both, sdk],
    ['sdk-cfworker', 'SDK cfworker provider', 'provider', both, sdk],
    ['none', 'no validation', 'baseline', []]
];

export const libraries: Library[] = rows.map(([id, label, kind, phases, name]) => ({
    id,
    label,
    kind,
    phases,
    package: name
}));
