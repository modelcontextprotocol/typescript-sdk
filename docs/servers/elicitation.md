---
shape: how-to
---
# Elicitation

A tool handler asks the end user a question mid-call with `ctx.mcpReq.elicitInput` — the connected client puts the question in front of them and the promise resolves with their answer.

## Ask for input with a form

**Form mode** carries a `message` and a `requestedSchema`: a flat JSON Schema of primitive fields the client renders as a form.

```ts source="../../examples/guides/servers/elicitation.examples.ts#registerTool_elicitForm"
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
```

`result.action` records what the end user did — `accept`, `decline`, or `cancel` — and `result.content` carries the submitted fields on accept only. The SDK validates accepted content against `requestedSchema` before `elicitInput` resolves, so the fields you read match the schema you sent.

::: info
On a 2026-07-28 connection `elicitInput` throws — a handler returns the request instead; see [Input required](./input-required.md) and [Protocol versions](../protocol-versions.md).
:::

The answer comes from the connected client's `elicitation/create` handler. Every call on this page uses an in-memory client whose handler stands in for a real host's UI — [Handle requests from the server](../clients/server-requests.md) covers the client side in full.

```ts source="../../examples/guides/servers/elicitation.examples.ts#Client_elicitationHandler"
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
```

Call `collect-feedback` and the elicitation round-trips through that handler inside the one tool call.

```ts source="../../examples/guides/servers/elicitation.examples.ts#callTool_collectFeedback"
const result = await client.callTool({ name: 'collect-feedback', arguments: { topic: 'the new editor' } });
console.log(result.content);
```

The handler resumes with the submitted fields and returns:

```
[
  {
    type: 'text',
    text: 'Recorded: {"rating":5,"comment":"Smooth setup"}'
  }
]
```

## Handle every action

Return a distinct result for each `action` so the model knows whether the end user confirmed, refused, or never answered.

```ts source="../../examples/guides/servers/elicitation.examples.ts#registerTool_elicitActions"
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
```

`result.content` is end-user input: schema-valid, still untrusted — the `accept` branch checks that the box was actually ticked before acting. Decline the form and the tool answers from the `decline` branch:

```
[ { type: 'text', text: 'Declined - nothing deleted.' } ]
```

## Prefill a field with a default

Set `default` on a field and the client renders the form with that value already filled in.

```ts source="../../examples/guides/servers/elicitation.examples.ts#registerTool_elicitDefault"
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
```

`requestedSchema` reaches the client unchanged, `default` included; the end user submits the prefilled `pdf` or picks `csv`. An accept with `format` left out still returns:

```
[ { type: 'text', text: 'Exported quarterly-sales as pdf.' } ]
```

::: info
A client that declares `elicitation: { form: { applyDefaults: true } }` — an SDK flag, not a protocol capability — fills defaulted fields the end user leaves out before the accept reaches your handler; the output above is that case.
:::

## Send the end user to a URL

**URL mode** replaces the form with a browser flow: pass `url` and a unique `elicitationId` instead of `requestedSchema`.

```ts source="../../examples/guides/servers/elicitation.examples.ts#registerTool_elicitUrl"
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
```

In URL mode, `accept` only means the end user agreed to open the link — it does **not** mean the external sign-in or payment has finished. Whatever the page collects — credentials, payment details, API keys — stays in the browser and never crosses the MCP connection; only your server's own out-of-band record (for example, an OAuth callback or payment webhook) proves completion. Because the handler's `url` branch accepts before any callback has run, `link-account` reports that the flow is not finished yet:

```
[ { type: 'text', text: 'Opened github sign-in — not finished yet.' } ]
```

## Signal that the URL flow finished

The client learns that the end user finished at the URL from a `notifications/elicitation/complete` notification that carries the same `elicitationId`. `server.server.createElicitationCompletionNotifier` returns the function that sends it — keep it where your callback endpoint can reach it, and record completion in your server's own state before sending the notification.

```ts source="../../examples/guides/servers/elicitation.examples.ts#createElicitationCompletionNotifier_connectCalendar"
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
```

On the client, answer `elicitation/create` with `{ action: 'accept' }` as soon as the user agrees to open the URL — do not hold that response waiting for `notifications/elicitation/complete`. Handle the completion notification separately so the host knows when the out-of-band flow finished and can update its UI or retry the tool call.

```ts source="../../examples/guides/servers/elicitation.examples.ts#setNotificationHandler_elicitationComplete"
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
```

Calling `connect-calendar` before the callback fires returns the pending message immediately:

```ts source="../../examples/guides/servers/elicitation.examples.ts#callTool_connectCalendar_timeout"
const opened = await client.callTool({ name: 'connect-calendar', arguments: { provider: 'google' } });
console.log(opened.content);
```

Once the callback endpoint runs `completeFlow` with the id from `state`, the server records completion and sends `notifications/elicitation/complete`, and calling `connect-calendar` again confirms the connection from server state (the id is fresh on every run):

```
[ { type: 'text', text: 'Consent link opened for google — finish in your browser and try again.' } ]
URL flow finished: c9a7bcfc-acc9-494c-8ce5-44c921232ea6
[ { type: 'text', text: 'Connected google.' } ]
```

::: info
This notification exists on 2025-11-25 connections only — the 2026-07-28 [input-required](./input-required.md) flow has no `elicitationId` and no completion signal; see [Protocol versions](../protocol-versions.md).
:::

## Keep secrets out of forms

Form answers travel back through the client and land in the model's context like any other tool result.

::: warning
Never collect sensitive information — passwords, API keys, payment details — through form elicitation. Use URL mode or an out-of-band flow instead.
:::

## Require the elicitation capability

Elicitation only works against a client that declared the `elicitation` capability — per mode: `form`, `url` — when it connected. Against a client without it, `elicitInput` throws before anything reaches the wire, and the thrown message comes back as an ordinary `isError` tool result:

```
{
  content: [
    { type: 'text', text: 'Client does not support form elicitation.' }
  ],
  isError: true
}
```

## Recap

- `ctx.mcpReq.elicitInput` sends an `elicitation/create` request mid-handler and resolves with the end user's answer.
- Form mode carries a `message` and a flat JSON-Schema `requestedSchema`; the SDK validates accepted content against it.
- `result.action` is `accept`, `decline`, or `cancel`; `result.content` is present only on accept.
- `default` on a `requestedSchema` field prefills the form; a client that declares `applyDefaults` fills the field in when the end user leaves it out.
- URL mode hands the end user a browser flow — use it for anything sensitive. In URL mode, `accept` only means the user agreed to open the link; verify completion from your server's own out-of-band record, and use `createElicitationCompletionNotifier` to emit `notifications/elicitation/complete` when the flow finishes.
- Calls against a client that never declared the `elicitation` capability fail before reaching the wire.
