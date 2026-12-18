// Compiles a small consumer against the BUILT declaration files with
// `skipLibCheck: false`, catching dangling type references that the dts
// bundler emits only as non-fatal warnings (its failOnWarn does not fail on
// MISSING_EXPORT). Run after `pnpm build:all`.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '..');
const dir = mkdtempSync(path.join(tmpdir(), 'dist-types-smoke-'));
try {
    writeFileSync(
        path.join(dir, 'consumer.ts'),
        [
            "import { Client } from '@modelcontextprotocol/client';",
            "import type { JsonSchemaType as ClientSchema } from '@modelcontextprotocol/client';",
            "import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';",
            "import { CfWorkerJsonSchemaValidator as ClientCf } from '@modelcontextprotocol/client/validators/cf-worker';",
            "import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';",
            "import { Http2StdioClientTransport } from '@modelcontextprotocol/client/http2Stdio';",
            "import { McpServer } from '@modelcontextprotocol/server';",
            "import { AjvJsonSchemaValidator as ServerAjv } from '@modelcontextprotocol/server/validators/ajv';",
            "import { CfWorkerJsonSchemaValidator as ServerCf } from '@modelcontextprotocol/server/validators/cf-worker';",
            "import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';",
            "import { serveHttp2Stdio } from '@modelcontextprotocol/server/http2Stdio';",
            "export const c = new Client({ name: 'smoke', version: '1.0.0' });",
            "export const s = new McpServer({ name: 'smoke', version: '1.0.0' });",
            'export type T = ClientSchema;',
            'export { AjvJsonSchemaValidator, ServerAjv, ClientCf, ServerCf, StdioClientTransport, Http2StdioClientTransport, StdioServerTransport, serveHttp2Stdio };',
            ''
        ].join('\n')
    );
    writeFileSync(
        path.join(dir, 'tsconfig.json'),
        JSON.stringify(
            {
                compilerOptions: {
                    strict: true,
                    noEmit: true,
                    skipLibCheck: false,
                    module: 'esnext',
                    moduleResolution: 'bundler',
                    target: 'es2022',
                    types: ['node'],
                    typeRoots: [path.join(repo, 'node_modules', '@types')],
                    paths: {
                        '@modelcontextprotocol/client': [path.join(repo, 'packages/client/dist/index.d.mts')],
                        '@modelcontextprotocol/client/validators/ajv': [path.join(repo, 'packages/client/dist/validators/ajv.d.mts')],
                        '@modelcontextprotocol/client/validators/cf-worker': [
                            path.join(repo, 'packages/client/dist/validators/cfWorker.d.mts')
                        ],
                        '@modelcontextprotocol/client/stdio': [path.join(repo, 'packages/client/dist/stdio.d.mts')],
                        '@modelcontextprotocol/client/http2Stdio': [path.join(repo, 'packages/client/dist/http2Stdio.d.mts')],
                        '@modelcontextprotocol/server': [path.join(repo, 'packages/server/dist/index.d.mts')],
                        '@modelcontextprotocol/server/validators/ajv': [path.join(repo, 'packages/server/dist/validators/ajv.d.mts')],
                        '@modelcontextprotocol/server/validators/cf-worker': [
                            path.join(repo, 'packages/server/dist/validators/cfWorker.d.mts')
                        ],
                        '@modelcontextprotocol/server/stdio': [path.join(repo, 'packages/server/dist/stdio.d.mts')],
                        '@modelcontextprotocol/server/http2Stdio': [path.join(repo, 'packages/server/dist/http2Stdio.d.mts')]
                    }
                },
                include: ['consumer.ts']
            },
            null,
            2
        )
    );
    execFileSync('pnpm', ['exec', 'tsc', '-p', dir], { cwd: repo, stdio: 'inherit' });
    console.log('dist-types smoke: clean (skipLibCheck: false)');

    // CommonJS consumer: resolves through the package `exports` map to the .d.cts files, which must not import ESM-only packages.
    const cjs = path.join(dir, 'cjs');
    mkdirSync(path.join(cjs, 'node_modules', '@modelcontextprotocol'), { recursive: true });
    for (const pkg of ['client', 'server']) {
        symlinkSync(path.join(repo, 'packages', pkg), path.join(cjs, 'node_modules', '@modelcontextprotocol', pkg), 'dir');
    }
    writeFileSync(
        path.join(cjs, 'consumer.cts'),
        [
            "import { Client } from '@modelcontextprotocol/client';",
            "import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';",
            "import { Http2StdioClientTransport } from '@modelcontextprotocol/client/http2Stdio';",
            "import { McpServer } from '@modelcontextprotocol/server';",
            "import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';",
            "import { serveHttp2Stdio } from '@modelcontextprotocol/server/http2Stdio';",
            "export const c = new Client({ name: 'smoke', version: '1.0.0' });",
            "export const s = new McpServer({ name: 'smoke', version: '1.0.0' });",
            'export { StdioClientTransport, Http2StdioClientTransport, StdioServerTransport, serveHttp2Stdio };',
            ''
        ].join('\n')
    );
    writeFileSync(
        path.join(cjs, 'tsconfig.json'),
        JSON.stringify(
            {
                compilerOptions: {
                    strict: true,
                    noEmit: true,
                    skipLibCheck: false,
                    module: 'node16',
                    moduleResolution: 'node16',
                    target: 'es2022',
                    types: ['node'],
                    typeRoots: [path.join(repo, 'node_modules', '@types')]
                },
                include: ['consumer.cts']
            },
            null,
            2
        )
    );
    execFileSync('pnpm', ['exec', 'tsc', '-p', cjs], { cwd: repo, stdio: 'inherit' });
    console.log('dist-types smoke (CommonJS consumer): clean (skipLibCheck: false)');
} finally {
    rmSync(dir, { recursive: true, force: true });
}
