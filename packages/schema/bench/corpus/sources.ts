import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import type { Case, StoredSuite } from './index';

/** Downloads one suite's schemas, using the empty directory `dir` as scratch space. */
type Source = (id: string, dir: string) => StoredSuite | Promise<StoredSuite>;

interface Tool {
    name: string;
    inputSchema?: Case['schema'];
    outputSchema?: Case['schema'];
}

const PROTOCOL_REVISION = '2026-07-28';
const MCP_LICENSE = 'Apache-2.0 AND MIT';

const readJson = (...path: string[]) => JSON.parse(readFileSync(join(...path), 'utf8'));
const list = (...path: string[]) => readdirSync(join(...path)).sort();
const run = (cwd: string, command: string, ...args: string[]) => execFileSync(command, args, { cwd, encoding: 'utf8' }).trim();

function keepLicense(id: string, dir: string): void {
    const file = join(dir, 'LICENSE');
    if (existsSync(file)) copyFileSync(file, new URL(`./licenses/${id}.txt`, import.meta.url));
}

function clone(id: string, dir: string, url: string): { url: string; version: string } {
    run(dir, 'git', 'clone', '--quiet', '--depth=1', url, '.');
    keepLicense(id, dir);
    return { url, version: run(dir, 'git', 'rev-parse', 'HEAD') };
}

function toCases(tools: Tool[]): Case[] {
    return tools.flatMap(tool =>
        (['input', 'output'] as const).flatMap(kind => {
            const schema = tool[`${kind}Schema`];
            return schema ? [{ name: tool.name, kind, schema, valid: [], invalid: [] }] : [];
        })
    );
}

/** Speaks JSON-RPC directly, because an SDK client would reorder the schemas' keys. */
async function listTools(dir: string, args: string[], env?: Record<string, string>): Promise<Tool[]> {
    const server = spawn(process.execPath, args, {
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: dir, CI: '1', ...env },
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: 60_000
    });
    const send = (message: object) => server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    const clientInfo = { name: 'schema-corpus', version: '0.0.0' };
    const tools: Tool[] = [];
    try {
        send({
            id: 0,
            method: 'initialize',
            params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo }
        });
        for await (const line of createInterface(server.stdout)) {
            const { id, result, error } = JSON.parse(line);
            if (error) throw new Error(error.message);
            if (!result) continue;
            if (id === 0) send({ method: 'notifications/initialized' });
            else tools.push(...result.tools);
            if (id > 0 && !result.nextCursor) return tools;
            send({ id: id + 1, method: 'tools/list', params: { cursor: result.nextCursor } });
        }
        throw new Error(`${args[0]} exited before listing its tools`);
    } finally {
        server.kill('SIGKILL');
    }
}

function npm(name: string, pkg: string, options: { args?: string[]; env?: Record<string, string>; license?: string } = {}): Source {
    return async (id, dir) => {
        run(dir, 'npm', 'install', '--prefix=.', '--ignore-scripts', '--omit=optional', '--no-audit', '--loglevel=error', pkg);
        const root = join(dir, 'node_modules', pkg);
        const { version, license, bin } = readJson(root, 'package.json');
        keepLicense(id, root);
        const main = join(root, Object.values<string>(bin)[0]!);
        const cases = toCases(await listTools(dir, [main, ...(options.args ?? [])], options.env));
        const url = `https://www.npmjs.com/package/${pkg}`;
        return {
            id,
            name,
            source: { url, version, license: options.license ?? license, method: 'tools/list' },
            cases
        };
    };
}

export const sources: Record<string, Source> = {
    github(id, dir) {
        const origin = clone(id, dir, 'https://github.com/github/github-mcp-server');
        const snapshots = join(dir, 'pkg/github/__toolsnaps__');
        const cases: Case[] = [];
        for (const file of list(snapshots).filter(name => name.endsWith('.snap'))) {
            const tool: Tool = readJson(snapshots, file);
            for (const c of toCases([{ ...tool, name: file.replace('.snap', '') }])) {
                // Some tools have a second snapshot that repeats a schema from the first.
                if (!cases.some(seen => seen.name === tool.name && isDeepStrictEqual(seen.schema, c.schema))) cases.push(c);
            }
        }
        return {
            id,
            name: 'GitHub',
            source: { ...origin, license: 'MIT', method: 'tool snapshots in the repository' },
            cases
        };
    },

    playwright: npm('Playwright', '@playwright/mcp'),
    'chrome-devtools': npm('Chrome DevTools', 'chrome-devtools-mcp', {
        args: ['--no-usage-statistics'],
        env: { CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1' }
    }),
    xcodebuild: npm('XcodeBuildMCP', 'xcodebuildmcp', {
        args: ['mcp'],
        env: { XCODEBUILDMCP_SENTRY_DISABLED: 'true' }
    }),
    filesystem: npm('Filesystem', '@modelcontextprotocol/server-filesystem', {
        args: ['.'],
        license: MCP_LICENSE
    }),
    memory: npm('Memory', '@modelcontextprotocol/server-memory', { license: MCP_LICENSE }),

    'mcp-protocol'(id, dir) {
        const origin = clone(id, dir, 'https://github.com/modelcontextprotocol/modelcontextprotocol');
        const root = join(dir, 'schema', PROTOCOL_REVISION);
        const { $schema, $defs } = readJson(root, 'schema.json');
        const cases = list(root, 'examples').map(
            (name): Case => ({
                name,
                kind: 'protocol',
                schema: { $schema, $ref: `#/$defs/${name}` },
                valid: list(root, 'examples', name).map(file => readJson(root, 'examples', name, file)),
                invalid: []
            })
        );
        const method = `schema and examples of revision ${PROTOCOL_REVISION}`;
        return {
            id,
            name: 'MCP protocol',
            source: { ...origin, license: MCP_LICENSE, method },
            $defs,
            cases
        };
    }
};
