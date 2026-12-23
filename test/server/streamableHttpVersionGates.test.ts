import type { EventStore } from '../../src/server/webStandardStreamableHttp.js';
import { WebStandardStreamableHTTPServerTransport } from '../../src/server/webStandardStreamableHttp.js';
import { McpServer } from '../../src/server/mcp.js';
import type { JSONRPCMessage, MessageExtraInfo } from '../../src/types.js';

// The initialize body's protocolVersion is not checked against the supported list, unlike the header.
async function initialize(protocolVersion: string) {
    const events: JSONRPCMessage[] = [];
    const eventStore: EventStore = {
        storeEvent: async (_streamId, message) => String(events.push(message) - 1),
        replayEventsAfter: async () => {
            throw new Error('not used in these tests');
        }
    };
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => 'session', eventStore });
    await new McpServer({ name: 'test-server', version: '1.0.0' }).connect(transport);

    let extra: MessageExtraInfo | undefined;
    const dispatch = transport.onmessage;
    transport.onmessage = (message, messageExtra) => {
        extra = messageExtra;
        dispatch?.(message, messageExtra);
    };

    const response = await transport.handleRequest(
        new Request('http://localhost/mcp', {
            method: 'POST',
            headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: { protocolVersion, capabilities: {}, clientInfo: { name: 'test-client', version: '1.0.0' } }
            })
        })
    );
    const text = await response.text();
    await transport.close();
    return { status: response.status, text, extra };
}

describe('resumability gates use the protocol version in the initialize body', () => {
    it.each([
        ['2024-11-05', false],
        ['2025-06-18', false],
        ['2025-11-25', true],
        ['2099-01-01', false],
        ['draft', false]
    ])('%s enables priming events and close callbacks: %s', async (protocolVersion, enabled) => {
        const { status, text, extra } = await initialize(protocolVersion);

        expect(status).toBe(200);
        expect(text).toContain('"protocolVersion"');
        expect(/^data: $/m.test(text)).toBe(enabled);
        expect(extra?.closeSSEStream !== undefined).toBe(enabled);
        expect(extra?.closeStandaloneSSEStream !== undefined).toBe(enabled);
    });
});
