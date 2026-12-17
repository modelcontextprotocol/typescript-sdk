import type { JSONRPCMessage } from '../../src/types.js';

import type { EventStore } from '../../src/server/webStandardStreamableHttp.js';
import { WebStandardStreamableHTTPServerTransport } from '../../src/server/webStandardStreamableHttp.js';

function createStore(withLookup: boolean) {
    const events: { streamId: string; message: JSONRPCMessage }[] = [];
    const store: EventStore = {
        storeEvent: async (streamId, message) => String(events.push({ streamId, message }) - 1),
        async replayEventsAfter(lastEventId, { send }) {
            const streamId = events[Number(lastEventId)]?.streamId ?? '';
            for (const [index, event] of events.entries()) {
                if (index > Number(lastEventId) && event.streamId === streamId) await send(String(index), event.message);
            }
            return streamId;
        }
    };
    if (withLookup) store.getStreamIdForEventId = async eventId => events[Number(eventId)]?.streamId;
    return { store, events, lastId: () => String(events.length - 1) };
}

function createTransport(eventStore: EventStore, sessionId?: string) {
    const transport = new WebStandardStreamableHTTPServerTransport({
        eventStore,
        sessionIdGenerator: sessionId ? () => sessionId : undefined
    });
    transport.onmessage = () => void transport.send({ jsonrpc: '2.0', id: 1, result: { text: 'note-result' } });
    const url = 'http://localhost/mcp';
    const headers = {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-session-id': sessionId ?? ''
    };
    return {
        async initialize() {
            const params = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '0' } };
            const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params });
            const response = await transport.handleRequest(new Request(url, { method: 'POST', headers, body }));
            return /^id: (.+)$/m.exec(await response.text())![1]!;
        },
        notify: (data: string) => transport.send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data } }),
        resume: (id: string) => transport.handleRequest(new Request(url, { headers: { ...headers, 'last-event-id': id } })),
        async closeAndRead(response: Response) {
            await transport.close();
            const text = await response.text();
            return text.match(/note-\w+/g) ?? [];
        }
    };
}

describe.each([false, true])('event store stream IDs (getStreamIdForEventId: %s)', withLookup => {
    it('resumes the GET stream of each session', async () => {
        const { store, lastId } = createStore(withLookup);
        const a = createTransport(store, 'a');
        const b = createTransport(store, 'b');
        await a.initialize();
        await b.initialize();
        await a.notify('note-seen');
        const seen = lastId();
        await b.notify('note-b');
        await a.notify('note-missed');

        const response = await a.resume(seen);
        await a.notify('note-later');

        expect(await a.closeAndRead(response)).toEqual(['note-missed', 'note-later']);
    });

    it('resolves a request stream from its stored ID', async () => {
        const { store } = createStore(withLookup);
        const a = createTransport(store, 'a');
        const b = createTransport(store, 'a-b');
        await a.initialize();
        const id = await b.initialize();

        const response = await a.resume(id);

        expect(response.status).toBe(400);
        expect(await a.closeAndRead(response)).toEqual([]);
        expect(await b.closeAndRead(await b.resume(id))).toEqual(['note-result']);
    });

    it('gives the store UUIDs as stream IDs for any session ID', async () => {
        const { store, events } = createStore(withLookup);
        const a = createTransport(store, 'my_session::'.repeat(10));
        await a.initialize();
        await a.notify('note-seen');

        expect(events).toHaveLength(3);
        for (const { streamId } of events) expect(streamId).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    });

    it('resumes a request stream on a new transport without sessions', async () => {
        const { store } = createStore(withLookup);
        const id = await createTransport(store).initialize();
        const next = createTransport(store);

        expect(await next.closeAndRead(await next.resume(id))).toEqual(['note-result']);
    });

    it('leaves an unknown event ID to the store', async () => {
        const a = createTransport(createStore(withLookup).store, 'a');
        await a.initialize();

        const response = await a.resume('99');

        expect(response.status).toBe(withLookup ? 400 : 200);
        expect(await a.closeAndRead(response)).toEqual([]);
    });
});

it('keeps the GET stream live when the store answers an expired event ID with _GET_stream', async () => {
    const a = createTransport({ storeEvent: async () => 'id', replayEventsAfter: async () => '_GET_stream' }, 'a');
    await a.initialize();

    const response = await a.resume('expired');
    await a.notify('note-later');

    expect(await a.closeAndRead(response)).toEqual(['note-later']);
});

it('ends the replay when the store answers with a placeholder', async () => {
    let sendLater!: () => Promise<void>;
    const store: EventStore = {
        storeEvent: async () => 'id',
        async replayEventsAfter(_lastEventId, { send }) {
            sendLater = () => send('old', { jsonrpc: '2.0', method: 'note-old' });
            return '_GET_stream';
        }
    };
    const a = createTransport(store, 'a');
    await a.initialize();

    const response = await a.resume('expired');
    await sendLater();

    expect(await a.closeAndRead(response)).toEqual([]);
});

it('resumes the GET stream without crypto.subtle', async () => {
    vi.stubGlobal('crypto', { randomUUID: crypto.randomUUID.bind(crypto) });
    onTestFinished(() => void vi.unstubAllGlobals());
    const { store, lastId } = createStore(false);
    const a = createTransport(store, 'a');
    await a.initialize();
    await a.notify('note-seen');
    const seen = lastId();
    await a.notify('note-missed');

    expect(await a.closeAndRead(await a.resume(seen))).toEqual(['note-missed']);
});

it.each([false, '', 0, null])('treats eventStore: %j as no store', async eventStore => {
    const transport = new WebStandardStreamableHTTPServerTransport({ eventStore: eventStore as never });
    transport.onmessage = () => void transport.send({ jsonrpc: '2.0', id: 1, result: {} });
    const headers = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });

    const response = await transport.handleRequest(new Request('http://localhost/mcp', { method: 'POST', headers, body }));

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"result":{}');
});
