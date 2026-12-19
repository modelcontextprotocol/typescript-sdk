import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { BuildOptions } from 'esbuild';
import { build } from 'esbuild';
import { beforeAll, describe, expect, test } from 'vitest';

import { ensureBuilt } from '../helpers/ensureBuilt';

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '../..');

async function bundleServer(contents: string, options?: BuildOptions): Promise<string> {
    const { outputFiles } = await build({
        stdin: { contents, resolveDir: pkgDir },
        bundle: true,
        format: 'esm',
        platform: 'node',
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

    test('a default McpServer bundle excludes OpenTelemetry', async () => {
        const bundle = await bundleServer(`
            import { McpServer } from '@modelcontextprotocol/server';
            export const server = new McpServer({ name: 'demo', version: '1.0.0' });
        `);

        expect(bundle).not.toMatch(/@opentelemetry\/api|openTelemetryInstrumentation/);
    });
});
