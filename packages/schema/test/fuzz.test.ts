import { Ajv } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { metaschemas } from '../src/metaschemas.ts';
import { fuzz, type FuzzOptions } from './fuzz/compare.ts';
import { reference } from './fuzz/reference.ts';
import { dialects, loadSuite } from './suite/load.ts';

function expectAgreement(options: FuzzOptions): void {
    const { valid, invalid, failures } = fuzz(options);
    expect(failures.join('\n')).toBe('');
    // A generator that only made one kind of value would prove nothing.
    expect(Math.min(valid, invalid) / (valid + invalid)).toBeGreaterThan(0.25);
}

describe.each(dialects)('random %s schemas', dialect => {
    it('have a reference validator that passes the official suite', () => {
        const wrong = loadSuite(dialect)
            .filter(({ tier, file }) => tier === 'required' && file !== 'vocabulary.json')
            .flatMap(({ schema, externalSchemas, description, tests }) => {
                const check = reference(schema, dialect, { ...metaschemas, ...externalSchemas });
                return tests.filter(test => check(test.data) !== test.valid).map(test => `${description} > ${test.description}`);
            });
        expect(wrong).toEqual([]);
    }, 60_000);

    it("get the reference validator's verdict from both engines", () => {
        expectAgreement({ dialect, seed: 1, schemas: dialect === '2020-12' ? 4000 : 1000 });
    }, 120_000);
});

it.each([
    ['2020-12', Ajv2020],
    ['draft-07', Ajv]
] as const)(
    "random %s schemas get Ajv's verdict from both engines",
    (dialect, Engine) => {
        const oracle = (schema: object) => {
            const ajv = new Engine({
                strict: false,
                meta: false,
                validateSchema: false,
                allErrors: true
            });
            // Ajv's tracking for unevaluated* throws on some of these schemas, and none of them needs it.
            ajv.opts.unevaluated = false;
            return ajv.compile(schema);
        };
        expectAgreement({ dialect, seed: 1, schemas: 1000, oracle });
    },
    120_000
);
