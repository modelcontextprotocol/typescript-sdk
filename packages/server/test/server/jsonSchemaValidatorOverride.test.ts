import type { JsonSchemaType, jsonSchemaValidator, JsonSchemaValidatorResult } from '@modelcontextprotocol/core-internal';
import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/core-internal';

import { fromJsonSchema } from '../../src/fromJsonSchema';
import { McpServer } from '../../src/server/mcp';
import { Server } from '../../src/server/server';
import { AjvJsonSchemaValidator } from '../../src/validators/ajv';

class RecordingValidator implements jsonSchemaValidator {
    schemas: JsonSchemaType[] = [];
    values: unknown[] = [];

    getValidator<T>(schema: JsonSchemaType) {
        this.schemas.push(schema);
        return (value: unknown): JsonSchemaValidatorResult<T> => {
            this.values.push(value);
            return { valid: true, data: value as T, errorMessage: undefined };
        };
    }
}

describe('server JSON Schema validator overrides', () => {
    test('Server constructor uses a custom validator for elicitation response validation', async () => {
        const validator = new RecordingValidator();
        const server = new Server(
            { name: 'test-server', version: '1.0.0' },
            {
                capabilities: {},
                jsonSchemaValidator: validator
            }
        );

        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await server.connect(serverTransport);
        await clientTransport.start();

        const initializeResponse = new Promise(resolve => {
            clientTransport.onmessage = message => resolve(message);
        });
        await clientTransport.send({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
                protocolVersion: LATEST_PROTOCOL_VERSION,
                capabilities: { elicitation: { form: {} } },
                clientInfo: { name: 'test-client', version: '1.0.0' }
            }
        });
        await initializeResponse;

        clientTransport.onmessage = async message => {
            if ('method' in message && 'id' in message && message.method === 'elicitation/create') {
                await clientTransport.send({
                    jsonrpc: '2.0',
                    id: message.id,
                    result: { action: 'accept', content: { name: 123 } }
                });
            }
        };

        await expect(
            server.elicitInput({
                message: 'What is your name?',
                requestedSchema: {
                    type: 'object',
                    properties: { name: { type: 'string' } },
                    required: ['name']
                }
            })
        ).resolves.toEqual({ action: 'accept', content: { name: 123 } });

        expect(validator.schemas).toEqual([
            {
                type: 'object',
                properties: { name: { type: 'string' } },
                required: ['name']
            }
        ]);
        expect(validator.values).toEqual([{ name: 123 }]);

        await server.close();
        await clientTransport.close();
    });

    test('fromJsonSchema uses an explicitly supplied custom validator', async () => {
        const validator = new RecordingValidator();
        const schema: JsonSchemaType = {
            type: 'object',
            properties: { name: { type: 'string' } },
            required: ['name']
        };

        const standardSchema = fromJsonSchema<{ name: string }>(schema, validator);
        expect(standardSchema['~standard'].validate({ name: 123 })).toEqual({ value: { name: 123 } });

        expect(validator.schemas).toEqual([schema]);
        expect(validator.values).toEqual([{ name: 123 }]);
    });

    test('registerTool with fromJsonSchema and AjvJsonSchemaValidator({ options: { useDefaults: true } }) delivers schema defaults to handler', async () => {
        const mcpServer = new McpServer({ name: 'defaults-server', version: '1.0.0' });
        const validator = new AjvJsonSchemaValidator({ options: { useDefaults: true } });
        let receivedArgs: unknown;

        mcpServer.registerTool(
            'search',
            {
                inputSchema: fromJsonSchema<{ query: string; limit: number; filter: { archived: boolean } }>(
                    {
                        $schema: 'https://json-schema.org/draft/2020-12/schema',
                        type: 'object',
                        required: ['query'],
                        properties: {
                            query: { type: 'string' },
                            limit: { type: 'integer', default: 25 },
                            filter: {
                                type: 'object',
                                default: {},
                                properties: {
                                    archived: { type: 'boolean', default: false }
                                }
                            }
                        }
                    },
                    validator
                )
            },
            async args => {
                receivedArgs = args;
                return { content: [{ type: 'text', text: JSON.stringify(args) }] };
            }
        );

        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await mcpServer.connect(serverTransport);
        await clientTransport.start();

        const nextMessage = () =>
            new Promise<unknown>(resolve => {
                clientTransport.onmessage = msg => resolve(msg);
            });

        const initDone = nextMessage();
        await clientTransport.send({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
                protocolVersion: LATEST_PROTOCOL_VERSION,
                capabilities: {},
                clientInfo: { name: 'test-client', version: '1.0.0' }
            }
        });
        await initDone;

        const callDone = nextMessage();
        await clientTransport.send({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'search', arguments: { query: 'mcp' } }
        });
        await callDone;

        expect(receivedArgs).toEqual({
            query: 'mcp',
            limit: 25,
            filter: { archived: false }
        });

        await mcpServer.close();
        await clientTransport.close();
    });
});
