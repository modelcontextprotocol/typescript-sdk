import type {
    ClientCapabilities,
    ClientContext,
    ClientOutgoingMethod,
    InferHandlerResult,
    JSONObject,
    Notification,
    NotificationMethod,
    NotificationMiddleware,
    OutgoingMiddleware,
    OutgoingRequestMiddleware,
    RequestMethod,
    RequestMiddleware,
    StandardSchemaV1
} from '@modelcontextprotocol/core-internal';
import {
    assertSendable,
    installExtensions,
    requireCoreCapability,
    requireExtension,
    setExtensionNotificationHandler,
    setExtensionRequestHandler,
    useAsExtension,
    writeExtensionCapability
} from '@modelcontextprotocol/core-internal';

import type { Client } from './client';

/**
 * A client extension: the client half of protocol behaviour outside the core
 * specification, such as the `io.modelcontextprotocol/tasks` extension or a
 * vendor feature, passed to the client at construction.
 *
 * ```ts
 * const client = new Client(info, { extensions: [tasks] });
 * ```
 *
 * What is both required and declarative sits on the object: the `id`.
 * Everything else happens in `setup`, which runs once while the client is
 * constructed: optional declarations first (`ctx.capability`, `ctx.require`),
 * then handlers for server-to-client requests, middleware, and the result
 * kinds it accepts.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export interface ClientExtension {
    /**
     * The extension identifier, prefix-qualified (`io.modelcontextprotocol/tasks`,
     * `com.example/feature-flags`). Advertised as the key under the client's
     * `capabilities.extensions`, and unique per client.
     */
    readonly id: string;
    /**
     * Adds the extension to the client. Called once, at construction, in
     * `extensions` order. It may be async: the setups after it wait for it,
     * and `connect` waits for all of them and rejects if one fails.
     */
    setup(ctx: ClientExtensionContext): void | Promise<void>;
}

/**
 * What a {@linkcode ClientExtension}'s `setup` receives.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export interface ClientExtensionContext {
    /** The client the extension is set up on. */
    readonly client: Client;
    /** The ids of every extension on this client, in `extensions` order, including those not set up yet. */
    readonly extensionIds: readonly string[];
    /**
     * Sets what the client advertises under `capabilities.extensions[id]`:
     * in `initialize` on a legacy connection, and in every request's
     * client-capabilities envelope on a 2026-07-28 connection. Without a call,
     * the client advertises `{}`. The entry belongs to the extension: setting
     * it anywhere else throws.
     */
    capability(settings: JSONObject): void;
    /**
     * Declares that this extension needs another extension, by id. Throws,
     * naming both, when the client doesn't install it, which fails the
     * constructor, or `connect` from or after an async `setup`. The full list is known before any `setup` runs, so an
     * extension listed after this one counts. For behaviour that is merely
     * optional, check in code instead and carry on without it.
     */
    require(extensionId: `${string}/${string}`): void;
    /** Declares that this extension needs a core capability of this client. `connect` rejects, naming both, when it isn't enabled by then. */
    requireCapability(name: 'elicitation' | 'roots' | 'sampling'): void;
    /**
     * Middleware around a core request only a client sends, such as
     * `tools/call`. Runs outside middleware the application adds, and inside
     * middleware from extensions earlier in `extensions`. See `Client.use`.
     */
    use<M extends ClientOutgoingMethod, F extends OutgoingRequestMiddleware<M> = OutgoingRequestMiddleware<M>>(
        method: M,
        middleware: F
    ): void;
    /**
     * Middleware around whatever handler serves a server-to-client request
     * `method`. Throws a `TypeError` for a method it could never wrap, such as
     * a notification or `initialize`. Runs outside middleware
     * the application adds with `client.use`, and inside middleware from
     * extensions earlier in `extensions`. See `Protocol.use`.
     */
    use(method: RequestMethod | (string & {}), middleware: RequestMiddleware<ClientContext>): void;
    /** Middleware around each `method` request this client sends: inside all `use` middleware, outside `client.useOutgoing`. See `Protocol.useOutgoing`. */
    useOutgoing(method: RequestMethod | (string & {}), middleware: OutgoingMiddleware): void;
    /** Middleware around each `method` notification this client sends or receives, outside the application's. See `Protocol.useNotification`. */
    useNotification(method: NotificationMethod | (string & {}), middleware: NotificationMiddleware): void;
    /** Registers the handler for a custom notification. Throws when `name` is a core method or already has a handler. */
    setNotificationHandler<P extends StandardSchemaV1>(
        name: string,
        schemas: { params: P },
        handler: (params: StandardSchemaV1.InferOutput<P>, notification: Notification) => void | Promise<void>
    ): void;
    /**
     * Registers the handler for a custom server-to-client request, like
     * `Client.setRequestHandler` with schemas, but checked: throws when `name`
     * is a core request (wrap those with `use` instead) or notification, or when a handler
     * already serves it, such as another extension's. Served on 2025-11-25
     * connections only: 2026-07-28 has no server-to-client request channel.
     */
    setRequestHandler<P extends StandardSchemaV1, R extends StandardSchemaV1 | undefined = undefined>(
        name: string,
        schemas: { params: P; result?: R },
        handler: (params: StandardSchemaV1.InferOutput<P>, ctx: ClientContext) => InferHandlerResult<R> | Promise<InferHandlerResult<R>>
    ): void;
    /**
     * Lets results of `method` carry a `resultType` this extension defines,
     * such as the Tasks extension's `"task"` on `tools/call`. See
     * `Protocol.acceptResultType`.
     */
    acceptResultType(method: string, resultType: string): void;
}

/** Package-internal: sets `extensions` up for the constructor (see `installExtensions`). */
export function installClientExtensions(
    client: Client,
    extensions: readonly ClientExtension[],
    capabilities: ClientCapabilities | undefined
): void {
    installExtensions(
        client,
        extensions,
        capabilities,
        capabilities => client.registerCapabilities(capabilities),
        (id, installed) => contextFor(client, id, installed)
    );
}

/** The context one extension's `setup` receives; everything it registers is attributed to `id`. */
function contextFor(client: Client, id: string, installed: ReadonlySet<string>): ClientExtensionContext {
    return {
        client,
        extensionIds: [...installed],
        capability(settings) {
            writeExtensionCapability(client, id, settings, capabilities => client.registerCapabilities(capabilities));
        },
        require(extensionId) {
            requireExtension('client', installed, id, extensionId);
        },
        requireCapability(name) {
            requireCoreCapability(client, id, name, () => client['_capabilities'][name] !== undefined);
        },
        use(method: string, middleware: unknown) {
            useAsExtension(client, method, middleware as RequestMiddleware<ClientContext>);
            client['_cache'].keepLocal(method);
        },
        useOutgoing(method, middleware) {
            assertSendable('client', method);
            client['_wireMiddleware'].add('useOutgoing', method, middleware, 'extension');
            client['_cache'].keepLocal(method);
        },
        useNotification(method, middleware) {
            client['_wireMiddleware'].add('useNotification', method, middleware, 'extension');
        },
        setNotificationHandler(name, schemas, handler) {
            setExtensionNotificationHandler(client, id, name, schemas, handler);
        },
        setRequestHandler(name, schemas, handler) {
            setExtensionRequestHandler(client, id, name, schemas, handler);
        },
        acceptResultType(method, resultType) {
            client.acceptResultType(method, resultType);
        }
    };
}
