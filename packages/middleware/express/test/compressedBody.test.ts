import { gzipSync } from 'node:zlib';

import supertest from 'supertest';

import { createMcpExpressApp } from '../src/express';

describe('createMcpExpressApp request bodies', () => {
    it.each([{}, { jsonLimit: '1mb' }])('answers 415 to a compressed body (options %j)', async options => {
        const app = createMcpExpressApp(options);
        app.post('/mcp', (req, res) => {
            res.json(req.body);
        });
        const response = await supertest(app)
            .post('/mcp')
            .set('Host', 'localhost:3000')
            .set('Content-Type', 'application/json')
            .set('Content-Encoding', 'gzip')
            .serialize(data => data)
            .send(gzipSync('{}'));
        expect(response.status).toBe(415);
    });
});
