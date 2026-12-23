// Overlapping token refreshes, against an authorization server that revokes the grant when a refresh token is reused.

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import type { FetchLike, OAuthClientProvider, StoredOAuthTokens } from '@modelcontextprotocol/client';
import { auth, Client, SdkErrorCode, SSEClientTransport, StreamableHTTPClientTransport, withOAuth } from '@modelcontextprotocol/client';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { afterEach, expect, onTestFinished, vi } from 'vitest';

import { verifies } from '../helpers/verifies';

const issuer = 'https://auth.example.com';
const serverUrl = new URL('https://mcp.example.com/');
const after = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const never = () => new Promise<never>(() => {});

afterEach(() => void vi.useRealTimers());

function signedInUser() {
    const mint = () => ({ access_token: randomUUID(), refresh_token: randomUUID(), token_type: 'Bearer' });
    let grant: StoredOAuthTokens | undefined = mint();
    let stored: StoredOAuthTokens = { ...grant, issuer };
    const refreshed = vi.fn();
    const handler = createMcpHandler(() => new McpServer({ name: 's', version: '0' }));
    onTestFinished(() => handler.close());

    const fetch: FetchLike = async (url, init) => {
        const request = new Request(url, init);
        const { origin, pathname } = new URL(url);
        if (pathname === '/token') {
            const presented = new URLSearchParams(await request.text()).get('refresh_token');
            if (presented) refreshed();
            grant = !presented || presented === grant?.refresh_token ? mint() : undefined;
            return grant ? Response.json(grant) : Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        if (origin === issuer) {
            const endpoints = { authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` };
            return Response.json({ issuer, ...endpoints, response_types_supported: ['code'] });
        }
        if (pathname.startsWith('/.well-known/')) return Response.json({ resource: serverUrl, authorization_servers: [issuer] });
        if (request.headers.get('authorization') !== `Bearer ${grant?.access_token}`) return new Response(null, { status: 401 });
        if (pathname !== '/sse') return handler.fetch(request);
        return new Response('event: endpoint\ndata: /sse\n\n', { headers: { 'content-type': 'text/event-stream' } });
    };
    const provider: OAuthClientProvider = {
        redirectUrl: 'http://localhost/callback',
        clientMetadata: { redirect_uris: ['http://localhost/callback'] },
        sdkLogger: {},
        clientInformation: () => ({ client_id: 'c', issuer }),
        tokens: () => stored,
        saveTokens: tokens => void (stored = tokens),
        redirectToAuthorization: vi.fn(),
        saveCodeVerifier: () => {},
        codeVerifier: () => 'verifier'
    };
    const expire = () => void (grant &&= { ...grant, access_token: randomUUID() });
    const authorize = (tokenEndpoint = fetch) => {
        const fetchFn: FetchLike = (url, init) => (String(url).endsWith('/token') ? tokenEndpoint : fetch)(url, init);
        return auth(provider, { serverUrl, fetchFn });
    };
    return { provider, fetch, refreshed, expire, authorize };
}

verifies('client-auth:refresh:concurrent', async () => {
    const { provider, fetch, refreshed, expire } = signedInUser();
    const connect = async () => {
        const client = new Client({ name: 'c', version: '0' });
        onTestFinished(() => client.close());
        await client.connect(new StreamableHTTPClientTransport(serverUrl, { authProvider: provider, fetch }));
        return client;
    };
    const [a, b] = [await connect(), await connect()];

    for (const expiries of [1, 2]) {
        expire();
        await Promise.all([a.ping(), a.ping(), b.ping(), b.ping()]);
        expect(refreshed).toHaveBeenCalledTimes(expiries);
    }
});

verifies('client-auth:refresh:late-401', async () => {
    const { provider, fetch, refreshed, expire, authorize } = signedInUser();
    // Every 401 is held back until another caller has finished refreshing.
    const late: FetchLike = async (url, init) => {
        const response = await fetch(url, init);
        if (response.status === 401) await authorize();
        return response;
    };
    const http = new StreamableHTTPClientTransport(serverUrl, { authProvider: provider, fetch: late });
    const sse = new SSEClientTransport(new URL('/sse', serverUrl), { authProvider: provider, fetch: late });
    onTestFinished(() => http.close().then(() => sse.close()));
    const notification = { jsonrpc: '2.0', method: 'notifications/roots/list_changed' } as const;

    for (const [name, send] of Object.entries({
        'Streamable HTTP POST': () => http.send(notification),
        'Streamable HTTP GET': () => http.resumeStream('0'),
        'SSE GET': () => sse.start(),
        'SSE POST': () => sse.send(notification),
        withOAuth: () => withOAuth(provider)(late)(serverUrl)
    })) {
        refreshed.mockClear();
        expire();
        await send();
        expect(refreshed.mock.calls, name).toHaveLength(1);
    }
});

verifies('client-auth:refresh:slow-store', async () => {
    const { provider, refreshed, authorize } = signedInUser();
    const spent = provider.tokens();
    vi.spyOn(provider, 'tokens').mockImplementationOnce(() => authorize().then(() => spent));

    expect(await authorize()).toBe('AUTHORIZED');
    expect(refreshed).toHaveBeenCalledTimes(1);
});

verifies('client-auth:refresh:shared-failure', async () => {
    const { provider, authorize } = signedInUser();
    const twice = (error: string) => Promise.allSettled([authorize(async () => Response.json({ error }, { status: 503 })), authorize()]);

    const rejected = { reason: { code: 'temporarily_unavailable' } };
    expect(await twice('temporarily_unavailable')).toMatchObject([rejected, rejected]);
    expect(await twice('server_error')).toMatchObject([{ value: 'REDIRECT' }, { value: 'REDIRECT' }]);
    expect(provider.redirectToAuthorization).toHaveBeenCalledTimes(1);
    expect(await authorize()).toBe('AUTHORIZED');

    const refuse = vi.fn(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await Promise.allSettled([authorize(refuse), authorize(refuse)]);
    // The first call's attempt and its one retry.
    expect(refuse).toHaveBeenCalledTimes(2);

    provider.invalidateCredentials = () => void (provider.tokens = vi.fn());
    expect(await twice('invalid_grant')).toMatchObject([{ value: 'REDIRECT' }, { value: 'REDIRECT' }]);
    expect(provider.redirectToAuthorization).toHaveBeenCalledTimes(2);
});

verifies('client-auth:refresh:stalled', async () => {
    vi.useFakeTimers();
    const { fetch, refreshed, authorize } = signedInUser();
    const slow: FetchLike = (url, init) => after(10_000).then(() => fetch(url, init));
    // The stalled refresh fails at 35 s, while the one started at 30 s is still running.
    const stalled: FetchLike = () => after(35_000).then(() => new Response(null, { status: 504 }));
    const early = Promise.all([authorize(stalled), after(29_000).then(() => authorize(slow))]);
    const later = after(30_000).then(() => authorize(slow));

    await vi.advanceTimersByTimeAsync(37_000);
    expect(await early).toEqual(['REDIRECT', 'REDIRECT']);
    const last = authorize(slow);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await Promise.all([later, last])).toEqual(['AUTHORIZED', 'AUTHORIZED']);
    expect(refreshed).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
});

verifies('client-auth:refresh:wait-limit', async () => {
    vi.useFakeTimers();
    const { authorize } = signedInUser();
    void authorize(never);
    const joined = expect(authorize()).rejects.toMatchObject({ code: SdkErrorCode.RequestTimeout });

    await Promise.all([joined, vi.advanceTimersByTimeAsync(60_000)]);
});

verifies('client-auth:refresh:not-shared', async () => {
    const [alice, bob] = [signedInUser(), signedInUser()];
    const user = new AsyncLocalStorage<typeof alice>();
    const current = () => (user.getStore() ?? alice).provider;
    const shared: OAuthClientProvider = { ...alice.provider, tokens: () => current().tokens(), saveTokens: t => current().saveTokens(t) };
    void auth(shared, { serverUrl, fetchFn: never });

    expect(await user.run(bob, () => auth(shared, { serverUrl, fetchFn: bob.fetch }))).toBe('AUTHORIZED');
    expect(bob.refreshed).toHaveBeenCalledTimes(1);
    expect(await auth(shared, { serverUrl, fetchFn: alice.fetch, forceReauthorization: true })).toBe('REDIRECT');
    expect(await auth(shared, { serverUrl, fetchFn: alice.fetch, authorizationCode: 'code' })).toBe('AUTHORIZED');
});

verifies('client-auth:refresh:from-tokens', async () => {
    const { provider, fetch, refreshed, authorize } = signedInUser();
    const stored = provider.tokens;
    let pending: Promise<unknown> | undefined;
    provider.tokens = async ctx => {
        if (!ctx) await (pending ??= authorize());
        return stored();
    };

    await withOAuth(provider)(fetch)(serverUrl);
    expect(refreshed).toHaveBeenCalledTimes(1);
});

verifies('client-auth:refresh:per-resource', async () => {
    const { provider, fetch, refreshed, expire, authorize } = signedInUser();
    const other = new URL('https://other.example.com/');
    const fetchFn: FetchLike = async (url, init) =>
        new URL(url).origin === other.origin ? Response.json({ resource: other, authorization_servers: [issuer] }) : fetch(url, init);
    // Every 401 is held back until a refresh for the other resource has finished.
    const late: FetchLike = async (url, init) => {
        const response = await fetch(url, init);
        if (response.status === 401) await auth(provider, { serverUrl: other, fetchFn });
        return response;
    };

    expire();
    await withOAuth(provider)(late)(serverUrl);
    expect(refreshed).toHaveBeenCalledTimes(2);

    expect(await Promise.all([authorize(), auth(provider, { serverUrl: other, fetchFn })])).toEqual(['AUTHORIZED', 'AUTHORIZED']);
    expect(refreshed).toHaveBeenCalledTimes(4);
});

verifies('client-auth:refresh:per-request-store', async () => {
    const { provider, refreshed, authorize } = signedInUser();
    const tokens = await provider.tokens();
    const request = new AsyncLocalStorage<{ tokens?: StoredOAuthTokens }>();
    provider.tokens = () => request.getStore()?.tokens;
    provider.saveTokens = saved => void Object.assign(request.getStore() ?? {}, { tokens: saved });
    const stores = [{ tokens }, { tokens }];

    await Promise.all(
        stores.map(store => request.run(store, authorize, async () => Response.json({ access_token: 'new', token_type: 'Bearer' })))
    );
    expect(stores.map(store => store.tokens?.access_token)).toEqual(['new', 'new']);

    await Promise.all([request.run({ tokens }, authorize), request.run({ tokens }, authorize)]);
    expect(refreshed).toHaveBeenCalledTimes(1);
});

verifies('client-auth:refresh:first-call-lost', async () => {
    vi.useFakeTimers();
    const { refreshed, authorize } = signedInUser();
    const aborted = authorize(() => Promise.reject(AbortSignal.abort().reason));
    expect(await Promise.all([aborted, authorize(), authorize()])).toEqual(['REDIRECT', 'AUTHORIZED', 'AUTHORIZED']);
    expect(refreshed).toHaveBeenCalledTimes(1);

    void authorize(never);
    const calls = Promise.all([authorize(), after(31_000).then(() => authorize())]);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await calls).toEqual(['AUTHORIZED', 'AUTHORIZED']);
    expect(refreshed).toHaveBeenCalledTimes(2);
});

verifies('client-auth:refresh:slow-sign-in', async () => {
    vi.useFakeTimers();
    const { provider, authorize } = signedInUser();
    vi.mocked(provider.redirectToAuthorization).mockImplementation(async () => void (await after(90_000)));
    const calls = Promise.all([authorize(async () => new Response(null, { status: 502 })), authorize()]);

    await vi.waitFor(() => expect(provider.redirectToAuthorization).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await calls).toEqual(['REDIRECT', 'REDIRECT']);

    void authorize(async () => new Response(null, { status: 502 }));
    await vi.waitFor(() => expect(provider.redirectToAuthorization).toHaveBeenCalledTimes(2));
    expect(await authorize()).toBe('AUTHORIZED');
});
