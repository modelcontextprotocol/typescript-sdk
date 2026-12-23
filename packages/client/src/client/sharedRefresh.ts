import type { OAuthTokens } from '@modelcontextprotocol/core-internal';
import { DEFAULT_REQUEST_TIMEOUT_MSEC, SdkError, SdkErrorCode } from '@modelcontextprotocol/core-internal';

import type { AuthResult, OAuthClientProvider } from './auth';

// A refresh this old counts as stalled: later calls start their own instead of joining it.
const STALLED_AFTER_MSEC = 30_000;

type Refresh = { startedAt: number; outcome: Promise<[PromiseSettledResult<AuthResult>]> };

// Keyed by refresh token too, because one provider object can serve several users.
const running = /* @__PURE__ */ new WeakMap<OAuthClientProvider, Map<string, Refresh>>();

// The access token a transport put in a request's headers, carried over to the 401 that answered it.
export const sentTokens = /* @__PURE__ */ new WeakMap<Headers | Response, string | undefined>();

export async function shareRefresh(
    provider: OAuthClientProvider,
    rejectedAccessToken: string | undefined,
    authorize: () => Promise<AuthResult>
): Promise<AuthResult> {
    const tokens = await peekTokens(provider);
    const refreshToken = tokens?.refresh_token;
    if (!refreshToken) return authorize();

    const refreshes = running.get(provider) ?? new Map<string, Refresh>();
    running.set(provider, refreshes);
    const current = refreshes.get(refreshToken);
    if (current && Date.now() - current.startedAt < STALLED_AFTER_MSEC) {
        // Only Workers rejects here, when the request that began the refresh has ended.
        const [outcome] = await withTimeout(current.outcome.catch(() => []));
        if (outcome?.status === 'fulfilled') return outcome.value;
        if (outcome) throw outcome.reason;
        if (refreshes.get(refreshToken) === current) refreshes.delete(refreshToken);
        return shareRefresh(provider, rejectedAccessToken, authorize);
    }

    const stale = rejectedAccessToken ?? tokens.access_token;
    const replaced = (stored: OAuthTokens | undefined) => !!stored?.access_token && stored.access_token !== stale;
    if (replaced(tokens)) return 'AUTHORIZED';

    // Read again: a whole refresh may have finished while a slow store answered the first read.
    const result = peekTokens(provider).then<AuthResult>(stored => (replaced(stored) ? 'AUTHORIZED' : authorize()));
    const refresh = { startedAt: Date.now(), outcome: Promise.allSettled([result]) };
    refreshes.set(refreshToken, refresh);
    try {
        return await result;
    } finally {
        if (refreshes.get(refreshToken) === refresh) refreshes.delete(refreshToken);
    }
}

async function peekTokens(provider: OAuthClientProvider): Promise<OAuthTokens | undefined> {
    // Yield first, so a tokens() that starts auth() itself is not re-entered synchronously.
    await Promise.resolve();
    try {
        return await provider.tokens();
    } catch {
        // The flow's own read reports the failure, or recovers from it.
        return undefined;
    }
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
