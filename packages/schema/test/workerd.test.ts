// Runs the package in workerd, the Cloudflare Workers runtime.
import { Miniflare } from 'miniflare';
import { beforeAll, describe, expect, it } from 'vitest';
import { bundle } from './support/bundle';
import { knownFailures } from './suite/known-failures';
import { loadSuite } from './suite/load';

const suite = loadSuite('2020-12');

function useWorker(entry: string, compatibilityDate: string, compatibilityFlags: string[] = []) {
    let worker: Miniflare;
    beforeAll(async () => {
        const script = await bundle(entry, { SUITE: JSON.stringify(JSON.stringify(suite)) });
        worker = new Miniflare({
            cf: false,
            modules: true,
            script,
            compatibilityDate,
            compatibilityFlags
        });
        await worker.ready;
        return () => worker.dispose();
    }, 60_000);

    return async (path: string, body: unknown = null): Promise<any> => {
        const response = await worker.dispatchFetch(`http://localhost${path}`, {
            method: 'POST',
            body: JSON.stringify(body)
        });
        if (!response.ok) throw new Error(await response.text());
        return response.json();
    };
}

const failures = knownFailures(suite).map(id => ({ id, reason: expect.any(String) }));

describe.each([
    { date: '2026-03-01', flags: [], startup: 'codegen' },
    { date: '2025-06-01', flags: [], startup: 'codegen' },
    { date: '2025-05-31', flags: [], startup: 'interpreter' },
    { date: '2025-05-31', flags: ['allow_eval_during_startup'], startup: 'codegen' }
])('official suite in a Worker dated $date with flags $flags', { timeout: 30_000 }, ({ date, flags, startup }) => {
    const request = useWorker('workerd/worker.ts', date, flags);

    it(`uses ${startup} for schemas compiled in global scope`, async () => {
        expect(await request('/startup')).toEqual({ engines: [startup], failures });
    });

    it('uses the interpreter for schemas compiled during a request', async () => {
        expect(await request('/request')).toEqual({ engines: ['interpreter'], failures });
    });

    it('throws when codegen is demanded during a request', async () => {
        expect((await request('/forced')).engines).toEqual(['none']);
    });

    it('keeps the startup validators for later requests', async () => {
        expect(await request('/startup')).toEqual({ engines: [startup], failures });
    });
});

describe('an MCP SDK client and server in a Worker', { timeout: 30_000 }, () => {
    const request = useWorker('workerd/mcp-worker.ts', '2026-03-01');

    it('reuses the precompiled input schema and interprets the listed output schema', async () => {
        for (const owner of ['first', 'second']) {
            expect(await request('/', { owner })).toMatchObject({
                engines: { server: 'codegen', client: 'interpreter' },
                result: { structuredContent: { url: `https://example.com/${owner}` } }
            });
        }
    });

    it('tells the model about every bad argument', async () => {
        const { result } = await request('/', { perPage: 101 });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('owner');
        expect(result.content[0].text).toMatch(/perPage.*100/);
    });

    it("rejects output that breaks the tool's output schema", async () => {
        const { result } = await request('/', { owner: 'not a url' });
        expect(result.thrown).toMatch(/output schema.*url.*uri/);
    });
});
