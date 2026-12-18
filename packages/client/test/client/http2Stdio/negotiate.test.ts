import { PassThrough } from 'node:stream';

import { SdkErrorCode } from '@modelcontextprotocol/core-internal';
import { describe, expect, it } from 'vitest';

import { PipeInbox } from '../../../src/client/http2Stdio/inbox';
import type { LegacyQuiescePort } from '../../../src/client/http2Stdio/negotiate';
import {
    canSwitchNow,
    classifyDiscovery,
    IDLE_LEGACY,
    negotiateFraming,
    startHttp2Session
} from '../../../src/client/http2Stdio/negotiate';
import { createPipeDuplex } from '../../../src/client/http2Stdio/pipe';

const MODERN = '2027-03-30';
const BOOTSTRAP = '2026-07-28';
const LEGACY = '2025-11-25';
const ALL = [MODERN, BOOTSTRAP, LEGACY];

const result = (supportedVersions: string[]) => ({ kind: 'result' as const, result: { supportedVersions } });

describe('classifyDiscovery', () => {
    it('switches when the server advertises 2027-03-30', () => {
        expect(classifyDiscovery(result([MODERN, BOOTSTRAP]), ALL)).toEqual({ kind: 'http2', version: MODERN });
    });

    it('stays on legacy framing when the newest mutual revision is 2026-07-28', () => {
        expect(classifyDiscovery(result([BOOTSTRAP, LEGACY]), ALL)).toEqual({ kind: 'legacy', reason: 'newest-mutual-is-legacy' });
    });

    it('fails on -32022 instead of falling back to initialize', () => {
        expect(classifyDiscovery({ kind: 'rpc-error', code: -32_022, message: 'nope' }, ALL).kind).toBe('fail');
    });

    it('upgrades to HTTP/2 on -32022 when error.data.supported lists 2027-03-30', () => {
        expect(classifyDiscovery({ kind: 'rpc-error', code: -32_022, message: 'unsupported', data: { supported: [MODERN] } }, ALL)).toEqual(
            { kind: 'http2', version: MODERN }
        );
    });

    it('stays on legacy framing on -32022 when the newest mutual revision is older than 2027-03-30', () => {
        expect(
            classifyDiscovery({ kind: 'rpc-error', code: -32_022, message: 'unsupported', data: { supported: [BOOTSTRAP, LEGACY] } }, ALL)
        ).toEqual({ kind: 'legacy', reason: 'newest-mutual-is-legacy' });
    });

    it('fails on -32022 when error.data.supported lists no mutual revision', () => {
        expect(
            classifyDiscovery({ kind: 'rpc-error', code: -32_022, message: 'unsupported', data: { supported: ['2028-01-01'] } }, ALL).kind
        ).toBe('fail');
        expect(
            classifyDiscovery({ kind: 'rpc-error', code: -32_022, message: 'unsupported', data: { supported: [MODERN] } }, [
                BOOTSTRAP,
                LEGACY
            ]).kind
        ).toBe('fail');
    });

    it('fails when a discovery result lists no mutual revision', () => {
        expect(classifyDiscovery(result([]), ALL).kind).toBe('fail');
        expect(classifyDiscovery(result(['2030-01-01']), ALL).kind).toBe('fail');
    });

    it.each([-32_020, -32_021])('fails on recognized modern error %i', code => {
        expect(classifyDiscovery({ kind: 'rpc-error', code, message: 'modern' }, ALL).kind).toBe('fail');
    });

    it.each([-32_601, -32_602])('falls back on an unrecognized discovery error %i', code => {
        expect(classifyDiscovery({ kind: 'rpc-error', code, message: 'unknown' }, ALL)).toEqual({
            kind: 'legacy',
            reason: 'no-usable-answer'
        });
    });

    it('treats a silent pipe as a legacy server', () => {
        expect(classifyDiscovery({ kind: 'timeout' }, ALL)).toEqual({ kind: 'legacy', reason: 'no-usable-answer' });
    });

    it('fails when the client offers no legacy revision to fall back to', () => {
        expect(classifyDiscovery({ kind: 'timeout' }, [MODERN]).kind).toBe('fail');
        expect(classifyDiscovery(result([BOOTSTRAP]), [MODERN]).kind).toBe('fail');
    });

    it('treats an unusable reply as legacy evidence', () => {
        expect(classifyDiscovery({ kind: 'unusable', error: new Error('bad') }, ALL)).toEqual({
            kind: 'legacy',
            reason: 'no-usable-answer'
        });
    });
});

describe('canSwitchNow', () => {
    const port = (open: number, cancelCloses: boolean): LegacyQuiescePort => ({
        async drain() {},
        openSubscriptions: () => open,
        async cancelSubscriptions() {
            return cancelCloses;
        }
    });

    it('switches when nothing is outstanding', async () => {
        expect(await canSwitchNow(IDLE_LEGACY, 50)).toBe(true);
    });

    it('switches after the open subscriptions close', async () => {
        expect(await canSwitchNow(port(2, true), 50)).toBe(true);
    });

    it('stays on legacy framing when the cancellation deadline expires', async () => {
        expect(await canSwitchNow(port(2, false), 50)).toBe(false);
    });
});

type Pair = {
    inbox: PipeInbox;
    toServer: PassThrough;
    toClient: PassThrough;
    written: () => string;
};

function pair(): Pair {
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    let written = '';
    toServer.on('data', (chunk: Buffer) => (written += chunk.toString('utf8')));
    return { inbox: new PipeInbox(toClient), toServer, toClient, written: () => written };
}

describe('negotiateFraming', () => {
    it('sends the preface without probing when the client offers only 2027-03-30', async () => {
        const { inbox, toServer, written } = pair();
        const verdict = await negotiateFraming({ inbox, output: toServer, supportedVersions: [MODERN] });

        expect(verdict).toEqual({ kind: 'http2', version: MODERN });
        expect(written()).toBe('');
        inbox.detach();
    });

    it('probes with legacy server/discover, then switches on a 2027 advertisement', async () => {
        const { inbox, toServer, toClient, written } = pair();
        toServer.on('data', (chunk: Buffer) => {
            if (!chunk.toString('utf8').includes('server/discover')) return;
            toClient.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: 'http2-stdio-discover', result: { supportedVersions: [MODERN, BOOTSTRAP] } })}\n`
            );
        });

        const verdict = await negotiateFraming({ inbox, output: toServer, supportedVersions: ALL });

        expect(verdict).toEqual({ kind: 'http2', version: MODERN });
        const probe = JSON.parse(written().split('\n')[0]!) as {
            method: string;
            params: { _meta: Record<string, string> };
        };
        expect(probe.method).toBe('server/discover');
        expect(probe.params._meta['io.modelcontextprotocol/protocolVersion']).toBe(BOOTSTRAP);
        expect(written()).not.toContain('PRI * HTTP/2.0');
        inbox.detach();
    });

    it('stays on legacy framing without writing any preface when the server offers 2026 only', async () => {
        const { inbox, toServer, toClient, written } = pair();
        toServer.on('data', (chunk: Buffer) => {
            if (!chunk.toString('utf8').includes('server/discover')) return;
            toClient.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: 'http2-stdio-discover', result: { supportedVersions: [BOOTSTRAP] } })}\n`
            );
        });

        const verdict = await negotiateFraming({ inbox, output: toServer, supportedVersions: ALL });

        expect(verdict).toEqual({ kind: 'legacy', reason: 'newest-mutual-is-legacy' });
        expect(written()).not.toContain('PRI * HTTP/2.0');
        expect(written()).toContain('server/discover');
        inbox.detach();
    });

    it('stays legacy when an open subscription does not close before the switch', async () => {
        const { inbox, toServer, toClient } = pair();
        toServer.on('data', (chunk: Buffer) => {
            if (!chunk.toString('utf8').includes('server/discover')) return;
            toClient.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'http2-stdio-discover', result: { supportedVersions: [MODERN] } })}\n`);
        });

        const verdict = await negotiateFraming({
            inbox,
            output: toServer,
            supportedVersions: ALL,
            switchTimeoutMs: 20,
            quiesce: {
                async drain() {},
                openSubscriptions: () => 1,
                async cancelSubscriptions() {
                    return false;
                }
            }
        });

        expect(verdict).toEqual({ kind: 'legacy', reason: 'no-usable-answer' });
        inbox.detach();
    });

    it('upgrades after -32022 on the same pipes without writing a preface before the verdict', async () => {
        const { inbox, toServer, toClient, written } = pair();
        toServer.on('data', (chunk: Buffer) => {
            if (!chunk.toString('utf8').includes('server/discover')) return;
            toClient.write(
                `${JSON.stringify({
                    jsonrpc: '2.0',
                    id: 'http2-stdio-discover',
                    error: {
                        code: -32_022,
                        message: 'Unsupported protocol version: 2026-07-28 (supported: 2027-03-30)',
                        data: { supported: [MODERN], requested: BOOTSTRAP }
                    }
                })}\n`
            );
        });

        const verdict = await negotiateFraming({ inbox, output: toServer, supportedVersions: ALL });

        expect(verdict).toEqual({ kind: 'http2', version: MODERN });
        expect(written()).toContain('server/discover');
        expect(written()).not.toContain('PRI * HTTP/2.0');
        inbox.detach();
    });

    it('fails on -32022 listing no mutually supported revision', async () => {
        const { inbox, toServer, toClient } = pair();
        toServer.on('data', (chunk: Buffer) => {
            if (!chunk.toString('utf8').includes('server/discover')) return;
            toClient.write(
                `${JSON.stringify({
                    jsonrpc: '2.0',
                    id: 'http2-stdio-discover',
                    error: { code: -32_022, message: 'Unsupported', data: { supported: ['2028-01-01'] } }
                })}\n`
            );
        });

        const verdict = await negotiateFraming({ inbox, output: toServer, supportedVersions: ALL });

        expect(verdict.kind).toBe('fail');
        inbox.detach();
    });
});

describe('startHttp2Session', () => {
    it('reports a legacy JSON peer as version incompatibility', async () => {
        const toClient = new PassThrough();
        const toServer = new PassThrough();
        toServer.on('data', () => {
            toClient.write('{"jsonrpc":"2.0","id":1,"result":{}}\n');
        });
        const duplex = createPipeDuplex({ input: toClient, output: toServer });

        await expect(startHttp2Session(duplex, { settingsTimeoutMs: 200 })).rejects.toMatchObject({
            code: SdkErrorCode.EraNegotiationFailed
        });
    });

    it('reports a silent peer as a startup timeout', async () => {
        const toClient = new PassThrough();
        const toServer = new PassThrough();
        const duplex = createPipeDuplex({ input: toClient, output: toServer });

        await expect(startHttp2Session(duplex, { settingsTimeoutMs: 30 })).rejects.toMatchObject({
            code: SdkErrorCode.RequestTimeout
        });
    });

    it('accepts the server SETTINGS frame split across chunks', async () => {
        const toClient = new PassThrough();
        const toServer = new PassThrough();
        const duplex = createPipeDuplex({ input: toClient, output: toServer });
        const pending = startHttp2Session(duplex, { settingsTimeoutMs: 200 });
        const settings = Buffer.from([0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00]);

        toClient.write(settings.subarray(0, 4));
        process.nextTick(() => toClient.write(settings.subarray(4)));

        const session = await pending;
        session.close();
    });
});
