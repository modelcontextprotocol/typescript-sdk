import { readdirSync, readFileSync } from 'node:fs';

export const DIALECTS = { '2020-12': 2020, '2019-09': 2019, 'draft-07': 7, 'draft-06': 6 } as const;
export type Dialect = keyof typeof DIALECTS;
export const dialects = Object.keys(DIALECTS) as Dialect[];

/** Format assertion is optional in every dialect, but large enough to count by itself. */
export const TIERS = ['required', 'format', 'optional'] as const;
export type Tier = (typeof TIERS)[number];

export type SuiteSchema = boolean | Record<string, unknown>;

export interface SuiteCase {
    file: string;
    tier: Tier;
    description: string;
    compatibility?: string;
    tags?: string[];
    schema: SuiteSchema;
    externalSchemas?: Record<string, SuiteSchema>;
    tests: { description: string; data: unknown; valid: boolean }[];
}

// The algorithm from the suite's README.
function isCompatible(compatibility: string | undefined, release: number): boolean {
    let compatible = true;
    for (const constraint of compatibility?.split(',') ?? []) {
        const version = Number(constraint.replace(/^<?=/, ''));
        if (constraint.startsWith('<=')) compatible = release <= version;
        else if (constraint.startsWith('=')) compatible = release === version;
        else compatible = release >= version;
        if (release <= version) break;
    }
    return compatible;
}

export function loadSuite(dialect: Dialect): SuiteCase[] {
    const root = new URL('vendor/', import.meta.url);
    const cases: SuiteCase[] = [];
    for (const directory of ['', 'optional/']) {
        for (const name of readdirSync(new URL(directory, root)).toSorted()) {
            if (!name.endsWith('.json')) continue;
            const file = directory + name;
            const { tests } = JSON.parse(readFileSync(new URL(file, root), 'utf8')) as {
                tests: SuiteCase[];
            };
            for (const test of tests) {
                if (!isCompatible(test.compatibility, DIALECTS[dialect])) continue;
                const tier = directory ? 'optional' : test.tags?.includes('format-assertion') ? 'format' : 'required';
                cases.push({ ...test, file, tier });
            }
        }
    }
    return cases;
}
