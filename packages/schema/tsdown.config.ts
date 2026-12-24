import type { UserConfig } from 'tsdown';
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

/** Lets packages that require these files of Ajv's load when this one is installed under its name. */
const STUBS = {
    'codegen.cjs': 'exports.operators = {}; exports.Name = class {}; exports._ = exports.str = () => new exports.Name();',
    'equal.cjs': `const differ = new (require('./index.cjs'))().compile({ type: 'array', uniqueItems: true });
exports.default = (a, b) => !differ([a, b]);`,
    'unsupported.cjs': `function unsupported() { throw new Error('Standalone code and JSON Type Definition are not supported by @modelcontextprotocol/schema'); }
module.exports = unsupported.default = unsupported;`
};

/** Puts a bundle that has one export inside a function, where V8 treats its functions and constants as fixed even after rebundling. */
const enclose = {
    name: 'enclose',
    renderChunk(code: string, { fileName }: { fileName: string }) {
        const [, body, name] = /^(.*)\nexport \{ (\w+) \};\s*$/s.exec(code) ?? [];
        if (!name || !fileName.endsWith('.mjs')) return null;
        // Lines keep their numbers, so the source map still holds.
        return { code: `export const ${name} = /* @__PURE__ */ (() => { ${body}\nreturn ${name}; })();\n`, map: null };
    }
};

const shared = {
    failOnWarn: 'ci-only',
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
    dts: {
        resolver: 'tsc'
    }
} satisfies UserConfig;

export default defineConfig([
    {
        ...shared,
        entry: {
            index: 'src/index.ts',
            2019: 'src/entries/draft2019.ts',
            2020: 'src/entries/draft2020.ts',
            formats: 'src/entries/formats.ts'
        },
        plugins: [
            {
                name: 'refs',
                generateBundle() {
                    for (const [name, source] of Object.entries(REFS)) this.emitFile({ type: 'asset', fileName: `refs/${name}`, source });
                    for (const [fileName, source] of Object.entries(STUBS)) this.emitFile({ type: 'asset', fileName, source });
                }
            }
        ]
    },
    // Built apart, because one file loads sooner than several.
    { ...shared, entry: { mcp: 'src/provider.ts' }, plugins: [enclose] }
]);
