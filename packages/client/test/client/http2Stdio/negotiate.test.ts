import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { PipeInbox } from '../../../src/client/http2Stdio/inbox';
import type { LegacyQuiescePort } from '../../../src/client/http2Stdio/negotiate';
import { canSwitchNow, classifyDiscovery, IDLE_LEGACY, negotiateFraming } from '../../../src/client/http2Stdio/negotiate';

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

    it.each([-32_020, -32_021])('fails on recognized modern error %i', code => {
        expect(classifyDiscovery({ kind: 'rpc-error', code, message: 'modern' }, ALL).kind).toBe('fail');
    });

    it('falls back on an unrecognized discovery error', () => {
        expect(classifyDiscovery({ kind: 'rpc-error', code: -32_601, message: 'unknown' }, ALL)).toEqual({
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
});
