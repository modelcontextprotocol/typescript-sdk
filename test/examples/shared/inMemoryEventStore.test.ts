import { InMemoryEventStore } from '../../../src/examples/shared/inMemoryEventStore.js';

it('replays a burst of events in the order they were stored', async () => {
    const store = new InMemoryEventStore();
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) ids.push(await store.storeEvent('stream', { jsonrpc: '2.0', method: 'note' }));

    const replayed: string[] = [];
    await store.replayEventsAfter(ids[24]!, { send: async id => void replayed.push(id) });

    expect(replayed).toEqual(ids.slice(25));
});
