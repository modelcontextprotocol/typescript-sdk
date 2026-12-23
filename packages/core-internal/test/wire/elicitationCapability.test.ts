import { expect, test } from 'vitest';

import * as publicSchemas from '../../src/types/schemas';
import { buildSchemas2025 } from '../../src/wire/rev2025-11-25/buildSchemas';
import { buildSchemas2026 } from '../../src/wire/rev2026-07-28/buildSchemas';

test.each([
    ['public', publicSchemas],
    ['2025-11-25', buildSchemas2025()],
    ['2026-07-28', buildSchemas2026()]
])('the %s schema keeps every member of the elicitation capability', (_name, { ClientCapabilitiesSchema }) => {
    const elicitation = { form: { applyDefaults: true, a: 1 }, url: { b: [2] }, c: { d: 3 } };
    expect(ClientCapabilitiesSchema.parse({ elicitation })).toEqual({ elicitation });
});
