import { parseArgs } from 'node:util';
import { formats } from '../../src/formats.ts';
import { compile } from '../../src/index.ts';
import { metaschemas } from '../../src/metaschemas.ts';
import { dialects, loadSuite, TIERS } from './load.ts';
import { prepare } from './run.ts';

const { values } = parseArgs({
    options: { engine: { type: 'string' }, dialect: { type: 'string' } }
});
const rows: Record<string, string>[] = [];

for (const dialect of dialects) {
    if (values.dialect && values.dialect !== dialect) continue;
    const cases = loadSuite(dialect);
    for (const engine of ['codegen', 'interpreter'] as const) {
        if (values.engine && values.engine !== engine) continue;
        const row: Record<string, string> = { dialect, engine };
        for (const tier of TIERS) {
            const selected = cases.filter(c => c.tier === tier);
            const total = selected.reduce((sum, c) => sum + c.tests.length, 0);
            const failures = selected.flatMap(c => prepare({ compile, formats, metaschemas }, c, dialect, engine).run());
            for (const { id, reason } of failures) console.log(`${tier} ${dialect} ${engine}: ${id}: ${reason}`);
            if (tier === 'required' && failures.length > 0) process.exitCode = 1;
            row[tier] = `${total - failures.length}/${total}`;
        }
        rows.push(row);
    }
}
console.table(rows);
