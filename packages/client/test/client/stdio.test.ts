import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { PassThrough } from 'node:stream';

import type { JSONRPCMessage } from '@modelcontextprotocol/core-internal';

import type { StdioServerParameters } from '../../src/client/stdio';
import { DEFAULT_INHERITED_ENV_VARS, StdioClientTransport } from '../../src/client/stdio';

// Configure default server parameters based on OS
// Uses 'more' command for Windows and 'tee' command for Unix/Linux
const getDefaultServerParameters = (): StdioServerParameters => {
    if (process.platform === 'win32') {
        return { command: 'more' };
    }
    return { command: '/usr/bin/tee' };
};

const serverParameters = getDefaultServerParameters();

test('should start then close cleanly', async () => {
    const client = new StdioClientTransport(serverParameters);
    client.onerror = error => {
        throw error;
    };

    let didClose = false;
    client.onclose = () => {
        didClose = true;
    };

    await client.start();
    expect(didClose).toBeFalsy();
    await client.close();
    expect(didClose).toBeTruthy();
});

describe('env name casing', () => {
    const originalPlatform = process.platform;

    afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        vi.unstubAllEnvs();
    });

    async function spawnAndReportEnv(platform: NodeJS.Platform, env: Record<string, string>): Promise<JSONRPCMessage> {
        // Node reads process.platform when spawning, so its Windows handling of duplicate names runs on any OS.
        Object.defineProperty(process, 'platform', { value: platform });
        const client = new StdioClientTransport({
            command: process.execPath,
            args: ['-p', `JSON.stringify({ jsonrpc: '2.0', method: 'env', params: process.env })`],
            env
        });
        const report = new Promise<JSONRPCMessage>(resolve => (client.onmessage = resolve));
        await client.start();
        return report.finally(() => client.close());
    }

    test.each(['PATH', 'Path', 'path'])('should let %s replace the inherited PATH on Windows', async name => {
        vi.stubEnv('PATH', 'inherited');

        const report = await spawnAndReportEnv('win32', { [name]: 'explicit', myToken: 'secret' });

        expect(report).toMatchObject({ params: { PATH: 'explicit', myToken: 'secret' } });
    });

    test.skipIf(originalPlatform === 'win32')('should keep Path and PATH separate on other platforms', async () => {
        vi.stubEnv('PATH', 'inherited');

        const report = await spawnAndReportEnv('linux', { Path: 'explicit' });

        expect(report).toMatchObject({ params: { PATH: 'inherited', Path: 'explicit' } });
    });
});

test('should read messages', async () => {
    const client = new StdioClientTransport(serverParameters);
    client.onerror = error => {
        throw error;
    };

    const messages: JSONRPCMessage[] = [
        {
            jsonrpc: '2.0',
            id: 1,
            method: 'ping'
        },
        {
            jsonrpc: '2.0',
            method: 'notifications/initialized'
        }
    ];

    const readMessages: JSONRPCMessage[] = [];
    const finished = new Promise<void>(resolve => {
        client.onmessage = message => {
            readMessages.push(message);

            if (JSON.stringify(message) === JSON.stringify(messages[1])) {
                resolve();
            }
        };
    });

    await client.start();
    await client.send(messages[0]!);
    await client.send(messages[1]!);
    await finished;
    expect(readMessages).toEqual(messages);

    await client.close();
});

test('should return child process pid', async () => {
    const client = new StdioClientTransport(serverParameters);

    await client.start();
    expect(client.pid).not.toBeNull();
    await client.close();
    expect(client.pid).toBeNull();
});

test('should respect custom maxBufferSize option', async () => {
    const client = new StdioClientTransport({
        command: 'node',
        args: ['-e', 'process.stdout.write(Buffer.alloc(200, 0x41))'],
        maxBufferSize: 100
    });

    const errorReceived = new Promise<Error>(resolve => {
        client.onerror = resolve;
    });
    const closed = new Promise<void>(resolve => {
        client.onclose = () => resolve();
    });

    await client.start();

    const error = await errorReceived;
    expect(error.message).toMatch(/ReadBuffer exceeded maximum size/);
    await closed;
});

test('should fire onerror and close when ReadBuffer overflows', async () => {
    const client = new StdioClientTransport({
        command: 'node',
        args: ['-e', 'process.stdout.write(Buffer.alloc(11 * 1024 * 1024, 0x41))']
    });

    const errorReceived = new Promise<Error>(resolve => {
        client.onerror = resolve;
    });
    const closed = new Promise<void>(resolve => {
        client.onclose = () => resolve();
    });

    await client.start();

    const error = await errorReceived;
    expect(error.message).toMatch(/ReadBuffer exceeded maximum size/);
    await closed;
});

test('_dispose releases the parent-side pipe handles even when a helper process holds the child stdio', async () => {
    // The rmcp-holding anatomy: the child exits, but a helper it spawned with
    // stdio: 'inherit' keeps the pipe write ends open. Awaiting 'exit' settles
    // disposal promptly — but without destroying the PARENT-side handles, the
    // flowing stdout read handle stays ref'd until the helper exits, pinning
    // the host's event loop (indefinitely for a daemon helper).
    const readyFile = `${tmpdir()}/mcp-dispose-ready-${process.pid}-${Date.now()}`;
    const HOLDING_SCRIPT = String.raw`
        const { spawn } = require('child_process');
        spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'inherit' });
        require('fs').writeFileSync(${JSON.stringify(readyFile)}, 'ready');
        process.stdin.on('end', () => process.exit(0));
        process.stdin.resume();
    `;
    const transport = new StdioClientTransport({ command: process.execPath, args: ['-e', HOLDING_SCRIPT] });
    await transport.start();
    // Wait until the grandchild actually exists and holds the inherited pipes
    // — disposing earlier would kill the child before its script even runs.
    while (!existsSync(readyFile)) await new Promise(resolve => setTimeout(resolve, 25));
    const proc = (transport as unknown as { _process: import('node:child_process').ChildProcess })._process;

    await (transport as unknown as { _dispose: () => Promise<void> })._dispose();

    // The child is confirmed gone AND the parent-side handles are released —
    // destroyed flags are the deterministic proxy for "nothing pins the loop".
    expect(proc.stdout?.destroyed).toBe(true);
    expect(proc.stdin?.destroyed).toBe(true);
}, 10_000);

test.each(['inherit', 'pipe'] as const)(
    'close() fires onclose when a process the server started still holds its stdio (stderr: %s)',
    async stderr => {
        // The helper is detached because on Windows a non-detached one dies with the server; it keeps the inherited pipes open.
        const readyFile = `${tmpdir()}/mcp-close-ready-${process.pid}-${Date.now()}`;
        const HOLDING_SCRIPT = String.raw`
        const { spawn } = require('child_process');
        const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'inherit', detached: true });
        require('fs').writeFileSync(${JSON.stringify(readyFile)}, String(helper.pid));
        process.stdin.on('end', () => process.exit(0));
        process.stdin.resume();
    `;
        const transport = new StdioClientTransport({ command: process.execPath, args: ['-e', HOLDING_SCRIPT], stderr });
        let closed = false;
        transport.onclose = () => {
            closed = true;
        };
        await transport.start();
        let helperPid = 0;
        while (!(helperPid > 0)) {
            await new Promise(resolve => setTimeout(resolve, 25));
            helperPid = existsSync(readyFile) ? Number(readFileSync(readyFile, 'utf8')) : 0;
        }

        try {
            await transport.close();
            expect(closed).toBe(true);
            if (stderr === 'pipe') {
                expect((transport.stderr as PassThrough).writableEnded).toBe(true);
            }
        } finally {
            try {
                process.kill(helperPid);
            } catch {
                // already gone
            }
            rmSync(readyFile, { force: true });
        }
    },
    10_000
);

test('DEFAULT_INHERITED_ENV_VARS matches the host platform', () => {
    if (process.platform === 'win32') {
        // Variables Windows tooling needs to resolve executables and shells.
        // Missing PATHEXT or COMSPEC causes spawn ENOENT for npm/git/etc.
        expect(DEFAULT_INHERITED_ENV_VARS).toEqual(
            expect.arrayContaining([
                'APPDATA',
                'COMSPEC',
                'HOMEDRIVE',
                'HOMEPATH',
                'LOCALAPPDATA',
                'PATH',
                'PATHEXT',
                'PROCESSOR_ARCHITECTURE',
                'PROGRAMDATA',
                'PROGRAMFILES',
                'PROGRAMFILES(X86)',
                'PROGRAMW6432',
                'SYSTEMDRIVE',
                'SYSTEMROOT',
                'TEMP',
                'USERNAME',
                'USERPROFILE',
                'WINDIR'
            ])
        );
    } else {
        expect(DEFAULT_INHERITED_ENV_VARS).toEqual(['HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER']);
    }
});
