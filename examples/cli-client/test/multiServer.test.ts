import { siblingPath } from '@mcp-examples/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { McpHost } from '../host/host';
import { createSession, handleUserInput } from '../host/loop';
import { partsToText } from '../providers/provider';
import { ScriptedProvider } from '../providers/scripted';
import { ScriptedUI } from '../script/scriptedUi';

const todosServer = { command: 'npx', args: ['-y', 'tsx', siblingPath(import.meta.url, '../../todos-server/server.ts')] };
const TITLE = 'Ship the multi-server example';

describe('one chat, two servers', () => {
    const provider = new ScriptedProvider([
        {
            expect: request => {
                const names = request.tools?.map(tool => tool.name) ?? [];
                expect(names).toContain('mcp__work_board__add_task');
                expect(names).toContain('mcp__work_board_2__add_task');
            },
            toolCalls: [{ id: 'call-1', name: 'mcp__work_board_2__add_task', arguments: { title: TITLE } }]
        },
        {
            expect: request => {
                const last = request.messages.at(-1);
                expect(last).toMatchObject({ role: 'tool', toolName: 'mcp__work_board_2__add_task', isError: false });
            },
            text: 'Added it to the second board.'
        }
    ]);
    const ui = new ScriptedUI();
    const host = new McpHost({ ui, provider, roots: [process.cwd()] });

    beforeAll(async () => {
        // Both names sanitize to work_board, so the host must give the second one the key work_board_2;
        // the two servers are the same binary, so only that key tells their identical tools apart.
        await host.connect({ mcpServers: { 'work board': todosServer, work_board: todosServer } });
    }, 60_000);

    afterAll(async () => {
        await host.close();
    });

    it('aggregates both tool lists and routes a model call to the server that owns it', async () => {
        expect(host.servers.size).toBe(2);

        await handleUserInput(createSession(host, provider, ui), `Add "${TITLE}" to the second work board.`);
        expect(provider.remaining).toBe(0);

        const listOn = async (key: string) => {
            const result = await host.executeToolCall({ id: key, name: `mcp__${key}__list_tasks`, arguments: { status: 'all' } });
            expect(result.isError).toBe(false);
            return partsToText(result.parts);
        };
        expect(await listOn('work_board_2')).toContain(TITLE);
        expect(await listOn('work_board')).not.toContain(TITLE);
    }, 60_000);
});
