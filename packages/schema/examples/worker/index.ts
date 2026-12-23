// An MCP server on Cloudflare Workers. It has no authentication: add some before you deploy it.
import { createMcpHandler, fromJsonSchema, McpServer } from '@modelcontextprotocol/server';
import { SchemaValidator } from '@modelcontextprotocol/schema/mcp';

const validator = new SchemaValidator();

// Global scope runs once per isolate and may eval, so this becomes generated code.
const inputSchema = fromJsonSchema<{ title: string; labels?: string[]; due?: string }>(
    {
        type: 'object',
        properties: {
            title: { type: 'string', minLength: 1 },
            labels: { type: 'array', items: { enum: ['bug', 'feature'] }, uniqueItems: true },
            due: { type: 'string', format: 'date' }
        },
        required: ['title'],
        additionalProperties: false
    },
    validator
);

// The factory runs on every request. Schemas first seen there use the interpreter.
const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'issues', version: '1.0.0' }, { jsonSchemaValidator: validator });
    server.registerTool('create_issue', { description: 'Create an issue', inputSchema }, ({ title }) => ({
        content: [{ type: 'text', text: `Created "${title}"` }]
    }));
    return server;
});

export default { fetch: (request: Request) => handler.fetch(request) };
