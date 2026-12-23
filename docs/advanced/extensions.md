---
shape: how-to
---

# Extensions

::: warning Experimental
The `extensions` option, the `ServerExtension` and `ClientExtension` shapes, their contexts, `useIncoming`, `useOutgoing` and `acceptResultType` are experimental: they may change in a minor release while the extensions SEPs settle.
:::

An **extension** packages protocol behaviour outside the core specification, such as the `io.modelcontextprotocol/tasks` or `io.modelcontextprotocol/skills` extension or a vendor feature, as one object you pass to the server or the client. The SDK advertises it, sets it up, and checks what it depends on before serving.

## Write a server extension

An extension is an `id` and a `setup(ctx)` function. What is both required and declarative sits on the object, which today is just the `id`. Everything else happens in `setup`, which runs once while the server is constructed: optional declarations first (`ctx.capability`, `ctx.require`), then handlers, middleware and anything registered on `ctx.mcp`. Everything `setup` adds goes through `ctx`:

| Member                                          | What it does                                                                                                                                                                                       |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.capability(settings)`                      | Sets what the server advertises under `capabilities.extensions[id]`. Without a call, the server advertises `{}`.                                                                                   |
| `ctx.require(extensionId)`                      | Declares that this extension needs another extension. Construction fails, naming both, when the server doesn't install it. Order in `extensions` doesn't matter.                                   |
| `ctx.requireCapability(name)`                   | Declares that this extension needs a core capability, such as `'resources'`. `connect` fails, naming both, when it isn't enabled by then.                                                          |
| `ctx.extensionIds`                              | The ids of everything in `extensions`, including extensions that aren't set up yet.                                                                                                                |
| `ctx.setRequestHandler(name, schemas, handler)` | Registers the handler for a custom request method, with the same arguments as `setRequestHandler`. Throws for a core request or notification name, or for a method another handler already serves. |
| `ctx.setNotificationHandler(name, …)`           | The same for a custom notification. A name belongs to one handler, whether request or notification.                                                                                                |
| `ctx.useIncoming(method, middleware)`           | Middleware around [each request or notification this side receives](#how-middleware-composes), core or custom.                                                                                     |
| `ctx.useOutgoing(method, middleware)`           | Middleware around [each request or notification this side sends](#wrap-the-requests-you-send), core or custom.                                                                                     |
| `ctx.mcp`                                       | The `McpServer`, for `registerTool`, `registerResource` and `ResourceTemplate`.                                                                                                                    |

This extension adds a custom method, and refuses `tools/call` from clients that didn't declare it. It reads the 2026-07-28 per-request envelope, so as written it refuses every 2025-11-25 request:

```ts
import type { ServerExtension } from '@modelcontextprotocol/server';
import { MissingRequiredClientCapabilityError, CLIENT_CAPABILITIES_META_KEY } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

const GATE = 'com.example/gate';

export const gate: ServerExtension = {
    id: GATE,
    setup(ctx) {
        // Settings for the advertised capability, if the extension has any.
        ctx.capability({ exampleData: true });

        // A custom method: setRequestHandler, checked for name clashes.
        ctx.setRequestHandler('gate/status', { params: z.looseObject({}) }, () => ({ armed: true }));

        // Middleware on a spec method: runs around the registered handler,
        // may answer, transform, or refuse.
        ctx.useIncoming('tools/call', (request, requestCtx, next) => {
            const declared = requestCtx.mcpReq.envelope?.[CLIENT_CAPABILITIES_META_KEY]?.extensions ?? {};
            if (!(GATE in declared)) {
                throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [GATE]: {} } } }, 'declare the gate');
            }
            return next(request);
        });
    }
};
```

An extension that serves resources or tools registers them on `ctx.mcp`, like any server:

```ts
const changelog: ServerExtension = {
    id: 'com.example/changelog',
    setup(ctx) {
        ctx.mcp.registerResource('changelog', 'changelog://latest', { mimeType: 'text/markdown' }, async uri => ({
            contents: [{ uri: uri.href, text: await readChangelog() }]
        }));
    }
};
```

## Install it

Pass extensions to `McpServer` at construction:

```ts
const server = new McpServer({ name: 'gated', version: '1.0.0' }, { extensions: [gate, changelog] });
```

The server then:

1. Checks the ids. A duplicate fails construction before any extension is set up, and so does an entry for an installed id in `capabilities.extensions`: an extension's entry belongs to it, so set its settings with `ctx.capability`. `registerCapabilities` refuses that entry later too.
2. In array order, advertises each extension under `capabilities.extensions[id]` as `{}` and runs its `setup`. Legacy connections see the map in the `initialize` result, and 2026-07-28 connections see it in `server/discover`. Settings from `ctx.capability` replace the `{}`.

A `setup` that throws fails the constructor, so a server with a partly set up extension never exists. That includes `ctx.require` for an extension the server doesn't install. A `setup` that runs after an `await`, or after an async `setup` listed before it, fails `connect` instead, with the same error.

`setup` may be async, to load what the extension serves:

```ts
const catalog: ServerExtension = {
    id: 'com.example/catalog',
    async setup(ctx) {
        const entries = await loadCatalog();
        ctx.capability({ size: entries.length });
        ctx.setRequestHandler('catalog/list', { params: z.looseObject({}) }, () => ({ entries }));
    }
};
```

The setups after an async one wait for it, so they still run in array order. `connect` waits for every setup to finish before the server processes anything, and rejects with the error if one fails. The ids are known before any `setup` runs, so a required extension can be listed before or after the one that needs it.

`ctx.require` is for an extension that can't work without another one. When the other one only adds something optional, check `ctx.extensionIds` and carry on without it. The `extensions` array is the complete list: nothing is installed later. Extensions are an `McpServer` option; the low-level `Server` doesn't take them.

## Wrap an extension

To add your own behaviour to a prebuilt extension, write a **wrapper**: an extension that reuses its `id` and calls its `setup`. This one hides a folder of [skills](../servers/skills.md) from callers without the `admin` scope:

```ts source="../../examples/guides/advanced/extensions.examples.ts#wrap_adminOnly"
import type { AuthInfo, ServerExtension } from '@modelcontextprotocol/server';
import { ResourceNotFoundError } from '@modelcontextprotocol/server';
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';

function adminOnly(skills: SkillCatalog, folder: `${string}/`): ServerExtension {
    if (!skills.entries.some(skill => skill.uri.startsWith(folder))) throw new Error(`No skills under ${folder}`);

    // Compare normalized URIs, as the catalog does, so `../` can't get around the check.
    const hidden = (uri: string, authInfo?: AuthInfo) =>
        !authInfo?.scopes.includes('admin') && URL.canParse(uri) && `${new URL(uri).href}/`.startsWith(folder);

    return {
        id: skills.id,
        setup(ctx) {
            for (const method of ['skills/get', 'resources/read', 'resources/directory/read']) {
                ctx.useIncoming(method, (request, { http }, next) => {
                    const uri = String(request.params?.uri);
                    if (hidden(uri, http?.authInfo)) throw new ResourceNotFoundError(uri);
                    return next(request);
                });
            }
            for (const key of ['skills', 'resources']) {
                ctx.useIncoming(`${key}/list`, async (request, { http }, next) => {
                    const result = await next(request);
                    const items = result[key] as { uri: string }[];
                    return { ...result, [key]: items.filter(item => !hidden(item.uri, http?.authInfo)) };
                });
            }
            return skills.setup(ctx);
        }
    };
}
```

Install the wrapper in place of the extension, spelling the folder as it appears in the skills' URIs:

```ts source="../../examples/guides/advanced/extensions.examples.ts#wrap_install"
const skills = await loadSkills('./skills', { pageSize: Infinity });
const guarded = adminOnly(skills, 'skill://acme/billing/refunds/');

const handler = createMcpHandler(() => new McpServer({ name: 'team-skills', version: '1.0.0' }, { extensions: [guarded] }));
```

The server advertises only `io.modelcontextprotocol/skills`. A caller without the scope can't list or read the skills in that folder.

::: warning
This wrapper hides only what it intercepts:

- It takes a loaded catalog. With your own `SkillSource`, check the caller in the source, where you resolve the URI.
- Keep `pageSize: Infinity`. A paging cursor can contain a hidden skill's URI.
- To hide a nested skill, hide the outermost skill that contains it, which lists its files.
- Leave `cacheHint.cacheScope` at `'private'`. The results differ by caller.
- Its errors differ from the extension's own, so a caller who guesses the folder's name can tell it is guarded.

:::

A wrapper also controls registration order. The first resource template that matches a URI serves the read, and only its `scopeChallenge` runs. To put your template ahead of the extension's, register it on `ctx.mcp` before you call the wrapped `setup`.

## Client extensions

The client takes the same shape, `{ id, setup(ctx) }`, in `ClientOptions.extensions`. The client advertises each extension under its own `capabilities.extensions[id]`: in `initialize` on a legacy connection, and in every request's `_meta` client-capabilities envelope on a 2026-07-28 connection, which is where a server extension reads it. Its context has:

- `ctx.capability`, `ctx.require`, `ctx.requireCapability`, `ctx.extensionIds`, `ctx.setNotificationHandler`, `ctx.useIncoming` and `ctx.useOutgoing`, as on the server. `setup` may be async here too; `connect` waits for it before sending anything.
- `ctx.setRequestHandler(name, schemas, handler)` for custom server-to-client requests. These are served on 2025-11-25 connections only: 2026-07-28 has no server-to-client request channel.
- `ctx.acceptResultType(method, resultType)`, so results of `method` may carry a `resultType` the extension defines. The explicit-schema `request()` path then hands them to the caller's schema as-is, instead of rejecting the unknown kind; typed calls such as `callTool` reject it with `UnsupportedResultType` on either protocol version.
- `ctx.client`, the client being set up.

```ts
import type { ClientExtension } from '@modelcontextprotocol/client';

const gateClient: ClientExtension = {
    id: GATE,
    setup(ctx) {
        ctx.setRequestHandler('gate/ping', { params: z.looseObject({}) }, () => ({ pong: true }));
        ctx.acceptResultType('tools/call', 'gate');
    }
};

const client = new Client({ name: 'gated-client', version: '1.0.0' }, { extensions: [gateClient] });
```

## Wrap the requests you send

`useOutgoing` wraps each request a client or server sends, including custom methods, the handshake and `subscriptions/listen`. `next` sends it, and yields the peer's result or throws its error. This extension reads a price off each `tools/call` result:

```ts
const cost = (onCost: (usd: number) => void): ClientExtension => ({
    id: 'com.example/cost',
    setup(ctx) {
        ctx.capability({ currency: 'USD' });
        ctx.useOutgoing('tools/call', async (request, _ctx, next) => {
            const result = await next(request);
            const usd = result._meta?.['com.example/cost'];
            if (typeof usd === 'number') onCost(usd);
            return result;
        });
    }
});
```

To change the params, pass `next` a copy: they hold the caller's own objects. An application does the same with `client.useOutgoing`:

```ts
client.useOutgoing('tools/call', (request, _ctx, next) => {
    const _meta = { ...request.params._meta, 'com.example/team': 'billing' };
    return next({ ...request, params: { ...request.params, _meta } });
});
```

Return without calling `next` to answer locally, or throw to reject the call.

- **Results.** `next` yields the result unvalidated and without schema defaults, and the SDK validates what you return as if the peer had sent it. It can be an `input_required` result or a [task handle](../clients/tasks.md), so check for the field you use, as in `Array.isArray(result.content)`, and otherwise return it unchanged. A task's final result arrives through `tasks/get`.
- **How often it runs.** Once per round of an `input_required` exchange, and once per page of a list. It runs again when `callTool` retries after a header mismatch (`-32020`), so middleware that catches errors must rethrow that one. It doesn't run when a list call returns empty because the server lacks that capability.
- **Retries.** Call `next` again once the last call has settled, and stop when `signal` aborts. A stream, and the `server/discover` sent by `connect`, can only be sent once.
- **Cancellation.** The caller's timeout covers the middleware and its retries. When the caller stops waiting, the second argument's `signal` aborts and a pending `next` rejects. On a stream, `next` stays pending until the stream ends. Finishing while `next` is pending cancels the request.
- **Headers.** `callTool` derives `Mcp-Param-*` headers from the arguments you pass to `next`, using the declarations and output schema of the tool the caller named. On `events/*` requests they are already set, so the server rejects a change to an argument they mirror.
- **Caching.** The response cache stores what middleware returned, and a hit runs no middleware. Cache keys ignore what middleware adds, so call with `cacheMode: 'bypass'` when that varies by call. Once a method has had middleware, the client caches it in its own memory instead of `responseCacheStore`, so other clients never see those results. Without a `cachePartition`, they are refetched when the access token changes, even if marked `'public'`. Closing the client empties that memory, and clearing the store does not. On 2026-07-28, a result you build without `ttlMs` gets `0`, not `defaultCacheTtlMs`, even when the caller passes its own result schema. A call to a tool filtered out of `tools/list` is still sent, but without output validation or `Mcp-Param-*` headers unless the caller passes `toolDefinition`, so a server that expects those headers rejects it.
- **Negotiation.** On `server/discover`, rethrow errors unchanged and finish within the probe timeout, because both decide the fallback to `initialize`.
- **Servers.** A server sends no requests on 2026-07-28. Change a result's `inputRequests` from `useIncoming` instead.

## Wrap notifications

The same two hooks wrap notifications, including those on a stream. Call `next` to forward one, or return to drop it. This extension keeps updates to `admin://` resources off other callers' `subscriptions/listen` streams:

```ts
const adminUpdates: ServerExtension = {
    id: 'com.example/admin-updates',
    setup(ctx) {
        ctx.requireCapability('resources');
        ctx.useOutgoing('notifications/resources/updated', async (notification, { http }, next) => {
            const restricted = notification.params.uri.startsWith('admin://');
            if (restricted && !http?.authInfo?.scopes.includes('admin')) return;
            await next(notification);
        });
    }
};
```

`http?.authInfo` is the HTTP caller who sent the notification, or who gets it through `mcpReq.notify` or a listen stream; otherwise it is `undefined`.

- **Call `next` once, before any other `await`.** That keeps messages in order without buffering them. A late or second call forwards nothing and is reported to `onerror`.
- **Errors.** An error from middleware or from `next` rejects the send, or goes to `onerror` when nothing waits for it. Catching one from `next` doesn't suppress it. On an Events stream, a middleware error goes to the extension's `onerror` and skips that notification, or ends the stream if it was `active`.
- **Dropping.** A dropped change notification doesn't evict the client's cache. A cancelled listen stream ends regardless. Always forward `notifications/cancelled`, `notifications/initialized` and `notifications/subscriptions/acknowledged`.
- **Listen streams.** With middleware on `subscriptions/listen` or a notification it carries, `createMcpHandler` keeps that server instance connected until the stream ends, so the factory must return a new one each time. A change notification runs middleware once per subscription on HTTP, and once for all of them on stdio. On both, the empty result that ends a stream at shutdown skips the server's middleware.

## How middleware composes

Pick the hook by the direction of the message. An extension calls it on `ctx`, and an application on `client` or `server.server`.

| Hook          | Wraps            | Where it runs                                                                  |
| ------------- | ---------------- | ------------------------------------------------------------------------------ |
| `useIncoming` | What you receive | After parsing, before params validation and the handler                        |
| `useOutgoing` | What you send    | After capability checks and debouncing, before serialization and result checks |

Both throw a `TypeError` for a core request that only travels the other way, such as `useIncoming('tools/call', …)` on a client. `use` is the deprecated name for `useIncoming`. It wraps only requests, and its `next` needs the context.

A core method's name types the middleware. A custom name doesn't say whether it is a request, so TypeScript won't catch a missing result: return what `next` yields, and check `'id' in message` when you need to tell them apart. The context has `mcpReq` only for a request, so check for it when you move a custom method off `use`.

Pass `next` a copy with new `params`, and leave the id and method alone. On a sent message or a received notification, the SDK restores the protocol version, client info, client capabilities, subscription id and progress token if you leave them out of `_meta`. It does the same for an `input_required` round's `inputResponses` and `requestState` params.

`ctx.setRequestHandler` registers the route handler. `ctx.useIncoming(method, middleware)` is the middleware around it, in the Koa style: `await next(request)` yields the result, and the middleware returns what goes on the wire. Pass `next` a second argument to replace the handler's context. It wraps whatever handler serves `method` at dispatch time, including one another extension registered. That matters for `tools/call`, which `McpServer` registers on the first tool registration: middleware installed at construction still applies.

Middleware on a received request works at the JSON-RPC level, before the handler's own steps:

- It receives the request with wire-only material (the reserved `_meta` envelope keys, `inputResponses`, `requestState`) already lifted onto `requestCtx.mcpReq`. Params are not validated yet.
- `requestCtx.mcpReq.requestState()` is the raw wire value. The `requestState.verify` hook runs inside the handler, so don't trust that state in middleware.
- `_meta` you change on the request you pass to `next` also reaches the handler as `mcpReq._meta`, which keeps its progress token. Leaving `_meta` out changes nothing there.
- A result the middleware returns without calling `next` skips the handler's result validation.
- When middleware changes the params, [`scopeChallenge`](../serving/authorization.md#enforce-per-operation-scopes) also runs for the changed request. A challenge at that point is a JSON-RPC error (`-32600`), not a `403`.

With no underlying handler, `next` throws `MethodNotFound`. If the middleware lets it through, the request is answered as an unknown method (HTTP 404 on a per-request HTTP exchange), the way a web framework answers 404 through route middleware. If the middleware answers instead, its answer goes out. Over 2026-07-28, a request that lacks the `_meta` envelope is refused with `-32602` before middleware runs, even for a method only middleware serves.

Within each hook, middleware nests in registration order, the first outermost, for sent and received messages alike. Extension middleware runs outside middleware the application adds, whenever either was added, and extensions' middleware nests in array order, the first extension's outermost. To run your own ahead of an extension's, add it from a [wrapper](#wrap-an-extension). Method names are exact, and there is no wildcard.

An extension wraps the methods it doesn't own with `ctx.useIncoming`, and never registers them again; `ctx.setRequestHandler` refuses to. Something every peer must know about the extension belongs in its advertised capability (`ctx.capability`), not in per-request `_meta`. Where a result does carry extension `_meta`, the middleware adds its own namespaced key, and the encoder still stamps the SDK's reserved keys and `resultType` on top.

A `ProtocolError` thrown from middleware becomes the JSON-RPC error response. A tool handler is different: `McpServer` converts most of what it throws into an `isError` tool result, so refuse a request from middleware when the client must see a JSON-RPC error.

## Package an extension

Export the extension, or a function that builds it, from an ordinary npm package. Declare the SDK versions you tested as a peer dependency, so the extension shares the application's copy:

```json
{
    "name": "@example/mcp-admin-updates",
    "peerDependencies": { "@modelcontextprotocol/server": "~2.7.0" }
}
```

Keep to a `~` range while these APIs are experimental. An application imports the extension and [lists it in `extensions`](#install-it).

## Check SEP-3371 support

The client and the server both provide the three extension points of [SEP-3371](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371): registration, [custom methods](./custom-methods.md) and middleware. Neither meets two of its requirements yet:

- **API stability.** These APIs are experimental.
- **Fixed method types.** On a received request, the SDK doesn't check the result that middleware returns, or the id and method it passes to `next`.

## Recap

- An extension is `{ id, setup(ctx) }`, passed in `McpServerOptions.extensions` or `ClientOptions.extensions`.
- `setup` registers everything through `ctx`: its capability, dependencies, handlers and middleware, plus `ctx.mcp` on the server and `acceptResultType` on the client.
- Extensions are set up in array order, and `setup` may be async; `connect` waits for it. Duplicate ids, a `capabilities.extensions` entry for an installed id, and a `ctx.require` for an extension that isn't installed fail construction, or `connect` once an async `setup` is involved.
- Middleware composes at dispatch time, extensions' outside the application's, and applies to handlers registered later, including other extensions' handlers. It sees the request before validation.
- On either side, `useIncoming` wraps a request or notification you receive, and `useOutgoing` one you send.
- A wrapper reuses an extension's `id` and calls its `setup`, adding your behaviour without advertising another extension.
- The SDK owns the hooks, the checks and the capability advertisement, not the extension's state or execution.
