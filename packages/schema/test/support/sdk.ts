import { fileURLToPath } from 'node:url';
import tsconfig from '../../tsconfig.json' with { type: 'json' };

/** Vite aliases that resolve the SDK packages to their sources, so that tests need no SDK build. */
export function sdkAliases(shims: 'Node' | 'Workerd') {
    return Object.entries(tsconfig.compilerOptions.paths)
        .filter(([, [target]]) => target.startsWith('../'))
        .map(([name, [target]]) => ({
            find: new RegExp('^' + name.replace('*', '(.+)') + '$'),
            replacement: fileURLToPath(
                new URL('../../' + target.replace('*', '$$1').replace('shimsNode', 'shims' + shims), import.meta.url)
            )
        }));
}
