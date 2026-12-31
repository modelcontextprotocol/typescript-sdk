import { describe, expect, test } from 'vitest';

import * as publicSchemas from '../../src/types/schemas';
import { buildSchemas2025 } from '../../src/wire/rev2025-11-25/buildSchemas';
import { buildSchemas2026 } from '../../src/wire/rev2026-07-28/buildSchemas';

describe.each([
    ['public', publicSchemas],
    ['2025-11-25', buildSchemas2025()],
    ['2026-07-28', buildSchemas2026()]
])('%s schemas', (_name, { ImplementationSchema, ClientCapabilitiesSchema }) => {
    const icons = (items: unknown[]) => ImplementationSchema.safeParse({ name: 'a', version: '1', icons: items });
    const valid = Array.from({ length: 30 }, () => ({ src: 'icon.png' }));

    test('parse every item of a valid list', () => {
        expect(icons(valid.map(icon => ({ ...icon, unknown: 1 }))).data?.icons).toEqual(valid);
    });

    test('find an invalid last item', () => {
        expect(icons([...valid, 1]).error?.issues).toMatchObject([{ path: ['icons', 30] }]);
    });

    test('report the first ten issues of a list, and start afresh on the next parse', () => {
        expect(icons(valid.map(() => 1)).error?.issues).toHaveLength(10);
        expect(icons([1]).error?.issues).toHaveLength(1);
    });

    test('report the first ten issues of a record', () => {
        const experimental = Object.fromEntries(valid.map((_, i) => ['k' + i, 1]));
        expect(ClientCapabilitiesSchema.safeParse({ experimental }).error?.issues).toHaveLength(10);
    });
});
