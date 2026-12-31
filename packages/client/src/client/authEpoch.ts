import type { RequestOptions, Transport } from '@modelcontextprotocol/core-internal';
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from '@modelcontextprotocol/core-internal';

// One unbroken run of the same access token on a transport, compared by identity.
export type AuthEpoch = { readonly first: boolean };

// `Symbol.for`, so a Client and a transport from two copies of the SDK still find each other.
const TOKEN_TRACKER = /* @__PURE__ */ Symbol.for('mcp.tokenTracker');

export interface TokenTracker {
    epoch(): AuthEpoch;
    read(): Promise<{ token: string | undefined; epoch: AuthEpoch }>;
}

export function trackToken(transport: Transport, getToken: () => Promise<string | undefined> | undefined): TokenTracker {
    let epoch: AuthEpoch = { first: true };
    let last: { token: string | undefined } | undefined;
    const tracker: TokenTracker = {
        epoch: () => epoch,
        async read() {
            const token = await getToken();
            if (last !== undefined && last.token !== token) epoch = { first: false };
            last = { token };
            return { token, epoch };
        }
    };
    Object.defineProperty(transport, TOKEN_TRACKER, { value: tracker, configurable: true });
    return tracker;
}

export function tokenTrackerOf(transport: Transport | undefined): TokenTracker | undefined {
    return (transport as { [TOKEN_TRACKER]?: TokenTracker } | undefined)?.[TOKEN_TRACKER];
}

// `undefined` when `token()` fails, times out or is aborted: a cache miss, so the request that follows reports it.
export function currentEpoch(tracker: TokenTracker, options: RequestOptions | undefined): Promise<AuthEpoch | undefined> {
    return new Promise(resolve => {
        const settle = (epoch?: AuthEpoch) => {
            clearTimeout(timer);
            options?.signal?.removeEventListener('abort', giveUp);
            resolve(epoch);
        };
        const giveUp = () => settle();
        const timer = setTimeout(giveUp, options?.timeout ?? DEFAULT_REQUEST_TIMEOUT_MSEC);
        options?.signal?.addEventListener('abort', giveUp);
        if (options?.signal?.aborted) giveUp();
        else tracker.read().then(({ epoch }) => settle(epoch), giveUp);
    });
}
