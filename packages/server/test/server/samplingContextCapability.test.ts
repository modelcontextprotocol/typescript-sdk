import type { ClientCapabilities, JSONRPCMessage } from '@modelcontextprotocol/core-internal';
import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/core-internal';
import { SdkError, SdkErrorCode } from '@modelcontextprotocol/core-internal';

import { Server } from '../../src/server/server';

async function connectInitializedServer(capabilities: ClientCapabilities): Promise<{
    server: Server;
    samplingRequests: JSONRPCMessage[];
    close: () => Promise<void>;
}> {
    const server = new Server({ name: 'test-server', version: '1.0.0' }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const samplingRequests: JSONRPCMessage[] = [];

    await server.connect(serverTransport);
    await clientTransport.start();

    const initializeResponse = new Promise<void>(resolve => {
        clientTransport.onmessage = () => resolve();
    });
    await clientTransport.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
            protocolVersion: LATEST_PROTOCOL_VERSION,
            capabilities,
            clientInfo: { name: 'test-client', version: '1.0.0' }
        }
    });
    await initializeResponse;
    await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

    clientTransport.onmessage = async message => {
        if ('method' in message && message.method === 'sampling/createMessage' && 'id' in message) {
            samplingRequests.push(message);
            await clientTransport.send({
                jsonrpc: '2.0',
                id: message.id,
                result: {
                    model: 'test-model',
                    role: 'assistant',
                    stopReason: 'endTurn',
                    content: { type: 'text', text: 'ok' }
                }
            });
        }
    };

    return {
        server,
        samplingRequests,
        close: async () => {
            await server.close();
            await clientTransport.close();
        }
    };
}

describe('Server.createMessage sampling.context capability', () => {
    it('refuses includeContext thisServer/allServers when the client did not declare sampling.context', async () => {
        const { server, samplingRequests, close } = await connectInitializedServer({ sampling: {} });

        await expect(
            server.createMessage({
                messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }],
                maxTokens: 10,
                includeContext: 'thisServer'
            })
        ).rejects.toSatisfy((error: unknown) => error instanceof SdkError && error.code === SdkErrorCode.CapabilityNotSupported);

        await expect(
            server.createMessage({
                messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }],
                maxTokens: 10,
                includeContext: 'allServers'
            })
        ).rejects.toSatisfy((error: unknown) => error instanceof SdkError && error.code === SdkErrorCode.CapabilityNotSupported);

        expect(samplingRequests).toHaveLength(0);
        await close();
    });

    it('still allows includeContext none or omitted without sampling.context', async () => {
        const { server, samplingRequests, close } = await connectInitializedServer({ sampling: {} });

        await expect(
            server.createMessage({
                messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }],
                maxTokens: 10,
                includeContext: 'none'
            })
        ).resolves.toMatchObject({ model: 'test-model' });

        await expect(
            server.createMessage({
                messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }],
                maxTokens: 10
            })
        ).resolves.toMatchObject({ model: 'test-model' });

        expect(samplingRequests).toHaveLength(2);
        await close();
    });

    it('allows includeContext thisServer when the client declared sampling.context', async () => {
        const { server, samplingRequests, close } = await connectInitializedServer({ sampling: { context: {} } });

        await expect(
            server.createMessage({
                messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }],
                maxTokens: 10,
                includeContext: 'thisServer'
            })
        ).resolves.toMatchObject({ model: 'test-model' });

        expect(samplingRequests).toHaveLength(1);
        await close();
    });
});
