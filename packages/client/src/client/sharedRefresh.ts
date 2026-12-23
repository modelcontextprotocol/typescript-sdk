import type { StoredOAuthTokens } from '@modelcontextprotocol/core-internal';
import { DEFAULT_REQUEST_TIMEOUT_MSEC, SdkError, SdkErrorCode } from '@modelcontextprotocol/core-internal';

import type { AuthResult, OAuthClientProvider } from './auth';

// A refresh this old counts as stalled: later calls start their own instead of joining it.
const STALLED_AFTER_MSEC = 30_000;

// One auth() call, including its recovery from a refused refresh.
export type AuthRun = {
    result: Promise<AuthResult>;
    rotated?: boolean;
    fetchFn: unknown;
    aborted?: boolean;
    onAborted?: () => void;
    signingIn?: boolean;
    failureIsShared?: boolean;
};

// A result and the call it came from, or empty when the first call gave up for reasons of its own.
type Outcome = [PromiseSettledResult<AuthResult>?, AuthRun?];

type Refresh = {
    key: string;
    target: string;
    startedAt: number;
    run: AuthRun;
    outcome: Promise<Outcome>;
    settle: (outcome: Outcome) => void;
};

// Finished refreshes. Links forwards only, so an entry lives no longer than the reads that began before it.
type LogEntry = { refresh?: Refresh; next?: LogEntry };

type State = { running: Map<string, Refresh>; end: LogEntry; lastTarget?: string };

export type Call = {
    // The issuer and resource this call needs a token for.
    target: string;
    rejectedAccessToken: string | undefined;
    run: AuthRun;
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
    if (current && current.run !== run && !current.run.signingIn && Date.now() - current.startedAt < STALLED_AFTER_MSEC) {
        const [outcome, by] = await waitFor(current, current.target === target);
        // The same fetch carries the same signal, so it would be aborted too.
        if (!outcome && current.run.aborted && current.run.fetchFn === run.fetchFn && current.target === target) return current.run.result;
        if (!outcome || current.target !== target) {
            if (state.running.get(current.key) === current) state.running.delete(current.key);
            return shareRefresh(provider, call);
        }
        if (outcome.status === 'rejected') {
            run.failureIsShared = true;
            throw outcome.reason;
        }
        // Never resend a rotated refresh token, even if this call's store still returns it.
        if (outcome.value !== 'AUTHORIZED' || by?.rotated) return outcome.value;
        // A store scoped to one request never sees what another call saved, so it needs its own refresh.
        const stored = await call.readTokens();
        return stored?.refresh_token === key && stored?.access_token === tokens?.access_token ? call.authorize(stored) : 'AUTHORIZED';
    }

    if (rejectedAccessToken && tokens?.access_token && tokens.access_token !== rejectedAccessToken) {
        // The retry sends what tokens() returns without a context, which may be meant for another server.
        const next = await provider.tokens();
        if (next?.access_token === tokens.access_token && (state.lastTarget ?? target) === target) return 'AUTHORIZED';
        // That read may have refreshed by itself, so start again from what is stored now.
        return shareRefresh(provider, { ...call, rejectedAccessToken: undefined });
    }
    if (!key) return call.authorize(tokens);

    let settle!: Refresh['settle'];
    const outcome = new Promise<Outcome>(resolve => (settle = resolve));
    const refresh = { key, target, run, startedAt: Date.now(), outcome, settle };
    state.running.set(key, refresh);
    state.lastTarget = target;
    void Promise.allSettled([run.result]).then(([result]) => {
        if (state.running.get(key) === refresh) state.running.delete(key);
        run.signingIn = false;
        state.end = Object.assign(state.end, { refresh, next: {} }).next;
        settle([result, run]);
        // Calls still waiting on the refresh this one replaced can use the new tokens too.
        if (current?.target === target && result.status === 'fulfilled' && result.value === 'AUTHORIZED') current.settle([result, run]);
    });
    run.onAborted = () => {
        run.aborted = true;
        settle([]);
    };
    return call.authorize(tokens);
}

async function waitFor({ outcome, run }: Refresh, sharesSignIn: boolean): Promise<Outcome> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await new Promise((resolve, reject) => {
            timer = setTimeout(() => {
                // A sign-in takes as long as the user does.
                if (!run.signingIn) reject(new SdkError(SdkErrorCode.RequestTimeout, 'Timed out waiting for an OAuth token refresh'));
                else if (!sharesSignIn) resolve([]);
            }, DEFAULT_REQUEST_TIMEOUT_MSEC);
            // Only Workers rejects here, when the request that began the refresh has ended.
            outcome.then(resolve, () => resolve([]));
        });
    } finally {
        clearTimeout(timer);
    }
}
