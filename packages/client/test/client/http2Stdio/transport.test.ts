/**
 * Transport-level startup failure coverage (SEP Conformance Plan item 1): an incompatible (JSON-returning) or
 * silent child is shut down when negotiation cannot produce an HTTP/2 session.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { SdkErrorCode } from '@modelcontextprotocol/core-internal';
import { afterEach, describe, expect, it } from 'vitest';

import { Http2StdioClientTransport } from '../../../src/http2Stdio';

const MODERN = '2027-03-30';
const dirs: string[] = [];

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function pidFile(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'h2-stdio-start-'));
    dirs.push(dir);
    return path.join(dir, 'pid');
}

function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

function childScript(): string {
    // Write the pid, then run forever so only the transport's own teardown can end the process.
    return [
        'const fs = require("node:fs");',
        'fs.writeFileSync(process.env.PID_FILE, String(process.pid));',
        String.raw`process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }) + "\n");`,
        'setInterval(() => {}, 1000);'
    ].join(' ');
}

describe('Http2StdioClientTransport startup failures', () => {
    it('terminates a child that answers the preface with legacy JSON', async () => {
        const pidPath = pidFile();
        const transport = new Http2StdioClientTransport({
            command: process.execPath,
            args: ['-e', childScript()],
            env: { PID_FILE: pidPath },
            stderr: 'ignore',
            supportedVersions: [MODERN],
            settingsTimeoutMs: 500
        });

        await expect(transport.start()).rejects.toMatchObject({ code: SdkErrorCode.EraNegotiationFailed });

        const pid = Number(readFileSync(pidPath, 'utf8'));
        expect(Number.isInteger(pid)).toBe(true);
        expect(isAlive(pid)).toBe(false);
    });

    it('terminates a child that never sends SETTINGS', async () => {
        const pidPath = pidFile();
        const transport = new Http2StdioClientTransport({
            command: process.execPath,
            args: [
                '-e',
                'const fs = require("node:fs"); fs.writeFileSync(process.env.PID_FILE, String(process.pid)); setInterval(() => {}, 1000);'
            ],
            env: { PID_FILE: pidPath },
            stderr: 'ignore',
            supportedVersions: [MODERN],
            settingsTimeoutMs: 50
        });

        await expect(transport.start()).rejects.toMatchObject({ code: SdkErrorCode.RequestTimeout });

        const pid = Number(readFileSync(pidPath, 'utf8'));
        expect(Number.isInteger(pid)).toBe(true);
        expect(isAlive(pid)).toBe(false);
    });

    it('terminates a child that sends a truncated SETTINGS frame', async () => {
        const pidPath = pidFile();
        const transport = new Http2StdioClientTransport({
            command: process.execPath,
            args: [
                '-e',
                [
                    'const fs = require("node:fs");',
                    'fs.writeFileSync(process.env.PID_FILE, String(process.pid));',
                    'process.stdout.write(Buffer.from([0x00, 0x00, 0x00, 0x04, 0x00]));',
                    'process.stdin.resume();'
                ].join(' ')
            ],
            env: { PID_FILE: pidPath },
            stderr: 'ignore',
            supportedVersions: [MODERN],
            settingsTimeoutMs: 50
        });

        await expect(transport.start()).rejects.toMatchObject({ code: SdkErrorCode.RequestTimeout });

        const pid = Number(readFileSync(pidPath, 'utf8'));
        expect(Number.isInteger(pid)).toBe(true);
        expect(isAlive(pid)).toBe(false);
    });
});
