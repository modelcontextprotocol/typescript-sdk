import type { AuthInfo, JSONRPCRequest, MiddlewareExit, ServerContext } from '@modelcontextprotocol/core-internal';
import { OAuthError, OAuthErrorCode, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/core-internal';

import { bearerAuthChallengeResponse } from './middleware/bearerAuth';
import { getOAuthProtectedResourceMetadataUrl } from './middleware/oauthMetadata';

/** OAuth scopes to request before handling an MCP request. */
export interface ScopeChallenge {
    /** The exact, complete scope set to include in the challenge. Each scope must satisfy the OAuth `scope-token` grammar. */
    scopes: readonly [string, ...string[]];
    /** Optional human-readable detail satisfying the RFC 6750 `error-description` grammar. */
    errorDescription?: string;
}

/** Determines whether an MCP request needs an OAuth scope challenge. */
export type ScopeChallengeHandler = (context: {
    request: JSONRPCRequest;
    authInfo?: AuthInfo;
}) => ScopeChallenge | undefined | Promise<ScopeChallenge | undefined>;

/** @internal */
export function supportsScopeChallengeResolver(
    transport: unknown
): transport is { setScopeChallengeResolver(resolver: ScopeChallengeHandler): void } {
    return (
        typeof transport === 'object' &&
        transport !== null &&
        'setScopeChallengeResolver' in transport &&
        typeof (transport as { setScopeChallengeResolver: unknown }).setScopeChallengeResolver === 'function'
    );
}

function assertScope(scope: unknown, location: string): asserts scope is string {
    if (typeof scope !== 'string' || !/^[\u0021\u0023-\u005B\u005D-\u007E]+$/.test(scope)) {
        throw new TypeError(`${location} must satisfy the OAuth scope-token grammar`);
    }
}

function validateScopeChallenge(challenge: ScopeChallenge): ScopeChallenge {
    if (challenge === null || typeof challenge !== 'object' || !Array.isArray(challenge.scopes) || challenge.scopes.length === 0) {
        throw new TypeError('scope challenge must contain at least one scope');
    }
    for (const [index, scope] of challenge.scopes.entries()) {
        assertScope(scope, `scope challenge scopes[${index}]`);
    }
    if (challenge.errorDescription !== undefined && typeof challenge.errorDescription !== 'string') {
        throw new TypeError('scope challenge errorDescription must be a string');
    }
    if (challenge.errorDescription !== undefined && !/^[\u0020-\u0021\u0023-\u005B\u005D-\u007E]+$/.test(challenge.errorDescription)) {
        throw new TypeError('scope challenge errorDescription must satisfy the RFC 6750 error-description grammar');
    }
    return challenge;
}

/**
 * Creates a handler that requires every supplied scope exactly.
 *
 * Requests without authentication are left to the server's authentication gate.
 */
export function requireScopes(...scopes: readonly [string, ...string[]]): ScopeChallengeHandler {
    if (scopes.length === 0) {
        throw new TypeError('requireScopes must contain at least one scope');
    }
    for (const [index, scope] of scopes.entries()) {
        assertScope(scope, `requireScopes scope[${index}]`);
    }
    const requiredScopes = [...scopes] as [string, ...string[]];
    return ({ authInfo }) => {
        if (authInfo === undefined) return;
        const activeScopes = new Set(authInfo.scopes);
        if (requiredScopes.every(scope => activeScopes.has(scope))) return;
        return { scopes: requiredScopes };
    };
}

/** @internal */
export async function findScopeChallenge(
    requests: readonly JSONRPCRequest[],
    authInfo: AuthInfo | undefined,
    resolve: ScopeChallengeHandler
): Promise<ScopeChallenge | undefined> {
    for (const request of requests) {
        const challenge = await resolve({ request, ...(authInfo !== undefined && { authInfo }) });
        if (challenge !== undefined) {
            return validateScopeChallenge(challenge);
        }
    }
    return undefined;
}

function isPlainObject(value: object): boolean {
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

// Undefined for params that can't be compared as text, such as a `Date`.
function serializeParams(request: JSONRPCRequest): string | undefined {
    try {
        return JSON.stringify(request.params, function (this: Record<string, unknown>, key, value: unknown) {
            if (!Object.is(this[key], value)) throw new TypeError('has toJSON');
            if (typeof value !== 'object') return `${typeof value} ${String(value)}`;
            if (value !== null && !Array.isArray(value) && !isPlainObject(value)) throw new TypeError('not a plain object');
            return value;
        });
    } catch {
        return undefined;
    }
}

// Other class instances are shared, since a copy would lose their private state.
function copyValue<T>(value: T): T {
    if (Array.isArray(value)) return value.map(item => copyValue(item)) as T;
    if (typeof value !== 'object' || value === null) return value;
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (value instanceof Date && prototype === Date.prototype) return new Date(value) as T;
    if (value instanceof Map && prototype === Map.prototype) return new Map(copyValue([...value])) as T;
    if (value instanceof Set && prototype === Set.prototype) return new Set(copyValue([...value])) as T;
    if (!isPlainObject(value)) return value;
    return Object.setPrototypeOf(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyValue(item)])), prototype) as T;
}

// Puts back the fields that dispatch lifts onto the context.
function toWireRequest(request: JSONRPCRequest, { mcpReq }: ServerContext): JSONRPCRequest {
    const params = { ...request.params };
    if (mcpReq.envelope !== undefined) params._meta = { ...params._meta, ...mcpReq.envelope };
    if (mcpReq.inputResponses !== undefined) params.inputResponses = mcpReq.inputResponses;
    if (mcpReq.requestState() !== undefined) params.requestState = mcpReq.requestState();
    return { ...request, params };
}

/**
 * Runs `scopeChallenge` for the request middleware passes on, unless its params and callback are the ones already run.
 *
 * @internal
 */
export function scopeChallengeAfterMiddleware(
    findTarget: (request: JSONRPCRequest) => { scopeChallenge?: ScopeChallengeHandler } | undefined,
    alreadyRun: WeakMap<JSONRPCRequest, ScopeChallengeHandler | undefined>,
    onerror: (error: Error) => void
): MiddlewareExit<ServerContext> {
    return (received, { http }, handler, rawRequest) => {
        if (http === undefined) return handler;
        const { authInfo } = http;
        const callback = alreadyRun.get(rawRequest);
        const params = callback && serializeParams(received);

        return async (passed, ctx) => {
            // Copied, since middleware may go on changing its request before the handler reads it.
            const request = { ...passed, ...(passed.params !== undefined && { params: { ...passed.params } }) };
            const target = findTarget(request);
            if (target?.scopeChallenge === undefined) return handler(request, ctx);
            request.params = copyValue(request.params);
            if (target.scopeChallenge === callback && params !== undefined && params === serializeParams(request)) {
                return handler(request, ctx);
            }

            let challenge: ScopeChallenge | undefined;
            try {
                challenge = await findScopeChallenge([toWireRequest(request, ctx)], authInfo, context => target.scopeChallenge?.(context));
            } catch (error) {
                onerror(error instanceof Error ? error : new Error(String(error)));
                throw new ProtocolError(ProtocolErrorCode.InternalError, 'Internal server error');
            }
            if (challenge === undefined) return handler(request, ctx);
            // The HTTP response may have started, so this cannot be a 403.
            throw new ProtocolError(ProtocolErrorCode.InvalidRequest, challenge.errorDescription ?? 'Insufficient scope', {
                requiredScopes: challenge.scopes
            });
        };
    };
}

/**
 * The RFC 9728 Protected Resource Metadata URL to advertise on a scope
 * challenge, derived from the verified {@link AuthInfo}: the URL the
 * authentication gate stamped (`authInfo.resourceMetadataUrl`, set by the
 * bearer-auth helpers from their `resourceMetadataUrl` option), falling back
 * to the well-known location for an HTTP(S) RFC 8707 `resource` identifier, or
 * `undefined` when neither is available (the `resource_metadata` parameter is
 * then omitted, matching the bearer-auth challenges).
 *
 * @internal
 */
export function scopeChallengeResourceMetadataUrl(authInfo: AuthInfo | undefined): string | undefined {
    if (authInfo?.resourceMetadataUrl !== undefined) {
        return authInfo.resourceMetadataUrl;
    }
    if (authInfo?.resource?.protocol === 'https:' || authInfo?.resource?.protocol === 'http:') {
        return getOAuthProtectedResourceMetadataUrl(authInfo.resource);
    }
    return undefined;
}

/** @internal */
export function createScopeChallengeResponse(challenge: ScopeChallenge, resourceMetadataUrl: string | undefined): Response {
    return bearerAuthChallengeResponse(
        new OAuthError(OAuthErrorCode.InsufficientScope, challenge.errorDescription ?? 'Insufficient scope'),
        {
            requiredScopes: [...challenge.scopes],
            resourceMetadataUrl
        }
    );
}
