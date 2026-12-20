---
shape: how-to
---

# Tasks (extension)

::: warning Experimental
The `@modelcontextprotocol/client/ext/tasks` subpath (and `@modelcontextprotocol/core/ext/tasks`) is experimental: it may change in a minor release while the extensions SEPs settle.
:::

The [MCP Tasks extension](https://github.com/modelcontextprotocol/ext-tasks) (`io.modelcontextprotocol/tasks`) lets a server answer a tool call with a **task handle** instead of blocking: you poll `tasks/get`, answer `tasks/update`, and stop with `tasks/cancel`. `@modelcontextprotocol/client/ext/tasks` is the client side of that wire, as a [client extension](../advanced/extensions.md). The server side is [Tasks (extension)](../servers/tasks.md).

## Install the extension

One extension instance serves one client; pass it at construction.

```ts
import { Client } from '@modelcontextprotocol/client';
import { TasksClientExtension } from '@modelcontextprotocol/client/ext/tasks';

const tasks = new TasksClientExtension();
const client = new Client({ name: 'report-client', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' }, capabilities: { elicitation: { form: {} } }, extensions: [tasks] });
await client.connect(transport);
```

The client declares `io.modelcontextprotocol/tasks` in the capabilities envelope of every request — the server refuses task handles to clients that do not — and accepts `resultType: "task"` on `tools/call`, which the plain `client.callTool` cannot describe. Declare the capabilities for the input you can answer, such as `elicitation` above: a task may only ask for what the request that created it declared.

## Call a tool that may become a task

`tasks.callTool` returns a discriminated outcome: a task handle to follow, or the ordinary result for tools that answered synchronously. Use it for every tool call on this client: the server may answer any call with a task, and `client.callTool` then throws without the task id while the work keeps running.

Around the request it does what `client.callTool` does: it mirrors `x-mcp-header` arguments into `Mcp-Param-*` headers and takes the same `toolDefinition` option. It checks `structuredContent` against the tool's `outputSchema` too: on a synchronous result straight away, and on a task's final result when `tasks.get` or `tasks.waitFor` on the same extension sees it completed. A mismatch throws. A task picked up by its id alone, such as after a restart, is not checked, because the client no longer knows which tool started it.

```ts
const outcome = await tasks.callTool({ name: 'send_report', arguments: { to: 'ops' } });
if (outcome.kind === 'result') {
    console.log(outcome.result.content);
} else {
    console.log(outcome.task.taskId, outcome.task.status, outcome.task.pollIntervalMs);
}
```

## Poll to the end

`waitFor` polls `tasks/get` at the server's suggested `pollIntervalMs` until the task is terminal. Every snapshot passes through `onUpdate`, which is where an `input_required` task gets answered. The client's request handlers, such as `elicitation/create`, are not called for a task. A server may still list a request just after you answered it; a key is used once per task, so skip keys you have answered before asking the user again.

```ts
if (outcome.kind !== 'task') throw new Error('expected a task');

const done = await tasks.waitFor(outcome.task.taskId, {
    signal: controller.signal,
    onUpdate: async task => {
        if (task.status === 'input_required') {
            const answers = await askUser(task.inputRequests);
            await tasks.update(task.taskId, answers);
        }
    }
});

switch (done.status) {
    case 'completed':
        console.log(done.result);
        break;
    case 'failed':
        console.error(done.error);
        break;
    case 'cancelled':
        break;
}
```

Aborting the signal stops polling and nothing else. Cancelling the task is a separate, cooperative call: `await tasks.cancel(taskId)` resolves on acknowledgement, and the task may still settle `completed` or `failed`.

## See results in middleware

When a tool answers with a task, `tools/call` [middleware](../advanced/extensions.md#wrap-the-requests-a-client-sends) sees only the task handle. To read or change the result, wrap `tasks/get` with `client.use` or an extension's `ctx.use`:

```ts
client.use('tasks/get', async (request, call, next) => {
    const task = await next(request, call);
    if (task.status === 'completed') results.set(task.taskId, task.result);
    return task;
});
```

It runs on every `tasks.get` and every `waitFor` poll, so it can see one result more than once: key what you record by `taskId`. The snapshot is validated after middleware, not before.

Before 2026-07-28, a client with its own `tasks/get` handler or a `fallbackRequestHandler` wraps the `tasks/get` it receives instead, and not the one it sends. With neither, a received `tasks/get` gets `-32601`. A 2025-11-25 task reaches middleware in its own shape, with no `result`.

## The raw methods

| Method                                 | Wire           | Returns                                                               |
| -------------------------------------- | -------------- | --------------------------------------------------------------------- |
| `tasks.get(taskId)`                    | `tasks/get`    | The `DetailedTask` snapshot: result, error, or input requests inlined |
| `tasks.update(taskId, inputResponses)` | `tasks/update` | Resolves on acknowledgement; partial answers are accepted             |
| `tasks.cancel(taskId)`                 | `tasks/cancel` | Resolves on acknowledgement                                           |

Each takes the usual `RequestOptions` (`signal`, `timeout`) as a last argument.

## Recap

- `new TasksClientExtension()` in `ClientOptions.extensions`; one instance per client.
- `tasks.callTool(params)` yields `{ kind: 'task', task }` or `{ kind: 'result', result }`.
- `tasks.waitFor(taskId, { onUpdate, signal })` polls at the server's interval to a terminal snapshot.
- `get`, `update`, `cancel` are the extension's three methods, one to one.
