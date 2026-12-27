import { IconSchema, JSONObjectSchema } from '@modelcontextprotocol/core-internal';
import * as z from 'zod/v4';

export const CARD_TYPE = 'application/mcp-server-card+json';

const VERSION_RANGE = /^[\^~<>=]|^v?(?:\d+\.)*[x*](?:\.|$)|\d - \d|\|\|/i;
const EXTENSION_ID = /^[a-z](?:[a-z\d-]*[a-z\d])?(?:\.[a-z](?:[a-z\d-]*[a-z\d])?)*\/(?:[a-z\d](?:[\w.-]*[a-z\d])?)?$/i;

function hasCredentials(url: string): boolean {
    // Ahead of parsing, which reads the backslash in a DOMAIN\user login as the start of the path.
    if (/^[^/]*\/\/[^/?#]*@/.test(url)) return true;
    if (URL.canParse(url)) {
        const { username, password } = new URL(url);
        return username !== '' || password !== '';
    }
    // A template may not parse until it is filled in, so only an @ ahead of its path counts.
    return url.includes('{') ? /^(?:[^/:]*:\/+)?[^/?#]*@/.test(url) : url.includes('@');
}

const noCredentials = z.refine<string>(url => !hasCredentials(url), 'Expected a URL with no username or password');
const UrlSchema = z.url().check(noCredentials);
export const EndpointSchema = z.object({
    url: z
        .string()
        .refine(url => /^https?:\/\/(?!\/)[^\s{]+$/.test(url) && URL.canParse(url), 'Expected a full URL such as https://example.com/mcp')
        .check(noCredentials)
});
const DataSchema = z.unknown().refine(data => z.json().safeParse(data).success, 'Expected JSON');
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
    url: z
        .string()
        .regex(/^(?:https?:\/\/\S+|\{[a-zA-Z_]\w*\}\S*)$/, 'Expected an HTTP(S) URL or a template')
        .check(noCredentials),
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
    websiteUrl: UrlSchema.optional(),
    repository: z.object({ url: UrlSchema, source: z.string(), subfolder: z.string().optional(), id: z.string().optional() }).optional(),
    icons: z.array(IconSchema.extend({ src: UrlSchema })).optional(),
    remotes: z.array(RemoteSchema).optional(),
    _meta: z.record(z.string(), z.unknown()).optional()
});

export const CatalogEntrySchema = z
    .looseObject({
        identifier: z.string().min(1),
        type: z.string().min(1).default(CARD_TYPE),
        url: UrlSchema.regex(/^[^\s{]+$/, 'Expected a URL, not a template').optional(),
        data: DataSchema.optional()
    })
    .refine(entry => (entry.url === undefined) !== (entry.data === undefined), 'Expected exactly one of url and data');

export const HostLinksSchema = z.looseObject({ documentationUrl: UrlSchema.optional(), logoUrl: UrlSchema.optional() }).optional();
