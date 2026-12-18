/**
 * Better Auth Server Setup for MCP Demo
 *
 * DEMO ONLY - NOT FOR PRODUCTION
 *
 * This creates a standalone OAuth Authorization Server using better-auth
 * that MCP clients can use to obtain access tokens.
 *
 * See: https://www.better-auth.com/docs/plugins/mcp
 */

import type { OAuthTokenVerifier } from '@modelcontextprotocol/express';
import type { AuthInfo } from '@modelcontextprotocol/server';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import { toNodeHandler } from 'better-auth/node';
import { oAuthDiscoveryMetadata, oAuthProtectedResourceMetadata } from 'better-auth/plugins';
import cors from 'cors';
import type { NextFunction, Request, Response as ExpressResponse, Router } from 'express';
import express from 'express';

import type { DemoAuth } from './auth';
import { createDemoAuth, DEMO_USER_CREDENTIALS } from './auth';

export interface SetupAuthServerOptions {
    authServerUrl: URL;
    mcpServerUrl: URL;
    /**
     * Examples should be used for **demo** only and not for production purposes, however this mode disables some logging and other features.
     */
    demoMode: boolean;
    /**
     * Enable verbose logging of better-auth requests/responses.
     * WARNING: This may log sensitive information like tokens and cookies.
     * Only use for debugging purposes.
     */
    dangerousLoggingEnabled?: boolean;
    /**
     * DEMO ONLY. When `true`, the `/api/auth/mcp/authorize` endpoint skips the
     * consent screen entirely and immediately 302s back to the client's
     * `redirect_uri` with an authorization `code` — exactly what would happen
     * after a real user clicked **Approve**. Mechanically this strips the OIDC
     * `prompt` parameter from the request before it reaches better-auth, so the
     * MCP plugin's authorize handler takes its no-consent fast path. Combined
     * with the `/sign-in` page that auto-signs-in the demo user, the entire
     * authorization-code flow becomes a deterministic chain of 302s a headless
     * client can follow with `fetch(..., { redirect: 'manual' })`.
     *
     * The `examples/oauth/` server enables this when
     * `OAUTH_DEMO_AUTO_CONSENT=1` so the CI client (`client.ts`) can drive the
     * full browser flow without a browser. NEVER enable in production.
     */
    autoConsent?: boolean;
}

// Store auth instance globally so it can be used for token verification
let globalAuth: DemoAuth | null = null;
let demoUserCreated = false;

/**
 * Gets the global auth instance (must call setupAuthServer first)
 */
export function getAuth(): DemoAuth {
    if (!globalAuth) {
        throw new Error('Auth not initialized. Call setupAuthServer first.');
    }
    return globalAuth;
}

/**
 * Ensures the demo user exists by calling signUpEmail (creates user with proper password hash)
 * Returns true if successful, false if user already exists (which is fine)
 */
async function ensureDemoUserExists(auth: DemoAuth): Promise<void> {
    if (demoUserCreated) return;

    try {
        // Try to sign up the demo user
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (auth.api as any).signUpEmail({
            body: {
                email: DEMO_USER_CREDENTIALS.email,
                password: DEMO_USER_CREDENTIALS.password,
                name: DEMO_USER_CREDENTIALS.name
            }
        });
        console.log('[Auth] Demo user created via signUpEmail');
        demoUserCreated = true;
    } catch (error) {
        // User might already exist, which is fine
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('already') || message.includes('exists') || message.includes('unique')) {
            console.log('[Auth] Demo user already exists');
            demoUserCreated = true;
        } else {
            console.error('[Auth] Failed to create demo user:', error);
            throw error;
        }
    }
}

/**
 * Sets up and starts the OAuth Authorization Server on a separate port.
 *
 * @param options - Server configuration
 */
export function setupAuthServer(options: SetupAuthServerOptions): void {
    const { authServerUrl, mcpServerUrl, demoMode, dangerousLoggingEnabled = false, autoConsent = false } = options;

    // Create better-auth instance with MCP plugin
    const auth = createDemoAuth({
        baseURL: authServerUrl.toString().replace(/\/$/, ''),
        resource: mcpServerUrl.toString(),
        loginPage: '/sign-in',
        demoMode: demoMode
    });

    // Store globally for token verification
    globalAuth = auth;

    // Create Express app for auth server
    const authApp = express();

    // Enable CORS for all origins (demo only) - must be before other middleware
    // WARNING: This configuration is for demo purposes only. In production, you should restrict this to specific origins and configure CORS yourself.
    authApp.use(
        cors({
            origin: '*' // WARNING: This allows all origins to access the auth server. In production, you should restrict this to specific origins.
        })
    );

    // Create better-auth handler
    // toNodeHandler bypasses Express methods
    const betterAuthHandler = toNodeHandler(auth);

    // The issuer identifier this AS publishes in its metadata; must exactly match the
    // `issuer` value better-auth emits at /.well-known/oauth-authorization-server.
    const issuer = authServerUrl.toString().replace(/\/$/, '');
    const issuerOrigin = new URL(issuer).origin;

    // RFC 9207 (SEP-2468): append `iss` to every authorization-response redirect (success
    // and error) that targets the client's redirect_uri. better-auth does not emit `iss`
    // itself yet, so intercept the 302 Location header. Internal hops (to /sign-in or back
    // to /api/auth/mcp/authorize) are left untouched.
    authApp.use('/api/auth/mcp/authorize', (_req: Request, res: ExpressResponse, next: NextFunction) => {
        const originalWriteHead = res.writeHead.bind(res);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        res.writeHead = function (statusCode: number, ...args: any[]) {
            const headers = args.find(a => typeof a === 'object' && a !== null) as Record<string, string> | undefined;
            const loc = headers?.location ?? headers?.Location ?? (res.getHeader('Location') as string | undefined);
            if (statusCode >= 300 && statusCode < 400 && loc && !loc.startsWith('/') && new URL(loc).origin !== issuerOrigin) {
                const u = new URL(loc);
                u.searchParams.set('iss', issuer);
                if (headers && 'location' in headers) headers.location = u.href;
                else if (headers && 'Location' in headers) headers.Location = u.href;
                else res.setHeader('Location', u.href);
            }
            return originalWriteHead(statusCode, ...args);
        } as typeof res.writeHead;
        next();
    });

    // DEMO ONLY: simulate the user clicking "Approve" on the consent screen.
    // The SDK auth driver appends `prompt=consent` whenever it requests the
    // `offline_access` scope (per OIDC §11). With a real user, better-auth
    // would render a consent UI and wait for an explicit Approve; here we drop
    // `prompt` from the query before it reaches better-auth so its authorize
    // handler takes the no-consent fast path and 302s straight back to
    // `redirect_uri?code=...`. See {@link SetupAuthServerOptions.autoConsent}.
    if (autoConsent) {
        authApp.use((req: Request, _res: ExpressResponse, next: NextFunction) => {
            const qmark = req.url.indexOf('?');
            if (req.path === '/api/auth/mcp/authorize' && qmark !== -1) {
                const search = new URLSearchParams(req.url.slice(qmark + 1));
                if (search.has('prompt')) {
                    search.delete('prompt');
                    const qs = search.toString();
                    // toNodeHandler reconstructs the Fetch Request from req.url
                    // (req.baseUrl is empty at the app level), so rewriting it
                    // here is what better-auth's handler will see.
                    req.url = `/api/auth/mcp/authorize${qs ? `?${qs}` : ''}`;
                }
            }
            next();
        });
    }

    // Mount better-auth handler BEFORE body parsers
    // toNodeHandler reads the raw request body, so Express must not consume it first
    if (dangerousLoggingEnabled) {
        // Verbose logging mode - intercept at Node.js level to see all requests/responses
        // WARNING: This may log sensitive information like tokens and cookies
        authApp.all('/api/auth/{*splat}', (req, res) => {
            const ts = new Date().toISOString();
            console.log(`\n${'='.repeat(60)}`);
            console.log(`${ts} [AUTH] ${req.method} ${req.originalUrl}`);
            console.log(`${ts} [AUTH] Query:`, JSON.stringify(req.query));
            console.log(`${ts} [AUTH] Headers.Cookie:`, req.headers.cookie?.slice(0, 100));

            // Intercept writeHead to capture status and headers (including redirects)
            const originalWriteHead = res.writeHead.bind(res);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            res.writeHead = function (statusCode: number, ...args: any[]) {
                console.log(`${ts} [AUTH] >>> Response Status: ${statusCode}`);
                // Headers can be in different positions depending on the overload
                const headers = args.find(a => typeof a === 'object' && a !== null);
                if (headers) {
                    if (headers.location || headers.Location) {
                        console.log(`${ts} [AUTH] >>> Location (redirect): ${headers.location || headers.Location}`);
                    }
                    console.log(`${ts} [AUTH] >>> Headers:`, JSON.stringify(headers));
                }
                return originalWriteHead(statusCode, ...args);
            };

            // Intercept write to capture response body
            const originalWrite = res.write.bind(res);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            res.write = function (chunk: any, ...args: any[]) {
                if (chunk) {
                    const bodyPreview = typeof chunk === 'string' ? chunk.slice(0, 500) : chunk.toString().slice(0, 500);
                    console.log(`${ts} [AUTH] >>> Body: ${bodyPreview}`);
                }
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                return originalWrite(chunk, ...(args as [any]));
            };

            return betterAuthHandler(req, res);
        });
    } else {
        // Normal mode - no verbose logging
        authApp.all('/api/auth/{*splat}', toNodeHandler(auth));
    }

    // OAuth metadata endpoints using better-auth's built-in handlers
    // Add explicit OPTIONS handler for CORS preflight
    authApp.options('/.well-known/oauth-authorization-server', cors());
    // Wrap better-auth's metadata to advertise RFC 9207 support (the `iss` middleware
    // above makes that claim true).
    const discoveryHandler = oAuthDiscoveryMetadata(auth);
    authApp.get('/.well-known/oauth-authorization-server', cors(), async (req: Request, res: ExpressResponse) => {
        const upstream = await discoveryHandler(new Request(new URL(req.originalUrl, issuer)));
        const body = (await upstream.json()) as Record<string, unknown>;
        body.authorization_response_iss_parameter_supported = true;
        res.status(upstream.status).json(body);
    });

    // Body parsers for non-better-auth routes (like /sign-in)
    authApp.use(express.json({ inflate: false }));
    authApp.use(express.urlencoded({ extended: true, inflate: false }));

    // Auto-login page that creates a real better-auth session
    // This simulates a user logging in and approving the OAuth request
    authApp.get('/sign-in', async (req: Request, res: ExpressResponse) => {
        // Get the OAuth authorization parameters from the query string
        const queryParams = new URLSearchParams(req.query as Record<string, string>);
        const redirectUri = queryParams.get('redirect_uri');
        const clientId = queryParams.get('client_id');

        if (!redirectUri || !clientId) {
            res.status(400).send(`
                <!DOCTYPE html>
                <html>
                <head><title>Demo Login</title></head>
                <body>
                    <h1>Demo OAuth Server</h1>
                    <p>Missing required OAuth parameters. This page should be accessed via OAuth flow.</p>
                </body>
                </html>
            `);
            return;
        }

        try {
            // Ensure demo user exists (creates with proper password hash)
            await ensureDemoUserExists(auth);

            // Create a session using better-auth's signIn API with asResponse to get Set-Cookie headers
            const signInResponse = await auth.api.signInEmail({
                body: {
                    email: DEMO_USER_CREDENTIALS.email,
                    password: DEMO_USER_CREDENTIALS.password
                },
                asResponse: true
            });

            console.log('[Auth] Sign-in response status:', signInResponse.status);

            // Forward all Set-Cookie headers from better-auth's response
            const setCookieHeaders = signInResponse.headers.getSetCookie();
            console.log('[Auth] Set-Cookie headers:', setCookieHeaders);

            for (const cookie of setCookieHeaders) {
                res.append('Set-Cookie', cookie);
            }

            console.log(`[Auth Server] Session created, redirecting to authorize`);

            // Redirect to the authorization endpoint
            const authorizeUrl = new URL('/api/auth/mcp/authorize', authServerUrl);
            authorizeUrl.search = queryParams.toString();

            res.redirect(authorizeUrl.toString());
        } catch (error) {
            console.error('[Auth Server] Failed to create session:', error);
            res.status(500).send(`
                <!DOCTYPE html>
                <html>
                <head><title>Demo Login Error</title></head>
                <body>
                    <h1>Demo OAuth Server - Error</h1>
                    <p>Failed to create demo session: ${error instanceof Error ? error.message : 'Unknown error'}</p>
                    <pre>${error instanceof Error ? error.stack : ''}</pre>
                </body>
                </html>
            `);
        }
    });

    // Start the auth server, bound to loopback explicitly — this demo server is
    // meant to be reached only from the same machine.
    const authPort = Number.parseInt(authServerUrl.port, 10);
    authApp.listen(authPort, '127.0.0.1', (error?: Error) => {
        if (error) {
            console.error('Failed to start auth server:', error);
            // eslint-disable-next-line unicorn/no-process-exit
            process.exit(1);
        }
        console.log(`OAuth Authorization Server listening on port ${authPort}`);
        console.log(`  Authorization: ${authServerUrl}api/auth/mcp/authorize`);
        console.log(`  Token: ${authServerUrl}api/auth/mcp/token`);
        console.log(`  Metadata: ${authServerUrl}.well-known/oauth-authorization-server`);
    });
}

/**
 * Creates an Express router that serves OAuth Protected Resource Metadata
 * on the MCP server using better-auth's built-in handler.
 *
 * This is needed because MCP clients discover the auth server by first
 * fetching protected resource metadata from the MCP server.
 *
 * Per RFC 9728 Section 3, the metadata URL includes the resource path.
 * E.g., for resource http://localhost:3000/mcp, metadata is at
 * http://localhost:3000/.well-known/oauth-protected-resource/mcp
 *
 * See: https://www.better-auth.com/docs/plugins/mcp#oauth-protected-resource-metadata
 *
 * @param resourcePath - The path of the MCP resource (e.g., '/mcp'). Defaults to '/mcp'.
 */
export function createProtectedResourceMetadataRouter(resourcePath = '/mcp'): Router {
    const auth = getAuth();
    const router = express.Router();

    // Construct the metadata path per RFC 9728 Section 3
    const metadataPath = `/.well-known/oauth-protected-resource${resourcePath}`;

    // Enable CORS for browser-based clients to discover the auth server
    // Add explicit OPTIONS handler for CORS preflight
    router.options(metadataPath, cors());
    router.get(metadataPath, cors(), toNodeHandler(oAuthProtectedResourceMetadata(auth)));

    return router;
}

/**
 * Demo {@link OAuthTokenVerifier} backed by better-auth's `getMcpSession`.
 * Pass this to `requireBearerAuth({ verifier: demoTokenVerifier, ... })` from
 * `@modelcontextprotocol/express` to validate Bearer tokens against the demo
 * Authorization Server started by `setupAuthServer`.
 */
export const demoTokenVerifier: OAuthTokenVerifier = {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
        const auth = getAuth();

        const headers = new Headers();
        headers.set('Authorization', `Bearer ${token}`);

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const session = await (auth.api as any).getMcpSession({ headers });
        if (!session) {
            throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid token');
        }

        const scopes = typeof session.scopes === 'string' ? session.scopes.split(' ') : ['openid'];
        const expiresAt = session.accessTokenExpiresAt
            ? Math.floor(new Date(session.accessTokenExpiresAt).getTime() / 1000)
            : Math.floor(Date.now() / 1000) + 3600;

        return { token, clientId: session.clientId, scopes, expiresAt };
    }
};
