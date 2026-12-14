/** The server fixture for the `sep-3371-server-extension-points` scenario. */
import type { ClientCapabilities, McpServer, ServerContext, ServerExtension, ServerExtensionContext } from '@modelcontextprotocol/server';
import { CLIENT_CAPABILITIES_META_KEY, inputRequired, ProtocolError } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import {
    aroundNotification,
    aroundRequest,
    ECHO,
    ECHO_ERROR,
    EVENT,
    events,
    INNER,
    isTraced,
    log,
    OUTER,
    REPORT,
    seeded,
    TextSchema,
    TOOL
} from './shared';

function peerSettings(ctx: ServerContext): unknown {
    const envelope = ctx.mcpReq.envelope as Record<string, ClientCapabilities | undefined> | undefined;
    return envelope?.[CLIENT_CAPABILITIES_META_KEY]?.extensions?.[OUTER];
}

function addLayer(
    target: Pick<ServerExtensionContext, 'use' | 'useNotification'>,
    layer: string,
    mintRequestState?: () => Promise<string>
): void {
    for (const method of [EVENT, 'notifications/progress']) {
        target.useNotification(method, (notification, _ctx, next) => aroundNotification(layer, notification, next));
    }
    for (const method of [ECHO, 'tools/call']) {
        target.use(method, (request, ctx, next) =>
            aroundRequest(layer, request, peerSettings(ctx), async marked => {
                const gated = isTraced(marked.params) && TextSchema.safeParse(marked.params.arguments).data?.text === 'gate';
                if (mintRequestState && gated) {
                    return inputRequired({ requestState: await mintRequestState() });
                }
                return next(marked, ctx);
            })
        );
    }
}

async function echo({ text }: { text: string }, ctx: ServerContext) {
    const { notify, signal, _meta } = ctx.mcpReq;
    const emit = (event: string) => notify({ method: EVENT, params: seeded({ text: event }) });
    if (text === 'fail') throw new ProtocolError(ECHO_ERROR, 'failed', { text });
    if (text === 'stream') {
        for (const event of ['one', 'suppress', 'two']) await emit(event);
        await notify({ method: 'notifications/progress', params: seeded({ progressToken: _meta?.progressToken, progress: 1 }) });
    }
    if (text === 'hold') {
        const cancelled = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        await emit('held');
        await cancelled;
        log.push('handler:hold');
    }
    return seeded({ text, receivedMeta: _meta, receivedText: text, peerSettings: peerSettings(ctx) });
}

export function conformanceExtensions(mintRequestState: () => Promise<string>): ServerExtension[] {
    return [
        {
            id: OUTER,
            setup(ctx) {
                ctx.capability({ level: 1 });
                ctx.setRequestHandler(ECHO, { params: TextSchema }, echo);
                addLayer(ctx, 'outer-1');
                addLayer(ctx, 'outer-2', mintRequestState);
            }
        },
        {
            id: INNER,
            setup(ctx) {
                ctx.capability({ level: 2 });
                ctx.setRequestHandler(REPORT, { params: z.object({}) }, () => ({ log: log.splice(0), events: events.splice(0) }));
                ctx.setNotificationHandler(EVENT, { params: TextSchema }, params => void events.push(params));
                addLayer(ctx, 'inner');
            }
        }
    ];
}

/** The application's half of the fixture: its own layer and the tool. */
export function attachExtensionPointsApp(mcp: McpServer, mintRequestState: () => Promise<string>): void {
    addLayer(mcp.server, 'app');
    mcp.registerTool(
        TOOL,
        { description: "Returns the request's _meta as the middleware left it", inputSchema: z.object({ text: z.string() }) },
        async ({ text }, ctx) =>
            text === 'ask' && ctx.mcpReq.requestState() === undefined
                ? seeded(inputRequired({ requestState: await mintRequestState() }))
                : seeded({ content: [seeded({ type: 'text' as const, text: JSON.stringify(ctx.mcpReq._meta ?? {}) })] })
    );
}
