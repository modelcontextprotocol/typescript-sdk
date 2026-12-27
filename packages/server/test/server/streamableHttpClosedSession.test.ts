import { McpServer } from '../../src/server/mcp';
import type { ScopeChallengeHandler } from '../../src/server/scopeChallenge';
import type { WebStandardStreamableHTTPServerTransportOptions } from '../../src/server/streamableHttp';
import { WebStandardStreamableHTTPServerTransport } from '../../src/server/streamableHttp';

const url = 'http://localhost/mcp';
const headers = {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    'mcp-protocol-version': '2025-11-25',
    'mcp-session-id': 'session'
};

async function openSession(options: WebStandardStreamableHTTPServerTransportOptions, scopeChallenge?: ScopeChallengeHandler) {
    const tool = vi.fn(() => ({ content: [] }));
    const onerror = vi.fn();
    const server = new McpServer({ name: 'server', version: '1.0.0' });
    server.registerTool('tool', { scopeChallenge }, tool);
    server.server.onerror = onerror;
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => 'session', ...options });
    await server.connect(transport);

    const post = (id: number, method: string, params: object) =>
        transport.handleRequest(
            new Request(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })
        );
    const initialized = await post(1, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'client', version: '1.0.0' }
    });
    await initialized.text();

    return {
        tool,
        onerror,
        callTool: () => post(2, 'tools/call', { name: 'tool' }),
        end: () => transport.handleRequest(new Request(url, { method: 'DELETE', headers }))
    };
}

async function expectToolCallRefused(session: Awaited<ReturnType<typeof openSession>>) {
    const pending = session.callTool();
    // Long enough for a wrongly dispatched call to reach the tool.
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(session.tool).not.toHaveBeenCalled();

    const response = await pending;
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: -32_001, message: 'Session not found' } });
    expect(session.onerror).not.toHaveBeenCalled();
}

describe('a session deleted before its request is dispatched', () => {
    it.each([
        { mode: 'SSE', enableJsonResponse: false },
        { mode: 'JSON', enableJsonResponse: true }
    ])('answers 404 when deleted during a scope check that passes ($mode)', async ({ enableJsonResponse }) => {
        const session = await openSession({ enableJsonResponse }, async (): Promise<undefined> => {
            await session.end();
        });

        await expectToolCallRefused(session);
    });

    it('answers 404 rather than asking for more scopes', async () => {
        const scopeChallenge: ScopeChallengeHandler = async () => {
            await session.end();
            return { scopes: ['write'] };
        };
        const session = await openSession({}, scopeChallenge);

        await expectToolCallRefused(session);
    });

    it('answers 404 when deleted while the priming event is stored', async () => {
        const storeEvent = vi.fn(async () => 'event');
        const session = await openSession({ eventStore: { storeEvent, replayEventsAfter: async () => 'stream' } });
        storeEvent.mockImplementationOnce(async () => {
            await session.end();
            return 'event';
        });

        await expectToolCallRefused(session);
    });
});
