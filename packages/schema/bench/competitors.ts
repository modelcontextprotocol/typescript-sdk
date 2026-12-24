// Competitors measured from source. `pnpm bench:fetch` fetches them and runs nothing.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const sources = join(import.meta.dirname, '.work/sources');
const pi = join(sources, 'earendil-works/pi/packages/schema');
const ata = join(sources, 'ata-core/ata-validator');

const pinned = {
    'earendil-works/pi': 'ce15659d41909fb4e43b6df9f5a069815f881fe3',
    'ata-core/ata-validator': 'c08434c81ee466c11efa576e63345511c6e85e86'
};

export const fetched: Record<string, string | undefined> = {
    '@earendil-works/pi-schema': pi,
    'ata-validator': ata
};

export const alias: [RegExp, string][] = [
    [/^@earendil-works\/pi-schema\/formats$/, join(pi, 'src/formats/index.ts')],
    [/^@earendil-works\/pi-schema$/, join(pi, 'src/index.ts')],
    // What ata's "workerd" and "module" export conditions resolve to, without its native add-on.
    [/^ata-validator\/edge$/, join(ata, 'index.edge.mjs')],
    [/^ata-validator$/, join(ata, 'index.bundle.mjs')],
    [/\/native-load(\.js)?$/, join(ata, 'lib/native-load.browser.js')]
];

if (import.meta.main) {
    for (const [repo, commit] of Object.entries(pinned)) {
        const cwd = join(sources, repo);
        const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'inherit' });
        mkdirSync(cwd, { recursive: true });
        git('init', '-q');
        git('fetch', '-q', '--depth=1', `https://github.com/${repo}`, commit);
        git('checkout', '-q', commit);
    }
}
