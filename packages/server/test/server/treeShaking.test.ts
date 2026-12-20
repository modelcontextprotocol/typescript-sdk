import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { BuildOptions, BuildResult } from 'esbuild';
import { build } from 'esbuild';
import { beforeAll, describe, expect, test } from 'vitest';

import { ensureBuilt } from '../helpers/ensureBuilt';

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '../..');

async function bundleServer(contents: string, options?: BuildOptions): Promise<BuildResult> {
    return build({
        stdin: { contents, resolveDir: pkgDir },
        bundle: true,
        format: 'esm',
        platform: 'node',
        tsconfigRaw: {},
        metafile: true,
        ...options,
        write: false
    });
}

describe('tree shaking (built dist, bundled with esbuild)', () => {
    beforeAll(async () => {
        await ensureBuilt(join(pkgDir, '../core'));
        await ensureBuilt(pkgDir);
    }, 180_000);

    test('a default McpServer bundle excludes OpenTelemetry', async () => {
        const result = await bundleServer(`
            import { McpServer } from '@modelcontextprotocol/server';
            export const server = new McpServer({ name: 'demo', version: '1.0.0' });
        `);
        const bundle = result.outputFiles![0]!.text;

        expect(bundle).not.toMatch(/@opentelemetry\/api|openTelemetryInstrumentation/);
        const openTelemetryBytes = Object.values(result.metafile!.outputs)
            .flatMap(output => Object.entries(output.inputs))
            .filter(([path]) => path.includes('@opentelemetry/api/'))
            .reduce((total, [, input]) => total + input.bytesInOutput, 0);
        expect(openTelemetryBytes).toBe(0);
    });
});
