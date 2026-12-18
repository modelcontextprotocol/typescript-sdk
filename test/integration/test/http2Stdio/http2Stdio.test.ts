/**
 * Node integration coverage for the HTTP/2-over-stdio prototype:
 * - `stderr` isolation during startup negotiation and HTTP/2 operation (SEP Conformance Plan item 9).
 * - Legacy fallback after `-32601`, `-32602` and discover timeout, and no-mutual `-32022` termination
 *   (SEP Conformance Plan item 7).
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { Duplex } from 'node:stream';

import { Client } from '@modelcontextprotocol/client';
import { Http2StdioClientTransport } from '@modelcontextprotocol/client/http2Stdio';
import { SdkErrorCode } from '@modelcontextprotocol/core-internal';
import { afterEach, describe, expect, it } from 'vitest';

const serverPath = path.resolve(__dirname, 'fixtures/server.ts');
const legacyServerPath = path.resolve(__dirname, 'fixtures/legacyServer.ts');
const drainServerPath = path.resolve(__dirname, 'fixtures/drainServer.ts');
const integrationRoot = path.resolve(__dirname, '../..');
const MODERN = '2027-03-30';

const clients: Client[] = [];
afterEach(async () => {
    await Promise.all(clients.splice(0).map(async client => client.close().catch(() => {})));
});

function clientOptions(overrides: { probeTimeoutMs?: number } = {}): ConstructorParameters<typeof Client>[1] {
    return {
        versionNegotiation: {
            mode: 'auto',
            ...(overrides.probeTimeoutMs !== undefined && { probe: { timeoutMs: overrides.probeTimeoutMs } })
        },
        supportedProtocolVersions: [MODERN, '2026-07-28', '2025-11-25']
    };
}

function track(client: Client): Client {
    clients.push(client);
    return client;
}

function pipeDuplex(input: Readable, output: Writable, capture: (chunk: Buffer) => void): Duplex {
    const duplex = new Duplex({
        read() {
            input.resume();
        },
        write(chunk: Buffer, _encoding, callback) {
            output.write(chunk, callback);
        },
        final(callback) {
            output.end(callback);
        }
    });
    input.on('data', (chunk: Buffer) => {
        capture(chunk);
        if (!duplex.push(chunk)) input.pause();
    });
    input.once('end', () => duplex.push(null));
    return Object.assign(duplex, { connecting: false, setNoDelay: () => {}, ref: () => {}, unref: () => {} });
}

function walkFrames(buffer: Buffer): { complete: boolean; trailing: number } {
    let offset = 0;
    while (offset + 9 <= buffer.length) {
        const length = buffer.readUIntBE(offset, 3);
        if (offset + 9 + length > buffer.length) return { complete: false, trailing: buffer.length - offset };
        offset += 9 + length;
    }
    return { complete: true, trailing: buffer.length - offset };
}

describe('stderr isolation', () => {
    it('keeps UTF-8 stderr logs off the protocol stream during negotiation and HTTP/2 operation', async () => {
        const child = spawn(process.execPath, ['--import', 'tsx', serverPath], {
            cwd: integrationRoot,
            stdio: ['pipe', 'pipe', 'pipe']
        });
        const stdoutChunks: Buffer[] = [];
        let stderrText = '';
        child.stderr.on('data', chunk => (stderrText += chunk.toString('utf8')));
        const exited = once(child, 'exit');

        const duplex = pipeDuplex(child.stdout, child.stdin, chunk => stdoutChunks.push(chunk));
        const session = http2.connect('http://mcp.stdio.invalid', {
            createConnection: () => duplex,
            settings: { enablePush: false }
        });
        try {
            await new Promise<void>((resolve, reject) => {
                session.once('remoteSettings', () => resolve());
                session.once('error', reject);
            });

            const reply = await new Promise<string>((resolve, reject) => {
                const request = session.request({
                    ':method': 'POST',
                    ':scheme': 'http',
                    ':authority': 'mcp.stdio.invalid',
                    ':path': '/',
                    'content-type': 'application/json',
                    accept: 'application/json, text/event-stream',
                    'mcp-protocol-version': MODERN,
                    'mcp-method': 'tools/call',
                    'mcp-name': 'echo'
                });
                let text = '';
                request.on('response', headers => {
                    if (headers[':status'] !== 200) reject(new Error(`unexpected status ${headers[':status']}`));
                });
                request.on('data', chunk => (text += chunk));
                request.on('end', () => resolve(text));
                request.on('error', reject);
                request.end(
                    JSON.stringify({
                        jsonrpc: '2.0',
                        id: 1,
                        method: 'tools/call',
                        params: {
                            name: 'echo',
                            arguments: { text: 'stderr isolation' },
                            _meta: {
                                'io.modelcontextprotocol/protocolVersion': MODERN,
                                'io.modelcontextprotocol/clientCapabilities': {}
                            }
                        }
                    })
                );
            });

            expect(reply).toContain('stderr isolation');
            expect(stderrText).toContain('启动');
            expect(stderrText).toContain('echo');
        } finally {
            session.close();
            child.stdin.end();
        }
        const [code] = await exited;

        const bytes = Buffer.concat(stdoutChunks);
        expect(walkFrames(bytes)).toEqual({ complete: true, trailing: 0 });
        expect(bytes.includes(Buffer.from('✓'))).toBe(false);
        expect(bytes.toString('utf8')).not.toContain('启动');
        expect(code).toBe(0);
    });

    it('delivers UTF-8 stderr logs through the client transport without protocol errors', async () => {
        const transport = new Http2StdioClientTransport({
            command: process.execPath,
            args: ['--import', 'tsx', serverPath],
            cwd: integrationRoot,
            stderr: 'pipe',
            settingsTimeoutMs: 5000
        });
        const errors: Error[] = [];
        let stderrText = '';
        transport.getStderr()?.on('data', chunk => (stderrText += chunk.toString('utf8')));
        const client = track(new Client({ name: 'stderr-client', version: '1.0.0' }, clientOptions()));
        client.onerror = error => errors.push(error);

        await client.connect(transport);
        const result = await client.callTool({ name: 'echo', arguments: { text: 'hello stderr' } });
        expect(result.content).toEqual([{ type: 'text', text: 'hello stderr' }]);
        expect(stderrText).toContain('启动');
        expect(stderrText).toContain('echo');
        expect(errors).toEqual([]);
    });

    it('serves concurrent calls while the server floods stderr past pipe buffering', async () => {
        const transport = new Http2StdioClientTransport({
            command: process.execPath,
            args: ['--import', 'tsx', serverPath],
            cwd: integrationRoot,
            stderr: 'pipe',
            settingsTimeoutMs: 5000
        });
        const errors: Error[] = [];
        let stderrBytes = 0;
        let stderrText = '';
        transport.getStderr()?.on('data', chunk => {
            stderrBytes += chunk.length;
            stderrText += chunk.toString('utf8');
        });
        const client = track(new Client({ name: 'stderr-flood-client', version: '1.0.0' }, clientOptions()));
        client.onerror = error => errors.push(error);

        await client.connect(transport);
        const flood = client.callTool({ name: 'floodStderr', arguments: { lines: 96 } });
        const echoes = await Promise.all(
            Array.from({ length: 8 }, (_, index) => client.callTool({ name: 'echo', arguments: { text: `during flood ${index}` } }))
        );
        const floodResult = await flood;

        expect(floodResult.content).toEqual([{ type: 'text', text: 'wrote 96' }]);
        for (const [index, reply] of echoes.entries()) {
            expect(reply.content).toEqual([{ type: 'text', text: `during flood ${index}` }]);
        }
        expect(errors).toEqual([]);
        expect(stderrBytes).toBeGreaterThan(128 * 1024);
        expect(stderrText).toContain('[fixture]');
        expect(stderrText).toContain('95');
        expect(stderrText).toContain('✓');

        await client.close();
        expect(transport.getPid()).toBeUndefined();
    });
});

describe('legacy fallback', () => {
    function legacyTransport(mode: string, extra: { env?: Record<string, string>; stderrText?: string[] } = {}) {
        const transport = new Http2StdioClientTransport({
            command: process.execPath,
            args: ['--import', 'tsx', legacyServerPath],
            cwd: integrationRoot,
            env: { LEGACY_DISCOVER_MODE: mode, ...extra.env },
            stderr: 'pipe',
            discoverTimeoutMs: mode === 'silent' ? 150 : 5000,
            settingsTimeoutMs: 2000
        });
        if (extra.stderrText) {
            const chunks = extra.stderrText;
            transport.getStderr()?.on('data', chunk => chunks.push(chunk.toString('utf8')));
        }
        return transport;
    }

    it.each(['method-not-found', 'invalid-params', 'silent'] as const)(
        'falls back to initialize on the same process after %s',
        async mode => {
            const stderrChunks: string[] = [];
            const transport = legacyTransport(mode, { stderrText: stderrChunks });
            const client = track(
                new Client({ name: `fallback-${mode}`, version: '1.0.0' }, clientOptions(mode === 'silent' ? { probeTimeoutMs: 150 } : {}))
            );

            await client.connect(transport);
            const result = await client.callTool({ name: 'echo', arguments: { text: `fallback ${mode}` } });
            expect(result.content).toEqual([{ type: 'text', text: `fallback ${mode}` }]);

            const stderrText = stderrChunks.join('');
            expect(stderrText.match(/\[legacy\] started/g)).toHaveLength(1);
        }
    );

    it('shuts down the child on -32022 listing no mutually supported revision', async () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'h2-stdio-legacy-'));
        const pidFile = path.join(dir, 'pid');
        try {
            const transport = legacyTransport('incompatible', { env: { LEGACY_PID_FILE: pidFile } });
            const client = track(new Client({ name: 'fallback-incompatible', version: '1.0.0' }, clientOptions()));

            await expect(client.connect(transport)).rejects.toMatchObject({ code: SdkErrorCode.EraNegotiationFailed });

            const pid = Number(readFileSync(pidFile, 'utf8'));
            expect(Number.isInteger(pid)).toBe(true);
            expect(() => process.kill(pid, 0)).toThrow();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('subscriptions/listen', () => {
    async function connectServer(name: string): Promise<Client> {
        const transport = new Http2StdioClientTransport({
            command: process.execPath,
            args: ['--import', 'tsx', serverPath],
            cwd: integrationRoot,
            stderr: 'pipe',
            settingsTimeoutMs: 5000
        });
        transport.getStderr()?.resume();
        const client = track(new Client({ name, version: '1.0.0' }, clientOptions()));
        await client.connect(transport);
        return client;
    }

    it('keeps a live listen stream while concurrent short requests complete', async () => {
        const client = await connectServer('listen-concurrency');
        const subscription = await client.listen({ toolsListChanged: true });
        expect(subscription.honoredFilter).toEqual({ toolsListChanged: true });

        const texts = Array.from({ length: 8 }, (_, index) => `short-${index}`);
        const results = await Promise.all(texts.map(text => client.callTool({ name: 'echo', arguments: { text } })));
        expect(results.map(result => result.content)).toEqual(texts.map(text => [{ type: 'text', text }]));

        await subscription.close();
        await expect(subscription.closed).resolves.toBe('local');
    });

    it('closes a listen stream gracefully when the server ends subscriptions', async () => {
        const client = await connectServer('listen-graceful');
        const subscription = await client.listen({ toolsListChanged: true });

        const closing = await client.callTool({ name: 'gracefulClose', arguments: {} });
        expect(closing.content).toEqual([{ type: 'text', text: 'closing' }]);
        await expect(subscription.closed).resolves.toBe('graceful');
    });

    it('resets only the cancelled request while a listen stream stays open', async () => {
        const client = await connectServer('listen-reset');
        const subscription = await client.listen({ toolsListChanged: true });

        const controller = new AbortController();
        const parked = client.callTool(
            { name: 'park', arguments: {} },
            { signal: controller.signal, onprogress: () => controller.abort(new Error('cancel park')) }
        );
        await expect(parked).rejects.toBeTruthy();

        const after = await client.callTool({ name: 'echo', arguments: { text: 'after reset' } });
        expect(after.content).toEqual([{ type: 'text', text: 'after reset' }]);

        await subscription.close();
        await expect(subscription.closed).resolves.toBe('local');
    });
});

describe('unexpected exit', () => {
    it('does not replay a request when the child exits non-zero', async () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'h2-stdio-crash-'));
        const countFile = path.join(dir, 'count');
        try {
            const transport = new Http2StdioClientTransport({
                command: process.execPath,
                args: ['--import', 'tsx', serverPath],
                cwd: integrationRoot,
                env: { CRASH_COUNT_FILE: countFile },
                stderr: 'ignore',
                settingsTimeoutMs: 5000
            });
            const client = track(new Client({ name: 'crash-client', version: '1.0.0' }, clientOptions()));

            await client.connect(transport);
            await expect(client.callTool({ name: 'crash', arguments: {} })).rejects.toBeTruthy();
            expect(readFileSync(countFile, 'utf8')).toBe('1\n');

            await client.close();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('lifecycle drain', () => {
    it('drains a flooded stderr pipe through exit without a consumer', async () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'h2-stdio-drain-'));
        const marker = path.join(dir, 'marker');
        try {
            const transport = new Http2StdioClientTransport({
                command: process.execPath,
                args: ['--import', 'tsx', drainServerPath],
                cwd: integrationRoot,
                env: { DRAIN_MARKER_FILE: marker },
                stderr: 'pipe',
                settingsTimeoutMs: 5000
            });
            const client = track(new Client({ name: 'drain-client', version: '1.0.0' }, clientOptions()));

            await client.connect(transport);
            const result = await client.callTool({ name: 'echo', arguments: { text: 'before close' } });
            expect(result.content).toEqual([{ type: 'text', text: 'before close' }]);

            await client.close();
            expect(readFileSync(marker, 'utf8')).toBe('drained');
            expect(transport.getPid()).toBeUndefined();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
