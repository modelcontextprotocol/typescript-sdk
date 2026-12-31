import { expect, test, vi } from 'vitest';

import * as publicSchemas from '../../src/types/schemas';
import { buildSchemas2025 } from '../../src/wire/rev2025-11-25/buildSchemas';
import { buildSchemas2026 } from '../../src/wire/rev2026-07-28/buildSchemas';

test.each([
    ['public', publicSchemas],
    ['2025-11-25', buildSchemas2025()],
    ['2026-07-28', buildSchemas2026()]
])('the %s schema rejects a non-JSON value with one issue and skips later refinements', (_name, { JSONValueSchema }) => {
    const refinement = vi.fn(() => true);
    for (const value of [undefined, Number.NaN, { a: undefined }, [{ a: undefined }]]) {
        expect(JSONValueSchema.refine(refinement).safeParse(value).error?.issues).toMatchObject([{ code: 'custom' }]);
    }
    expect(refinement).not.toHaveBeenCalled();
});
