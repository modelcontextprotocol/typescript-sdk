// Usage: node bench/corpus/refresh.ts [--offline] [suite...]
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { dataDir, type StoredSuite, withDefs } from './index.ts';
import { payloads } from './payloads.ts';
import { sources } from './sources.ts';

const { values, positionals } = parseArgs({
    options: { offline: { type: 'boolean' } },
    allowPositionals: true
});

async function download(id: string): Promise<StoredSuite> {
    const dir = mkdtempSync(join(tmpdir(), 'schema-corpus-'));
    try {
        return await sources[id](id, dir);
    } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
}

for (const id of positionals.length > 0 ? positionals : Object.keys(sources)) {
    if (!Object.hasOwn(sources, id)) throw new Error(`Unknown suite "${id}". Try: ${Object.keys(sources).join(', ')}`);
    const file = new URL(`${id}.json`, dataDir);
    const { cases, ...head }: StoredSuite = values.offline ? JSON.parse(readFileSync(file, 'utf8')) : await download(id);

    // One case per line, so that a diff shows which tools changed.
    const lines = cases.map(c => {
        const examples = c.kind === 'protocol' ? c.valid : undefined;
        return JSON.stringify({
            ...c,
            ...payloads({ ...c, schema: withDefs(c.schema, head.$defs) }, examples)
        });
    });
    writeFileSync(file, `${JSON.stringify(head).slice(0, -1)},"cases":[\n${lines.join(',\n')}\n]}\n`);
    console.log(`${id} ${head.source.version}: ${cases.length} schemas`);
}
