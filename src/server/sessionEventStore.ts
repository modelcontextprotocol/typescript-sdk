import type { EventStore, StreamId } from './webStandardStreamableHttp.js';

export const STANDALONE_STREAM_ID = '_GET_stream';

// A stored ID is a UUID: its first four groups name the session, its last group the stream.
const STORED_STANDALONE_NAME = '000000000000';

export interface SessionEventStore extends Omit<EventStore, 'replayEventsAfter'> {
    ready(): Promise<unknown> | undefined;
    newStreamId(): StreamId;
    // Resolves to undefined when the replayed stream has no transport ID.
    replayEventsAfter(...args: Parameters<EventStore['replayEventsAfter']>): Promise<StreamId | undefined>;
}

// A digest keeps stored IDs at a fixed length and alphabet.
async function streamIdPrefix(sessionId: string): Promise<string> {
    if (!crypto.subtle) return crypto.randomUUID().slice(0, 24);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sessionId));
    const hex = Array.from(new Uint8Array(digest, 0, 9), byte => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(12, 15)}-8${hex.slice(15)}-`;
}

function toTransportId(storedId: StreamId | undefined, prefix: string | undefined): StreamId | undefined {
    if (prefix !== undefined && !storedId?.startsWith(prefix)) return undefined;
    return storedId?.endsWith(`-${STORED_STANDALONE_NAME}`) ? STANDALONE_STREAM_ID : storedId?.slice(prefix?.length);
}

// Translates between a transport's stream IDs and the per-session IDs that the store sees.
export function sessionEventStore(store: EventStore, getSessionId: () => string | undefined): SessionEventStore {
    let cached: { sessionId: string; prefix: Promise<string> } | undefined;

    const getPrefix = (): Promise<string> | undefined => {
        const sessionId = getSessionId();
        if (sessionId === undefined) return undefined;
        if (cached?.sessionId !== sessionId) cached = { sessionId, prefix: streamIdPrefix(sessionId) };
        return cached.prefix;
    };

    return {
        ready: getPrefix,

        newStreamId: () => (getSessionId() === undefined ? crypto.randomUUID() : crypto.randomUUID().slice(-12)),

        async storeEvent(streamId, message) {
            const prefix = getPrefix();
            if (prefix === undefined) return store.storeEvent(streamId, message);
            return store.storeEvent((await prefix) + (streamId === STANDALONE_STREAM_ID ? STORED_STANDALONE_NAME : streamId), message);
        },

        get getStreamIdForEventId() {
            if (!store.getStreamIdForEventId) return;
            return async (eventId: string) => toTransportId(await store.getStreamIdForEventId?.(eventId), await getPrefix());
        },

        async replayEventsAfter(lastEventId, { send }) {
            const prefix = await getPrefix();
            let replayed = false;
            let detached = false;
            const storedId = await store.replayEventsAfter(lastEventId, {
                send: (eventId, message) => {
                    if (detached) return Promise.resolve();
                    replayed = true;
                    return send(eventId, message);
                }
            });
            const streamId = toTransportId(storedId, prefix);
            detached = streamId === undefined;
            if (!detached || replayed) return streamId;
            // Stores answer an unknown or expired event ID with a placeholder and replay nothing.
            return storedId === STANDALONE_STREAM_ID ? storedId : '';
        }
    };
}
