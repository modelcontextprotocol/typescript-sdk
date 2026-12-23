import type {
    InferHandlerResult,
    JSONObject,
    Notification,
    NotificationMethod,
    NotificationMiddleware,
    OutgoingMiddleware,
    RequestMethod,
    RequestMiddleware,
    ServerContext,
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

import type { McpServer } from './mcp';

/**
 * A server extension: protocol behaviour outside the core specification,
 * such as the `io.modelcontextprotocol/tasks` extension or a vendor feature,
 * passed to the server at construction.
 *
 * ```ts
 * const server = new McpServer(info, { extensions: [tasks, skills] });
 * ```
 *
 * What is both required and declarative sits on the object: the `id`.
 * Everything else happens in `setup`, which runs once while the server is
 * constructed: optional declarations first (`ctx.capability`, `ctx.require`),
 * then custom request handlers, middleware on spec methods, and anything
 * registered on the `McpServer` itself, such as resources and tools.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export interface ServerExtension {
    /**
     * The extension identifier, prefix-qualified (`io.modelcontextprotocol/tasks`,
     * `com.example/feature-flags`). Advertised as the key under
     * `capabilities.extensions`, and unique per server.
     */
    readonly id: string;
    /**
     * Adds the extension to the server. Called once, at construction, in
     * `extensions` order. It may be async: the setups after it wait for it,
     * and `connect` waits for all of them and rejects if one fails.
     */
    setup(ctx: ServerExtensionContext): void | Promise<void>;
}

/**
 * What a {@linkcode ServerExtension}'s `setup` receives.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export interface ServerExtensionContext {
    /** The server the extension is set up on: `registerTool`, `registerResource`, `ResourceTemplate`. */
    readonly mcp: McpServer;
    /** The ids of every extension on this server, in `extensions` order, including those not set up yet. */
    readonly extensionIds: readonly string[];
    /**
     * Sets what the server advertises under `capabilities.extensions[id]`.
     * Without a call, the server advertises `{}`. The entry belongs to the
     * extension: setting it anywhere else throws.
     */
    capability(settings: JSONObject): void;
    /**
     * Declares that this extension needs another extension, by id. Throws,
     * naming both, when the server doesn't install it, which fails the
     * constructor, or `connect` from or after an async `setup`. The full list is known before any `setup` runs, so an
     * extension listed after this one counts. For behaviour that is merely
     * optional, check in code instead and carry on without it.
     */
    require(extensionId: `${string}/${string}`): void;
    /** Declares that this extension needs a core capability of this server. `connect` rejects, naming both, when it isn't enabled by then. */
    requireCapability(name: 'completions' | 'logging' | 'prompts' | 'resources' | 'tools'): void;
    /**
     * Middleware around whatever handler serves `method`, a request this server
     * receives, including a core method or another extension's: it may answer,
     * transform or refuse. Throws a `TypeError` for a method it could never wrap. Runs
     * outside middleware the application adds with `mcp.server.use`, and
     * inside middleware from extensions earlier in `extensions`. See
     * `Protocol.use` for how middleware composes.
     */
    use(method: RequestMethod | (string & {}), middleware: RequestMiddleware<ServerContext>): void;
    /** Middleware around each `method` request this server sends, outside the application's. See `Protocol.useOutgoing`. */
    useOutgoing(method: RequestMethod | (string & {}), middleware: OutgoingMiddleware): void;
    /** Middleware around each `method` notification this server sends or receives, outside the application's. See `Protocol.useNotification`. */
    useNotification(method: NotificationMethod | (string & {}), middleware: NotificationMiddleware): void;
    /** Registers the handler for a custom notification. Throws when `name` is a core method or already has a handler. */
    setNotificationHandler<P extends StandardSchemaV1>(
        name: string,
        schemas: { params: P },
        handler: (params: StandardSchemaV1.InferOutput<P>, notification: Notification) => void | Promise<void>
    ): void;
    /**
     * Registers the handler for a custom request method, like
     * `Server.setRequestHandler` with schemas, but checked: throws when `name`
     * is a core request (wrap those with `use` instead) or notification, or when a handler
     * already serves it, such as another extension's.
     */
    setRequestHandler<P extends StandardSchemaV1, R extends StandardSchemaV1 | undefined = undefined>(
        name: string,
        schemas: { params: P; result?: R },
        handler: (params: StandardSchemaV1.InferOutput<P>, ctx: ServerContext) => InferHandlerResult<R> | Promise<InferHandlerResult<R>>
    ): void;
}

/** Package-internal: sets `extensions` up for the constructor (see `installExtensions`). */
export function installServerExtensions(mcp: McpServer, extensions: readonly ServerExtension[]): void {
    const server = mcp.server;
    installExtensions(
        server,
        extensions,
        server.getCapabilities(),
        capabilities => server.registerCapabilities(capabilities),
        (id, installed) => contextFor(mcp, id, installed)
    );
}

/** The context one extension's `setup` receives; everything it registers is attributed to `id`. */
function contextFor(mcp: McpServer, id: string, installed: ReadonlySet<string>): ServerExtensionContext {
    const server = mcp.server;
    return {
        mcp,
        extensionIds: [...installed],
        capability(settings) {
            writeExtensionCapability(server, id, settings, capabilities => server.registerCapabilities(capabilities));
        },
        require(extensionId) {
            requireExtension('server', installed, id, extensionId);
        },
        requireCapability(name) {
            requireCoreCapability(server, id, name, () => server.getCapabilities()[name] !== undefined);
        },
        use(method, middleware) {
            useAsExtension(server, method, middleware);
        },
        useOutgoing(method, middleware) {
            assertSendable('server', method);
            server['_wireMiddleware'].add('useOutgoing', method, middleware, 'extension');
        },
        useNotification(method, middleware) {
            server['_wireMiddleware'].add('useNotification', method, middleware, 'extension');
        },
        setNotificationHandler(name, schemas, handler) {
            setExtensionNotificationHandler(server, id, name, schemas, handler);
        },
        setRequestHandler(name, schemas, handler) {
            setExtensionRequestHandler(server, id, name, schemas, handler);
        }
    };
}
