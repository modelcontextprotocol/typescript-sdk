import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import tsconfig from '../../tsconfig.json' with { type: 'json' };

/** Bundles a file under test/ from source with the SDK's Workers shims, so that tests need no build. */
export async function bundle(entry: string, define: Record<string, string> = {}): Promise<string> {
    const { outputFiles } = await build({
        absWorkingDir: fileURLToPath(new URL('../..', import.meta.url)),
        entryPoints: [fileURLToPath(new URL('../' + entry, import.meta.url))],
        tsconfigRaw: JSON.stringify({ compilerOptions: tsconfig.compilerOptions }).replaceAll('shimsNode', 'shimsWorkerd'),
        conditions: ['workerd', 'worker', 'browser'],
        bundle: true,
        format: 'esm',
        write: false,
        define
    });
    return outputFiles[0]!.text;
}
