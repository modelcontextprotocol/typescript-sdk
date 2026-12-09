import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { BuildOptions } from 'esbuild';
import { build } from 'esbuild';
import { beforeAll, describe, expect, test } from 'vitest';

import { ensureBuilt } from '../helpers/ensureBuilt';

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '../..');

/** Bundles an app that uses only `name` from the built package, the way a consumer's bundler would. */
async function bundleUsing(name: string, options?: BuildOptions): Promise<string> {
    const { outputFiles } = await build({
        stdin: { contents: `export { ${name} } from '@modelcontextprotocol/client';`, resolveDir: pkgDir },
        bundle: true,
        format: 'esm',
        platform: 'browser',
        tsconfigRaw: {},
        ...options,
        write: false
    });
    return outputFiles[0]!.text;
}

describe('tree shaking (built dist, bundled with esbuild)', () => {
    beforeAll(async () => {
        await ensureBuilt(join(pkgDir, '../core'));
        await ensureBuilt(pkgDir);
    }, 180_000);

    test('a browser app that uses only Protocol gets no Client, JSON Schema validator or OpenTelemetry', async () => {
        const bundle = await bundleUsing('Protocol');
        expect(bundle).toMatch(/\bProtocol = class\b/);
        expect(bundle).not.toMatch(/\bClient = class\b/);
        expect(bundle).not.toMatch(/cfWorkerProvider|@opentelemetry\/api/);
    });

    test('Client is dropped on its own merits, not only because of the chunk it lands in', async () => {
        expect(await bundleUsing('Protocol', { ignoreAnnotations: true })).not.toMatch(/\bClient = class\b/);
    });

    test('a browser app that uses only Protocol gets none of the lookup tables it does not use', async () => {
        const bundle = await bundleUsing('Protocol');
        expect(bundle).not.toMatch(/^var (specTypeSchemas|isSpecType|inputRequired|PROPERTY_KEYS_BY_TYPE|INBOUND_VALIDATION_LADDER) =/m);
    });

    test('a browser app that uses Client still gets its JSON Schema validator', async () => {
        expect(await bundleUsing('Client')).toMatch(/\bCfWorkerJsonSchemaValidator = class\b/);
    });

    test.each(['Client', 'Protocol'])('a Workers app that uses only %s keeps the schema warm-up', async name => {
        expect(await bundleUsing(name, { conditions: ['workerd'] })).toMatch(/^preloadSchemas\(\);/m);
    });
});
