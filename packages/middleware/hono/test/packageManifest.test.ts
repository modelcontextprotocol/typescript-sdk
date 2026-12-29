import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

interface PackageManifest {
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
}

const manifestPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as PackageManifest;

describe('package manifest', () => {
    // Regression test for https://github.com/modelcontextprotocol/typescript-sdk/issues/3331:
    // `@modelcontextprotocol/hono` must accept both Hono 4 (>=4.11.4) and Hono 5 as a peer
    // dependency without widening the shared workspace catalog used by `@modelcontextprotocol/node`.
    it('accepts Hono 4 (>=4.11.4) and Hono 5 as a peer dependency', () => {
        const range = manifest.peerDependencies?.hono;
        expect(range).toBeDefined();
        expect(range).toContain('^4.11.4');
        expect(range).toContain('^5.0.0');
    });

    it('does not declare hono as a regular dependency', () => {
        expect(manifest.dependencies ?? {}).not.toHaveProperty('hono');
    });
});
