import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler, fromJsonSchema, McpServer, type JsonSchemaType, type jsonSchemaValidator } from '@modelcontextprotocol/server';
import { SchemaValidator, precompile } from '@modelcontextprotocol/schema/mcp';

// Functions, because a server built per request passes a new but equal object each time.
const input = (): JsonSchemaType => ({
    type: 'object',
    properties: { owner: { type: 'string' }, perPage: { type: 'integer', maximum: 100 } },
    required: ['owner']
});
const output = (): JsonSchemaType => ({
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    properties: { url: { type: 'string', format: 'uri' } },
    required: ['url']
});

precompile([input()]);

// Lets bad output leave the server, so that the client is the one to catch it.
const unchecked: jsonSchemaValidator = {
    getValidator: () => data => ({ valid: true, data: data as never, errorMessage: undefined })
};

export default {
    async fetch(request: Request): Promise<Response> {
        const engines: Record<string, string> = {};
        const provider = (side: string): jsonSchemaValidator => ({
            getValidator<T>(schema: JsonSchemaType) {
                const validator = new SchemaValidator().getValidator<T>(schema);
                engines[side] = validator.engine;
                return validator;
            }
        });

        const handler = createMcpHandler(() => {
            const server = new McpServer({ name: 'server', version: '0' });
            server.registerTool(
                'profile',
                {
                    inputSchema: fromJsonSchema<{ owner: string }>(input(), provider('server')),
                    outputSchema: fromJsonSchema(output(), unchecked)
                },
                ({ owner }) => ({
                    content: [],
                    structuredContent: { url: `https://example.com/${owner}` }
                })
            );
            return server;
        });

        const client = new Client({ name: 'client', version: '0' }, { jsonSchemaValidator: provider('client') });
        await client.connect(
            new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
                fetch: (url, init) => handler.fetch(new Request(url, init))
            })
        );
        await client.listTools();
        const result = await client
            .callTool({ name: 'profile', arguments: (await request.json()) as Record<string, unknown> })
            .catch((error: unknown) => ({ thrown: String(error) }));
        await client.close();
        return Response.json({ engines, result });
    }
};
