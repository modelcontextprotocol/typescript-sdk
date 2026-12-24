/**
 * Companion example for "Wrap an extension" in `docs/advanced/extensions.md`.
 *
 * That section's `ts` fences are synced from the `//#region`s in this file
 * (`pnpm sync:snippets --check`). The file also runs (`pnpm docs:examples`).
 *
 * @module
 */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { loadSkills } from '@modelcontextprotocol/server/ext/skills/node';
import * as z from 'zod/v4';

// The page loads `./skills`; run from the folder that holds the Skills guide's.
process.chdir(fileURLToPath(new URL('../servers', import.meta.url)));

//#region wrap_adminOnly
import type { ServerContext, ServerExtension } from '@modelcontextprotocol/server';
import { ResourceNotFoundError } from '@modelcontextprotocol/server';
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';

function adminOnly(skills: SkillCatalog, folder: `${string}/`): ServerExtension {
    if (!skills.entries.some(skill => skill.uri.startsWith(folder))) throw new Error(`No skills under ${folder}`);

    // Compare normalized URIs, as the catalog does, so `../` can't get around the check.
    const hidden = (uri: string, requestCtx: ServerContext) =>
        !requestCtx.http?.authInfo?.scopes.includes('admin') && URL.canParse(uri) && `${new URL(uri).href}/`.startsWith(folder);

    return {
        id: skills.id,
        setup(ctx) {
            for (const method of ['skills/get', 'resources/read', 'resources/directory/read']) {
                ctx.use(method, (request, requestCtx, next) => {
                    const uri = String(request.params?.uri);
                    if (hidden(uri, requestCtx)) throw new ResourceNotFoundError(uri);
                    return next(request, requestCtx);
                });
            }
            for (const key of ['skills', 'resources']) {
                ctx.use(`${key}/list`, async (request, requestCtx, next) => {
                    const result = await next(request, requestCtx);
                    const items = result[key] as { uri: string }[];
                    return { ...result, [key]: items.filter(item => !hidden(item.uri, requestCtx)) };
                });
            }
            return skills.setup(ctx);
        }
    };
}
//#endregion wrap_adminOnly

//#region wrap_install
const skills = await loadSkills('./skills', { pageSize: Infinity });
const guarded = adminOnly(skills, 'skill://acme/billing/refunds/');

const handler = createMcpHandler(() => new McpServer({ name: 'team-skills', version: '1.0.0' }, { extensions: [guarded] }));
//#endregion wrap_install

// Claims the page makes, checked on every run.
const REFUNDS = 'skill://acme/billing/refunds/SKILL.md';
const GIT = 'skill://git-workflow/SKILL.md';
for (const scope of ['admin', 'read', undefined]) {
    const authInfo = scope === undefined ? undefined : { token: 'token', clientId: 'docs', scopes: [scope] };
    const client = new Client({ name: 'docs-check', version: '1.0.0' });
    await client.connect(
        new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
            fetch: (url, init) => handler.fetch(new Request(url, init), { authInfo })
        })
    );
    const { skills: listed } = await new SkillsClient(client).list();
    const { resources } = await client.listResources();
    for (const items of [listed, resources]) {
        assert.deepEqual(
            items.map(item => item.uri),
            scope === 'admin' ? [REFUNDS, GIT] : [GIT]
        );
    }
    const reads = {
        'skills/get': REFUNDS,
        'resources/read': 'skill://acme/x/../billing/refunds/SKILL.md',
        'resources/directory/read': 'skill://acme/billing/refunds'
    };
    for (const [method, uri] of Object.entries(reads)) {
        const reply = client.request({ method, params: { uri } }, z.looseObject({}));
        await (scope === 'admin' ? reply : assert.rejects(reply, /Resource not found/));
    }
    await client.readResource({ uri: GIT });
    await client.close();
}
assert.throws(() => adminOnly(skills, 'acme/billing/'), /No skills under/);
await handler.close();
