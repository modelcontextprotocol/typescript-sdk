// Regression test for https://github.com/modelcontextprotocol/typescript-sdk/issues/2605

import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { Client } from '../../src/client/index.js';
import { InMemoryTransport } from '../../src/inMemory.js';
import { Server } from '../../src/server/index.js';
import { ElicitRequestSchema, ListToolsRequestSchema } from '../../src/types.js';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

// About 800 KB each, so that retained schemas stand out from heap noise.
const largeSchema = () => ({ type: 'object' as const, properties: {}, examples: Array.from({ length: 100_000 }, () => 0) });

function heapUsed(): number {
    gc();
    return process.memoryUsage().heapUsed;
}

describe('Issue #2605: schemas that are no longer in use are freed', () => {
    test.each<[string, (client: Client, server: Server) => unknown]>([
        ['listTools()', client => client.listTools()],
        ['elicitInput()', (_client, server) => server.elicitInput({ message: 'Continue?', requestedSchema: largeSchema() })]
    ])('%s', async (_name, act) => {
        const server = new Server({ name: 'server', version: '1.0' }, { capabilities: { tools: {} } });
        server.setRequestHandler(ListToolsRequestSchema, () => ({
            tools: [{ name: 'tool', inputSchema: { type: 'object' }, outputSchema: largeSchema() }]
        }));
        const client = new Client({ name: 'client', version: '1.0' }, { capabilities: { elicitation: { form: {} } } });
        client.setRequestHandler(ElicitRequestSchema, () => ({ action: 'accept', content: {} }));
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

        await act(client, server);
        const before = heapUsed();
        for (let i = 0; i < 40; i++) await act(client, server);

        expect(heapUsed() - before).toBeLessThan(10_000_000);
        await client.close();
    });
});
