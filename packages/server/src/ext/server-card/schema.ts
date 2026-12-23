import { IconSchema, JSONObjectSchema } from '@modelcontextprotocol/core-internal';
import * as z from 'zod/v4';

const VERSION_RANGE = /^[\^~<>=]|^v?(?:\d+\.)*[x*](?:\.|$)|\d - \d|\|\|/i;
const EXTENSION_ID = /^[a-z](?:[a-z\d-]*[a-z\d])?(?:\.[a-z](?:[a-z\d-]*[a-z\d])?)*\/(?:[a-z\d](?:[\w.-]*[a-z\d])?)?$/i;

const TextSchema = z.string().regex(/^.{1,100}$/su, 'Expected 1 to 100 characters');

const InputSchema = z.object({
    description: z.string().optional(),
    isRequired: z.boolean().optional(),
    isSecret: z.boolean().optional(),
    format: z.enum(['string', 'number', 'boolean', 'filepath']).optional(),
    default: z.string().optional(),
    placeholder: z.string().optional(),
    value: z.string().optional(),
    choices: z.array(z.string()).optional()
});

const RemoteSchema = z.object({
    type: z.enum(['streamable-http', 'sse']),
    url: z.string().regex(/^(?:https?:\/\/\S+|\{[a-zA-Z_]\w*\}\S*)$/),
    headers: z.array(InputSchema.extend({ name: z.string(), variables: z.record(z.string(), InputSchema).optional() })).optional(),
    variables: z.record(z.string(), InputSchema).optional(),
    supportedProtocolVersions: z.array(z.string()).optional(),
    extensionsInfo: z.record(z.string().regex(EXTENSION_ID), JSONObjectSchema).optional()
});

// Mirrors schema.ts of modelcontextprotocol/ext-server-card at 28db12c, without $schema.
export const CardFieldsSchema = z.object({
    name: z.string().regex(/^(?=.{3,200}$)[a-zA-Z\d.-]+\/[\w.-]+$/, 'Expected a reverse-DNS name such as com.example/weather'),
    version: z
        .string()
        .max(255)
        .refine(version => !VERSION_RANGE.test(version), 'Expected a version, not a range'),
    description: TextSchema,
    title: TextSchema.optional(),
    websiteUrl: z.url().optional(),
    repository: z.object({ url: z.url(), source: z.string(), subfolder: z.string().optional(), id: z.string().optional() }).optional(),
    icons: z.array(IconSchema.extend({ src: z.url() })).optional(),
    remotes: z.array(RemoteSchema).optional(),
    _meta: z.record(z.string(), z.unknown()).optional()
});
