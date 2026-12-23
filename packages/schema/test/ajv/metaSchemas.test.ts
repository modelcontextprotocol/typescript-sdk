// validateSchema skips the meta-schema for ordinary schemas. That shortcut must never change the result.
import { expect, test } from 'vitest';

import { classFor, oracle, ours } from './harness';

const scalars = [undefined, null, true, false, 0, 1, -1, 1.5, NaN, Infinity, '', 'a', 'a b', 'string', '#', '#a', 'a#', '('];
const once = [...scalars, {}, [], { type: 'nope' }, { $data: '1/a' }];
const values = [...once, ...once.flatMap(v => [[v], [v, v], { a: v }, { a: [v] }, { a: [v, v] }, { '(': v }])];

test.for([7, 2019, 2020] as const)('%s: every keyword with every kind of value', { timeout: 120_000 }, dialect => {
    for (const options of [{}, { allErrors: true, strict: false }, { $data: true }]) {
        const [ajv, lib] = [new (classFor(oracle, dialect))(options), new (classFor(ours, dialect))(options)];
        const keywords = new Set(Object.values(ajv.schemas).flatMap((entry: any) => Object.keys(entry.schema.properties ?? {})));
        expect(keywords.size).toBeGreaterThan(40);
        keywords.delete('$schema');
        const differing = [...keywords]
            .flatMap(keyword => values.flatMap(value => [{ [keyword]: value }, { properties: { a: { allOf: [{ [keyword]: value }] } } }]))
            .filter(
                schema =>
                    ajv.validateSchema(schema) !== lib.validateSchema(schema) || (!options.$data && ajv.errorsText() !== lib.errorsText())
            );
        expect(differing.slice(0, 20), JSON.stringify(options)).toEqual([]);
    }
});
