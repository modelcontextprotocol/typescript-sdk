import { SchemaValidator } from '@modelcontextprotocol/schema/mcp';
import { createMcpHandler, fromJsonSchema, McpServer } from '@modelcontextprotocol/server';

// Global scope runs once per isolate and is the only place where Workers allow eval.
const validator = new SchemaValidator();
const inputSchema = fromJsonSchema<{ name: string; times?: number }>(
    {
        type: 'object',
        properties: { name: { type: 'string', minLength: 1 }, times: { type: 'integer', minimum: 1, maximum: 10 } },
        required: ['name'],
        additionalProperties: false
    },
    validator
);

// This runs for every request. A schema first seen here still works, without eval.
const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'greeter', version: '1.0.0' }, { jsonSchemaValidator: validator });
    server.registerTool('greet', { description: 'Greets someone', inputSchema }, async ({ name, times = 1 }) => ({
        content: [{ type: 'text', text: `Hello, ${name}!`.repeat(times) }]
    }));
    return server;
});

export default { fetch: (request: Request) => handler.fetch(request) };
