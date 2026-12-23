import type { FetchLike, JSONRPCMessage, Transport } from '@modelcontextprotocol/core-internal';
import {
    brandedHasInstance,
    createFetchWithInit,
    fetchLeavingRedirects,
    fetchWithinOrigin,
    JSONRPCMessageSchema,
    SdkError,
    SdkErrorCode,
    SdkHttpError,
    stampErrorBrands,
    unfollowedRedirect
} from '@modelcontextprotocol/core-internal';
import type { ErrorEvent, EventSourceInit } from 'eventsource';
import { EventSource } from 'eventsource';

import type { AuthProvider, OAuthClientProvider } from './auth';
import {
    adaptOAuthProvider,
    auth,
    extractWWWAuthenticateParams,
    isOAuthClientProvider,
    resolveAuthorizationCallbackParams,
    UnauthorizedError
} from './auth';
import type { TokenTracker } from './authEpoch';
import { trackToken } from './authEpoch';
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- referenced in JSDoc {@linkcode}
import type { IssuerMismatchError } from './authErrors';
import { markAuthSeamEscape } from './authSeam';
import type { Middleware } from './middleware';
import { withDpopFromProvider } from './middleware';

export class SseError extends Error {
    static {
        Object.defineProperty(this, 'mcpBrand', { value: 'mcp.SseError' });
    }

    static override [Symbol.hasInstance](value: unknown): boolean {
        return brandedHasInstance(this, value);
    }

    /**
     * Brand-based type guard: equivalent to `value instanceof this`, as an
     * explicit static predicate (the axios/AWS-SDK `isInstance` style). Reads
     * the caller's own brand via `this`, so every branded subclass gets a
     * correctly-scoped guard by inheritance. Must be invoked on the class —
     * in callback position write `v => SdkError.isInstance(v)`, not
     * `.filter(SdkError.isInstance)` (detached calls throw rather than
     * silently matching nothing).
     */
    static isInstance<T extends abstract new (...args: never[]) => unknown>(this: T, value: unknown): value is InstanceType<T> {
        if (typeof this !== 'function') {
            throw new TypeError(
                'isInstance must be called on the class (e.g. `SdkError.isInstance(value)`); for callbacks use `v => SdkError.isInstance(v)`'
            );
        }
        return brandedHasInstance(this, value);
    }

    constructor(
        public readonly code: number | undefined,
        message: string | undefined,
        public readonly event: ErrorEvent
    ) {
        super(`SSE error: ${message}`);
        stampErrorBrands(this, new.target);
    }
}

/**
 * Configuration options for the {@linkcode SSEClientTransport}.
 */
export type SSEClientTransportOptions = {
    /**
     * An OAuth client provider to use for authentication.
     *
     * {@linkcode AuthProvider.token | token()} is called before every request to obtain the
     * bearer token. When the server responds with 401, {@linkcode AuthProvider.onUnauthorized | onUnauthorized()}
     * is called (if provided) to refresh credentials, then the request is retried once. If
     * the retry also gets 401, `SdkHttpError` (`SdkErrorCode.ClientHttpAuthentication`) is thrown.
     * If `onUnauthorized` is not provided, {@linkcode UnauthorizedError} is thrown.
     *
     * For simple bearer tokens: `{ token: async () => myApiKey }`.
     *
     * For OAuth flows, pass an {@linkcode index.OAuthClientProvider | OAuthClientProvider} implementation.
     * Interactive flows: after {@linkcode UnauthorizedError}, redirect the user, then call
     * {@linkcode SSEClientTransport.finishAuth | finishAuth} with the authorization code before reconnecting.
     */
    authProvider?: AuthProvider | OAuthClientProvider;

    /**
     * Opt-out for the RFC 8414 §3.3 issuer-echo check during authorization-server
     * metadata discovery. **Security-weakening** — see
     * {@linkcode index.AuthOptions.skipIssuerMetadataValidation | AuthOptions.skipIssuerMetadataValidation}.
     * Only honoured when {@linkcode SSEClientTransportOptions.authProvider | authProvider}
     * is an `OAuthClientProvider`.
     */
    skipIssuerMetadataValidation?: boolean;

    /**
     * Customizes the initial SSE request to the server (the request that begins the stream).
     *
     * A custom `fetch` supplied here is still wrapped by the transport: the
     * transport-managed headers, including the `Authorization` header derived from
     * {@linkcode SSEClientTransportOptions.authProvider | authProvider}, are attached to the
     * SSE request and take precedence over a same-named entry in `requestInit.headers`
     * (see {@linkcode SSEClientTransportOptions.requestInit | requestInit}).
     */
    eventSourceInit?: EventSourceInit;

    /**
     * Customizes recurring `POST` requests to the server.
     *
     * The transport-managed headers take precedence over a same-named entry in
     * `headers`: `Authorization` when
     * {@linkcode SSEClientTransportOptions.authProvider | authProvider} yields a token, and
     * `mcp-protocol-version`. A caller-supplied `Authorization` value is therefore only sent
     * while the provider has no token, which lets a static API key fall back to OAuth once
     * the provider obtains one.
     *
     * A `redirect` of `'error'` or `'manual'` is passed to fetch as it is for the `POST`
     * requests that carry messages. For the OAuth requests, and for any other value,
     * `redirect` is consulted only when
     * {@linkcode SSEClientTransportOptions.redirectPolicy | redirectPolicy} is `'follow'`. The
     * request that begins the stream does not read it.
     */
    requestInit?: RequestInit;

    /**
     * Custom fetch implementation used for all network requests.
     */
    fetch?: FetchLike;

    /**
     * How a redirect of one of the transport's requests is handled, including the OAuth
     * requests it makes for {@linkcode SSEClientTransportOptions.authProvider | authProvider}.
     * The option does not reach requests that a provider makes with a fetch of its own, such as
     * those of the `assertion` callback of a `CrossAppAccessProvider`.
     *
     * - `'same-origin'` (default): a redirect is followed only when it stays within the origin
     *   of the request and keeps the method, and any other redirect fails the request.
     * - `'follow'`: redirects are left to the fetch implementation, as in earlier versions. It
     *   follows them to any origin unless `requestInit.redirect` says otherwise, which the
     *   request that begins the stream does not read.
     *
     * @default 'same-origin'
     */
    redirectPolicy?: 'same-origin' | 'follow';
};

/**
 * Client transport for SSE: this will connect to a server using Server-Sent Events for receiving
 * messages and make separate `POST` requests for sending messages.
 * @deprecated SSEClientTransport is deprecated. Prefer to use {@linkcode index.StreamableHTTPClientTransport | StreamableHTTPClientTransport} where possible instead. Note that because some servers are still using SSE, clients may need to support both transports during the migration period.
 */
export class SSEClientTransport implements Transport {
    private _eventSource?: EventSource;
    private _endpoint?: URL;
    private _abortController?: AbortController;
    private _url: URL;
    private _resourceMetadataUrl?: URL;
    private _scope?: string;
    private _eventSourceInit?: EventSourceInit;
    private _requestInit?: RequestInit;
    private _authProvider?: AuthProvider;
    private readonly _tokenTracker: TokenTracker;
    private _oauthProvider?: OAuthClientProvider;
    private _skipIssuerMetadataValidation?: boolean;
    private _fetch?: FetchLike;
    private _fetchWithInit: FetchLike;
    private _redirectPolicy?: 'same-origin' | 'follow';
    private _dpop?: Middleware;
    private _protocolVersion?: string;

    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: (message: JSONRPCMessage) => void;

    constructor(url: URL, opts?: SSEClientTransportOptions) {
        this._url = url;
        this._resourceMetadataUrl = undefined;
        this._scope = undefined;
        this._eventSourceInit = opts?.eventSourceInit;
        this._requestInit = opts?.requestInit;
        this._skipIssuerMetadataValidation = opts?.skipIssuerMetadataValidation;
        this._fetch = opts?.fetch;
        if (isOAuthClientProvider(opts?.authProvider)) {
            this._oauthProvider = opts.authProvider;
            this._authProvider = adaptOAuthProvider(opts.authProvider, {
                skipIssuerMetadataValidation: opts.skipIssuerMetadataValidation
            });
            // SEP-1932 / RFC 9449: see the matching comment in StreamableHTTPClientTransport. The
            // EventSource stream's fetch is wrapped at use, since `eventSourceInit.fetch` may
            // override `_fetch` there.
            if (opts.authProvider.dpop) {
                this._dpop = withDpopFromProvider(opts.authProvider);
                this._fetch = this._dpop(opts.fetch ?? fetch);
            }
        } else {
            this._authProvider = opts?.authProvider;
        }
        this._tokenTracker = trackToken(this, () => this._authProvider?.token());
        this._redirectPolicy = opts?.redirectPolicy;
        this._fetchWithInit = createFetchWithInit(opts?.fetch, opts?.requestInit);
        if (this._redirectPolicy === 'follow') this._fetchWithInit = fetchLeavingRedirects(this._fetchWithInit);
    }

    private _last401Response?: Response;
    // True from a 401-triggered refresh until the retry opens or fails.
    private _connectAuthRetried = false;

    /** `baseFetch` with redirects handled as `redirectPolicy` says. */
    private _redirects(baseFetch: FetchLike): FetchLike {
        return this._redirectPolicy === 'follow' ? baseFetch : fetchWithinOrigin(baseFetch);
    }

    /** Error text for a redirect `response` that was not followed, or `undefined` for any other response. */
    private _unfollowedRedirect(url: string | URL, response: Response): string | undefined {
        const text = this._redirectPolicy === 'follow' ? undefined : unfollowedRedirect(url, response);
        return text && `${text} (redirectPolicy: 'same-origin')`;
    }

    private async _commonHeaders(): Promise<Headers> {
        // Start from the caller-supplied `requestInit.headers` and `set()` the
        // transport-managed headers on top. `Headers.set` compares names
        // case-insensitively, so Authorization / mcp-protocol-version replace a
        // same-named caller entry whatever its spelling. (A plain-object spread would
        // keep `authorization` and `Authorization` side by side, and the Fetch `Headers`
        // constructor would then combine them into one two-token value.) This lets
        // a stale static `Authorization` placeholder (e.g. an env-var API key) fall back
        // to the OAuth token once the provider has one, and keeps this transport in step
        // with StreamableHTTPClientTransport. See #2208.
        // `|| undefined` keeps the old tolerance for a falsy `headers` value (e.g. `null`
        // from a JS caller or a JSON config forwarded verbatim): the Fetch `Headers`
        // constructor accepts `undefined` but throws on `null`.
        const headers = new Headers(this._requestInit?.headers || undefined);
        let token: string | undefined;
        try {
            ({ token } = await this._tokenTracker.read());
        } catch (error) {
            // Auth-seam stamp: a throwing token() is an auth failure, never a
            // network failure.
            throw markAuthSeamEscape(error);
        }
        if (token) {
            headers.set('Authorization', `Bearer ${token}`);
        }
        if (this._protocolVersion) {
            headers.set('mcp-protocol-version', this._protocolVersion);
        }
        return headers;
    }

    private _startOrAuth(): Promise<void> {
        const eventSourceFetch = this._eventSourceInit?.fetch;
        const fetchImpl = this._redirects(
            (eventSourceFetch ? (this._dpop?.(eventSourceFetch as FetchLike) ?? eventSourceFetch) : (this._fetch ?? fetch)) as FetchLike
        );
        let redirect: string | undefined;
        return new Promise((resolve, reject) => {
            this._eventSource = new EventSource(this._url.href, {
                ...this._eventSourceInit,
                fetch: async (url, init) => {
                    const headers = await this._commonHeaders();
                    headers.set('Accept', 'text/event-stream');
                    const response = await fetchImpl(url, {
                        ...init,
                        headers
                    });
                    redirect = this._unfollowedRedirect(url, response);

                    if (response.status === 401) {
                        this._last401Response = response;
                        if (response.headers.has('www-authenticate')) {
                            const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
                            this._resourceMetadataUrl = resourceMetadataUrl;
                            this._scope = scope;
                        }
                    }

                    return response;
                }
            });
            this._abortController = new AbortController();

            this._eventSource.onerror = event => {
                if (event.code === 401 && this._authProvider) {
                    if (this._authProvider.onUnauthorized && this._last401Response && !this._connectAuthRetried) {
                        const response = this._last401Response;
                        this._last401Response = undefined;
                        this._connectAuthRetried = true;
                        this._eventSource?.close();
                        this._authProvider.onUnauthorized({ response, serverUrl: this._url, fetchFn: this._fetchWithInit }).then(
                            // onUnauthorized succeeded → retry fresh. Its onerror handles its own onerror?.() + reject.
                            () => this._startOrAuth().then(resolve, reject),
                            // onUnauthorized failed → not yet reported. Auth-seam
                            // stamp: covers the SDK's OAuth flow and custom
                            // callbacks alike.
                            (error: unknown) => {
                                this._connectAuthRetried = false;
                                markAuthSeamEscape(error);
                                this.onerror?.(error as Error);
                                reject(error);
                            }
                        );
                        return;
                    }
                    const retried = this._connectAuthRetried;
                    this._connectAuthRetried = false;
                    const error = markAuthSeamEscape(
                        retried
                            ? new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, 'Server returned 401 after re-authentication', {
                                  status: 401,
                                  statusText: this._last401Response?.statusText ?? ''
                              })
                            : new UnauthorizedError()
                    );
                    this._last401Response = undefined;
                    reject(error);
                    this.onerror?.(error);
                    this._closeIfStreamEnded();
                    return;
                }

                // A retry that failed for another reason is over: a later 401 may refresh again.
                this._connectAuthRetried = false;
                const error = new SseError(event.code, redirect ?? event.message, event);
                reject(error);
                this.onerror?.(error);
                this._closeIfStreamEnded();
            };

            this._eventSource.onopen = () => {
                // The connection is open, but we need to wait for the endpoint to be received.
                this._connectAuthRetried = false;
            };

            this._eventSource.addEventListener('endpoint', (event: Event) => {
                const messageEvent = event as MessageEvent;

                try {
                    this._endpoint = new URL(messageEvent.data, this._url);
                    if (this._endpoint.origin !== this._url.origin) {
                        throw new Error(`Endpoint origin does not match connection origin: ${this._endpoint.origin}`);
                    }
                } catch (error) {
                    reject(error);
                    this.onerror?.(error as Error);

                    void this.close();
                    return;
                }

                resolve();
            });

            this._eventSource.onmessage = (event: Event) => {
                const messageEvent = event as MessageEvent;
                let message: JSONRPCMessage;
                try {
                    message = JSONRPCMessageSchema.parse(JSON.parse(messageEvent.data));
                } catch (error) {
                    this.onerror?.(error as Error);
                    return;
                }

                this.onmessage?.(message);
            };
        });
    }

    // After start(), an EventSource that stopped reconnecting (readyState CLOSED) ends the connection.
    // Skip it when an onerror handler already closed the transport, so onclose does not fire twice.
    private _closeIfStreamEnded(): void {
        if (
            this._endpoint !== undefined &&
            this._eventSource?.readyState === EventSource.CLOSED &&
            !this._abortController?.signal.aborted
        ) {
            void this.close();
        }
    }

    async start() {
        if (this._eventSource) {
            throw new Error('SSEClientTransport already started! If using Client class, note that connect() calls start() automatically.');
        }

        return await this._startOrAuth();
    }

    /**
     * Call this method after the user has finished authorizing via their user agent and is redirected back to the MCP client application. This will exchange the authorization code for an access token, enabling the next connection attempt to successfully auth.
     *
     * **Preferred:** pass the callback URL's `searchParams` directly. The SDK extracts `code`
     * and `iss`, validates `iss` against the recorded issuer (RFC 9207) **before** reading any
     * other parameter, and on mismatch throws an {@linkcode IssuerMismatchError} that carries
     * none of the callback's `error`/`error_description`/`error_uri` text. The `(code, iss?)`
     * positional form remains supported for back-compat.
     *
     * The SDK does **not** validate `state`; compare it to your stored value before calling
     * `finishAuth`.
     *
     * @param callbackParams - The `URLSearchParams` from the authorization callback URL
     *   (e.g. `new URL(callbackUrl).searchParams`). `code` and `iss` are read from it.
     */
    async finishAuth(callbackParams: URLSearchParams): Promise<void>;
    /**
     * @param authorizationCode - The `code` query parameter from the authorization callback URL.
     * @param iss - The form-urldecoded `iss` query parameter from the same callback URL, if
     *   present. Validated per RFC 9207 against the recorded issuer before the code is redeemed.
     */
    async finishAuth(authorizationCode: string, iss?: string): Promise<void>;
    async finishAuth(codeOrParams: string | URLSearchParams, iss?: string): Promise<void> {
        if (!this._oauthProvider) {
            throw new UnauthorizedError('finishAuth requires an OAuthClientProvider');
        }

        const { authorizationCode, iss: issParam } = await resolveAuthorizationCallbackParams(
            codeOrParams,
            iss,
            this._oauthProvider,
            this._url,
            { fetchFn: this._fetchWithInit, resourceMetadataUrl: this._resourceMetadataUrl }
        );

        const result = await auth(this._oauthProvider, {
            serverUrl: this._url,
            authorizationCode,
            iss: issParam,
            resourceMetadataUrl: this._resourceMetadataUrl,
            scope: this._scope,
            fetchFn: this._fetchWithInit,
            skipIssuerMetadataValidation: this._skipIssuerMetadataValidation
        });
        if (result !== 'AUTHORIZED') {
            throw new UnauthorizedError('Failed to authorize');
        }
    }

    async close(): Promise<void> {
        this._abortController?.abort();
        this._eventSource?.close();
        this.onclose?.();
    }

    async send(message: JSONRPCMessage): Promise<void> {
        return this._send(message, false);
    }

    private async _send(message: JSONRPCMessage, isAuthRetry: boolean): Promise<void> {
        if (!this._endpoint) {
            throw new SdkError(SdkErrorCode.NotConnected, 'Not connected');
        }

        try {
            const headers = await this._commonHeaders();
            headers.set('content-type', 'application/json');
            const init = {
                ...this._requestInit,
                method: 'POST',
                headers,
                body: JSON.stringify(message),
                signal: this._abortController?.signal
            };

            const response = await this._redirects(this._fetch ?? fetch)(this._endpoint, init);
            if (!response.ok) {
                if (response.status === 401 && this._authProvider) {
                    if (response.headers.has('www-authenticate')) {
                        const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
                        this._resourceMetadataUrl = resourceMetadataUrl;
                        this._scope = scope;
                    }

                    if (this._authProvider.onUnauthorized && !isAuthRetry) {
                        try {
                            await this._authProvider.onUnauthorized({
                                response,
                                serverUrl: this._url,
                                fetchFn: this._fetchWithInit
                            });
                        } catch (error) {
                            // Auth-seam stamp: covers the SDK's OAuth flow and
                            // custom onUnauthorized callbacks alike.
                            throw markAuthSeamEscape(error);
                        }
                        await response.text?.().catch(() => {});
                        // Purposely _not_ awaited, so we don't call onerror twice
                        return this._send(message, true);
                    }
                    await response.text?.().catch(() => {});
                    if (isAuthRetry) {
                        throw markAuthSeamEscape(
                            new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, 'Server returned 401 after re-authentication', {
                                status: 401,
                                statusText: response.statusText
                            })
                        );
                    }
                    throw markAuthSeamEscape(new UnauthorizedError());
                }

                const text = await response.text?.().catch(() => null);
                throw new Error(
                    `Error POSTing to endpoint (HTTP ${response.status}): ${this._unfollowedRedirect(this._endpoint, response) ?? text}`
                );
            }

            // Release connection - POST responses don't have content we need
            await response.text?.().catch(() => {});
        } catch (error) {
            this.onerror?.(error as Error);
            throw error;
        }
    }

    setProtocolVersion(version: string): void {
        this._protocolVersion = version;
    }
}
