/**
 * Complete frozen 2025-11-25 wire schemas. Self-contained — no imports from
 * the public/neutral types/schemas.ts. The neutral layer is the public-API
 * superset and is free to evolve (e.g., SEP-2106 widening); this file is the
 * 2025 wire-parse contract (Q10-L2 byte-identity) and is BEHAVIOR-FROZEN.
 *
 * This is the era's complete frozen wire-parse contract — both the 2025-only
 * delta (the deprecated task family, the era role unions) AND frozen copies of
 * every era-shared shape (Tool, CallToolResult, Initialize*, ContentBlock,
 * prompts/resources/completion/elicitation, …). The 2026-era codec
 * (`wire/rev2026-07-28/`) is symmetrically self-contained in the same way.
 *
 * The 2025-only delta (the task message surface, restored types-only by #2248
 * for interop with task-capable 2025 peers) is parsed ONLY through this era's
 * registry; the deprecated Task* schemas also live (marked `@deprecated`) in
 * the neutral schema layer so the public types stay nameable without a
 * cross-layer import — nameability is constant, runtime availability is
 * version-keyed — but appear in no API signature. Q1 increment 2 — deletions
 * are physical: the
 * 2026-era REGISTRY has no Task* methods (its frozen building-block copies do
 * carry the deprecated Task* sub-schemas by composition — soft contamination,
 * tracked for anchor-exactness adjudication).
 *
 * The only cross-layer dependency is `import type { JSONObject, JSONValue }`
 * from the neutral types barrel — pure structural type aliases with no parse
 * behavior. No runtime schema is shared with the neutral layer.
 */
import * as z from 'zod/v4';

import type { JSONObject, JSONValue } from '../../types/types';
import { arrayOf, limitIssues, recordOf } from '../lists';
import { normalizeContentlessToolResult, TOOL_RESULT_FOREIGN_FAMILY_KEYS } from '../resultFamilies';

function build() {
    /* ───────────────────────────────────────────────────────────────────────────
     * Building blocks
     * ─────────────────────────────────────────────────────────────────────────── */

    // JSON.parse returns Infinity for out-of-range numbers, which z.number() rejects.
    const JSONNumberSchema = z
        .any()
        .refine(value => typeof value === 'number' && !Number.isNaN(value))
        .meta({ type: 'number' });
    const JSONValueSchema: z.ZodType<JSONValue, JSONValue> = z.lazy(() =>
        z
            .union([z.string(), JSONNumberSchema, z.boolean(), z.null(), z.record(z.string(), JSONValueSchema), z.array(JSONValueSchema)])
            .check(ctx => {
                // Like a type error, a rejected value skips later refinements.
                for (const issue of ctx.issues) Object.assign(issue, { continue: false });
            })
    );
    const JSONObjectSchema: z.ZodType<JSONObject, JSONObject> = z.record(z.string(), JSONValueSchema);

    /**
     * A progress token, used to associate progress notifications with the original request.
     */
    const ProgressTokenSchema = z.union([z.string(), z.number().int()]);

    /**
     * An opaque token used to represent a cursor for pagination.
     */
    const CursorSchema = z.string();

    /** @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only. */
    const TaskMetadataSchema = z.object({
        ttl: z.number().optional()
    });

    /**
     * Metadata for associating messages with a task.
     * Include this in the `_meta` field under the key `io.modelcontextprotocol/related-task`.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const RelatedTaskMetadataSchema = z.object({
        taskId: z.string()
    });

    const RequestMetaSchema = z.looseObject({
        /**
         * If specified, the caller is requesting out-of-band progress notifications for this request (as represented by notifications/progress). The value of this parameter is an opaque token that will be attached to any subsequent notifications. The receiver is not obligated to provide these notifications.
         */
        progressToken: ProgressTokenSchema.optional(),
        /**
         * If specified, this request is related to the provided task.
         */
        'io.modelcontextprotocol/related-task': RelatedTaskMetadataSchema.optional()
    });

    /**
     * Common params for any request.
     */
    const BaseRequestParamsSchema = z.object({
        /**
         * See [General fields: `_meta`](/specification/draft/basic/index#meta) for notes on `_meta` usage.
         */
        _meta: RequestMetaSchema.optional()
    });

    /**
     * Common params for any task-augmented request.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const TaskAugmentedRequestParamsSchema = BaseRequestParamsSchema.extend({
        /**
         * If specified, the caller is requesting task-augmented execution for this request.
         * The request will return a `CreateTaskResult` immediately, and the actual result can be
         * retrieved later via `tasks/result`.
         *
         * Task augmentation is subject to capability negotiation - receivers MUST declare support
         * for task augmentation of specific request types in their capabilities.
         */
        task: TaskMetadataSchema.optional()
    });

    const RequestSchema = z.object({
        method: z.string(),
        params: BaseRequestParamsSchema.loose().optional()
    });

    const NotificationsParamsSchema = z.object({
        /**
         * See [MCP specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/47339c03c143bb4ec01a26e721a1b8fe66634ebe/docs/specification/draft/basic/index.mdx#general-fields)
         * for notes on `_meta` usage.
         */
        _meta: RequestMetaSchema.optional()
    });

    const NotificationSchema = z.object({
        method: z.string(),
        params: NotificationsParamsSchema.loose().optional()
    });

    const ResultSchema = z.looseObject({
        /**
         * See [MCP specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/47339c03c143bb4ec01a26e721a1b8fe66634ebe/docs/specification/draft/basic/index.mdx#general-fields)
         * for notes on `_meta` usage.
         */
        _meta: RequestMetaSchema.optional()
    });

    /**
     * A uniquely identifying ID for a request in JSON-RPC.
     */
    const RequestIdSchema = z.union([z.string(), z.number().int()]);

    /* Empty result */
    /**
     * A response that indicates success but carries no data.
     */
    const EmptyResultSchema = ResultSchema.strict();

    const CancelledNotificationParamsSchema = NotificationsParamsSchema.extend({
        /**
         * The ID of the request to cancel.
         *
         * This MUST correspond to the ID of a request previously issued in the same direction.
         */
        requestId: RequestIdSchema.optional(),
        /**
         * An optional string describing the reason for the cancellation. This MAY be logged or presented to the user.
         */
        reason: z.string().optional()
    });
    /* Cancellation */
    /**
     * This notification can be sent by either side to indicate that it is cancelling a previously-issued request.
     *
     * The request SHOULD still be in-flight, but due to communication latency, it is always possible that this notification MAY arrive after the request has already finished.
     *
     * This notification indicates that the result will be unused, so any associated processing SHOULD cease.
     *
     * A client MUST NOT attempt to cancel its {@linkcode InitializeRequest | initialize} request.
     */
    const CancelledNotificationSchema = NotificationSchema.extend({
        method: z.literal('notifications/cancelled'),
        params: CancelledNotificationParamsSchema
    });

    /* Base Metadata */
    /**
     * Icon schema for use in {@link Tool | tools}, {@link Prompt | prompts}, {@link Resource | resources}, and {@link Implementation | implementations}.
     */
    const IconSchema = z.object({
        /**
         * URL or data URI for the icon.
         */
        src: z.string(),
        /**
         * Optional MIME type for the icon.
         */
        mimeType: z.string().optional(),
        /**
         * Optional array of strings that specify sizes at which the icon can be used.
         * Each string should be in WxH format (e.g., `"48x48"`, `"96x96"`) or `"any"` for scalable formats like SVG.
         *
         * If not provided, the client should assume that the icon can be used at any size.
         */
        sizes: arrayOf(z.string()).optional(),
        /**
         * Optional specifier for the theme this icon is designed for. `light` indicates
         * the icon is designed to be used with a light background, and `dark` indicates
         * the icon is designed to be used with a dark background.
         *
         * If not provided, the client should assume the icon can be used with any theme.
         */
        theme: z.enum(['light', 'dark']).optional()
    });

    /**
     * Base schema to add `icons` property.
     *
     */
    const IconsSchema = z.object({
        /**
         * Optional set of sized icons that the client can display in a user interface.
         *
         * Clients that support rendering icons MUST support at least the following MIME types:
         * - `image/png` - PNG images (safe, universal compatibility)
         * - `image/jpeg` (and `image/jpg`) - JPEG images (safe, universal compatibility)
         *
         * Clients that support rendering icons SHOULD also support:
         * - `image/svg+xml` - SVG images (scalable but requires security precautions)
         * - `image/webp` - WebP images (modern, efficient format)
         */
        icons: arrayOf(IconSchema).optional()
    });

    /**
     * Base metadata interface for common properties across {@link Resource | resources}, {@link Tool | tools}, {@link Prompt | prompts}, and {@link Implementation | implementations}.
     */
    const BaseMetadataSchema = z.object({
        /** Intended for programmatic or logical use, but used as a display name in past specs or fallback */
        name: z.string(),
        /**
         * Intended for UI and end-user contexts — optimized to be human-readable and easily understood,
         * even by those unfamiliar with domain-specific terminology.
         *
         * If not provided, the `name` should be used for display (except for `Tool`,
         * where `annotations.title` should be given precedence over using `name`,
         * if present).
         */
        title: z.string().optional()
    });

    /* Initialization */
    /**
     * Describes the name and version of an MCP implementation.
     */
    const ImplementationSchema = BaseMetadataSchema.extend({
        ...BaseMetadataSchema.shape,
        ...IconsSchema.shape,
        version: z.string(),
        /**
         * An optional URL of the website for this implementation.
         */
        websiteUrl: z.string().optional(),

        /**
         * An optional human-readable description of what this implementation does.
         *
         * This can be used by clients or servers to provide context about their purpose
         * and capabilities. For example, a server might describe the types of resources
         * or tools it provides, while a client might describe its intended use case.
         */
        description: z.string().optional()
    });

    const FormElicitationCapabilitySchema = z.intersection(
        z.object({
            applyDefaults: z.boolean().optional()
        }),
        // The left side already returns applyDefaults.
        JSONObjectSchema.overwrite(({ applyDefaults: _applyDefaults, ...rest }) => rest)
    );

    const ElicitationCapabilitySchema = z.preprocess(
        value => {
            if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value as Record<string, unknown>).length === 0) {
                return { form: {} };
            }
            return value;
        },
        z.intersection(
            z.object({
                form: FormElicitationCapabilitySchema.optional(),
                url: JSONObjectSchema.optional()
            }),
            // The left side already returns form and url.
            JSONObjectSchema.overwrite(({ form: _form, url: _url, ...rest }) => rest).optional()
        )
    );

    /**
     * Task capabilities for clients, indicating which request types support task creation.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const ClientTasksCapabilitySchema = z.looseObject({
        /**
         * Present if the client supports listing tasks.
         */
        list: JSONObjectSchema.optional(),
        /**
         * Present if the client supports cancelling tasks.
         */
        cancel: JSONObjectSchema.optional(),
        /**
         * Capabilities for task creation on specific request types.
         */
        requests: z
            .looseObject({
                /**
                 * Task support for sampling requests.
                 */
                sampling: z
                    .looseObject({
                        createMessage: JSONObjectSchema.optional()
                    })
                    .optional(),
                /**
                 * Task support for elicitation requests.
                 */
                elicitation: z
                    .looseObject({
                        create: JSONObjectSchema.optional()
                    })
                    .optional()
            })
            .optional()
    });

    /**
     * Task capabilities for servers, indicating which request types support task creation.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const ServerTasksCapabilitySchema = z.looseObject({
        /**
         * Present if the server supports listing tasks.
         */
        list: JSONObjectSchema.optional(),
        /**
         * Present if the server supports cancelling tasks.
         */
        cancel: JSONObjectSchema.optional(),
        /**
         * Capabilities for task creation on specific request types.
         */
        requests: z
            .looseObject({
                /**
                 * Task support for tool requests.
                 */
                tools: z
                    .looseObject({
                        call: JSONObjectSchema.optional()
                    })
                    .optional()
            })
            .optional()
    });

    /**
     * Capabilities a client may support. Known capabilities are defined here, in this schema, but this is not a closed set: any client can define its own, additional capabilities.
     */
    const ClientCapabilitiesSchema = z.object({
        /**
         * Experimental, non-standard capabilities that the client supports.
         */
        experimental: recordOf(JSONObjectSchema).optional(),
        /**
         * Present if the client supports sampling from an LLM.
         *
         * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
         * in the specification for at least twelve months. Migrate to calling LLM
         * provider APIs directly.
         */
        sampling: z
            .object({
                /**
                 * Present if the client supports context inclusion via `includeContext` parameter.
                 * If not declared, servers SHOULD only use `includeContext: "none"` (or omit it).
                 */
                context: JSONObjectSchema.optional(),
                /**
                 * Present if the client supports tool use via `tools` and `toolChoice` parameters.
                 */
                tools: JSONObjectSchema.optional()
            })
            .optional(),
        /**
         * Present if the client supports eliciting user input.
         */
        elicitation: ElicitationCapabilitySchema.optional(),
        /**
         * Present if the client supports listing roots.
         *
         * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
         * in the specification for at least twelve months. Migrate to passing paths via
         * tool parameters, resource URIs, or configuration.
         */
        roots: z
            .object({
                /**
                 * Whether the client supports issuing notifications for changes to the roots list.
                 */
                listChanged: z.boolean().optional()
            })
            .optional(),
        /**
         * Present if the client supports task creation.
         *
         * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; parsed for interoperability only — servers built on this SDK never advertise it.
         */
        tasks: ClientTasksCapabilitySchema.optional(),
        /**
         * Extensions that the client supports. Keys are extension identifiers (vendor-prefix/extension-name).
         */
        extensions: recordOf(JSONObjectSchema).optional()
    });

    const InitializeRequestParamsSchema = BaseRequestParamsSchema.extend({
        /**
         * The latest version of the Model Context Protocol that the client supports. The client MAY decide to support older versions as well.
         */
        protocolVersion: z.string(),
        capabilities: ClientCapabilitiesSchema,
        clientInfo: ImplementationSchema
    });
    /**
     * This request is sent from the client to the server when it first connects, asking it to begin initialization.
     */
    const InitializeRequestSchema = RequestSchema.extend({
        method: z.literal('initialize'),
        params: InitializeRequestParamsSchema
    });

    /**
     * Capabilities that a server may support. Known capabilities are defined here, in this schema, but this is not a closed set: any server can define its own, additional capabilities.
     */
    const ServerCapabilitiesSchema = z.object({
        /**
         * Experimental, non-standard capabilities that the server supports.
         */
        experimental: recordOf(JSONObjectSchema).optional(),
        /**
         * Present if the server supports sending log messages to the client.
         *
         * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
         * in the specification for at least twelve months. Migrate to stderr logging
         * (STDIO servers) or OpenTelemetry.
         */
        logging: JSONObjectSchema.optional(),
        /**
         * Present if the server supports sending completions to the client.
         */
        completions: JSONObjectSchema.optional(),
        /**
         * Present if the server offers any prompt templates.
         */
        prompts: z
            .object({
                /**
                 * Whether this server supports issuing notifications for changes to the prompt list.
                 */
                listChanged: z.boolean().optional()
            })
            .optional(),
        /**
         * Present if the server offers any resources to read.
         */
        resources: z
            .object({
                /**
                 * Whether this server supports clients subscribing to resource updates.
                 */
                subscribe: z.boolean().optional(),

                /**
                 * Whether this server supports issuing notifications for changes to the resource list.
                 */
                listChanged: z.boolean().optional()
            })
            .optional(),
        /**
         * Present if the server offers any tools to call.
         */
        tools: z
            .object({
                /**
                 * Whether this server supports issuing notifications for changes to the tool list.
                 */
                listChanged: z.boolean().optional()
            })
            .optional(),
        /**
         * Present if the server supports task creation.
         *
         * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; parsed for interoperability only — servers built on this SDK never advertise it.
         */
        tasks: ServerTasksCapabilitySchema.optional(),
        /**
         * Extensions that the server supports. Keys are extension identifiers (vendor-prefix/extension-name).
         */
        extensions: recordOf(JSONObjectSchema).optional()
    });

    /**
     * After receiving an initialize request from the client, the server sends this response.
     */
    const InitializeResultSchema = ResultSchema.extend({
        /**
         * The version of the Model Context Protocol that the server wants to use. This may not match the version that the client requested. If the client cannot support this version, it MUST disconnect.
         */
        protocolVersion: z.string(),
        capabilities: ServerCapabilitiesSchema,
        serverInfo: ImplementationSchema,
        /**
         * Instructions describing how to use the server and its features.
         *
         * This can be used by clients to improve the LLM's understanding of available tools, resources, etc. It can be thought of like a "hint" to the model. For example, this information MAY be added to the system prompt.
         */
        instructions: z.string().optional()
    });

    /**
     * This notification is sent from the client to the server after initialization has finished.
     */
    const InitializedNotificationSchema = NotificationSchema.extend({
        method: z.literal('notifications/initialized'),
        params: NotificationsParamsSchema.optional()
    });

    /* Ping */
    /**
     * A ping, issued by either the server or the client, to check that the other party is still alive. The receiver must promptly respond, or else may be disconnected.
     */
    const PingRequestSchema = RequestSchema.extend({
        method: z.literal('ping'),
        params: BaseRequestParamsSchema.optional()
    });

    /* Progress notifications */
    const ProgressSchema = z.object({
        /**
         * The progress thus far. This should increase every time progress is made, even if the total is unknown.
         */
        progress: z.number(),
        /**
         * Total number of items to process (or total progress required), if known.
         */
        total: z.optional(z.number()),
        /**
         * An optional message describing the current progress.
         */
        message: z.optional(z.string())
    });

    const ProgressNotificationParamsSchema = z.object({
        ...NotificationsParamsSchema.shape,
        ...ProgressSchema.shape,
        /**
         * The progress token which was given in the initial request, used to associate this notification with the request that is proceeding.
         */
        progressToken: ProgressTokenSchema
    });
    /**
     * An out-of-band notification used to inform the receiver of a progress update for a long-running request.
     *
     * @category notifications/progress
     */
    const ProgressNotificationSchema = NotificationSchema.extend({
        method: z.literal('notifications/progress'),
        params: ProgressNotificationParamsSchema
    });

    const PaginatedRequestParamsSchema = BaseRequestParamsSchema.extend({
        /**
         * An opaque token representing the current pagination position.
         * If provided, the server should return results starting after this cursor.
         */
        cursor: CursorSchema.optional()
    });

    /* Pagination */
    const PaginatedRequestSchema = RequestSchema.extend({
        params: PaginatedRequestParamsSchema.optional()
    });

    const PaginatedResultSchema = ResultSchema.extend({
        /**
         * An opaque token representing the pagination position after the last returned result.
         * If present, there may be more results available.
         */
        nextCursor: CursorSchema.optional()
    });

    /* Resources */
    /**
     * The contents of a specific resource or sub-resource.
     */
    const ResourceContentsSchema = z.object({
        /**
         * The URI of this resource.
         */
        uri: z.string(),
        /**
         * The MIME type of this resource, if known.
         */
        mimeType: z.optional(z.string()),
        /**
         * See [MCP specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/47339c03c143bb4ec01a26e721a1b8fe66634ebe/docs/specification/draft/basic/index.mdx#general-fields)
         * for notes on `_meta` usage.
         */
        _meta: z.record(z.string(), z.unknown()).optional()
    });

    const TextResourceContentsSchema = ResourceContentsSchema.extend({
        /**
         * The text of the item. This must only be set if the item can actually be represented as text (not binary data).
         */
        text: z.string()
    });

    /**
     * A Zod schema for validating Base64 strings that is more performant and
     * robust for very large inputs than the default regex-based check. It avoids
     * stack overflows by using the native `atob` function for validation.
     */
    const Base64Schema = z.string().refine(
        val => {
            try {
                // atob throws a DOMException if the string contains characters
                // that are not part of the Base64 character set.
                atob(val);
                return true;
            } catch {
                return false;
            }
        },
        { message: 'Invalid Base64 string' }
    );

    const BlobResourceContentsSchema = ResourceContentsSchema.extend({
        /**
         * A base64-encoded string representing the binary data of the item.
         */
        blob: Base64Schema
    });

    /**
     * The sender or recipient of messages and data in a conversation.
     */
    const RoleSchema = z.enum(['user', 'assistant']);

    /**
     * Optional annotations providing clients additional context about a resource.
     */
    const AnnotationsSchema = z.object({
        /**
         * Intended audience(s) for the resource.
         */
        audience: arrayOf(RoleSchema).optional(),

        /**
         * Importance hint for the resource, from 0 (least) to 1 (most).
         */
        priority: z.number().min(0).max(1).optional(),

        /**
         * ISO 8601 timestamp for the most recent modification.
         */
        lastModified: z.iso.datetime({ offset: true }).optional()
    });

    /**
     * A known resource that the server is capable of reading.
     */
    const ResourceSchema = z.object({
        ...BaseMetadataSchema.shape,
        ...IconsSchema.shape,
        /**
         * The URI of this resource.
         */
        uri: z.string(),

        /**
         * A description of what this resource represents.
         *
         * This can be used by clients to improve the LLM's understanding of available resources. It can be thought of like a "hint" to the model.
         */
        description: z.optional(z.string()),

        /**
         * The MIME type of this resource, if known.
         */
        mimeType: z.optional(z.string()),

        /**
         * The size of the raw resource content, in bytes (i.e., before base64 encoding or any tokenization), if known.
         *
         * This can be used by Hosts to display file sizes and estimate context window usage.
         */
        size: z.optional(z.number()),

        /**
         * Optional annotations for the client.
         */
        annotations: AnnotationsSchema.optional(),

        /**
         * See [MCP specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/47339c03c143bb4ec01a26e721a1b8fe66634ebe/docs/specification/draft/basic/index.mdx#general-fields)
         * for notes on `_meta` usage.
         */
        _meta: z.optional(z.looseObject({}))
    });

    /**
     * A template description for resources available on the server.
     */
    const ResourceTemplateSchema = z.object({
        ...BaseMetadataSchema.shape,
        ...IconsSchema.shape,
        /**
         * A URI template (according to RFC 6570) that can be used to construct resource URIs.
         */
        uriTemplate: z.string(),

        /**
         * A description of what this template is for.
         *
         * This can be used by clients to improve the LLM's understanding of available resources. It can be thought of like a "hint" to the model.
         */
        description: z.optional(z.string()),

        /**
         * The MIME type for all resources that match this template. This should only be included if all resources matching this template have the same type.
         */
        mimeType: z.optional(z.string()),

        /**
         * Optional annotations for the client.
         */
        annotations: AnnotationsSchema.optional(),

        /**
         * See [MCP specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/47339c03c143bb4ec01a26e721a1b8fe66634ebe/docs/specification/draft/basic/index.mdx#general-fields)
         * for notes on `_meta` usage.
         */
        _meta: z.optional(z.looseObject({}))
    });

    /**
     * Sent from the client to request a list of resources the server has.
     */
    const ListResourcesRequestSchema = PaginatedRequestSchema.extend({
        method: z.literal('resources/list')
    });

    /**
     * The server's response to a {@linkcode ListResourcesRequest | resources/list} request from the client.
     */
    const ListResourcesResultSchema = PaginatedResultSchema.extend({
        resources: arrayOf(ResourceSchema)
    });

    /**
     * Sent from the client to request a list of resource templates the server has.
     */
    const ListResourceTemplatesRequestSchema = PaginatedRequestSchema.extend({
        method: z.literal('resources/templates/list')
    });

    /**
     * The server's response to a {@linkcode ListResourceTemplatesRequest | resources/templates/list} request from the client.
     */
    const ListResourceTemplatesResultSchema = PaginatedResultSchema.extend({
        resourceTemplates: arrayOf(ResourceTemplateSchema)
    });

    const ResourceRequestParamsSchema = BaseRequestParamsSchema.extend({
        /**
         * The URI of the resource to read. The URI can use any protocol; it is up to the server how to interpret it.
         *
         * @format uri
         */
        uri: z.string()
    });

    /**
     * Parameters for a {@linkcode ReadResourceRequest | resources/read} request.
     */
    const ReadResourceRequestParamsSchema = ResourceRequestParamsSchema;

    /**
     * Sent from the client to the server, to read a specific resource URI.
     */
    const ReadResourceRequestSchema = RequestSchema.extend({
        method: z.literal('resources/read'),
        params: ReadResourceRequestParamsSchema
    });

    /**
     * The server's response to a {@linkcode ReadResourceRequest | resources/read} request from the client.
     */
    const ReadResourceResultSchema = ResultSchema.extend({
        contents: arrayOf(z.union([TextResourceContentsSchema, BlobResourceContentsSchema]))
    });

    /**
     * An optional notification from the server to the client, informing it that the list of resources it can read from has changed. This may be issued by servers without any previous subscription from the client.
     */
    const ResourceListChangedNotificationSchema = NotificationSchema.extend({
        method: z.literal('notifications/resources/list_changed'),
        params: NotificationsParamsSchema.optional()
    });

    const SubscribeRequestParamsSchema = ResourceRequestParamsSchema;
    /**
     * Sent from the client to request `resources/updated` notifications from the server whenever a particular resource changes.
     */
    const SubscribeRequestSchema = RequestSchema.extend({
        method: z.literal('resources/subscribe'),
        params: SubscribeRequestParamsSchema
    });

    const UnsubscribeRequestParamsSchema = ResourceRequestParamsSchema;
    /**
     * Sent from the client to request cancellation of {@linkcode ResourceUpdatedNotification | resources/updated} notifications from the server. This should follow a previous {@linkcode SubscribeRequest | resources/subscribe} request.
     */
    const UnsubscribeRequestSchema = RequestSchema.extend({
        method: z.literal('resources/unsubscribe'),
        params: UnsubscribeRequestParamsSchema
    });

    /**
     * Parameters for a {@linkcode ResourceUpdatedNotification | notifications/resources/updated} notification.
     */
    const ResourceUpdatedNotificationParamsSchema = NotificationsParamsSchema.extend({
        /**
         * The URI of the resource that has been updated. This might be a sub-resource of the one that the client actually subscribed to.
         */
        uri: z.string()
    });

    /**
     * A notification from the server to the client, informing it that a resource has changed and may need to be read again. This should only be sent if the client previously sent a {@linkcode SubscribeRequest | resources/subscribe} request.
     */
    const ResourceUpdatedNotificationSchema = NotificationSchema.extend({
        method: z.literal('notifications/resources/updated'),
        params: ResourceUpdatedNotificationParamsSchema
    });

    /* Prompts */
    /**
     * Describes an argument that a prompt can accept.
     */
    const PromptArgumentSchema = z.object({
        /**
         * The name of the argument.
         */
        name: z.string(),
        /**
         * A human-readable description of the argument.
         */
        description: z.optional(z.string()),
        /**
         * Whether this argument must be provided.
         */
        required: z.optional(z.boolean())
    });

    /**
     * A prompt or prompt template that the server offers.
     */
    const PromptSchema = z.object({
        ...BaseMetadataSchema.shape,
        ...IconsSchema.shape,
        /**
         * An optional description of what this prompt provides
         */
        description: z.optional(z.string()),
        /**
         * A list of arguments to use for templating the prompt.
         */
        arguments: z.optional(arrayOf(PromptArgumentSchema)),
        /**
         * See [MCP specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/47339c03c143bb4ec01a26e721a1b8fe66634ebe/docs/specification/draft/basic/index.mdx#general-fields)
         * for notes on `_meta` usage.
         */
        _meta: z.optional(z.looseObject({}))
    });

    /**
     * Sent from the client to request a list of prompts and prompt templates the server has.
     */
    const ListPromptsRequestSchema = PaginatedRequestSchema.extend({
        method: z.literal('prompts/list')
    });

    /**
     * The server's response to a {@linkcode ListPromptsRequest | prompts/list} request from the client.
     */
    const ListPromptsResultSchema = PaginatedResultSchema.extend({
        prompts: arrayOf(PromptSchema)
    });

    /**
     * Parameters for a {@linkcode GetPromptRequest | prompts/get} request.
     */
    const GetPromptRequestParamsSchema = BaseRequestParamsSchema.extend({
        /**
         * The name of the prompt or prompt template.
         */
        name: z.string(),
        /**
         * Arguments to use for templating the prompt.
         */
        arguments: recordOf(z.string()).optional()
    });
    /**
     * Used by the client to get a prompt provided by the server.
     */
    const GetPromptRequestSchema = RequestSchema.extend({
        method: z.literal('prompts/get'),
        params: GetPromptRequestParamsSchema
    });

    /**
     * Text provided to or from an LLM.
     */
    const TextContentSchema = z.object({
        type: z.literal('text'),
        /**
         * The text content of the message.
         */
        text: z.string(),

        /**
         * Optional annotations for the client.
         */
        annotations: AnnotationsSchema.optional(),

        /**
         * See [MCP specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/47339c03c143bb4ec01a26e721a1b8fe66634ebe/docs/specification/draft/basic/index.mdx#general-fields)
         * for notes on `_meta` usage.
         */
        _meta: z.record(z.string(), z.unknown()).optional()
    });

    /**
     * An image provided to or from an LLM.
     */
    const ImageContentSchema = z.object({
        type: z.literal('image'),
        /**
         * The base64-encoded image data.
         */
        data: Base64Schema,
        /**
         * The MIME type of the image. Different providers may support different image types.
         */
        mimeType: z.string(),

        /**
         * Optional annotations for the client.
         */
        annotations: AnnotationsSchema.optional(),

        /**
         * See [MCP specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/47339c03c143bb4ec01a26e721a1b8fe66634ebe/docs/specification/draft/basic/index.mdx#general-fields)
         * for notes on `_meta` usage.
         */
        _meta: z.record(z.string(), z.unknown()).optional()
    });

    /**
     * Audio content provided to or from an LLM.
     */
    const AudioContentSchema = z.object({
        type: z.literal('audio'),
        /**
         * The base64-encoded audio data.
         */
        data: Base64Schema,
        /**
         * The MIME type of the audio. Different providers may support different audio types.
         */
        mimeType: z.string(),

        /**
         * Optional annotations for the client.
         */
        annotations: AnnotationsSchema.optional(),

        /**
         * See [MCP specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/47339c03c143bb4ec01a26e721a1b8fe66634ebe/docs/specification/draft/basic/index.mdx#general-fields)
         * for notes on `_meta` usage.
         */
        _meta: z.record(z.string(), z.unknown()).optional()
    });

    /**
     * A tool call request from an assistant (LLM).
     * Represents the assistant's request to use a tool.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to calling LLM
     * provider APIs directly.
     */
    const ToolUseContentSchema = z.object({
        type: z.literal('tool_use'),
        /**
         * The name of the tool to invoke.
         * Must match a tool name from the request's tools array.
         */
        name: z.string(),
        /**
         * Unique identifier for this tool call.
         * Used to correlate with `ToolResultContent` in subsequent messages.
         */
        id: z.string(),
        /**
         * Arguments to pass to the tool.
         * Must conform to the tool's `inputSchema`.
         */
        input: z.record(z.string(), z.unknown()),
        /**
         * See [MCP specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/47339c03c143bb4ec01a26e721a1b8fe66634ebe/docs/specification/draft/basic/index.mdx#general-fields)
         * for notes on `_meta` usage.
         */
        _meta: z.record(z.string(), z.unknown()).optional()
    });

    /**
     * The contents of a resource, embedded into a prompt or tool call result.
     */
    const EmbeddedResourceSchema = z.object({
        type: z.literal('resource'),
        resource: z.union([TextResourceContentsSchema, BlobResourceContentsSchema]),
        /**
         * Optional annotations for the client.
         */
        annotations: AnnotationsSchema.optional(),
        /**
         * See [MCP specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/47339c03c143bb4ec01a26e721a1b8fe66634ebe/docs/specification/draft/basic/index.mdx#general-fields)
         * for notes on `_meta` usage.
         */
        _meta: z.record(z.string(), z.unknown()).optional()
    });

    /**
     * A resource that the server is capable of reading, included in a prompt or tool call result.
     *
     * Note: resource links returned by tools are not guaranteed to appear in the results of {@linkcode ListResourcesRequest | resources/list} requests.
     */
    const ResourceLinkSchema = ResourceSchema.extend({
        type: z.literal('resource_link')
    });

    /**
     * A content block that can be used in prompts and tool results.
     */
    const ContentBlockSchema = z.union([
        TextContentSchema,
        ImageContentSchema,
        AudioContentSchema,
        ResourceLinkSchema,
        EmbeddedResourceSchema
    ]);

    /**
     * Describes a message returned as part of a prompt.
     */
    const PromptMessageSchema = z.object({
        role: RoleSchema,
        content: ContentBlockSchema
    });

    /**
     * The server's response to a {@linkcode GetPromptRequest | prompts/get} request from the client.
     */
    const GetPromptResultSchema = ResultSchema.extend({
        /**
         * An optional description for the prompt.
         */
        description: z.string().optional(),
        messages: arrayOf(PromptMessageSchema)
    });

    /**
     * An optional notification from the server to the client, informing it that the list of prompts it offers has changed. This may be issued by servers without any previous subscription from the client.
     */
    const PromptListChangedNotificationSchema = NotificationSchema.extend({
        method: z.literal('notifications/prompts/list_changed'),
        params: NotificationsParamsSchema.optional()
    });

    /* Tools */
    /**
     * Additional properties describing a `Tool` to clients.
     *
     * NOTE: all properties in {@linkcode ToolAnnotations} are **hints**.
     * They are not guaranteed to provide a faithful description of
     * tool behavior (including descriptive properties like `title`).
     *
     * Clients should never make tool use decisions based on `ToolAnnotations`
     * received from untrusted servers.
     */
    const ToolAnnotationsSchema = z.object({
        /**
         * A human-readable title for the tool.
         */
        title: z.string().optional(),

        /**
         * If `true`, the tool does not modify its environment.
         *
         * Default: `false`
         */
        readOnlyHint: z.boolean().optional(),

        /**
         * If `true`, the tool may perform destructive updates to its environment.
         * If `false`, the tool performs only additive updates.
         *
         * (This property is meaningful only when `readOnlyHint == false`)
         *
         * Default: `true`
         */
        destructiveHint: z.boolean().optional(),

        /**
         * If `true`, calling the tool repeatedly with the same arguments
         * will have no additional effect on its environment.
         *
         * (This property is meaningful only when `readOnlyHint == false`)
         *
         * Default: `false`
         */
        idempotentHint: z.boolean().optional(),

        /**
         * If `true`, this tool may interact with an "open world" of external
         * entities. If `false`, the tool's domain of interaction is closed.
         * For example, the world of a web search tool is open, whereas that
         * of a memory tool is not.
         *
         * Default: `true`
         */
        openWorldHint: z.boolean().optional()
    });

    /**
     * Execution-related properties for a tool.
     */
    const ToolExecutionSchema = z.object({
        /**
         * Indicates the tool's preference for task-augmented execution.
         * - `"required"`: Clients MUST invoke the tool as a task
         * - `"optional"`: Clients MAY invoke the tool as a task or normal request
         * - `"forbidden"`: Clients MUST NOT attempt to invoke the tool as a task
         *
         * If not present, defaults to `"forbidden"`.
         */
        taskSupport: z.enum(['required', 'optional', 'forbidden']).optional()
    });

    /**
     * Definition for a tool the client can call.
     */
    const ToolSchema = z.object({
        ...BaseMetadataSchema.shape,
        ...IconsSchema.shape,
        /**
         * A human-readable description of the tool.
         */
        description: z.string().optional(),
        /**
         * A JSON Schema 2020-12 object defining the expected parameters for the tool.
         * Must have `type: 'object'` at the root level per MCP spec.
         */
        inputSchema: z
            .object({
                type: z.literal('object'),
                properties: recordOf(JSONValueSchema).optional(),
                required: arrayOf(z.string()).optional()
            })
            .catchall(z.unknown()),
        /**
         * An optional JSON Schema 2020-12 object defining the structure of the tool's output
         * returned in the `structuredContent` field of a `CallToolResult`.
         * Must have `type: 'object'` at the root level per MCP spec.
         */
        outputSchema: z
            .object({
                type: z.literal('object'),
                properties: recordOf(JSONValueSchema).optional(),
                required: arrayOf(z.string()).optional()
            })
            .catchall(z.unknown())
            .optional(),
        /**
         * Optional additional tool information.
         */
        annotations: ToolAnnotationsSchema.optional(),
        /**
         * Execution-related properties for this tool.
         */
        execution: ToolExecutionSchema.optional(),

        /**
         * See [MCP specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/47339c03c143bb4ec01a26e721a1b8fe66634ebe/docs/specification/draft/basic/index.mdx#general-fields)
         * for notes on `_meta` usage.
         */
        _meta: z.record(z.string(), z.unknown()).optional()
    });

    /**
     * Sent from the client to request a list of tools the server has.
     */
    const ListToolsRequestSchema = PaginatedRequestSchema.extend({
        method: z.literal('tools/list')
    });

    /**
     * The server's response to a {@linkcode ListToolsRequest | tools/list} request from the client.
     */
    const ListToolsResultSchema = PaginatedResultSchema.extend({
        tools: arrayOf(ToolSchema)
    });

    /**
     * The server's response to a tool call.
     */
    const CallToolResultSchema = ResultSchema.extend({
        /**
         * A list of content objects that represent the result of the tool call.
         *
         * If the `Tool` does not define an outputSchema, this field MUST be present in the result.
         * Required on the wire per the specification (it may be an empty array).
         */
        content: arrayOf(ContentBlockSchema),

        /**
         * An object containing structured tool output.
         *
         * If the `Tool` defines an outputSchema, this field MUST be present in the result, and contain a JSON object that matches the schema.
         */
        structuredContent: z.record(z.string(), z.unknown()).optional(),

        /**
         * Whether the tool call ended in an error.
         *
         * If not set, this is assumed to be `false` (the call was successful).
         *
         * Any errors that originate from the tool SHOULD be reported inside the result
         * object, with `isError` set to `true`, _not_ as an MCP protocol-level error
         * response. Otherwise, the LLM would not be able to see that an error occurred
         * and self-correct.
         *
         * However, any errors in _finding_ the tool, an error indicating that the
         * server does not support tool calls, or any other exceptional conditions,
         * should be reported as an MCP error response.
         */
        isError: z.boolean().optional()
    });

    /**
     * Parameters for a `tools/call` request.
     */
    const CallToolRequestParamsSchema = TaskAugmentedRequestParamsSchema.extend({
        /**
         * The name of the tool to call.
         */
        name: z.string(),
        /**
         * Arguments to pass to the tool.
         */
        arguments: z.record(z.string(), z.unknown()).optional()
    });

    /**
     * Used by the client to invoke a tool provided by the server.
     */
    const CallToolRequestSchema = RequestSchema.extend({
        method: z.literal('tools/call'),
        params: CallToolRequestParamsSchema
    });

    /**
     * An optional notification from the server to the client, informing it that the list of tools it offers has changed. This may be issued by servers without any previous subscription from the client.
     */
    const ToolListChangedNotificationSchema = NotificationSchema.extend({
        method: z.literal('notifications/tools/list_changed'),
        params: NotificationsParamsSchema.optional()
    });

    /* Logging */
    /**
     * The severity of a log message.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to stderr logging
     * (STDIO servers) or OpenTelemetry.
     */
    const LoggingLevelSchema = z.enum(['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency']);

    /**
     * Parameters for a `logging/setLevel` request.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to stderr logging
     * (STDIO servers) or OpenTelemetry.
     */
    const SetLevelRequestParamsSchema = BaseRequestParamsSchema.extend({
        /**
         * The level of logging that the client wants to receive from the server. The server should send all logs at this level and higher (i.e., more severe) to the client as `notifications/logging/message`.
         */
        level: LoggingLevelSchema
    });
    /**
     * A request from the client to the server, to enable or adjust logging.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to stderr logging
     * (STDIO servers) or OpenTelemetry.
     */
    const SetLevelRequestSchema = RequestSchema.extend({
        method: z.literal('logging/setLevel'),
        params: SetLevelRequestParamsSchema
    });

    /**
     * Parameters for a `notifications/message` notification.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to stderr logging
     * (STDIO servers) or OpenTelemetry.
     */
    const LoggingMessageNotificationParamsSchema = NotificationsParamsSchema.extend({
        /**
         * The severity of this log message.
         */
        level: LoggingLevelSchema,
        /**
         * An optional name of the logger issuing this message.
         */
        logger: z.string().optional(),
        /**
         * The data to be logged, such as a string message or an object. Any JSON serializable type is allowed here.
         */
        data: z.unknown()
    });
    /**
     * Notification of a log message passed from server to client. If no `logging/setLevel` request has been sent from the client, the server MAY decide which messages to send automatically.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to stderr logging
     * (STDIO servers) or OpenTelemetry.
     */
    const LoggingMessageNotificationSchema = NotificationSchema.extend({
        method: z.literal('notifications/message'),
        params: LoggingMessageNotificationParamsSchema
    });

    /* Sampling */
    /**
     * Hints to use for model selection.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to calling LLM
     * provider APIs directly.
     */
    const ModelHintSchema = z.object({
        /**
         * A hint for a model name.
         */
        name: z.string().optional()
    });

    /**
     * The server's preferences for model selection, requested of the client during sampling.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to calling LLM
     * provider APIs directly.
     */
    const ModelPreferencesSchema = z.object({
        /**
         * Optional hints to use for model selection.
         */
        hints: arrayOf(ModelHintSchema).optional(),
        /**
         * How much to prioritize cost when selecting a model.
         */
        costPriority: z.number().min(0).max(1).optional(),
        /**
         * How much to prioritize sampling speed (latency) when selecting a model.
         */
        speedPriority: z.number().min(0).max(1).optional(),
        /**
         * How much to prioritize intelligence and capabilities when selecting a model.
         */
        intelligencePriority: z.number().min(0).max(1).optional()
    });

    /**
     * Controls tool usage behavior in sampling requests.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to calling LLM
     * provider APIs directly.
     */
    const ToolChoiceSchema = z.object({
        /**
         * Controls when tools are used:
         * - `"auto"`: Model decides whether to use tools (default)
         * - `"required"`: Model MUST use at least one tool before completing
         * - `"none"`: Model MUST NOT use any tools
         */
        mode: z.enum(['auto', 'required', 'none']).optional()
    });

    /**
     * The result of a tool execution, provided by the user (server).
     * Represents the outcome of invoking a tool requested via `ToolUseContent`.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to calling LLM
     * provider APIs directly.
     */
    const ToolResultContentSchema = z.object({
        type: z.literal('tool_result'),
        toolUseId: z.string().describe('The unique identifier for the corresponding tool call.'),
        content: arrayOf(ContentBlockSchema),
        structuredContent: z.object({}).loose().optional(),
        isError: z.boolean().optional(),

        /**
         * See [MCP specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/47339c03c143bb4ec01a26e721a1b8fe66634ebe/docs/specification/draft/basic/index.mdx#general-fields)
         * for notes on `_meta` usage.
         */
        _meta: z.record(z.string(), z.unknown()).optional()
    });

    /**
     * Basic content types for sampling responses (without tool use).
     * Used for backwards-compatible {@linkcode CreateMessageResult} when tools are not used.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to calling LLM
     * provider APIs directly.
     */
    const SamplingContentSchema = z.discriminatedUnion('type', [TextContentSchema, ImageContentSchema, AudioContentSchema]);

    /**
     * Content block types allowed in sampling messages.
     * This includes text, image, audio, tool use requests, and tool results.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to calling LLM
     * provider APIs directly.
     */
    const SamplingMessageContentBlockSchema = z.discriminatedUnion('type', [
        TextContentSchema,
        ImageContentSchema,
        AudioContentSchema,
        ToolUseContentSchema,
        ToolResultContentSchema
    ]);

    /**
     * Describes a message issued to or received from an LLM API.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to calling LLM
     * provider APIs directly.
     */
    const SamplingMessageSchema = z.object({
        role: RoleSchema,
        content: z.union([SamplingMessageContentBlockSchema, arrayOf(SamplingMessageContentBlockSchema)]),
        /**
         * See [MCP specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/47339c03c143bb4ec01a26e721a1b8fe66634ebe/docs/specification/draft/basic/index.mdx#general-fields)
         * for notes on `_meta` usage.
         */
        _meta: z.record(z.string(), z.unknown()).optional()
    });

    /**
     * Parameters for a `sampling/createMessage` request.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to calling LLM
     * provider APIs directly.
     */
    const CreateMessageRequestParamsSchema = TaskAugmentedRequestParamsSchema.extend({
        messages: arrayOf(SamplingMessageSchema),
        /**
         * The server's preferences for which model to select. The client MAY modify or omit this request.
         */
        modelPreferences: ModelPreferencesSchema.optional(),
        /**
         * An optional system prompt the server wants to use for sampling. The client MAY modify or omit this prompt.
         */
        systemPrompt: z.string().optional(),
        /**
         * A request to include context from one or more MCP servers (including the caller), to be attached to the prompt.
         * The client MAY ignore this request.
         *
         * Default is `"none"`. The values `"thisServer"` and `"allServers"` are deprecated (SEP-2596): servers SHOULD
         * omit this field or use `"none"`, and SHOULD only use the deprecated values if the client declares
         * `ClientCapabilities`.`sampling.context`.
         *
         * @deprecated The `"thisServer"` and `"allServers"` values are deprecated as of protocol version 2025-11-25
         * (SEP-2596) and will be removed no later than the Sampling feature itself (SEP-2577). Omit this field or use `"none"`.
         */
        includeContext: z.enum(['none', 'thisServer', 'allServers']).optional(),
        temperature: z.number().optional(),
        /**
         * The requested maximum number of tokens to sample (to prevent runaway completions).
         *
         * The client MAY choose to sample fewer tokens than the requested maximum.
         */
        maxTokens: z.number().int(),
        stopSequences: arrayOf(z.string()).optional(),
        /**
         * Optional metadata to pass through to the LLM provider. The format of this metadata is provider-specific.
         */
        metadata: JSONObjectSchema.optional(),
        /**
         * Tools that the model may use during generation.
         * The client MUST return an error if this field is provided but `ClientCapabilities`.`sampling.tools` is not declared.
         */
        tools: arrayOf(ToolSchema).optional(),
        /**
         * Controls how the model uses tools.
         * The client MUST return an error if this field is provided but `ClientCapabilities`.`sampling.tools` is not declared.
         * Default is `{ mode: "auto" }`.
         */
        toolChoice: ToolChoiceSchema.optional()
    });
    /**
     * A request from the server to sample an LLM via the client. The client has full discretion over which model to select. The client should also inform the user before beginning sampling, to allow them to inspect the request (human in the loop) and decide whether to approve it.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to calling LLM
     * provider APIs directly.
     */
    const CreateMessageRequestSchema = RequestSchema.extend({
        method: z.literal('sampling/createMessage'),
        params: CreateMessageRequestParamsSchema
    });

    /**
     * The client's response to a `sampling/create_message` request from the server.
     * This is the backwards-compatible version that returns single content (no arrays).
     * Used when the request does not include tools.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to calling LLM
     * provider APIs directly.
     */
    const CreateMessageResultSchema = ResultSchema.extend({
        /**
         * The name of the model that generated the message.
         */
        model: z.string(),
        /**
         * The reason why sampling stopped, if known.
         *
         * Standard values:
         * - `"endTurn"`: Natural end of the assistant's turn
         * - `"stopSequence"`: A stop sequence was encountered
         * - `"maxTokens"`: Maximum token limit was reached
         *
         * This field is an open string to allow for provider-specific stop reasons.
         */
        stopReason: z.optional(z.enum(['endTurn', 'stopSequence', 'maxTokens']).or(z.string())),
        role: RoleSchema,
        /**
         * Response content. Single content block (text, image, or audio).
         */
        content: SamplingContentSchema
    });

    /**
     * The client's response to a `sampling/create_message` request when tools were provided.
     * This version supports array content for tool use flows.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to calling LLM
     * provider APIs directly.
     */
    const CreateMessageResultWithToolsSchema = ResultSchema.extend({
        /**
         * The name of the model that generated the message.
         */
        model: z.string(),
        /**
         * The reason why sampling stopped, if known.
         *
         * Standard values:
         * - `"endTurn"`: Natural end of the assistant's turn
         * - `"stopSequence"`: A stop sequence was encountered
         * - `"maxTokens"`: Maximum token limit was reached
         * - `"toolUse"`: The model wants to use one or more tools
         *
         * This field is an open string to allow for provider-specific stop reasons.
         */
        stopReason: z.optional(z.enum(['endTurn', 'stopSequence', 'maxTokens', 'toolUse']).or(z.string())),
        role: RoleSchema,
        /**
         * Response content. May be a single block or array. May include `ToolUseContent` if `stopReason` is `"toolUse"`.
         */
        content: z.union([SamplingMessageContentBlockSchema, arrayOf(SamplingMessageContentBlockSchema)])
    });

    /* Elicitation */
    /**
     * Primitive schema definition for boolean fields.
     */
    const BooleanSchemaSchema = z.object({
        type: z.literal('boolean'),
        title: z.string().optional(),
        description: z.string().optional(),
        default: z.boolean().optional()
    });

    /**
     * Primitive schema definition for string fields.
     */
    const StringSchemaSchema = z.object({
        type: z.literal('string'),
        title: z.string().optional(),
        description: z.string().optional(),
        minLength: z.number().optional(),
        maxLength: z.number().optional(),
        format: z.enum(['email', 'uri', 'date', 'date-time']).optional(),
        default: z.string().optional()
    });

    /**
     * Primitive schema definition for number fields.
     */
    const NumberSchemaSchema = z.object({
        type: z.enum(['number', 'integer']),
        title: z.string().optional(),
        description: z.string().optional(),
        minimum: z.number().optional(),
        maximum: z.number().optional(),
        default: z.number().optional()
    });

    /**
     * Schema for single-selection enumeration without display titles for options.
     */
    const UntitledSingleSelectEnumSchemaSchema = z.object({
        type: z.literal('string'),
        title: z.string().optional(),
        description: z.string().optional(),
        enum: arrayOf(z.string()),
        default: z.string().optional()
    });

    /**
     * Schema for single-selection enumeration with display titles for each option.
     */
    const TitledSingleSelectEnumSchemaSchema = z.object({
        type: z.literal('string'),
        title: z.string().optional(),
        description: z.string().optional(),
        oneOf: arrayOf(
            z.object({
                const: z.string(),
                title: z.string()
            })
        ),
        default: z.string().optional()
    });

    /**
     * Use {@linkcode TitledSingleSelectEnumSchema} instead.
     * This interface will be removed in a future version.
     */
    const LegacyTitledEnumSchemaSchema = z.object({
        type: z.literal('string'),
        title: z.string().optional(),
        description: z.string().optional(),
        enum: arrayOf(z.string()),
        enumNames: arrayOf(z.string()).optional(),
        default: z.string().optional()
    });

    // Combined single selection enumeration
    const SingleSelectEnumSchemaSchema = z.union([UntitledSingleSelectEnumSchemaSchema, TitledSingleSelectEnumSchemaSchema]);

    /**
     * Schema for multiple-selection enumeration without display titles for options.
     */
    const UntitledMultiSelectEnumSchemaSchema = z.object({
        type: z.literal('array'),
        title: z.string().optional(),
        description: z.string().optional(),
        minItems: z.number().optional(),
        maxItems: z.number().optional(),
        items: z.object({
            type: z.literal('string'),
            enum: arrayOf(z.string())
        }),
        default: arrayOf(z.string()).optional()
    });

    /**
     * Schema for multiple-selection enumeration with display titles for each option.
     */
    const TitledMultiSelectEnumSchemaSchema = z.object({
        type: z.literal('array'),
        title: z.string().optional(),
        description: z.string().optional(),
        minItems: z.number().optional(),
        maxItems: z.number().optional(),
        items: z.object({
            anyOf: arrayOf(
                z.object({
                    const: z.string(),
                    title: z.string()
                })
            )
        }),
        default: arrayOf(z.string()).optional()
    });

    /**
     * Combined schema for multiple-selection enumeration
     */
    const MultiSelectEnumSchemaSchema = z.union([UntitledMultiSelectEnumSchemaSchema, TitledMultiSelectEnumSchemaSchema]);

    /**
     * Primitive schema definition for enum fields.
     */
    const EnumSchemaSchema = z.union([LegacyTitledEnumSchemaSchema, SingleSelectEnumSchemaSchema, MultiSelectEnumSchemaSchema]);

    /**
     * Union of all primitive schema definitions.
     */
    const PrimitiveSchemaDefinitionSchema = z.union([EnumSchemaSchema, BooleanSchemaSchema, StringSchemaSchema, NumberSchemaSchema]);

    /**
     * Parameters for an `elicitation/create` request for form-based elicitation.
     */
    const ElicitRequestFormParamsSchema = TaskAugmentedRequestParamsSchema.extend({
        /**
         * The elicitation mode.
         *
         * Optional for backward compatibility. Clients MUST treat missing `mode` as `"form"`.
         */
        mode: z.literal('form').optional(),
        /**
         * The message to present to the user describing what information is being requested.
         */
        message: z.string(),
        /**
         * A restricted subset of JSON Schema.
         * Only top-level properties are allowed, without nesting.
         */
        requestedSchema: z
            .object({
                type: z.literal('object'),
                properties: recordOf(PrimitiveSchemaDefinitionSchema),
                required: arrayOf(z.string()).optional()
            })
            .catchall(z.unknown())
    });

    /**
     * Parameters for an {@linkcode ElicitRequest | elicitation/create} request for URL-based elicitation.
     */
    const ElicitRequestURLParamsSchema = TaskAugmentedRequestParamsSchema.extend({
        /**
         * The elicitation mode.
         */
        mode: z.literal('url'),
        /**
         * The message to present to the user explaining why the interaction is needed.
         */
        message: z.string(),
        /**
         * The ID of the elicitation, which must be unique within the context of the server.
         * The client MUST treat this ID as an opaque value.
         */
        elicitationId: z.string(),
        /**
         * The URL that the user should navigate to.
         */
        url: z.string().url()
    });

    /**
     * The parameters for a request to elicit additional information from the user via the client.
     */
    const ElicitRequestParamsSchema = z.union([ElicitRequestFormParamsSchema, ElicitRequestURLParamsSchema]);

    /**
     * A request from the server to elicit user input via the client.
     * The client should present the message and form fields to the user (form mode)
     * or navigate to a URL (URL mode).
     */
    const ElicitRequestSchema = RequestSchema.extend({
        method: z.literal('elicitation/create'),
        params: ElicitRequestParamsSchema
    });

    /**
     * Parameters for a {@linkcode ElicitationCompleteNotification | notifications/elicitation/complete} notification.
     *
     * @category notifications/elicitation/complete
     */
    const ElicitationCompleteNotificationParamsSchema = NotificationsParamsSchema.extend({
        /**
         * The ID of the elicitation that completed.
         */
        elicitationId: z.string()
    });

    /**
     * A notification from the server to the client, informing it of a completion of an out-of-band elicitation request.
     *
     * @category notifications/elicitation/complete
     */
    const ElicitationCompleteNotificationSchema = NotificationSchema.extend({
        method: z.literal('notifications/elicitation/complete'),
        params: ElicitationCompleteNotificationParamsSchema
    });

    /**
     * The client's response to an {@linkcode ElicitRequest | elicitation/create} request from the server.
     */
    const ElicitResultSchema = ResultSchema.extend({
        /**
         * The user action in response to the elicitation.
         * - `"accept"`: User submitted the form/confirmed the action
         * - `"decline"`: User explicitly declined the action
         * - `"cancel"`: User dismissed without making an explicit choice
         */
        action: z.enum(['accept', 'decline', 'cancel']),
        /**
         * The submitted form data, only present when action is `"accept"`.
         * Contains values matching the requested schema.
         * Per MCP spec, content is "typically omitted" for decline/cancel actions.
         * We normalize `null` to `undefined` for leniency while maintaining type compatibility.
         */
        content: z.preprocess(
            val => (val === null ? undefined : val),
            recordOf(z.union([z.string(), z.number(), z.boolean(), arrayOf(z.string())])).optional()
        )
    });

    /* Autocomplete */
    /**
     * A reference to a resource or resource template definition.
     */
    const ResourceTemplateReferenceSchema = z.object({
        type: z.literal('ref/resource'),
        /**
         * The URI or URI template of the resource.
         */
        uri: z.string()
    });

    /**
     * Identifies a prompt.
     */
    const PromptReferenceSchema = z.object({
        type: z.literal('ref/prompt'),
        /**
         * The name of the prompt or prompt template
         */
        name: z.string()
    });

    /**
     * Parameters for a {@linkcode CompleteRequest | completion/complete} request.
     */
    const CompleteRequestParamsSchema = BaseRequestParamsSchema.extend({
        ref: z.union([PromptReferenceSchema, ResourceTemplateReferenceSchema]),
        /**
         * The argument's information
         */
        argument: z.object({
            /**
             * The name of the argument
             */
            name: z.string(),
            /**
             * The value of the argument to use for completion matching.
             */
            value: z.string()
        }),
        context: z
            .object({
                /**
                 * Previously-resolved variables in a URI template or prompt.
                 */
                arguments: recordOf(z.string()).optional()
            })
            .optional()
    });
    /**
     * A request from the client to the server, to ask for completion options.
     */
    const CompleteRequestSchema = RequestSchema.extend({
        method: z.literal('completion/complete'),
        params: CompleteRequestParamsSchema
    });

    /**
     * The server's response to a {@linkcode CompleteRequest | completion/complete} request
     */
    const CompleteResultSchema = ResultSchema.extend({
        completion: z.looseObject({
            /**
             * An array of completion values. Must not exceed 100 items.
             */
            values: limitIssues(z.array(z.string()).max(100)),
            /**
             * The total number of completion options available. This can exceed the number of values actually sent in the response.
             */
            total: z.optional(z.number().int()),
            /**
             * Indicates whether there are additional completion options beyond those provided in the current response, even if the exact total is unknown.
             */
            hasMore: z.optional(z.boolean())
        })
    });

    /* Roots */
    /**
     * Represents a root directory or file that the server can operate on.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to passing paths via
     * tool parameters, resource URIs, or configuration.
     */
    const RootSchema = z.object({
        /**
         * The URI identifying the root. This *must* start with `file://` for now.
         */
        uri: z.string().startsWith('file://'),
        /**
         * An optional name for the root.
         */
        name: z.string().optional(),

        /**
         * See [MCP specification](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/47339c03c143bb4ec01a26e721a1b8fe66634ebe/docs/specification/draft/basic/index.mdx#general-fields)
         * for notes on `_meta` usage.
         */
        _meta: z.record(z.string(), z.unknown()).optional()
    });

    /**
     * Sent from the server to request a list of root URIs from the client.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to passing paths via
     * tool parameters, resource URIs, or configuration.
     */
    const ListRootsRequestSchema = RequestSchema.extend({
        method: z.literal('roots/list'),
        params: BaseRequestParamsSchema.optional()
    });

    /**
     * The client's response to a `roots/list` request from the server.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to passing paths via
     * tool parameters, resource URIs, or configuration.
     */
    const ListRootsResultSchema = ResultSchema.extend({
        roots: arrayOf(RootSchema)
    });

    /**
     * A notification from the client to the server, informing it that the list of roots has changed.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
     * in the specification for at least twelve months. Migrate to passing paths via
     * tool parameters, resource URIs, or configuration.
     */
    const RootsListChangedNotificationSchema = NotificationSchema.extend({
        method: z.literal('notifications/roots/list_changed'),
        params: NotificationsParamsSchema.optional()
    });

    /* ───────────────────────────────────────────────────────────────────────────
     * Tasks (2025-11-25 wire vocabulary; restored types-only by #2248 for interop
     * with task-capable 2025 peers — parsed ONLY through this era's registry).
     * ─────────────────────────────────────────────────────────────────────────── */

    /**
     * Task creation parameters, used to ask that the server create a task to represent a request.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const TaskCreationParamsSchema = z.looseObject({
        /**
         * Requested duration in milliseconds to retain task from creation.
         */
        ttl: z.number().optional(),

        /**
         * Time in milliseconds to wait between task status requests.
         */
        pollInterval: z.number().optional()
    });

    /**
     * The status of a task.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const TaskStatusSchema = z.enum(['working', 'input_required', 'completed', 'failed', 'cancelled']);

    /**
     * A pollable state object associated with a request.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const TaskSchema = z.object({
        taskId: z.string(),
        status: TaskStatusSchema,
        /**
         * Time in milliseconds to keep task results available after completion.
         * If `null`, the task has unlimited lifetime until manually cleaned up.
         */
        ttl: z.union([z.number(), z.null()]),
        /**
         * ISO 8601 timestamp when the task was created.
         */
        createdAt: z.string(),
        /**
         * ISO 8601 timestamp when the task was last updated.
         */
        lastUpdatedAt: z.string(),
        pollInterval: z.optional(z.number()),
        /**
         * Optional diagnostic message for failed tasks or other status information.
         */
        statusMessage: z.optional(z.string())
    });

    /**
     * Result returned when a task is created, containing the task data wrapped in a `task` field.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const CreateTaskResultSchema = ResultSchema.extend({
        task: TaskSchema
    });

    /**
     * Parameters for task status notification.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const TaskStatusNotificationParamsSchema = NotificationsParamsSchema.merge(TaskSchema);

    /**
     * A notification sent when a task's status changes.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const TaskStatusNotificationSchema = NotificationSchema.extend({
        method: z.literal('notifications/tasks/status'),
        params: TaskStatusNotificationParamsSchema
    });

    /**
     * A request to get the state of a specific task.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const GetTaskRequestSchema = RequestSchema.extend({
        method: z.literal('tasks/get'),
        params: BaseRequestParamsSchema.extend({
            taskId: z.string()
        })
    });

    /**
     * The response to a {@linkcode GetTaskRequest | tasks/get} request.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const GetTaskResultSchema = ResultSchema.merge(TaskSchema);

    /**
     * A request to get the result of a specific task.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const GetTaskPayloadRequestSchema = RequestSchema.extend({
        method: z.literal('tasks/result'),
        params: BaseRequestParamsSchema.extend({
            taskId: z.string()
        })
    });

    /**
     * The response to a `tasks/result` request.
     * The structure matches the result type of the original request.
     * For example, a {@linkcode CallToolRequest | tools/call} task would return the `CallToolResult` structure.
     *
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const GetTaskPayloadResultSchema = ResultSchema.loose();

    /**
     * A request to list tasks.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const ListTasksRequestSchema = PaginatedRequestSchema.extend({
        method: z.literal('tasks/list')
    });

    /**
     * The response to a {@linkcode ListTasksRequest | tasks/list} request.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const ListTasksResultSchema = PaginatedResultSchema.extend({
        tasks: arrayOf(TaskSchema)
    });

    /**
     * A request to cancel a specific task.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const CancelTaskRequestSchema = RequestSchema.extend({
        method: z.literal('tasks/cancel'),
        params: BaseRequestParamsSchema.extend({
            taskId: z.string()
        })
    });

    /**
     * The response to a {@linkcode CancelTaskRequest | tasks/cancel} request.
     *
     * @deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only.
     */
    const CancelTaskResultSchema = ResultSchema.merge(TaskSchema);

    /* ───────────────────────────────────────────────────────────────────────────
     * The 2025-era wire role unions: the era-faithful aggregates (what a
     * 2025-11-25 peer may legally put on the wire, per role) and the source the
     * era registry is built from. Member order preserves the pre-split unions
     * (task members last for requests/results; notification members are
     * method-discriminated, so ordering is not observable).
     * ─────────────────────────────────────────────────────────────────────────── */

    const ClientRequestSchema = z.union([
        PingRequestSchema,
        InitializeRequestSchema,
        CompleteRequestSchema,
        SetLevelRequestSchema,
        GetPromptRequestSchema,
        ListPromptsRequestSchema,
        ListResourcesRequestSchema,
        ListResourceTemplatesRequestSchema,
        ReadResourceRequestSchema,
        SubscribeRequestSchema,
        UnsubscribeRequestSchema,
        CallToolRequestSchema,
        ListToolsRequestSchema,
        GetTaskRequestSchema,
        GetTaskPayloadRequestSchema,
        ListTasksRequestSchema,
        CancelTaskRequestSchema
    ]);

    const ClientNotificationSchema = z.union([
        CancelledNotificationSchema,
        ProgressNotificationSchema,
        InitializedNotificationSchema,
        RootsListChangedNotificationSchema,
        TaskStatusNotificationSchema
    ]);

    const ClientResultSchema = z.union([
        EmptyResultSchema,
        CreateMessageResultSchema,
        CreateMessageResultWithToolsSchema,
        ElicitResultSchema,
        ListRootsResultSchema,
        GetTaskResultSchema,
        ListTasksResultSchema,
        CreateTaskResultSchema
    ]);

    const ServerRequestSchema = z.union([
        PingRequestSchema,
        CreateMessageRequestSchema,
        ElicitRequestSchema,
        ListRootsRequestSchema,
        GetTaskRequestSchema,
        GetTaskPayloadRequestSchema,
        ListTasksRequestSchema,
        CancelTaskRequestSchema
    ]);

    const ServerNotificationSchema = z.union([
        CancelledNotificationSchema,
        ProgressNotificationSchema,
        LoggingMessageNotificationSchema,
        ResourceUpdatedNotificationSchema,
        ResourceListChangedNotificationSchema,
        ToolListChangedNotificationSchema,
        PromptListChangedNotificationSchema,
        TaskStatusNotificationSchema,
        ElicitationCompleteNotificationSchema
    ]);

    const ServerResultSchema = z.union([
        EmptyResultSchema,
        InitializeResultSchema,
        CompleteResultSchema,
        GetPromptResultSchema,
        ListPromptsResultSchema,
        ListResourcesResultSchema,
        ListResourceTemplatesResultSchema,
        ReadResourceResultSchema,
        CallToolResultSchema,
        ListToolsResultSchema,
        GetTaskResultSchema,
        ListTasksResultSchema,
        CreateTaskResultSchema
    ]);

    /**
     * Wire seam: owns both halves of the v1-parity ruling — the guard (a content-less body
     * carrying another result family's keys fails loudly; the era is frozen so the key list is
     * complete) and the tolerance (`content` defaults to `[]`). The era file stays twin-conformant.
     * Definition verbatim from the pre-lazy registry.ts; it lives with the era schemas so the
     * registry's lazy result map and the eager shim serve the SAME object through the memo.
     */
    const CallToolResultWireSchema = z
        .unknown()
        .superRefine((value, ctx) => {
            // content === undefined covers both an absent key and an explicit
            // undefined from server-side authoring objects.
            if (
                typeof value !== 'object' ||
                value === null ||
                Array.isArray(value) ||
                (value as Record<string, unknown>).content !== undefined
            )
                return;
            for (const key of TOOL_RESULT_FOREIGN_FAMILY_KEYS) {
                if (key in value) {
                    ctx.addIssue({
                        code: 'custom',
                        message: `content is required when the body carries '${key}' — another result family cannot default into an empty tools/call success`
                    });
                    return;
                }
            }
        })
        .transform(normalizeContentlessToolResult)
        .pipe(CallToolResultSchema);

    return {
        JSONValueSchema,
        JSONObjectSchema,
        ProgressTokenSchema,
        CursorSchema,
        TaskMetadataSchema,
        RelatedTaskMetadataSchema,
        RequestMetaSchema,
        BaseRequestParamsSchema,
        TaskAugmentedRequestParamsSchema,
        RequestSchema,
        NotificationsParamsSchema,
        NotificationSchema,
        ResultSchema,
        RequestIdSchema,
        EmptyResultSchema,
        CancelledNotificationParamsSchema,
        CancelledNotificationSchema,
        IconSchema,
        IconsSchema,
        BaseMetadataSchema,
        ImplementationSchema,
        ClientTasksCapabilitySchema,
        ServerTasksCapabilitySchema,
        ClientCapabilitiesSchema,
        InitializeRequestParamsSchema,
        InitializeRequestSchema,
        ServerCapabilitiesSchema,
        InitializeResultSchema,
        InitializedNotificationSchema,
        PingRequestSchema,
        ProgressSchema,
        ProgressNotificationParamsSchema,
        ProgressNotificationSchema,
        PaginatedRequestParamsSchema,
        PaginatedRequestSchema,
        PaginatedResultSchema,
        ResourceContentsSchema,
        TextResourceContentsSchema,
        BlobResourceContentsSchema,
        RoleSchema,
        AnnotationsSchema,
        ResourceSchema,
        ResourceTemplateSchema,
        ListResourcesRequestSchema,
        ListResourcesResultSchema,
        ListResourceTemplatesRequestSchema,
        ListResourceTemplatesResultSchema,
        ResourceRequestParamsSchema,
        ReadResourceRequestParamsSchema,
        ReadResourceRequestSchema,
        ReadResourceResultSchema,
        ResourceListChangedNotificationSchema,
        SubscribeRequestParamsSchema,
        SubscribeRequestSchema,
        UnsubscribeRequestParamsSchema,
        UnsubscribeRequestSchema,
        ResourceUpdatedNotificationParamsSchema,
        ResourceUpdatedNotificationSchema,
        PromptArgumentSchema,
        PromptSchema,
        ListPromptsRequestSchema,
        ListPromptsResultSchema,
        GetPromptRequestParamsSchema,
        GetPromptRequestSchema,
        TextContentSchema,
        ImageContentSchema,
        AudioContentSchema,
        ToolUseContentSchema,
        EmbeddedResourceSchema,
        ResourceLinkSchema,
        ContentBlockSchema,
        PromptMessageSchema,
        GetPromptResultSchema,
        PromptListChangedNotificationSchema,
        ToolAnnotationsSchema,
        ToolExecutionSchema,
        ToolSchema,
        ListToolsRequestSchema,
        ListToolsResultSchema,
        CallToolResultSchema,
        CallToolRequestParamsSchema,
        CallToolRequestSchema,
        ToolListChangedNotificationSchema,
        LoggingLevelSchema,
        SetLevelRequestParamsSchema,
        SetLevelRequestSchema,
        LoggingMessageNotificationParamsSchema,
        LoggingMessageNotificationSchema,
        ModelHintSchema,
        ModelPreferencesSchema,
        ToolChoiceSchema,
        ToolResultContentSchema,
        SamplingContentSchema,
        SamplingMessageContentBlockSchema,
        SamplingMessageSchema,
        CreateMessageRequestParamsSchema,
        CreateMessageRequestSchema,
        CreateMessageResultSchema,
        CreateMessageResultWithToolsSchema,
        BooleanSchemaSchema,
        StringSchemaSchema,
        NumberSchemaSchema,
        UntitledSingleSelectEnumSchemaSchema,
        TitledSingleSelectEnumSchemaSchema,
        LegacyTitledEnumSchemaSchema,
        SingleSelectEnumSchemaSchema,
        UntitledMultiSelectEnumSchemaSchema,
        TitledMultiSelectEnumSchemaSchema,
        MultiSelectEnumSchemaSchema,
        EnumSchemaSchema,
        PrimitiveSchemaDefinitionSchema,
        ElicitRequestFormParamsSchema,
        ElicitRequestURLParamsSchema,
        ElicitRequestParamsSchema,
        ElicitRequestSchema,
        ElicitationCompleteNotificationParamsSchema,
        ElicitationCompleteNotificationSchema,
        ElicitResultSchema,
        ResourceTemplateReferenceSchema,
        PromptReferenceSchema,
        CompleteRequestParamsSchema,
        CompleteRequestSchema,
        CompleteResultSchema,
        RootSchema,
        ListRootsRequestSchema,
        ListRootsResultSchema,
        RootsListChangedNotificationSchema,
        TaskCreationParamsSchema,
        TaskStatusSchema,
        TaskSchema,
        CreateTaskResultSchema,
        TaskStatusNotificationParamsSchema,
        TaskStatusNotificationSchema,
        GetTaskRequestSchema,
        GetTaskResultSchema,
        GetTaskPayloadRequestSchema,
        GetTaskPayloadResultSchema,
        ListTasksRequestSchema,
        ListTasksResultSchema,
        CancelTaskRequestSchema,
        CancelTaskResultSchema,
        ClientRequestSchema,
        ClientNotificationSchema,
        ClientResultSchema,
        ServerRequestSchema,
        ServerNotificationSchema,
        ServerResultSchema,
        CallToolResultWireSchema
    };
}

/** The full set of frozen 2025-11-25 wire schemas, as one built object (the memo target). */
export type Rev2025WireSchemas = ReturnType<typeof build>;

let memo: Rev2025WireSchemas | undefined;

/**
 * Builds the era wire-schema set on first call and returns the same object
 * thereafter. Module evaluation stays construction-free so importing the
 * era codec/registry costs nothing until the first validation actually
 * needs a schema; the registry, the codec, and the eager `schemas.ts`
 * shim all pull through this memo, so reference identity holds across
 * every consumer.
 */
export function buildSchemas2025(): Rev2025WireSchemas {
    return (memo ??= build());
}
