// The required cases of the official JSON Schema test suite, with and without generated code.
import { readdirSync, readFileSync } from 'node:fs';

import type { AnySchema } from '../../src/index';
import { Ajv, Ajv2019, Ajv2020 } from '../../src/index';
import { deepFreeze } from '../helpers';

interface Case {
    description: string;
    compatibility?: string;
    tags?: string[];
    schema: AnySchema;
    externalSchemas?: Record<string, AnySchema>;
    tests: { description: string; data: unknown; valid: boolean }[];
}

const vendor = new URL('vendor/', import.meta.url);
const files = readdirSync(vendor)
    .filter(name => name.endsWith('.json'))
    .map(name => ({ name, cases: JSON.parse(readFileSync(new URL(name, vendor), 'utf8')).tests as Case[] }));

function appliesTo(release: number, { compatibility, tags }: Case): boolean {
    let applies = true;
    for (const constraint of compatibility?.split(',') ?? []) {
        const limit = Number(constraint.replace(/^<?=/, ''));
        applies = constraint.startsWith('<=') ? release <= limit : constraint.startsWith('=') ? release === limit : release >= limit;
        if (release <= limit) break;
    }
    // Asserting formats is optional in every release.
    return applies && !tags?.includes('format-assertion');
}

// Like Ajv, and unlike draft-07 and draft-06, keywords beside a $ref apply.
const REF_SIBLINGS = [
    '$ref prevents a sibling $id from changing the base uri: $ref resolves to /definitions/base_foo, data does not validate',
    '$ref prevents a sibling $id from changing the base uri: $ref resolves to /definitions/base_foo, data validates',
    'ref overrides any sibling keywords: ref valid, maxItems ignored'
];

describe.each([
    { release: 2020, Class: Ajv2020, inverted: [] },
    { release: 2019, Class: Ajv2019, inverted: [] },
    { release: 7, Class: Ajv, inverted: REF_SIBLINGS },
    { release: 6, Class: Ajv, inverted: REF_SIBLINGS }
])('release $release', ({ release, Class, inverted }) => {
    const relevant = files.filter(({ cases }) => cases.some(c => appliesTo(release, c)));

    describe.each([
        { eval: false, allErrors: false },
        { eval: false, allErrors: true },
        { eval: 'always', allErrors: false },
        { eval: 'always', allErrors: true }
    ] as const)('eval $eval, allErrors $allErrors', options => {
        test.each(relevant)('$name', ({ cases }) => {
            for (const { description, schema, externalSchemas = {}, tests } of cases.filter(c => appliesTo(release, c))) {
                const ajv = new Class({ ...options, strict: false, validateSchema: false, logger: false });
                for (const [uri, external] of Object.entries(externalSchemas)) ajv.addSchema(deepFreeze(external), uri);
                const validate = ajv.compile(deepFreeze(schema));
                // Enough rounds for the engine to change strategy.
                for (let round = 0; round < 30; round++) {
                    for (const { description: example, data, valid } of tests) {
                        const name = `${description}: ${example}`;
                        const expected = valid !== (inverted as string[]).includes(name);
                        if (validate(deepFreeze(data)) !== expected) expect.fail(`${name}: expected ${expected} in round ${round}`);
                    }
                }
            }
        });
    });
});
