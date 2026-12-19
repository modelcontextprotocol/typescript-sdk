---
shape: how-to
---

# Tasks (extension)

::: warning Experimental
The `@modelcontextprotocol/server/ext/tasks` subpath (and `@modelcontextprotocol/core/ext/tasks`) is experimental: it may change in a minor release while the extensions SEPs settle.
:::

The [MCP Tasks extension](https://github.com/modelcontextprotocol/ext-tasks) (`io.modelcontextprotocol/tasks`) lets a tool answer with a **task handle** instead of blocking on work that takes minutes: the client polls `tasks/get`, answers `tasks/update`, and stops with `tasks/cancel`. `@modelcontextprotocol/server/ext/tasks` is the server side of that wire, as a [server extension](../advanced/extensions.md). It owns the protocol; you own the task's state and its execution, behind a `TaskStore`.

## Install the extension

`TasksExtension` takes the store. `InMemoryTaskStore` is the in-process reference; a persistent store implements the same four methods. The in-memory store needs one long-lived process: on Cloudflare Workers and other serverless hosts, bring your own store and execution.

```ts
import { McpServer } from '@modelcontextprotocol/server';
import { InMemoryTaskStore, TasksExtension } from '@modelcontextprotocol/server/ext/tasks';

const store = new InMemoryTaskStore();
const tasks = new TasksExtension(store);

const server = new McpServer({ name: 'report-server', version: '1.0.0' }, { extensions: [tasks] });
```

The server advertises `io.modelcontextprotocol/tasks` under `capabilities.extensions` and serves `tasks/get`, `tasks/update` and `tasks/cancel`.

Tasks need the 2026-07-28 revision, so serve through [`serveStdio`](../serving/stdio.md) or [`createMcpHandler`](../serving/http.md), not `server.connect(transport)`. Build the `McpServer` in their factory, and the store once outside it: a task outlives the server instance that created it.

## Answer a tool call with a task

Inside a tool handler, `tasks.create(ctx)` creates the task in the store, bound to the request's principal, and returns the handle the handler answers with. The work itself is yours to start however your server runs things — here, an async function driving the in-memory store's writer handle.

```ts
import type { TaskHandle } from '@modelcontextprotocol/server/ext/tasks';
import * as z from 'zod/v4';

server.registerTool('send_report', { inputSchema: z.object({ to: z.string() }) }, async ({ to }, ctx) => {
    const task = await tasks.create(ctx, { ttlMs: 3_600_000 });
    const handle = store.handle(task.taskId);
    // The work outlives the request: settle its failure as the tool error a thrown exception would have been.
    void sendReport(handle, to).catch(error => handle.complete({ content: [{ type: 'text', text: String(error) }], isError: true }));
    return task;
});

async function sendReport(handle: TaskHandle, to: string) {
    await handle.status('compiling');
    const report = await compile(to);
    const answers = await handle.requireInput({
        approve: { method: 'elicitation/create', params: { message: `send ${report.pages} pages to ${to}?`, mode: 'form', requestedSchema: { type: 'object', properties: {} } } }
    });
    if (answers.approve?.action !== 'accept' || handle.signal.aborted) return handle.complete({ content: [{ type: 'text', text: 'not sent' }] });
    await deliver(report, to);
    await handle.complete({ content: [{ type: 'text', text: `report sent to ${to}` }] });
}
```

On the wire the tool answers a flat `CreateTaskResult` (`resultType: "task"`), plus the empty `content` array the server gives every tool result that has none. `requireInput` moves the task to `input_required` and resolves once `tasks/update` has answered every key; it rejects if the task is cancelled or purged meanwhile, which is why the work's promise needs a `catch`. `tasks/cancel` aborts `handle.signal`; a later `complete` or `fail` is ignored.

`tasks.create` throws for a client that did not declare the extension. To serve that client too, check `declaresTasksExtension(ctx)` first and return the ordinary result when it is `false`.

## Bind tasks to the caller

Every `tasks/*` request is checked against the principal the task was created for, and a request from a different principal gets "Task not found". By default the principal is the OAuth client id, plus the token subject when your token verifier puts it at `authInfo.extra.sub`. If users share one client and your verifier sets no subject, say which identity to bind to:

```ts
const tasks = new TasksExtension(store, {
    principal: ctx => ctx.http?.authInfo?.extra?.['userId'] as string | undefined
});
```

Without authentication the principal is `undefined` and the task is unbound: anyone holding its id can reach it.

Task access is decided by the principal alone. A tool's `scopeChallenge` runs on `tools/call`, not on `tasks/get`, `tasks/update` or `tasks/cancel`, so a token of the same principal without that tool's scope can still read, answer and cancel the task if it knows the id. Where that matters, put the scope in the principal, or check it in your store.

## Bring your own store

`TaskStore` is four methods over JSON:

| Method                                    | Contract                                                                                                                                                                                                                                  |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create(params)`                          | Durably create; MUST NOT resolve before a following `get` would succeed. `params.context` is yours (tool name, workflow id…). `params.clientCapabilities` is what the creating request declared: only ask the client for input it covers. |
| `get(taskId, access?)`                    | The `DetailedTask` snapshot, or `undefined` for unknown, expired, or foreign-principal tasks.                                                                                                                                             |
| `update(taskId, inputResponses, access?)` | Deliver answers; `false` when the task is not found. Unknown keys are ignored, partial answers accepted. Check each answer against the request it answers and throw a `ProtocolError` (`-32602`) for one that does not fit.               |
| `cancel(taskId, access?)`                 | Cooperative; resolves on acknowledgement. Idempotent on terminal tasks.                                                                                                                                                                   |

How the work behind a task runs — a queue, a workflow engine, a durable-execution runtime — is invisible to the SDK. The store is also where a writer API lives if your execution needs one; `InMemoryTaskStore.handle` is the reference shape.

## Wire notes

- The extension is served on the 2026-07-28 revision. On a 2025-11-25 request, `tasks/get`, `tasks/update` and `tasks/cancel` answer `-32601`, and `tasks.create` throws, which the client sees as a tool error saying the tool needs 2026-07-28. The result encoder forwards `resultType: "task"` for `tools/call` verbatim. A task tool may declare an `outputSchema`: the handle is not validated against it. The result the task completes with must still conform, as any tool result must; the store does not check it, and a `TasksClientExtension` that started the task rejects one that does not.
- A task may only ask for input the creating request's client capabilities cover, as an in-band `input_required` result may. `InMemoryTaskStore`'s `requireInput` rejects a request that needs an undeclared capability, such as an elicitation for a client that declared none; fail the task or carry on without the answer.
- `InMemoryTaskStore` checks each `tasks/update` answer against the request it answers (an `ElicitResult` for an elicitation, and so on) and refuses a bad one with `-32602`, keeping nothing from that update.
- `complete` is for whatever `tools/call` would have returned, including a tool failure (`isError: true`). `fail` is only for a JSON-RPC error.
- An input request key is used once per task. `InMemoryTaskStore`'s `requireInput` rejects a key the task used before.
- A request that does not declare `io.modelcontextprotocol/tasks` in its client capabilities is refused with `-32021` — from `tasks.create`, from the `tasks/*` methods, and by the extension's `tools/call` middleware for any handle minted some other way.
- `tasks/update`'s `inputResponses` shares its name with the multi-round-trip retry field: the protocol layer lifts it out of the params and the extension reads it back from `ctx.mcpReq.inputResponses`.
- A plain `client.callTool` rejects `resultType: "task"`; the requester half of the extension is `TasksClientExtension` from `@modelcontextprotocol/client/ext/tasks` ([Tasks on the client](../clients/tasks.md)).
- The wire schemas, types and constants live in `@modelcontextprotocol/core/ext/tasks`, for code that implements either side without the SDK's server or client. The server and client subpaths re-export the types and constants, not the schemas.
- `notifications/tasks` over `subscriptions/listen` is not implemented (typescript-sdk#2569); polling only. A `subscriptions/listen` that names task ids is acknowledged without them, not refused with `-32021` when the client did not declare the extension.

## Recap

- `new TasksExtension(store)` in `McpServerOptions.extensions` serves the extension.
- `tasks.create(ctx, options?)` in a tool handler returns the task handle to answer with.
- `TaskStore` is create / get / update / cancel; `InMemoryTaskStore` is the reference and adds a writer `handle`.
- Execution is the server's; the SDK only defines the API shape.
