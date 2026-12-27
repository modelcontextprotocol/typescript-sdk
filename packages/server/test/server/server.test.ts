import type { CallToolResult, JSONRPCMessage, JSONRPCRequest } from '@modelcontextprotocol/core-internal';
import {
    InitializeResultSchema,
    InMemoryTransport,
    isJSONRPCResultResponse,
    LATEST_PROTOCOL_VERSION,
    SUPPORTED_PROTOCOL_VERSIONS
} from '@modelcontextprotocol/core-internal';
import { Server } from '../../src/server/server';

/** An older protocol version the server supports out of the box. */
const OLDER_SUPPORTED_VERSION = '2025-03-26';

/** A protocol version the server does not support. */
const UNSUPPORTED_VERSION = '1999-01-01';

/**
 * Connects the server to a fresh linked in-memory transport pair and drives the
 * initialize handshake from the client side, requesting `requestedVersion`.
 * Returns the protocol version the server responded with.
 */
async function initializeServer(server: Server, requestedVersion: string): Promise<string> {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);

    const responsePromise = new Promise<JSONRPCMessage>(resolve => {
        clientTransport.onmessage = msg => resolve(msg);
    });
    await clientTransport.start();

    const initializeRequest: JSONRPCRequest = {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
            protocolVersion: requestedVersion,
            capabilities: {},
            clientInfo: { name: 'test-client', version: '1.0.0' }
        }
    };
    await clientTransport.send(initializeRequest);

    const response = await responsePromise;
    if (!isJSONRPCResultResponse(response)) {
        throw new Error(`Expected a result response to initialize, got: ${JSON.stringify(response)}`);
    }
    return InitializeResultSchema.parse(response.result).protocolVersion;
}

describe('Server', () => {
    describe('_oninitialize', () => {
        it('should propagate negotiated protocol version to transport', async () => {
            const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: {} });

            const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

            const setProtocolVersion = vi.fn();
            (serverTransport as { setProtocolVersion?: (version: string) => void }).setProtocolVersion = setProtocolVersion;

            await server.connect(serverTransport);

            // Collect response from the server
            const responsePromise = new Promise<JSONRPCMessage>(resolve => {
                clientTransport.onmessage = msg => resolve(msg);
            });
            await clientTransport.start();

            // Send initialize request directly
            await clientTransport.send({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                    protocolVersion: LATEST_PROTOCOL_VERSION,
                    capabilities: {},
                    clientInfo: { name: 'test-client', version: '1.0.0' }
                }
            } as JSONRPCMessage);

            await responsePromise;

            expect(setProtocolVersion).toHaveBeenCalledWith(LATEST_PROTOCOL_VERSION);

            await server.close();
        });
    });

    describe('getNegotiatedProtocolVersion', () => {
        it('returns undefined before initialization', () => {
            const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: {} });

            expect(server.getNegotiatedProtocolVersion()).toBeUndefined();
        });

        it('returns the requested version after initialize when the server supports it', async () => {
            const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: {} });

            const respondedVersion = await initializeServer(server, LATEST_PROTOCOL_VERSION);

            expect(respondedVersion).toBe(LATEST_PROTOCOL_VERSION);
            expect(server.getNegotiatedProtocolVersion()).toBe(LATEST_PROTOCOL_VERSION);

            await server.close();
        });

        it('returns the older version when the client requests an older supported version', async () => {
            expect(SUPPORTED_PROTOCOL_VERSIONS).toContain(OLDER_SUPPORTED_VERSION);
            const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: {} });

            const respondedVersion = await initializeServer(server, OLDER_SUPPORTED_VERSION);

            expect(respondedVersion).toBe(OLDER_SUPPORTED_VERSION);
            expect(server.getNegotiatedProtocolVersion()).toBe(OLDER_SUPPORTED_VERSION);

            await server.close();
        });

        it('returns the fallback version when the client requests an unsupported version', async () => {
            expect(SUPPORTED_PROTOCOL_VERSIONS).not.toContain(UNSUPPORTED_VERSION);
            const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: {} });

            const respondedVersion = await initializeServer(server, UNSUPPORTED_VERSION);

            // The server falls back to its latest supported version and the getter reflects
            // the version it actually responded with, not the one the client asked for.
            expect(respondedVersion).toBe(LATEST_PROTOCOL_VERSION);
            expect(server.getNegotiatedProtocolVersion()).toBe(LATEST_PROTOCOL_VERSION);

            await server.close();
        });

        it('counter-offers only released versions when a draft revision is requested', async () => {
            // ORDERING PIN — counter-offer leak guard. The initialize accept
            // check and counter-offer are now ERA-AWARE: they consult only the
            // legacy (pre-2026-07-28) subset of `supportedProtocolVersions`,
            // because a 2026-07-28-or-later revision is never negotiated via
            // the legacy initialize handshake (it is only selected through
            // server/discover). This pin holds even after a future
            // LATEST/SUPPORTED constant bump adds a modern revision: the
            // counter-offer can never name it. The dual-era list arms live in
            // discover.test.ts ("era-aware counter-offer ordering").
            const DRAFT_REVISION = '2026-07-28';
            expect(SUPPORTED_PROTOCOL_VERSIONS).not.toContain(DRAFT_REVISION);
            const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: {} });

            const respondedVersion = await initializeServer(server, DRAFT_REVISION);

            expect(respondedVersion).toBe(LATEST_PROTOCOL_VERSION);
            expect(respondedVersion).not.toBe(DRAFT_REVISION);
            expect(server.getNegotiatedProtocolVersion()).toBe(LATEST_PROTOCOL_VERSION);

            await server.close();
        });
    });

    describe('tools/call handler-result validation (content default)', () => {
        // Pin for the v1-parity authoring affordance: content-less handler
        // results normalize to content: [] before era validation, on every
        // leg; other result families are not normalized.
        async function callToolOnServer(result: CallToolResult): Promise<JSONRPCMessage> {
            const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: { tools: {} } });
            server.setRequestHandler('tools/call', () => result);

            const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
            const received: JSONRPCMessage[] = [];
            clientTransport.onmessage = message => void received.push(message);
            await server.connect(serverTransport);
            await clientTransport.start();

            await clientTransport.send({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                    protocolVersion: LATEST_PROTOCOL_VERSION,
                    capabilities: {},
                    clientInfo: { name: 'test-client', version: '1.0.0' }
                }
            });
            await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
            await clientTransport.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: {} } });
            await new Promise(resolve => setTimeout(resolve, 10));
            await server.close();

            const response = received.find(message => (message as { id?: unknown }).id === 2);
            if (!response) {
                throw new Error('no tools/call response received');
            }
            return response;
        }

        it('defaults a structured-only handler result (no content) to content: [] on the wire (v1 parity)', async () => {
            // Runtime defaults structured-only results (v1 parity); the wire
            // stays spec-valid with content: [].
            const response = await callToolOnServer({ structuredContent: { ok: true } } as unknown as CallToolResult);

            const result = (response as { result?: { content?: unknown; structuredContent?: unknown } }).result;
            expect(result).toBeDefined();
            expect(result!.content).toEqual([]);
            expect(result!.structuredContent).toEqual({ ok: true });
        });

        it('does not normalize an array handler result — rejected loudly', async () => {
            const response = await callToolOnServer([{ type: 'text', text: 'hi' }] as unknown as CallToolResult);
            const error = (response as { error?: { code: number } }).error;
            expect(error).toBeDefined();
            expect(error!.code).toBe(-32602);
        });

        it('does not normalize a foreign-family body with an explicit content: undefined', async () => {
            const response = await callToolOnServer({
                task: { taskId: 't-1', status: 'working' },
                content: undefined
            } as unknown as CallToolResult);
            const error = (response as { error?: { code: number } }).error;
            expect(error).toBeDefined();
            expect(error!.code).toBe(-32602);
        });

        it('does not normalize a body carrying another result family — rejected loudly', async () => {
            const response = await callToolOnServer({
                inputRequests: { r1: { method: 'elicitation/create' } }
            } as unknown as CallToolResult);

            const error = (response as { error?: { code: number; message: string } }).error;
            expect(error).toBeDefined();
            expect(error!.code).toBe(-32602);
        });

        it('passes an authored-content result through to the wire', async () => {
            const response = await callToolOnServer({
                content: [{ type: 'text', text: 'hi' }],
                structuredContent: { ok: true }
            });

            if (!isJSONRPCResultResponse(response)) {
                throw new Error(`Expected a result response, got: ${JSON.stringify(response)}`);
            }
            const result = response.result as { content: unknown; structuredContent: unknown };
            expect(result.content).toEqual([{ type: 'text', text: 'hi' }]);
            expect(result.structuredContent).toEqual({ ok: true });
        });
    });

    describe('connect', () => {
        it('rejects while the instance is connected to a transport and leaves that connection in place', async () => {
            const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: {} });
            const [, first] = InMemoryTransport.createLinkedPair();
            const [, second] = InMemoryTransport.createLinkedPair();
            await server.connect(first);

            await expect(server.connect(second)).rejects.toMatchObject({
                code: 'ALREADY_CONNECTED',
                message:
                    'Use a separate Server instance per connection: this instance is already connected to a transport. To connect it to a new transport, call close() first.'
            });

            expect(server.transport).toBe(first);
            expect(second.onmessage).toBeUndefined();
        });

        it('connects again after close()', async () => {
            const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: {} });
            for (const requestedVersion of [LATEST_PROTOCOL_VERSION, OLDER_SUPPORTED_VERSION]) {
                expect(await initializeServer(server, requestedVersion)).toBe(requestedVersion);
                await server.close();
            }
        });
    });

    describe('resource subscription capabilities (#2545)', () => {
        async function connectServer(server: Server): Promise<void> {
            const [, serverTransport] = InMemoryTransport.createLinkedPair();
            await server.connect(serverTransport);
        }

        it('sendResourceUpdated throws without resources.subscribe', async () => {
            const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: { resources: { listChanged: true } } });
            await connectServer(server);

            await expect(server.sendResourceUpdated({ uri: 'test://resource' })).rejects.toThrow(/resource subscriptions/);
        });

        it('sendResourceListChanged works without resources.subscribe', async () => {
            const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: { resources: { listChanged: true } } });
            await connectServer(server);

            await expect(server.sendResourceListChanged()).resolves.toBeUndefined();
        });

        it('sendResourceUpdated succeeds when resources.subscribe is advertised', async () => {
            const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: { resources: { subscribe: true } } });
            await connectServer(server);

            await expect(server.sendResourceUpdated({ uri: 'test://resource' })).resolves.toBeUndefined();
        });

        it('setRequestHandler rejects resources/subscribe without the capability', () => {
            const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: { resources: { listChanged: true } } });

            expect(() => server.setRequestHandler('resources/subscribe', async () => ({}))).toThrow(/resource subscriptions/);
        });

        it('setRequestHandler rejects resources/unsubscribe without the capability', () => {
            const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: { resources: {} } });

            expect(() => server.setRequestHandler('resources/unsubscribe', async () => ({}))).toThrow(/resource subscriptions/);
        });

        it('setRequestHandler allows resources/subscribe when the capability is advertised', () => {
            const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: { resources: { subscribe: true } } });

            expect(() => server.setRequestHandler('resources/subscribe', async () => ({}))).not.toThrow();
        });
    });
});
