/*
 * Zod schemas for the MCP Tasks extension wire types, written against
 * modelcontextprotocol/ext-tasks `schema/2026-07-28` at cc9aaac (SEP-2663 Final). Objects are loose
 * and `resultType` literals are required on results.
 * https://github.com/modelcontextprotocol/ext-tasks
 *
 * Copyright (c) Model Context Protocol contributors
 */

import * as z from 'zod/v4';

import { TASK_STATUSES } from './constants';

/**
 * `TaskStatus`
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const TaskStatusSchema = z.enum(TASK_STATUSES);

const MetaSchema = z.record(z.string(), z.unknown());

/**
 * An embedded (de-JSON-RPC'd) input request: an elicitation, sampling, or
 * roots request object (`{method, params}`), validated structurally.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const InputRequestSchema = z.looseObject({
    method: z.string(),
    params: z.record(z.string(), z.unknown()).optional()
});

/**
 * An embedded input response: the bare result object for its request.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const InputResponseSchema = z.record(z.string(), z.unknown());

/**
 * `InputRequests` — keyed by identifiers unique over the task's lifetime.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const InputRequestsSchema = z.record(z.string(), InputRequestSchema);

/**
 * `InputResponses` — keys correspond to outstanding inputRequest keys.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const InputResponsesSchema = z.record(z.string(), InputResponseSchema);

const taskShape = {
    taskId: z.string(),
    status: TaskStatusSchema,
    statusMessage: z.string().optional(),
    createdAt: z.string(),
    lastUpdatedAt: z.string(),
    ttlMs: z.int().nullable(),
    pollIntervalMs: z.int().optional()
};

/**
 * `Task`
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const TaskSchema = z.looseObject(taskShape);

/**
 * `WorkingTask`
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const WorkingTaskSchema = z.looseObject({
    ...taskShape,
    status: z.literal('working')
});

/**
 * `InputRequiredTask`
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const InputRequiredTaskSchema = z.looseObject({
    ...taskShape,
    status: z.literal('input_required'),
    inputRequests: InputRequestsSchema
});

/**
 * `CompletedTask` — the original request's result structure inlined.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const CompletedTaskSchema = z.looseObject({
    ...taskShape,
    status: z.literal('completed'),
    result: z.record(z.string(), z.unknown())
});

/**
 * `FailedTask` — the JSON-RPC error object inlined.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const FailedTaskSchema = z.looseObject({
    ...taskShape,
    status: z.literal('failed'),
    error: z.looseObject({ code: z.number(), message: z.string(), data: z.unknown().optional() })
});

/**
 * `CancelledTask`
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const CancelledTaskSchema = z.looseObject({
    ...taskShape,
    status: z.literal('cancelled')
});

/**
 * `DetailedTask` — discriminated on `status`.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const DetailedTaskSchema = z.discriminatedUnion('status', [
    WorkingTaskSchema,
    InputRequiredTaskSchema,
    CompletedTaskSchema,
    FailedTaskSchema,
    CancelledTaskSchema
]);

/**
 * `CreateTaskResult` — flat `Result & Task` with `resultType: "task"` (MUST).
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const CreateTaskResultSchema = z.looseObject({
    ...taskShape,
    resultType: z.literal('task'),
    _meta: MetaSchema.optional()
});

const completeResultShape = {
    resultType: z.literal('complete'),
    _meta: MetaSchema.optional()
};

/**
 * `GetTaskResult` — a `DetailedTask` variant with `resultType: "complete"` (MUST).
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const GetTaskResultSchema = z.discriminatedUnion('status', [
    WorkingTaskSchema.extend(completeResultShape),
    InputRequiredTaskSchema.extend(completeResultShape),
    CompletedTaskSchema.extend(completeResultShape),
    FailedTaskSchema.extend(completeResultShape),
    CancelledTaskSchema.extend(completeResultShape)
]);

/**
 * `UpdateTaskResult` — empty ack with `resultType: "complete"` (MUST).
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const UpdateTaskResultSchema = z.looseObject(completeResultShape);

/**
 * `CancelTaskResult` — empty ack with `resultType: "complete"` (MUST).
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const CancelTaskResultSchema = z.looseObject(completeResultShape);

const RequestIdSchema = z.union([z.string(), z.int()]);

/**
 * `tasks/get` params (`_meta` carries the modern per-request envelope).
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const GetTaskParamsSchema = z.looseObject({
    taskId: z.string(),
    _meta: MetaSchema.optional()
});

/**
 * `GetTaskRequest`
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const GetTaskRequestSchema = z.looseObject({
    jsonrpc: z.literal('2.0'),
    id: RequestIdSchema,
    method: z.literal('tasks/get'),
    params: GetTaskParamsSchema
});

/**
 * `tasks/update` params (`_meta` carries the modern per-request envelope).
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const UpdateTaskParamsSchema = z.looseObject({
    taskId: z.string(),
    inputResponses: InputResponsesSchema,
    _meta: MetaSchema.optional()
});

/**
 * `UpdateTaskRequest`
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const UpdateTaskRequestSchema = z.looseObject({
    jsonrpc: z.literal('2.0'),
    id: RequestIdSchema,
    method: z.literal('tasks/update'),
    params: UpdateTaskParamsSchema
});

/**
 * `tasks/cancel` params (`_meta` carries the modern per-request envelope).
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const CancelTaskParamsSchema = z.looseObject({
    taskId: z.string(),
    _meta: MetaSchema.optional()
});

/**
 * `CancelTaskRequest`
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const CancelTaskRequestSchema = z.looseObject({
    jsonrpc: z.literal('2.0'),
    id: RequestIdSchema,
    method: z.literal('tasks/cancel'),
    params: CancelTaskParamsSchema
});

/**
 * `TasksExtensionCapability` — an empty object declares support.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export const TasksExtensionCapabilitySchema = z.strictObject({});
