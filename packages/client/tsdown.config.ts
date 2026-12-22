import { defineConfig } from 'tsdown';

export default defineConfig({
    failOnWarn: 'ci-only',
    entry: [
        'src/index.ts',
        'src/stdio.ts',
        'src/ext/tasks/index.ts',
        'src/shimsNode.ts',
        'src/shimsWorkerd.ts',
        'src/shimsBrowser.ts',
        'src/validators/ajv.ts',
        'src/validators/cfWorker.ts',
        'src/ext/skills/index.ts',
        'src/ext/events/index.ts',
        'src/experimental/serverCard/index.ts'
    ],
    format: ['esm', 'cjs'],
    fixedExtension: true,
    outDir: 'dist',
    clean: true,
    sourcemap: true,
    target: 'esnext',
    platform: 'node',
    shims: true,
    // dd-trace looks for the Client class in dist/public-*.
    outputOptions: (_options, format) => ({
        chunkFileNames: ({ name }) => `${name === 'client' ? 'public' : '[name]'}-[hash].${format === 'cjs' ? 'cjs' : 'mjs'}`
    }),
    dts: {
        resolver: 'tsc',
        resolve: ['ajv', 'ajv-formats', 'json-schema-typed', 'jose'],
        compilerOptions: {
            baseUrl: '.',
            paths: {
                'fast-uri': ['../core-internal/src/validators/fastUriShim.d.ts'],
                '@modelcontextprotocol/core/ext/skills': ['../core/src/ext/skills/index.ts'],
                '@modelcontextprotocol/core/ext/events': ['../core/src/ext/events/index.ts'],
                '@modelcontextprotocol/core/ext/tasks': ['../core/src/ext/tasks/index.ts'],
                '@modelcontextprotocol/core-internal': ['../core-internal/src/index.ts'],
                '@modelcontextprotocol/core-internal/public': ['../core-internal/src/exports/public/index.ts'],
                '@modelcontextprotocol/core-internal/ext/skills': ['../core-internal/src/ext/skills/index.ts'],
                '@modelcontextprotocol/core-internal/ext/events': ['../core-internal/src/ext/events/index.ts'],
                '@modelcontextprotocol/core-internal/validators/ajv': ['../core-internal/src/validators/ajvProvider.ts'],
                '@modelcontextprotocol/core-internal/validators/cfWorker': ['../core-internal/src/validators/cfWorkerProvider.ts'],
                '@modelcontextprotocol/core/experimental/server-card': ['../core/src/experimental/serverCard/index.ts']
            }
        }
    },
    noExternal: ['@modelcontextprotocol/core-internal', 'ajv', 'ajv-formats', '@cfworker/json-schema'],
    // The schema modules live in @modelcontextprotocol/core (a real runtime dependency); the
    // bundled core-internal shims import them via the './internal' subpath, which must stay an
    // external import (explicit entry — the tsconfig paths alias would otherwise inline it).
    external: [
        '@modelcontextprotocol/client/_shims',
        '@modelcontextprotocol/core/internal',
        '@modelcontextprotocol/core/ext/skills',
        '@modelcontextprotocol/core/ext/events',
        '@modelcontextprotocol/core/ext/tasks',
        '@modelcontextprotocol/core/experimental/server-card'
    ]
});
