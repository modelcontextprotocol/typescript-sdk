/**
 * Companion example for `docs/servers/elicitation.md`.
 *
 * Every `ts` fence on that page is synced from a `//#region` in this file
 * (`pnpm sync:snippets --check`). The file also runs: the harness below the
 * regions drives every elicitation round over an in-memory transport pair and
 * prints the output the page quotes verbatim.
 *
 *     pnpm --filter @modelcontextprotocol/examples typecheck
 *     npx tsx guides/servers/elicitation.examples.ts        # from examples/
 *
 * @module
 */
/* eslint-disable no-console */
//#region registerTool_elicitForm
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

const server = new McpServer({ name: 'feedback', version: '1.0.0' });

server.registerTool(
    'collect-feedback',
    {
        description: 'Ask the user how something went',
        inputSchema: z.object({ topic: z.string() })
    },
    async ({ topic }, ctx) => {
        const result = await ctx.mcpReq.elicitInput({
            mode: 'form',
            message: `How was ${topic}?`,
            requestedSchema: {
                type: 'object',
                properties: {
                    rating: { type: 'number', title: 'Rating (1-5)', minimum: 1, maximum: 5 },
                    comment: { type: 'string', title: 'Comment' }
                },
                required: ['rating']
            }
        });
        if (result.action !== 'accept') {
            return { content: [{ type: 'text', text: `Feedback ${result.action}.` }] };
        }
        return { content: [{ type: 'text', text: `Recorded: ${JSON.stringify(result.content)}` }] };
    }
);
//#endregion registerTool_elicitForm

// "Handle every action" — a confirmation form whose handler answers all three actions.
//#region registerTool_elicitActions
server.registerTool(
    'delete-dataset',
    {
        description: 'Delete a dataset after the user confirms',
        inputSchema: z.object({ name: z.string() })
    },
    async ({ name }, ctx) => {
        const result = await ctx.mcpReq.elicitInput({
            mode: 'form',
            message: `Delete ${name}? This cannot be undone.`,
            requestedSchema: {
                type: 'object',
                properties: { confirm: { type: 'boolean', title: 'Yes, delete it' } },
                required: ['confirm']
            }
        });
        switch (result.action) {
            case 'accept':
                if (result.content?.confirm !== true) {
                    return { content: [{ type: 'text', text: 'Box left unchecked - nothing deleted.' }] };
                }
                return { content: [{ type: 'text', text: `Deleted ${name}.` }] };
            case 'decline':
                return { content: [{ type: 'text', text: 'Declined - nothing deleted.' }] };
            case 'cancel':
                return { content: [{ type: 'text', text: 'Dismissed - ask again later.' }] };
        }
    }
);
//#endregion registerTool_elicitActions

// "Prefill a field with a default" — the requested schema carries `default`.
// Wrapped so the harness can register the same tool on a second server whose
// client declares `applyDefaults`; the page's fence shows the body unindented.
function registerExportReport(server: McpServer): void {
    //#region registerTool_elicitDefault
    server.registerTool(
        'export-report',
        {
            description: 'Export a report after the user picks a format',
            inputSchema: z.object({ name: z.string() })
        },
        async ({ name }, ctx) => {
            const result = await ctx.mcpReq.elicitInput({
                mode: 'form',
                message: `Export ${name} as which format?`,
                requestedSchema: {
                    type: 'object',
                    properties: { format: { type: 'string', title: 'Format', enum: ['pdf', 'csv'], default: 'pdf' } },
                    required: ['format']
                }
            });
            if (result.action !== 'accept') {
                return { content: [{ type: 'text', text: `Export ${result.action}.` }] };
            }
            return { content: [{ type: 'text', text: `Exported ${name} as ${result.content?.format}.` }] };
        }
    );
    //#endregion registerTool_elicitDefault
}
registerExportReport(server);

// "Send the end user to a URL" — url mode hands the browser flow to the client.
//#region registerTool_elicitUrl
// Keyed by `${userId}:${provider}` so one user linking a provider never
// affects other users. Populated out-of-band by your OAuth callback endpoint.
const linkedAccounts = new Set<string>();

server.registerTool(
    'link-account',
    {
        description: 'Link a billing account through a hosted sign-in flow',
        inputSchema: z.object({ provider: z.string() })
    },
    async ({ provider }, ctx) => {
        const userId = ctx.http?.authInfo?.clientId ?? ctx.sessionId ?? 'anonymous';
        const accountKey = `${userId}:${provider}`;
        if (linkedAccounts.has(accountKey)) {
            return { content: [{ type: 'text', text: `Linked ${provider}.` }] };
        }
        const result = await ctx.mcpReq.elicitInput({
            mode: 'url',
            message: `Sign in to ${provider} to link your account`,
            url: `https://billing.example.com/connect/${encodeURIComponent(provider)}`,
            elicitationId: crypto.randomUUID()
        });
        if (result.action !== 'accept') {
            return { content: [{ type: 'text', text: `Sign-in ${result.action}.` }] };
        }
        // In URL mode, 'accept' only means the user agreed to open the URL —
        // check the server's own out-of-band record before claiming completion.
        if (!linkedAccounts.has(accountKey)) {
            return {
                content: [{ type: 'text', text: `Opened ${provider} sign-in — not finished yet.` }]
            };
        }
        return { content: [{ type: 'text', text: `Linked ${provider}.` }] };
    }
);
//#endregion registerTool_elicitUrl

// "Signal that the URL flow finished" — the server notifies the client when the
// out-of-band callback completes and records completion server-side.
//#region createElicitationCompletionNotifier_connectCalendar
const pendingFlows = new Map<string, { accountKey: string; notify: () => Promise<void> }>();
// Keyed by `${userId}:${provider}` so each user's connections stay isolated.
const connectedCalendars = new Set<string>();

server.registerTool(
    'connect-calendar',
    {
        description: 'Connect a calendar through a hosted consent flow',
        inputSchema: z.object({ provider: z.string() })
    },
    async ({ provider }, ctx) => {
        const userId = ctx.http?.authInfo?.clientId ?? ctx.sessionId ?? 'anonymous';
        const accountKey = `${userId}:${provider}`;
        if (connectedCalendars.has(accountKey)) {
            return { content: [{ type: 'text', text: `Connected ${provider}.` }] };
        }
        const elicitationId = crypto.randomUUID();
        pendingFlows.set(elicitationId, {
            accountKey,
            notify: server.server.createElicitationCompletionNotifier(elicitationId)
        });
        const result = await ctx.mcpReq.elicitInput(
            {
                mode: 'url',
                message: `Grant ${provider} calendar access`,
                url: `https://calendar.example.com/consent/${encodeURIComponent(provider)}?state=${elicitationId}`,
                elicitationId
            },
            { signal: ctx.mcpReq.signal }
        );
        if (result.action !== 'accept') {
            pendingFlows.delete(elicitationId);
            return { content: [{ type: 'text', text: `Consent ${result.action}.` }] };
        }
        if (!connectedCalendars.has(accountKey)) {
            return {
                content: [{ type: 'text', text: `Consent link opened for ${provider} — finish in your browser and try again.` }]
            };
        }
        return { content: [{ type: 'text', text: `Connected ${provider}.` }] };
    }
);

// The hosted flow redirects back to your server with the id in `state`; that
// callback endpoint records completion for that user and sends the notification.
async function completeFlow(elicitationId: string): Promise<void> {
    const flow = pendingFlows.get(elicitationId);
    if (!flow) return;
    connectedCalendars.add(flow.accountKey);
    pendingFlows.delete(elicitationId);
    await flow.notify();
}
//#endregion createElicitationCompletionNotifier_connectCalendar

// ---------------------------------------------------------------------------
// Harness (not shown on the page beyond the two regions below). An in-memory
// client plays the end user; a real host renders UI instead. Imported
// dynamically so the page's lead region stays self-contained.
// ---------------------------------------------------------------------------

const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client');

// The client-side handler the page shows once (the full client story lives in
// docs/clients/server-requests.md).
//#region Client_elicitationHandler
const client = new Client({ name: 'feedback-host', version: '1.0.0' }, { capabilities: { elicitation: { form: {}, url: {} } } });

client.setRequestHandler('elicitation/create', async request => {
    if (request.params.mode === 'url') {
        // Show request.params.url to the user and open it if they consent.
        // 'accept' only means they agreed to open the link — not that they finished there.
        return { action: 'accept' };
    }
    // Render request.params.requestedSchema as a form; return what the user typed.
    return { action: 'accept', content: { rating: 5, comment: 'Smooth setup' } };
});
//#endregion Client_elicitationHandler

const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
await client.connect(clientTransport);

// "Ask for input with a form" — the accept round trip the page quotes.
//#region callTool_collectFeedback
const result = await client.callTool({ name: 'collect-feedback', arguments: { topic: 'the new editor' } });
console.log(result.content);
//#endregion callTool_collectFeedback

// "Send the end user to a URL" — the handler's url branch accepts.
const linked = await client.callTool({ name: 'link-account', arguments: { provider: 'github' } });
console.log(linked.content);

// "Handle every action" — the end user clicks Decline; the harness simulates
// that by swapping in a handler that declines every request.
client.setRequestHandler('elicitation/create', async () => ({ action: 'decline' }));
const declined = await client.callTool({ name: 'delete-dataset', arguments: { name: 'staging-snapshots' } });
console.log(declined.content);

// "Signal that the URL flow finished" — the client returns 'accept' as soon as
// the user agrees to open the link, and listens separately for the out-of-band
// completion notification.
//#region setNotificationHandler_elicitationComplete
const completedIds = new Set<string>();

client.setNotificationHandler('notifications/elicitation/complete', notification => {
    console.log('URL flow finished:', notification.params.elicitationId);
    completedIds.add(notification.params.elicitationId);
});

client.setRequestHandler('elicitation/create', async request => {
    if (request.params.mode === 'url') {
        // Show request.params.url to the user and open it if they consent;
        // do not hold this response waiting for notifications/elicitation/complete.
        return { action: 'accept' };
    }
    return { action: 'accept', content: { rating: 5, comment: 'Smooth setup' } };
});
//#endregion setNotificationHandler_elicitationComplete

// The client answers accept immediately (not finished yet). Once the hosted
// flow's callback fires `completeFlow`, the server records completion and sends
// `notifications/elicitation/complete`, and a follow-up tool call succeeds.
//#region callTool_connectCalendar_timeout
const opened = await client.callTool({ name: 'connect-calendar', arguments: { provider: 'google' } });
console.log(opened.content);
//#endregion callTool_connectCalendar_timeout
const openedText = Array.isArray(opened.content) && opened.content[0]?.type === 'text' ? opened.content[0].text : undefined;
if (opened.isError || openedText !== 'Consent link opened for google — finish in your browser and try again.') {
    throw new Error(`elicitation.md claim failed: initial URL accept returned ${JSON.stringify(opened.content)}`);
}
for (const parkedId of pendingFlows.keys()) {
    await completeFlow(parkedId);
    if (!completedIds.has(parkedId)) {
        throw new Error(`elicitation.md claim failed: completion notification for ${parkedId} did not reach client`);
    }
}
const connected = await client.callTool({ name: 'connect-calendar', arguments: { provider: 'google' } });
console.log(connected.content);
const connectedText = Array.isArray(connected.content) && connected.content[0]?.type === 'text' ? connected.content[0].text : undefined;
if (connected.isError || connectedText !== 'Connected google.' || pendingFlows.size !== 0) {
    throw new Error(`elicitation.md claim failed: completion round returned ${JSON.stringify(connected.content)}`);
}

// "Prefill a field with a default" — a client that declares `applyDefaults`
// accepts with `format` left out; the SDK fills it from the schema before the
// accept reaches the handler.
const defaultsClient = new Client(
    { name: 'defaults-host', version: '1.0.0' },
    { capabilities: { elicitation: { form: { applyDefaults: true } } } }
);
defaultsClient.setRequestHandler('elicitation/create', async () => ({ action: 'accept', content: {} }));
const [defaultsClientTransport, defaultsServerTransport] = InMemoryTransport.createLinkedPair();
const defaultsServer = new McpServer({ name: 'feedback', version: '1.0.0' });
registerExportReport(defaultsServer);
await defaultsServer.connect(defaultsServerTransport);
await defaultsClient.connect(defaultsClientTransport);
const exported = await defaultsClient.callTool({ name: 'export-report', arguments: { name: 'quarterly-sales' } });
console.log(exported.content);
const exportedText = Array.isArray(exported.content) && exported.content[0]?.type === 'text' ? exported.content[0].text : undefined;
if (exported.isError || exportedText !== 'Exported quarterly-sales as pdf.') {
    throw new Error(`elicitation.md claim failed: applyDefaults round returned ${JSON.stringify(exported.content)}`);
}
await defaultsClient.close();
await defaultsServer.close();

// "Require the elicitation capability" — the same form tool served to a client
// that never declared the elicitation capability. elicitInput throws before
// anything reaches the wire and the message becomes the tool result.
const plainServer = new McpServer({ name: 'feedback', version: '1.0.0' });
plainServer.registerTool(
    'collect-feedback',
    { description: 'Ask the user how something went', inputSchema: z.object({ topic: z.string() }) },
    async ({ topic }, ctx) => {
        const result = await ctx.mcpReq.elicitInput({
            mode: 'form',
            message: `How was ${topic}?`,
            requestedSchema: { type: 'object', properties: { rating: { type: 'number' } }, required: ['rating'] }
        });
        return { content: [{ type: 'text', text: result.action }] };
    }
);
const plainClient = new Client({ name: 'no-elicitation-host', version: '1.0.0' });
const [plainClientTransport, plainServerTransport] = InMemoryTransport.createLinkedPair();
await plainServer.connect(plainServerTransport);
await plainClient.connect(plainClientTransport);
const failed = await plainClient.callTool({ name: 'collect-feedback', arguments: { topic: 'anything' } });
console.log(failed);

await plainClient.close();
await plainServer.close();
await client.close();
await server.close();
