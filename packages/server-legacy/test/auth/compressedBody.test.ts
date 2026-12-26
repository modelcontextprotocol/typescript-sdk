import { gzipSync } from 'node:zlib';

import express from 'express';
import supertest from 'supertest';

import type { OAuthServerProvider } from '../../src/auth/provider';
import { mcpAuthRouter } from '../../src/auth/router';

describe('mcpAuthRouter request bodies', () => {
    const provider = {
        clientsStore: { getClient: async () => undefined, registerClient: async (client: unknown) => client },
        revokeToken: async () => {}
    } as unknown as OAuthServerProvider;
    const app = express().use(mcpAuthRouter({ provider, issuerUrl: new URL('https://auth.example.com') }));

    it.each([
        ['/authorize', 'application/x-www-form-urlencoded', 'client_id=a'],
        ['/token', 'application/x-www-form-urlencoded', 'client_id=a'],
        ['/revoke', 'application/x-www-form-urlencoded', 'client_id=a'],
        ['/register', 'application/json', '{}']
    ])('answers 415 to a compressed body on %s', async (path, type, body) => {
        const response = await supertest(app)
            .post(path)
            .set('Content-Type', type)
            .set('Content-Encoding', 'gzip')
            .serialize(data => data)
            .send(gzipSync(body));
        expect(response.status).toBe(415);
    });
});
