import { expect, test, vi } from 'vitest';

vi.mock('../../src/wire/rev2025-11-25/buildSchemas', { spy: true });
vi.mock('../../src/wire/rev2026-07-28/buildSchemas', { spy: true });

test('importing the package builds no wire schemas', async () => {
    await import('../../src/index');

    const { buildSchemas2025 } = await import('../../src/wire/rev2025-11-25/buildSchemas');
    const { buildSchemas2026 } = await import('../../src/wire/rev2026-07-28/buildSchemas');
    expect(buildSchemas2025).not.toHaveBeenCalled();
    expect(buildSchemas2026).not.toHaveBeenCalled();
});
