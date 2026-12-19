import type { JSONRPCMessage } from '@modelcontextprotocol/core-internal';
import { InMemoryTransport } from '@modelcontextprotocol/core-internal';

import { Client } from '../../src/client/client';

it('applies elicitation defaults to own fields of the content', async () => {
    const info = { name: 'test', version: '0' };
    const client = new Client(info, { capabilities: { elicitation: { form: { applyDefaults: true } } } });
    client.setRequestHandler('elicitation/create', () => ({ action: 'accept', content: {} }));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const reply = new Promise<JSONRPCMessage>(resolve => {
        serverSide.onmessage = message => {
            if (!('method' in message)) return resolve(message);
            if (!('id' in message)) return;
            void serverSide.send({
                jsonrpc: '2.0',
                id: message.id,
                result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: info }
            });
        };
    });
    await client.connect(clientSide);

    const inherited = {};
    const base: object = Object.getPrototypeOf(inherited);
    Object.defineProperty(base, 'inherited', { value: inherited, configurable: true, writable: true });
    onTestFinished(() => void Reflect.deleteProperty(base, 'inherited'));

    const nested = { type: 'object', properties: { extra: { default: 1 } } };
    const requestedSchema = {
        type: 'object',
        properties: { name: { type: 'string', default: 'a' } },
        anyOf: [{ type: 'object', properties: { inherited: nested } }]
    };
    await serverSide.send({ jsonrpc: '2.0', id: 1, method: 'elicitation/create', params: { message: 'm', requestedSchema } });

    expect(await reply).toMatchObject({ result: { content: { name: 'a' } } });
    expect(Object.keys(inherited)).toEqual([]);
});
