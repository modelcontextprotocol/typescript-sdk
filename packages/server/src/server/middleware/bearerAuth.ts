import type { AuthInfo } from '@modelcontextprotocol/core-internal';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/core-internal';

import { buildWwwAuthenticateHeader as buildChallengeHeader } from './authChallenge';

/**
 * Minimal token-verifier interface for MCP servers acting as an OAuth 2.0
 * Resource Server. Implementations introspect or locally validate an access
 * token and return the resulting {@link AuthInfo}, which the serving entry
 * surfaces to MCP request handlers via `ctx.http.authInfo`.
 *
 * This is intentionally narrower than a full OAuth Authorization Server
 * provider — it only covers the verification step a Resource Server needs.
 */
export interface OAuthTokenVerifier {
    /**
     * Verifies an access token and returns information about it.
     *
     * Implementations should throw an {@link OAuthError} with
     * `OAuthErrorCode.InvalidToken` when the token is unknown, revoked, or
     * otherwise invalid; the bearer-auth helpers map that to a `401` with a
     * `WWW-Authenticate` challenge.
     *
     * Note: bearer-auth verification rejects tokens whose
     * `AuthInfo.expiresAt` is unset (matches v1 behavior). Ensure your
     * verifier populates it (e.g. from RFC 7662 introspection `exp` or the
     * JWT `exp` claim).
     */
    verifyAccessToken(token: string): Promise<AuthInfo>;
}

/**
 * Options for {@link verifyBearerToken}, {@link requireBearerAuth}, and
 * {@link bearerAuthChallengeResponse}.
 */
export interface BearerAuthOptions {
    /**
     * A verifier used to validate access tokens.
     */
    verifier: OAuthTokenVerifier;

    /**
     * Optional scopes that the token must have. When any are missing the
     * request is refused with `403 insufficient_scope`.
     */
    requiredScopes?: string[];

    /**
     * Optional Protected Resource Metadata URL to advertise in the
     * `WWW-Authenticate` header on 401/403 responses, per
     * {@link https://datatracker.ietf.org/doc/html/rfc9728 | RFC 9728}.
     *
     * Typically built with `getOAuthProtectedResourceMetadataUrl`, exported
     * from this package.
     *
     * When verification succeeds the value is also stamped onto the returned
     * {@link AuthInfo} (`authInfo.resourceMetadataUrl`, unless the verifier
     * already set one), so challenges built after authentication — such as
     * per-operation `insufficient_scope` scope challenges — advertise the
     * same document without being configured separately.
     */
    resourceMetadataUrl?: string;
}

/**
 * Options for {@link verifyBearerToken} and {@link requireBearerAuth}:
 * {@link BearerAuthOptions} plus `expectedResource`.
 */
export interface VerifyBearerTokenOptions extends BearerAuthOptions {
    /**
     * Accept only tokens issued for this resource (the token's audience):
     * the value your authorization server puts into tokens meant for this
     * server, usually the server's URL (its
     * {@link https://datatracker.ietf.org/doc/html/rfc8707 | RFC 8707}
     * resource identifier).
     *
     * When set, a token is accepted only if the verifier reports that value
     * in `AuthInfo.resource`. The two are compared as strings, ignoring a
     * fragment and one trailing slash. A token reported for another value, or
     * for none, is refused with `401 invalid_token`, so the verifier has to
     * fill `AuthInfo.resource`, for example from the token's `aud` claim.
     * When unset, `AuthInfo.resource` is not compared with anything.
     */
    expectedResource?: URL;
}

// The serialized value without its fragment and without one trailing slash.
function comparableResource(value: URL): string {
    const text = String(value);
    const hash = text.indexOf('#');
    return (hash === -1 ? text : text.slice(0, hash)).replace(/\/$/, '');
}

// A reported resource matches when it serializes to the same string as the expected one, fragment and one trailing slash aside.
function sameResource(reported: URL | undefined, expected: URL): boolean {
    if (!reported) return false;
    return comparableResource(reported) === comparableResource(expected);
}

/**
 * Refuse a token whose reported resource is not `expectedResource`.
 * Shared by {@link verifyBearerToken} and `verifyDpopToken` so both gates apply the same check.
 * No-op when `expectedResource` is unset.
 */
export function assertExpectedResource(authInfo: AuthInfo, expectedResource: URL | undefined): void {
    if (expectedResource !== undefined && !sameResource(authInfo.resource, expectedResource)) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'Token was not issued for this resource');
    }
}

/**
 * Build a `WWW-Authenticate: Bearer …` challenge header value (RFC 6750).
 *
 * The single formatter behind every challenge this package emits — the
 * bearer-auth 401/403 answers and the per-operation scope-challenge 403 — so
 * all challenges from one server agree on parameter order and quoting. Every
 * parameter value is emitted as an HTTP quoted-string with `\` and `"`
 * escaped and non-printable characters replaced.
 */
export function buildWwwAuthenticateHeader(
    errorCode: string,
    description: string,
    requiredScopes: readonly string[],
    resourceMetadataUrl: string | undefined
): string {
    return buildChallengeHeader('Bearer', errorCode, description, requiredScopes, resourceMetadataUrl);
}

/**
 * Validate a raw `Authorization` header value as a Bearer token and return
 * the verified {@link AuthInfo}.
 *
 * The runtime-neutral core of Bearer authentication: it parses the header,
 * runs the verifier, compares the token's resource with `expectedResource`,
 * enforces `requiredScopes`, and rejects tokens without an
 * expiration or past it. On any failure it throws an {@link OAuthError} —
 * pass that to {@link bearerAuthChallengeResponse} for the matching HTTP
 * answer, or use {@link requireBearerAuth} to get both steps as one call.
 *
 * Framework adapters build on this: `requireBearerAuth` from
 * `@modelcontextprotocol/express` feeds it `req.headers.authorization`.
 */
export async function verifyBearerToken(
    authorizationHeader: string | null | undefined,
    options: VerifyBearerTokenOptions
): Promise<AuthInfo> {
    const { verifier, requiredScopes = [], expectedResource } = options;

    if (!authorizationHeader) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'Missing Authorization header');
    }

    const [type, token] = authorizationHeader.split(' ');
    if (type?.toLowerCase() !== 'bearer' || !token) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, "Invalid Authorization header format, expected 'Bearer TOKEN'");
    }

    const authInfo = await verifier.verifyAccessToken(token);

    // Check if the token was issued for this server (if configured)
    assertExpectedResource(authInfo, expectedResource);

    // RFC 9449 §7.2 ("Compatibility with the Bearer Authentication Scheme"): a DPoP-bound token
    // (cnf.jkt set) MUST NOT be honored under the plain Bearer scheme — accepting it here would
    // defeat the point of binding it to a proof key.
    // Only reachable when a verifier shared between bearerAuth and DPoP's requireDpopAuth
    // returns a bound token's AuthInfo to this (Bearer-only) gate.
    if (authInfo.cnf?.jkt) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'Token is DPoP-bound and must be presented with the DPoP scheme, not Bearer');
    }

    // Check if token has the required scopes (if any)
    if (requiredScopes.length > 0) {
        const hasAllScopes = requiredScopes.every(scope => authInfo.scopes.includes(scope));
        if (!hasAllScopes) {
            throw new OAuthError(OAuthErrorCode.InsufficientScope, 'Insufficient scope');
        }
    }

    // Check if the token is set to expire or if it is expired
    if (typeof authInfo.expiresAt !== 'number' || Number.isNaN(authInfo.expiresAt)) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'Token has no expiration time');
    } else if (authInfo.expiresAt < Date.now() / 1000) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'Token has expired');
    }

    // Hand the gate's discovery configuration inward with the verified token,
    // so challenges built after authentication (per-operation scope
    // challenges) advertise the same metadata document. A verifier-set value
    // wins over the gate's configuration.
    if (options.resourceMetadataUrl !== undefined && authInfo.resourceMetadataUrl === undefined) {
        return { ...authInfo, resourceMetadataUrl: options.resourceMetadataUrl };
    }

    return authInfo;
}

// Response.json() can ignore a replaced global Response.
function errorResponse(error: OAuthError, { status, headers }: { status: number; headers?: Record<string, string> }): Response {
    const body = JSON.stringify(error.toResponseObject());
    // @hono/node-server 1.x loses later header edits unless it is given a Headers object.
    return new Response(body, { status, headers: new Headers({ 'Content-Type': 'application/json', ...headers }) });
}

/**
 * Build the HTTP answer for a Bearer authentication failure.
 *
 * Maps an {@link OAuthError} to its status — `401` for `invalid_token` and
 * `403` for `insufficient_scope` (both carrying the `WWW-Authenticate: Bearer …`
 * challenge, with `resource_metadata` when configured so clients can discover
 * the Authorization Server), `500` for `server_error`, `400` for anything
 * else. A non-`OAuthError` value answers `500 server_error`. The body is the
 * OAuth error JSON.
 */
export function bearerAuthChallengeResponse(
    error: unknown,
    options?: Pick<BearerAuthOptions, 'requiredScopes' | 'resourceMetadataUrl'>
): Response {
    const { requiredScopes = [], resourceMetadataUrl } = options ?? {};

    if (!(error instanceof OAuthError)) {
        const serverError = new OAuthError(OAuthErrorCode.ServerError, 'Internal Server Error');
        return errorResponse(serverError, { status: 500 });
    }

    switch (error.code) {
        case OAuthErrorCode.InvalidToken: {
            const challenge = buildWwwAuthenticateHeader(error.code, error.message, requiredScopes, resourceMetadataUrl);
            return errorResponse(error, { status: 401, headers: { 'WWW-Authenticate': challenge } });
        }
        case OAuthErrorCode.InsufficientScope: {
            const challenge = buildWwwAuthenticateHeader(error.code, error.message, requiredScopes, resourceMetadataUrl);
            return errorResponse(error, { status: 403, headers: { 'WWW-Authenticate': challenge } });
        }
        case OAuthErrorCode.ServerError: {
            return errorResponse(error, { status: 500 });
        }
        default: {
            return errorResponse(error, { status: 400 });
        }
    }
}

/**
 * Require a valid Bearer token on web-standard requests.
 *
 * The framework-free counterpart of `requireBearerAuth` from
 * `@modelcontextprotocol/express`, for hosts whose HTTP surface is a
 * `fetch(request)` handler — Cloudflare Workers, Deno, Bun, Hono. The
 * returned gate resolves to the verified {@link AuthInfo}, or to the
 * ready-to-return challenge `Response` when the request must be refused.
 *
 * @example
 * ```ts source="./bearerAuth.examples.ts#requireBearerAuth_fetchGate"
 * const gate = requireBearerAuth({ verifier, requiredScopes: ['mcp'] });
 *
 * async function fetchHandler(request: Request): Promise<Response> {
 *     const auth: AuthInfo | Response = await gate(request);
 *     if (auth instanceof Response) return auth;
 *     return handler.fetch(request, { authInfo: auth });
 * }
 * ```
 */
export function requireBearerAuth(options: VerifyBearerTokenOptions): (request: Request) => Promise<AuthInfo | Response> {
    // Destructure at creation so a plain-JS caller passing undefined or
    // malformed options crashes at startup, not on the first request.
    const { verifier, requiredScopes = [], resourceMetadataUrl, expectedResource } = options;
    const resolved = { verifier, requiredScopes, resourceMetadataUrl, expectedResource };
    return async request => {
        // Outside the try: a wrong-framework misuse (no web-standard Request)
        // should throw loudly, not surface as a 500 challenge. Fetch's
        // Headers.get comma-joins repeated headers where Node keeps the
        // first; take the first segment so both adapters agree (the token68
        // alphabet has no comma, so this is lossless).
        const [authorizationHeader] = (request.headers.get('authorization') ?? '').split(',');
        try {
            return await verifyBearerToken(authorizationHeader || undefined, resolved);
        } catch (error) {
            return bearerAuthChallengeResponse(error, resolved);
        }
    };
}
