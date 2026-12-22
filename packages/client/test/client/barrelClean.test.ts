import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, test } from 'vitest';

import { ensureBuilt } from '../helpers/ensureBuilt';

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '../..');
const distDir = join(pkgDir, 'dist');
const requireDist = createRequire(join(pkgDir, 'package.json'));
const NODE_ONLY = /\b(child_process|cross-spawn|node:stream|node:child_process)\b/;
// Anchored at start-of-line so JSDoc-example `from 'ajv'` strings in vendored chunks don't match.
const VALIDATOR_BACKEND_IMPORT = /^import[^\n]*?from\s+["'](?:ajv|ajv-formats|@cfworker\/json-schema)["']/m;
const ROOT_VALIDATOR_EXPORTS = ['AjvJsonSchemaValidator', 'CfWorkerJsonSchemaValidator', 'CfWorkerSchemaDraft'];
// The skills extension's shared schemas: a static, side-effect or dynamic import of the external subpath.
const CORE_SKILLS_IMPORT = /\b(?:from|import)\s*\(?\s*["']@modelcontextprotocol\/core\/ext\/skills["']/;
// The skills extension's own code (core-internal's `ext/skills`): the frontmatter parser and the entry builder.
const SKILLS_CODE = /\b(?:FrontmatterError|parseFrontmatterYaml|buildSkillEntry|skillEntryProblems)\b/;

/**
 * An ESM entry and every chunk it imports, following relative `from` and side-effect `import` specifiers, both
 * `./` and `../` (nested entries import `../../chunk.mjs`, and side-effect-only `import "../../chunk.mjs"`), with or
 * without a space before the quote (`from"./x.mjs"`). Same walker as the server package's barrelClean test.
 */
function moduleGraphOf(entryPath: string): string[] {
    const visited = new Set<string>();
    const queue = [entryPath];
    while (queue.length > 0) {
        const file = queue.shift()!;
        if (visited.has(file)) continue;
        visited.add(file);
        for (const m of readFileSync(file, 'utf8').matchAll(/\b(?:from|import)\s*["'](\.{1,2}\/[^"']+?\.mjs)["']/g)) {
            queue.push(join(dirname(file), m[1]!));
        }
    }
    return [...visited];
}

function rootExportBlockOf(content: string): string {
    const blocks = content.match(/(?:^|\n)export \{[\s\S]*?\};/g);
    expect(blocks).toBeTruthy();
    return blocks!.at(-1)!;
}

describe('@modelcontextprotocol/client root entry is browser-safe', () => {
    beforeAll(async () => {
        await ensureBuilt(pkgDir);
    }, 180_000);

    test('dist/index.mjs contains no process-spawning runtime imports', () => {
        const entry = join(distDir, 'index.mjs');
        expect(readFileSync(entry, 'utf8')).not.toMatch(NODE_ONLY);
    });

    test('chunks transitively imported by dist/index.mjs contain no process-spawning runtime imports', () => {
        const entry = join(distDir, 'index.mjs');
        for (const chunk of moduleGraphOf(entry)) {
            expect({ chunk, content: readFileSync(chunk, 'utf8') }).not.toEqual(
                expect.objectContaining({ content: expect.stringMatching(NODE_ONLY) })
            );
        }
    });

    test('dist/stdio.mjs exists and exports StdioClientTransport', () => {
        const stdio = readFileSync(join(distDir, 'stdio.mjs'), 'utf8');
        expect(stdio).toMatch(/\bStdioClientTransport\b/);
        expect(stdio).toMatch(/\bgetDefaultEnvironment\b/);
        expect(stdio).toMatch(/\bDEFAULT_INHERITED_ENV_VARS\b/);
    });

    test('runtime shims vendor default validator backends instead of requiring consumers to install them', () => {
        for (const shim of ['shimsNode.mjs', 'shimsWorkerd.mjs', 'shimsBrowser.mjs']) {
            const entry = join(distDir, shim);
            expect(readFileSync(entry, 'utf8')).not.toMatch(VALIDATOR_BACKEND_IMPORT);

            for (const chunk of moduleGraphOf(entry)) {
                expect({ chunk, content: readFileSync(chunk, 'utf8') }).not.toEqual(
                    expect.objectContaining({ content: expect.stringMatching(VALIDATOR_BACKEND_IMPORT) })
                );
            }
        }
    });

    test('CJS AJV validator subpath exposes Ajv at runtime', () => {
        const { Ajv, AjvJsonSchemaValidator, addFormats } = requireDist(
            './dist/validators/ajv.cjs'
        ) as typeof import('../../src/validators/ajv');

        const ajv = new Ajv({ strict: false, allErrors: true });
        addFormats(ajv);

        expect(new AjvJsonSchemaValidator(ajv)).toBeInstanceOf(AjvJsonSchemaValidator);
    });

    test('root declarations do not advertise validator provider classes', () => {
        for (const declaration of ['index.d.mts', 'index.d.cts']) {
            const rootExportBlock = rootExportBlockOf(readFileSync(join(distDir, declaration), 'utf8'));
            for (const symbol of ROOT_VALIDATOR_EXPORTS) {
                expect(rootExportBlock).not.toMatch(new RegExp(`\\b(?:type\\s+)?${symbol}\\b`));
            }
        }
    });
});

describe('@modelcontextprotocol/client root leaves the skills extension out', () => {
    beforeAll(async () => {
        await ensureBuilt(pkgDir);
    }, 180_000);

    test('the root entry does not export the skills extension', () => {
        expect(rootExportBlockOf(readFileSync(join(distDir, 'index.mjs'), 'utf8'))).not.toMatch(
            /\b(?:SkillsClient|SkillVerificationError)\b/
        );
    });

    test('dist/index.mjs and every chunk it imports carry no skills code and no @modelcontextprotocol/core/ext/skills import', () => {
        // Users who never import ext/skills must not load (or bundle) the frontmatter parser or the skills schemas.
        for (const file of moduleGraphOf(join(distDir, 'index.mjs'))) {
            const content = readFileSync(file, 'utf8');
            expect({ file, content }).not.toEqual(expect.objectContaining({ content: expect.stringMatching(CORE_SKILLS_IMPORT) }));
            expect({ file, content }).not.toEqual(expect.objectContaining({ content: expect.stringMatching(SKILLS_CODE) }));
        }
    });

    test('the ext/skills entry graph is where the skills code and the core/ext/skills import live (guards the patterns)', () => {
        const graph = moduleGraphOf(join(distDir, 'ext/skills/index.mjs')).map(file => readFileSync(file, 'utf8'));
        expect(graph.some(content => CORE_SKILLS_IMPORT.test(content))).toBe(true);
        expect(graph.some(content => SKILLS_CODE.test(content))).toBe(true);
    });
});

describe('@modelcontextprotocol/client root leaves the events extension out', () => {
    beforeAll(async () => {
        await ensureBuilt(pkgDir);
    }, 180_000);

    test('the root entry does not export the events extension', () => {
        expect(rootExportBlockOf(readFileSync(join(distDir, 'index.mjs'), 'utf8'))).not.toMatch(
            /\b(?:EventsClientExtension|NoCompatibleDeliveryModeError)\b/
        );
    });

    test('ext/events exports the events extension (guards the pattern)', () => {
        const exports = rootExportBlockOf(readFileSync(join(distDir, 'ext/events/index.mjs'), 'utf8'));
        expect(exports).toMatch(/\bEventsClientExtension\b/);
        expect(exports).toMatch(/\bNoCompatibleDeliveryModeError\b/);
    });
});

describe('@modelcontextprotocol/client chunk names', () => {
    beforeAll(async () => {
        await ensureBuilt(pkgDir);
    }, 180_000);

    test.each(['.mjs', '.cjs'])('Client is defined in public-*%s, where dd-trace looks for it', extension => {
        const files = readdirSync(distDir).filter(
            file => file.endsWith(extension) && /^var Client = class /m.test(readFileSync(join(distDir, file), 'utf8'))
        );
        expect(files).toEqual([expect.stringMatching(/^public-/)]);
    });
});

describe('@modelcontextprotocol/client experimental server-card subpath', () => {
    beforeAll(async () => {
        await ensureBuilt(pkgDir);
    }, 180_000);

    test('dist/experimental/serverCard/index.mjs exists, exports the helpers, and stays runtime-neutral', () => {
        const entry = join(distDir, 'experimental/serverCard/index.mjs');
        const content = readFileSync(entry, 'utf8');
        expect(content).toMatch(/\bdiscoverServerCards\b/);
        expect(content).toMatch(/\bfetchServerCard\b/);
        expect(content).toMatch(/\bresolveRemote\b/);
        // Clients read card URLs from AI Catalog entries and must never
        // construct them, so the hosting-side path suffix is not re-exported.
        expect(content).not.toMatch(/\bSERVER_CARD_PATH_SUFFIX\b/);
        expect(content).not.toMatch(NODE_ONLY);
        for (const chunk of moduleGraphOf(entry)) {
            expect({ chunk, content: readFileSync(chunk, 'utf8') }).not.toEqual(
                expect.objectContaining({ content: expect.stringMatching(NODE_ONLY) })
            );
        }
    });

    test('root declarations do not advertise the experimental server-card exports', () => {
        for (const declaration of ['index.d.mts', 'index.d.cts']) {
            const rootExportBlock = rootExportBlockOf(readFileSync(join(distDir, declaration), 'utf8'));
            for (const symbol of ['discoverServerCards', 'fetchServerCard', 'resolveRemote', 'reconcileServerCard', 'ServerCardError']) {
                expect(rootExportBlock).not.toMatch(new RegExp(`\\b(?:type\\s+)?${symbol}\\b`));
            }
        }
    });
});
