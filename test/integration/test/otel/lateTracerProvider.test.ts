import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { afterAll, expect, it } from 'vitest';
import * as z from 'zod/v4';

const exporter = new InMemorySpanExporter();
const tracerProvider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

afterAll(async () => {
    await tracerProvider.shutdown();
    trace.disable();
});

function build() {
    const server = new McpServer({ name: 'weather', version: '1.0.0' }, { openTelemetry: true });
    server.registerTool('get-weather', { inputSchema: z.object({}) }, () => ({ content: [] }));
    return { server, client: new Client({ name: 'agent', version: '1.0.0' }, { openTelemetry: true }) };
}

async function spansFor({ server, client }: ReturnType<typeof build>) {
    exporter.reset();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await client.callTool({ name: 'get-weather', arguments: {} });
    await client.close();
    return exporter.getFinishedSpans().filter(span => span.name === 'tools/call get-weather');
}

it('records spans when the tracer provider is registered after the first traced instances are built', async () => {
    const early = build();
    trace.setGlobalTracerProvider(tracerProvider);

    expect(await spansFor(early)).toHaveLength(2);
    expect(await spansFor(build())).toHaveLength(2);
});
