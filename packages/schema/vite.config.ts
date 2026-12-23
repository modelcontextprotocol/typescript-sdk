import { defineConfig } from 'vitest/config';
import { sdkAliases } from './test/support/sdk.ts';

export default defineConfig({
    build: {
        target: 'es2022',
        minify: false,
        lib: {
            entry: ['src/index.ts', 'src/formats.ts', 'src/metaschemas.ts', 'src/mcp.ts'],
            formats: ['es']
        },
        rolldownOptions: { output: { chunkFileNames: 'chunk-[name].js' } }
    },
    test: { alias: sdkAliases('Node'), include: ['test/**/*.test.ts'] }
});
