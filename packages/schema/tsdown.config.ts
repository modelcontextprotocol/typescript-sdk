import { defineConfig } from 'tsdown';

import metaSchemas from './src/ajv/meta/draft07.json' with { type: 'json' };

// As in Ajv, require() returns the default export, with the named exports as its properties.
const CALLABLE =
    'if (exports.default) module.exports = Object.defineProperties(exports.default, Object.getOwnPropertyDescriptors({ ...exports, __esModule: true }));';

const NEW_IN_DRAFT_07 = new Set(['$comment', 'readOnly', 'writeOnly', 'contentMediaType', 'contentEncoding', 'if', 'then', 'else']);

/** The meta-schemas that Ajv's users import from dist/refs. */
const REFS = {
    'json-schema-draft-07.json': JSON.stringify(metaSchemas[0]),
    'json-schema-draft-06.json': JSON.stringify(metaSchemas[0], (key, value) => (NEW_IN_DRAFT_07.has(key) ? undefined : value)).replaceAll(
        'draft-07',
        'draft-06'
    )
};

export default defineConfig({
    failOnWarn: 'ci-only',
    entry: {
        index: 'src/index.ts',
        2019: 'src/entries/draft2019.ts',
        2020: 'src/entries/draft2020.ts',
        formats: 'src/entries/formats.ts',
        mcp: 'src/provider.ts'
    },
    format: ['esm', 'cjs'],
    fixedExtension: true,
    outDir: 'dist',
    clean: true,
    sourcemap: true,
    target: 'esnext',
    platform: 'neutral',
    outputOptions: {
        exports: 'named',
        footer: chunk => (chunk.isEntry && chunk.fileName.endsWith('.cjs') ? CALLABLE : '')
    },
    plugins: [
        {
            name: 'refs',
            generateBundle() {
                for (const [name, source] of Object.entries(REFS)) this.emitFile({ type: 'asset', fileName: `refs/${name}`, source });
            }
        }
    ],
    dts: {
        resolver: 'tsc'
    }
});
