import type { StoredOAuthTokens } from '@modelcontextprotocol/core-internal';
import { DEFAULT_REQUEST_TIMEOUT_MSEC, SdkError, SdkErrorCode } from '@modelcontextprotocol/core-internal';

import type { AuthResult, OAuthClientProvider } from './auth';

// A refresh this old counts as stalled: later calls start their own instead of joining it.
const STALLED_AFTER_MSEC = 30_000;

type Refresh = {
    key: string;
    target: string;
    startedAt: number;
    run: Promise<AuthResult>;
    outcome: Promise<[PromiseSettledResult<AuthResult>]>;
};

// Finished refreshes. Links forwards only, so an entry lives no longer than the reads that began before it.
type LogEntry = { refresh?: Refresh; next?: LogEntry };

type State = { running: Map<string, Refresh>; end: LogEntry; lastTarget?: string };

export type Call = {
    // The issuer and resource this call needs a token for.
    target: string;
    rejectedAccessToken: string | undefined;
    // The whole auth() call, so that its recovery from a refused refresh is shared too.
    run: Promise<AuthResult>;
    readTokens: () => Promise<StoredOAuthTokens | undefined>;
    authorize: (tokens: StoredOAuthTokens | undefined) => Promise<AuthResult>;
};

const states = /* @__PURE__ */ new WeakMap<OAuthClientProvider, State>();

// The access token a transport put in a request's headers, carried over to the 401 that answered it.
export const sentTokens = /* @__PURE__ */ new WeakMap<Headers | Response, string | undefined>();

// A whole refresh can come and go while a slow store answers, so the log is searched too.
async function read(state: State, call: Call) {
    let entry = state.end;
    const tokens = await call.readTokens();
    let finished: Refresh | undefined;
    for (; entry.next; entry = entry.next) if (entry.refresh?.key === tokens?.refresh_token) finished = entry.refresh;
    return { tokens, finished };
}

export async function shareRefresh(provider: OAuthClientProvider, call: Call): Promise<AuthResult> {
    const { target, rejectedAccessToken, run } = call;
    const state: State = states.get(provider) ?? { running: new Map(), end: {} };
    states.set(provider, state);

    const { tokens, finished } = await read(state, call);

    // Keyed by refresh token, because one provider object can serve several users.
    const key = tokens?.refresh_token;
    const current = key ? (state.running.get(key) ?? finished) : undefined;
    if (current && current.run !== run && Date.now() - current.startedAt < STALLED_AFTER_MSEC) {
        // Only Workers rejects here, when the request that began the refresh has ended.
        const [outcome] = await withTimeout(current.outcome.catch(() => []));
        if (outcome && current.target === target) {
            if (outcome.status === 'fulfilled') return outcome.value;
            throw outcome.reason;
        }
        if (state.running.get(current.key) === current) state.running.delete(current.key);
        return shareRefresh(provider, call);
    }

    if (rejectedAccessToken && tokens?.access_token && tokens.access_token !== rejectedAccessToken) {
        // The retry sends what tokens() returns without a context, which may be meant for another server.
        const next = await provider.tokens();
        if (next?.access_token === tokens.access_token && (state.lastTarget ?? target) === target) return 'AUTHORIZED';
        // That read may have refreshed by itself, so start again from what is stored now.
        return shareRefresh(provider, { ...call, rejectedAccessToken: undefined });
    }
    if (!key) return call.authorize(tokens);

    const refresh = { key, target, run, startedAt: Date.now(), outcome: Promise.allSettled([run]) };
    state.running.set(key, refresh);
    state.lastTarget = target;
    const finish = () => {
        if (state.running.get(key) === refresh) state.running.delete(key);
        state.end = Object.assign(state.end, { refresh, next: {} }).next;
    };
    run.then(finish, finish);
    return call.authorize(tokens);
}

async function withTimeout<T>(result: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await new Promise((resolve, reject) => {
            const giveUp = () => reject(new SdkError(SdkErrorCode.RequestTimeout, 'Timed out waiting for an OAuth token refresh'));
            timer = setTimeout(giveUp, DEFAULT_REQUEST_TIMEOUT_MSEC);
            result.then(resolve, reject);
        });
    } finally {
        clearTimeout(timer);
    }
}
