import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { afterEach, describe, expect, it } from 'vitest';

import { auth, type OAuthClientProvider, type OAuthDiscoveryState } from '../../src/client/auth';
import { StreamableHTTPClientTransport } from '../../src/client/streamableHttp';

const servers: Server[] = [];

function listen(server: Server): Promise<number> {
    servers.push(server);
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            if (address == null || typeof address === 'string') {
                reject(new Error('Unexpected server address'));
                return;
            }
            resolve(address.port);
        });
    });
}

async function closeServers(): Promise<void> {
    await Promise.all(
        servers.splice(0).map(
            server =>
                new Promise<void>(resolve => {
                    server.close(() => resolve());
                })
        )
    );
}

function createProvider(discoveryState?: OAuthDiscoveryState): OAuthClientProvider {
    return {
        get redirectUrl() {
            return 'http://127.0.0.1/callback';
        },
        get clientMetadata() {
            return { redirect_uris: ['http://127.0.0.1/callback'] };
        },
        clientInformation: async () => undefined,
        saveClientInformation: async () => {},
        tokens: async () => undefined,
        saveTokens: async () => {},
        redirectToAuthorization: async () => {},
        saveCodeVerifier: async () => {},
        codeVerifier: async () => 'verifier',
        discoveryState: async () => discoveryState
    };
}

describe('auth protected resource metadata validation', () => {
    afterEach(async () => {
        await closeServers();
    });

    const malformedBodies = {
        'schema-invalid': JSON.stringify({ authorization_servers: ['http://127.0.0.1:1'] }),
        'invalid JSON': '{"resource":'
    };
    const cachedAuthorizationServer: OAuthDiscoveryState = {
        authorizationServerUrl: 'http://127.0.0.1:1',
        authorizationServerMetadata: {
            issuer: 'http://127.0.0.1:1',
            authorization_endpoint: 'http://127.0.0.1:1/authorize',
            token_endpoint: 'http://127.0.0.1:1/token',
            response_types_supported: ['code']
        }
    };
    const entries: Record<string, (serverUrl: string) => Promise<unknown>> = {
        'fresh discovery': serverUrl => auth(createProvider(), { serverUrl }),
        'cached authorization server': serverUrl => auth(createProvider(cachedAuthorizationServer), { serverUrl }),
        'error-shaped callback': serverUrl =>
            new StreamableHTTPClientTransport(new URL(serverUrl), { authProvider: createProvider() }).finishAuth(
                new URLSearchParams({ error: 'access_denied' })
            )
    };
    const cases = Object.entries(malformedBodies).flatMap(([bodyKind, body]) =>
        Object.entries(entries).map(([entry, run]) => [bodyKind, entry, body, run] as const)
    );

    it.each(cases)('surfaces %s HTTP 200 protected resource metadata through %s', async (_bodyKind, _entry, body, run) => {
        const server = http.createServer((request: IncomingMessage, response: ServerResponse) => {
            if (request.url === '/.well-known/oauth-protected-resource') {
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(body);
                return;
            }

            response.writeHead(404, { 'content-type': 'text/plain' });
            response.end('not found');
        });

        const port = await listen(server);

        await expect(run(`http://127.0.0.1:${port}`)).rejects.toThrow(/Invalid OAuth protected resource metadata/);
    });
});
