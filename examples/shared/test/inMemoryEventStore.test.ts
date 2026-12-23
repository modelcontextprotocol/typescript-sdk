import { InMemoryEventStore } from '../src/inMemoryEventStore';

it('replays a burst of events in the order they were stored', async () => {
    const store = new InMemoryEventStore();
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) ids.push(await store.storeEvent('stream', { jsonrpc: '2.0', method: 'note' }));

    const replayed: string[] = [];
    await store.replayEventsAfter(ids[24]!, { send: async id => void replayed.push(id) });

    expect(replayed).toEqual(ids.slice(25));
});

it('resumes streams whose IDs contain underscores in insertion order', async () => {
    const store = new InMemoryEventStore();
    const streamId = '_GET_stream';
    const firstMessage = { jsonrpc: '2.0' as const, method: 'test/event1', params: {} };
    const secondMessage = { jsonrpc: '2.0' as const, method: 'test/event2', params: {} };
    const thirdMessage = { jsonrpc: '2.0' as const, method: 'test/event3', params: {} };

    const firstEventId = await store.storeEvent(streamId, firstMessage);
    const secondEventId = await store.storeEvent(streamId, secondMessage);
    const thirdEventId = await store.storeEvent(streamId, thirdMessage);

    const replayedEvents: { eventId: string; message: unknown }[] = [];
    const returnedStreamId = await store.replayEventsAfter(firstEventId, {
        send: async (eventId, message) => {
            replayedEvents.push({ eventId, message });
        }
    });

    expect(returnedStreamId).toBe(streamId);
    expect(replayedEvents).toEqual([
        { eventId: secondEventId, message: secondMessage },
        { eventId: thirdEventId, message: thirdMessage }
    ]);
});
