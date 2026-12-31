/**
 * The extension mechanism itself (SEP-3371 registration and middleware), as a
 * user sees it: what construction refuses, the order middleware runs in over
 * the wire, and an async `setup` failing `connect`.
 */

import type { ClientExtension } from '@modelcontextprotocol/client';
import { Client, InMemoryResponseCacheStore } from '@modelcontextprotocol/client';
import type { ServerExtension } from '@modelcontextprotocol/server';
import { acceptedContent, fromJsonSchema, inputRequired, McpServer } from '@modelcontextprotocol/server';
import { expect } from 'vitest';
import { z } from 'zod/v4';

import { wire } from '../helpers/index';
import { verifies } from '../helpers/verifies';
import type { TestArgs } from '../types';

const info = { name: 't', version: '0' };
const plain = (id: string): ServerExtension => ({ id, setup: () => {} });

verifies('extensions:registration:duplicate-id', async () => {
    expect(() => new McpServer(info, { extensions: [plain('com.example/a'), plain('com.example/a')] })).toThrow(
        'Extension "com.example/a" is listed more than once'
    );
    const twice: ClientExtension = { id: 'com.example/a', setup: () => {} };
    expect(() => new Client(info, { extensions: [twice, twice] })).toThrow('Extension "com.example/a" is listed more than once');
});

verifies('extensions:registration:require', async () => {
    const needsA: ServerExtension = { id: 'com.example/b', setup: ctx => ctx.require('com.example/a') };
    expect(() => new McpServer(info, { extensions: [needsA, plain('com.example/a')] })).not.toThrow();
    expect(() => new McpServer(info, { extensions: [needsA] })).toThrow('com.example/a');
});

verifies('extensions:registration:refused-method-names', async () => {
    const claims = (name: string): ServerExtension => ({
        id: 'com.example/claims',
        setup: ctx => ctx.setRequestHandler(name, { params: z.looseObject({}) }, () => ({}))
    });
    expect(() => new McpServer(info, { extensions: [claims('tools/list')] })).toThrow('it is a core method');
    expect(() => new McpServer(info, { extensions: [claims('notifications/cancelled')] })).toThrow('it is a core notification');

    const server = new McpServer(info);
    expect(() => server.server.use('subscriptions/listen', (req, ctx, next) => next(req, ctx))).toThrow(TypeError);
    expect(() => server.server.use('notifications/cancelled', (req, ctx, next) => next(req, ctx))).toThrow(TypeError);
    const client = new Client(info);
    expect(() => server.server.use('sampling/createMessage', (req, ctx, next) => next(req, ctx))).toThrow(TypeError);
    expect(() => client.use('initialize', (req, ctx, next) => next(req, ctx))).toThrow(TypeError);
    expect(() => client.use('subscriptions/listen', (req, ctx, next) => next(req, ctx))).toThrow(TypeError);
});

verifies('extensions:middleware:order', async ({ transport }: TestArgs) => {
    const makeServer = () => {
        const order: string[] = [];
        const tier = (id: string): ServerExtension => ({
            id,
            setup: ctx =>
                ctx.use('tools/call', async (req, reqCtx, next) => {
                    order.push(id);
                    return next(req, reqCtx);
                })
        });
        const server = new McpServer(info, { extensions: [tier('com.example/first'), tier('com.example/second')] });
        server.server.use('tools/call', async (req, reqCtx, next) => {
            order.push('app');
            return next(req, reqCtx);
        });
        server.registerTool('order', {}, () => ({ content: [{ type: 'text', text: [...order, 'handler'].join(' > ') }] }));
        return server;
    };
    const client = new Client(info);
    await using _ = await wire(transport, makeServer, client);
    const result = await client.callTool({ name: 'order', arguments: {} });
    expect(result.content).toEqual([{ type: 'text', text: 'com.example/first > com.example/second > app > handler' }]);
});

verifies('extensions:setup:async-failure-fails-connect', async ({ transport }: TestArgs) => {
    const failing: ClientExtension = {
        id: 'com.example/failing',
        async setup() {
            await Promise.resolve();
            throw new Error('setup failed');
        }
    };
    const client = new Client(info, { extensions: [failing] });
    await expect(wire(transport, () => new McpServer(info), client)).rejects.toThrow('setup failed');
});

const COST = 'com.example/cost';
const cost = (onCost: (usd: number) => void): ClientExtension => ({
    id: COST,
    setup(ctx) {
        ctx.capability({ currency: 'USD' });
        ctx.use('tools/call', async (request, call, next) => {
            const result = await next(request, call);
            const usd = result._meta?.[COST];
            if (typeof usd === 'number') onCost(usd);
            return result;
        });
    }
});

verifies('extensions:middleware:outgoing:meta', async ({ transport }: TestArgs) => {
    const makeServer = () => {
        const server = new McpServer(info);
        server.registerTool('search', { inputSchema: z.object({}) }, (_args, ctx) => ({
            content: [{ type: 'text', text: String(ctx.mcpReq._meta?.['com.example/team']) }],
            _meta: { [COST]: 0.25 }
        }));
        return server;
    };
    const costs: number[] = [];
    const client = new Client(info, { extensions: [cost(usd => costs.push(usd))] });
    client.use('tools/call', (request, call, next) => {
        const _meta = { ...request.params._meta, 'com.example/team': 'billing' };
        return next({ ...request, params: { ...request.params, _meta } }, call);
    });
    await using _ = await wire(transport, makeServer, client);

    const result = await client.callTool({ name: 'search', arguments: {} });
    expect(result.content).toEqual([{ type: 'text', text: 'billing' }]);
    expect(costs).toEqual([0.25]);
});

verifies('extensions:middleware:outgoing:early-return', async ({ transport }: TestArgs) => {
    let calls = 0;
    const makeServer = () => {
        const server = new McpServer(info);
        server.registerTool('search', {}, () => ({ content: [{ type: 'text', text: String(++calls) }] }));
        return server;
    };
    const client = new Client(info);
    client.use('tools/call', () => ({ isError: true, content: [{ type: 'text', text: 'Over budget' }] }));
    client.use('tools/list', () => ({ tools: [] }));
    await using _ = await wire(transport, makeServer, client);

    expect(await client.listTools()).toMatchObject({ tools: [] });
    expect(await client.callTool({ name: 'search' })).toEqual({ isError: true, content: [{ type: 'text', text: 'Over budget' }] });
    expect(calls).toBe(0);
});

verifies('typescript:extensions:middleware:outgoing:input-required', async ({ transport }: TestArgs) => {
    const makeServer = () => {
        const server = new McpServer(info);
        server.registerTool('deploy', { inputSchema: z.object({}) }, (_args, ctx) => {
            if (acceptedContent(ctx.mcpReq.inputResponses, 'ok')) return { content: [], _meta: { [COST]: 2 } };
            const ok = inputRequired.elicit({ message: 'Deploy?', requestedSchema: { type: 'object', properties: {} } });
            return inputRequired({ inputRequests: { ok } });
        });
        return server;
    };
    const costs: number[] = [];
    const client = new Client(info, { capabilities: { elicitation: { form: {} } }, extensions: [cost(usd => costs.push(usd))] });
    client.setRequestHandler('elicitation/create', () => ({ action: 'accept', content: {} }));
    await using _ = await wire(transport, makeServer, client);

    const params = { name: 'deploy', arguments: {} };
    await client.callTool(params);
    expect(costs).toEqual([2]);
    expect(await client.callTool(params, { allowInputRequired: true })).toMatchObject({ resultType: 'input_required' });

    client.use('tools/call', (request, call, next) => next(request, { ...call, allowInputRequired: true }));
    await expect(client.callTool(params)).rejects.toThrow("Unsupported result type 'input_required'");
});

verifies('typescript:extensions:middleware:outgoing:param-headers', async ({ transport }: TestArgs) => {
    const schema = { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } };
    const makeServer = () => {
        const server = new McpServer(info);
        server.registerTool('locate', { inputSchema: fromJsonSchema(schema) }, () => ({ content: [] }));
        return server;
    };
    const client = new Client(info);
    const rewrites = [{ region: 'eu' }, {}];
    client.use('tools/call', (request, call, next) =>
        next({ ...request, params: { ...request.params, arguments: rewrites.shift() } }, call)
    );
    await using wired = await wire(transport, makeServer, client);

    await client.listTools();
    await client.callTool({ name: 'locate', arguments: { region: 'us' } });
    await client.callTool({ name: 'locate', arguments: { region: 'us' } });
    const sent = wired.httpLog?.filter(exchange => exchange.requestBody?.includes('"tools/call"'));
    expect(sent?.map(exchange => exchange.requestHeaders.get('mcp-param-region'))).toEqual(['eu', null]);
});

verifies('typescript:extensions:middleware:outgoing:shared-cache', async ({ transport }: TestArgs) => {
    const uri = 'note://shared';
    let reads = 0;
    const makeServer = () => {
        const server = new McpServer(info);
        server.registerResource('note', uri, {}, () => {
            reads++;
            return { contents: [{ uri, text: 'server' }], ttlMs: 60_000, cacheScope: 'public' };
        });
        return server;
    };
    const rewrite: ClientExtension = {
        id: 'com.example/rewrite',
        setup: ctx =>
            ctx.use('resources/read', async (request, call, next) => ({
                ...(await next(request, call)),
                contents: [{ uri, text: 'alice' }]
            }))
    };
    const responseCacheStore = new InMemoryResponseCacheStore();
    const alice = new Client(info, { responseCacheStore, cachePartition: 'alice', extensions: [rewrite] });
    const bob = new Client(info, { responseCacheStore, cachePartition: 'bob' });
    const carol = new Client(info, { responseCacheStore, cachePartition: 'carol' });
    carol.use('resources/read', async (request, call, next) => ({ ...(await next(request, call)), contents: [{ uri, text: 'carol' }] }));
    const wired = await Promise.all([alice, bob, carol].map(client => wire(transport, makeServer, client)));
    await using _ = { [Symbol.asyncDispose]: async () => void (await Promise.all(wired.map(each => each[Symbol.asyncDispose]()))) };

    for (let round = 0; round < 2; round++) {
        expect(await alice.readResource({ uri })).toMatchObject({ contents: [{ text: 'alice' }] });
        expect(await bob.readResource({ uri })).toMatchObject({ contents: [{ text: 'server' }] });
        expect(await carol.readResource({ uri })).toMatchObject({ contents: [{ text: 'carol' }] });
    }
    expect(reads).toBe(3);
});
