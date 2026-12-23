import { Agent, createServer, request, type IncomingMessage, type Server } from 'node:http';
import { McpServer } from '../../src/server/mcp.js';
import { StreamableHTTPServerTransport } from '../../src/server/streamableHttp.js';
import { listenOnRandomPort } from '../helpers/http.js';

const initialize = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '0' } }
});

describe.each(['POST', 'GET', 'resumed GET'])('connection handling of a %s stream', kind => {
    let mcpServer: McpServer;
    let server: Server;
    let agent: Agent;
    let url: URL;

    beforeEach(async () => {
        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => 'session',
            eventStore: { storeEvent: async () => 'event', replayEventsAfter: async () => 'stream' }
        });
        mcpServer = new McpServer({ name: 's', version: '0' });
        await mcpServer.connect(transport);
        server = createServer((req, res) => void transport.handleRequest(req, res));
        server.keepAliveTimeout = 7000;
        agent = new Agent({ keepAlive: true });
        url = await listenOnRandomPort(server);
    });

    afterEach(async () => {
        await mcpServer.close();
        agent.destroy();
        server.close();
    });

    function send(extraHeaders: Record<string, string>, body?: string): Promise<IncomingMessage> {
        const headers = { accept: 'application/json, text/event-stream', ...extraHeaders };
        return new Promise((resolve, reject) => {
            request(url, { method: body ? 'POST' : 'GET', headers, agent }, res => resolve(res.resume()))
                .on('error', reject)
                .end(body);
        });
    }

    async function openStream(connection: string): Promise<IncomingMessage> {
        const response = await send({ connection, 'content-type': 'application/json' }, initialize);
        if (kind === 'POST') return response;
        return send({ connection, 'mcp-session-id': 'session', ...(kind === 'resumed GET' && { 'last-event-id': 'event' }) });
    }

    it('follows a request to close the connection', async () => {
        const { headers } = await openStream('close');
        expect(headers).toMatchObject({ 'content-type': 'text/event-stream', connection: 'close' });
    });

    it('advertises the idle timeout of a connection it keeps open', async () => {
        const { headers } = await openStream('keep-alive');
        expect(headers).toMatchObject({ 'content-type': 'text/event-stream', connection: 'keep-alive', 'keep-alive': 'timeout=7' });
    });
});
