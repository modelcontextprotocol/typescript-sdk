import type * as z from 'zod/v4';

import type {
    CancelledTaskSchema,
    CancelTaskParamsSchema,
    CancelTaskRequestSchema,
    CancelTaskResultSchema,
    CompletedTaskSchema,
    CreateTaskResultSchema,
    DetailedTaskSchema,
    FailedTaskSchema,
    GetTaskParamsSchema,
    GetTaskRequestSchema,
    GetTaskResultSchema,
    InputRequestSchema,
    InputRequestsSchema,
    InputRequiredTaskSchema,
    InputResponseSchema,
    InputResponsesSchema,
    TaskSchema,
    TasksExtensionCapabilitySchema,
    TaskStatusSchema,
    UpdateTaskParamsSchema,
    UpdateTaskRequestSchema,
    UpdateTaskResultSchema,
    WorkingTaskSchema
} from './schemas';

/**
 * The status of a task.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

/**
 * A request embedded in a task for the client to fulfil: an elicitation,
 * sampling, or roots request (`{ method, params }`).
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type TaskInputRequest = z.infer<typeof InputRequestSchema>;
/**
 * Input requests keyed by identifiers unique over the task's lifetime.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type TaskInputRequests = z.infer<typeof InputRequestsSchema>;
/**
 * The bare result object answering one input request.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type TaskInputResponse = z.infer<typeof InputResponseSchema>;
/**
 * Input responses keyed like the input requests they answer.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type TaskInputResponses = z.infer<typeof InputResponsesSchema>;

/**
 * Data associated with a task.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type Task = z.infer<typeof TaskSchema>;
/**
 * A task that is running.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type WorkingTask = z.infer<typeof WorkingTaskSchema>;
/**
 * A task waiting for the client to answer `inputRequests` through `tasks/update`.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type InputRequiredTask = z.infer<typeof InputRequiredTaskSchema>;
/**
 * A finished task, with the original request's result inlined (`isError` tool results included).
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type CompletedTask = z.infer<typeof CompletedTaskSchema>;
/**
 * A task that ended in a JSON-RPC error, inlined as `error`.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type FailedTask = z.infer<typeof FailedTaskSchema>;
/**
 * A cancelled task.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type CancelledTask = z.infer<typeof CancelledTaskSchema>;
/**
 * A task snapshot, discriminated on `status`.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type DetailedTask = z.infer<typeof DetailedTaskSchema>;

/**
 * The task handle a request answers with: flat `Result & Task`, `resultType: "task"`.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type CreateTaskResult = z.infer<typeof CreateTaskResultSchema>;

/**
 * `tasks/get` params.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type GetTaskParams = z.infer<typeof GetTaskParamsSchema>;
/**
 * `tasks/get` request.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type GetTaskRequest = z.infer<typeof GetTaskRequestSchema>;
/**
 * `tasks/get` result: a `DetailedTask` with `resultType: "complete"`.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type GetTaskResult = z.infer<typeof GetTaskResultSchema>;
/**
 * `tasks/update` params.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type UpdateTaskParams = z.infer<typeof UpdateTaskParamsSchema>;
/**
 * `tasks/update` request.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type UpdateTaskRequest = z.infer<typeof UpdateTaskRequestSchema>;
/**
 * `tasks/update` result: an empty ack.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type UpdateTaskResult = z.infer<typeof UpdateTaskResultSchema>;
/**
 * `tasks/cancel` params.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type CancelTaskParams = z.infer<typeof CancelTaskParamsSchema>;
/**
 * `tasks/cancel` request.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type CancelTaskRequest = z.infer<typeof CancelTaskRequestSchema>;
/**
 * `tasks/cancel` result: an empty ack.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type CancelTaskResult = z.infer<typeof CancelTaskResultSchema>;

/**
 * The capability a peer declares under `capabilities.extensions["io.modelcontextprotocol/tasks"]`.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type TasksExtensionCapability = z.infer<typeof TasksExtensionCapabilitySchema>;
