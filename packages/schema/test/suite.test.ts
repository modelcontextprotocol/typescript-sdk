import { describe, expect, it } from 'vitest';
import { formats } from '../src/formats.ts';
import { compile } from '../src/index.ts';
import { metaschemas } from '../src/metaschemas.ts';
import { knownFailures } from './suite/known-failures.ts';
import { dialects, loadSuite, TIERS } from './suite/load.ts';
import { prepare } from './suite/run.ts';
import { deepFreeze, ENGINES } from './support/helpers.ts';

const REQUIRED_TESTS = { '2020-12': 1402, '2019-09': 1372, 'draft-07': 1036, 'draft-06': 942 };

describe.each(dialects)('official suite, %s', dialect => {
    const cases = deepFreeze(loadSuite(dialect));

    it('loads every required test', () => {
        expect(cases.filter(c => c.tier === 'required').flatMap(c => c.tests)).toHaveLength(REQUIRED_TESTS[dialect]);
    });

    describe.each(ENGINES)('%s', engine => {
        describe.each(TIERS)('%s', tier => {
            const inTier = cases.filter(c => c.tier === tier);
            it.each([...new Set(inTier.map(c => c.file))])('%s', file => {
                const selected = inTier.filter(c => c.file === file);
                const failures = selected.flatMap(c => prepare({ compile, formats, metaschemas }, c, dialect, engine).run());
                const allowed = knownFailures(selected);
                expect(failures).toEqual(allowed.map(id => ({ id, reason: expect.any(String) })));
            });
        });
    });
});
