import { readdirSync, readFileSync } from 'node:fs';

export interface Case {
    name: string;
    kind: 'input' | 'output' | 'protocol';
    schema: Record<string, any>;
    valid: unknown[];
    invalid: unknown[];
}

export interface Suite {
    id: string;
    name: string;
    source: { url: string; version: string; license: string; method: string };
    cases: Case[];
}

/** On disk, the protocol schema's definitions are stored once instead of in every case. */
export interface StoredSuite extends Suite {
    $defs?: Record<string, unknown>;
}

export const dataDir = new URL('./data/', import.meta.url);

/** Makes a schema self-contained by copying in the definitions it can reach. */
export function withDefs(schema: Case['schema'], all: StoredSuite['$defs']): Case['schema'] {
    if (!all) return schema;
    const $defs: Record<string, unknown> = {};
    const queue: unknown[] = [schema];
    for (const next of queue) {
        for (const [, name = ''] of JSON.stringify(next).matchAll(/"\$ref":"#\/\$defs\/([^"/]+)"/g)) {
            if (!Object.hasOwn($defs, name)) queue.push(($defs[name] = all[name]));
        }
    }
    return JSON.parse(JSON.stringify({ ...schema, $defs }));
}

/** Every suite, largest first. */
export function loadCorpus(dir: URL = dataDir): Suite[] {
    return readdirSync(dir)
        .filter(file => file.endsWith('.json'))
        .map(file => {
            const { $defs, ...suite }: StoredSuite = JSON.parse(readFileSync(new URL(file, dir), 'utf8'));
            for (const c of suite.cases) c.schema = withDefs(c.schema, $defs);
            return suite;
        })
        .sort((a, b) => b.cases.length - a.cases.length || a.id.localeCompare(b.id));
}
