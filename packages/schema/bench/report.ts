// Turns results into Markdown. `node bench/report.ts` rewrites it from the saved results.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Results } from './types.ts';
import { median } from './workloads.ts';

const root = join(import.meta.dirname, '..');

/** Samples, or the reason there are none. */
type Cell = number[] | string | undefined;
type Column = [title: string, metric: string];

const round = (n: number) => String(Number(n.toPrecision(3)));

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function unit(metric: string, n: number): string {
    if (/memory|gzip/i.test(metric)) return `${round(n / 1000)} kB`;
    if (n < 999.5) return `${round(n)} ns`;
    return n < 999_500 ? `${round(n / 1e3)} µs` : `${round(n / 1e6)} ms`;
}

function markdown([head, ...rows]: string[][]): string {
    const rule = head.map((_, i) => (i ? '--:' : ':--'));
    return [head, rule, ...rows].map(row => `| ${row.join(' | ')} |`).join('\n');
}

/** Formats cells that compete with each other, with the lowest in bold. */
function compare(metric: string, cells: Cell[], spread: boolean): string[] {
    const medians = cells.filter(c => Array.isArray(c)).map(median);
    return cells.map(cell => {
        if (!Array.isArray(cell)) return cell ?? '';
        const value = median(cell);
        const text = unit(metric, value);
        const best = medians.length > 1 && value === Math.min(...medians);
        const percent = Math.round((50 * (Math.max(...cell) - Math.min(...cell))) / value);
        return (best ? `**${text}**` : text) + (spread && cell.length > 1 ? ` ±${percent}%` : '');
    });
}

function tables(results: Results) {
    const servers = results.suites.filter(s => s.tools);

    function cell(scenario: string, id: string, metric: string): Cell {
        if (metric === 'gzip') return [results.libraries.find(l => l.id === id)!.gzip];
        if (scenario !== 'mean') return results.samples[`${scenario}/${id}/${metric}`] ?? results.failures[`${scenario}/${id}`];
        const each = servers.map(s => results.samples[`node:${s.id}/${id}/${metric}`]);
        return each[0]?.map((_, i) => Math.exp(each.reduce((sum, s) => sum + Math.log(s[i]), 0) / each.length));
    }

    /** One row for each library in each scenario. A metric can name its own, as in "setup/cold". */
    function table(scenarios: Record<string, string>, columns: Column[], spread = true): string {
        const read = (scenario: string, id: string, path: string) => {
            const [metric, own] = path.split('/').toReversed();
            return cell(own ?? scenario, id, metric);
        };
        const rows = Object.entries(scenarios).flatMap(([scenario, suffix]) =>
            results.libraries
                .filter(l => l.id !== 'none' && read(scenario, l.id, columns[0][1]))
                .map(l => ({ scenario, id: l.id, label: l.label + suffix }))
        );
        if (!rows.length) return 'Not run.';
        const cells = columns.map(([, path]) =>
            compare(
                path,
                rows.map(r => read(r.scenario, r.id, path)),
                spread
            )
        );
        const body = rows.map((r, i) => [r.label, ...cells.map(column => column[i])]);
        const last = Object.keys(scenarios).at(-1);
        const floor = columns.map(([, path]) => compare(path, [results.samples[`${last}/none/${path}`]], spread)[0]);
        if (floor.some(Boolean)) body.push(['_no validation_', ...floor]);
        return markdown([['', ...columns.map(([title]) => title)], ...body]);
    }

    function bySuite(metric: string): string {
        const measured = results.libraries.filter(l => cell(`node:${results.focus}`, l.id, metric));
        const rows = results.suites.map(s => [
            `${s.name} (${s.schemas})`,
            ...compare(
                metric,
                measured.map(l => cell(`node:${s.id}`, l.id, metric)),
                true
            )
        ]);
        return markdown([['Source (schemas)', ...measured.map(l => l.label)], ...rows]);
    }

    return {
        table,
        bySuite,
        focus: results.suites.find(s => s.id === results.focus)!,
        corpus: `${servers.reduce((sum, s) => sum + s.schemas, 0)} tool schemas from ${plural(servers.length, 'MCP server')}`,
        missing: results.missing.length
            ? `Not measured, because they were not installed: ${results.missing.map(m => `\`${m}\``).join(', ')}.`
            : ''
    };
}

const verdicts: Column[] = [
    ['Valid', 'valid'],
    ['Valid, in bursts', 'burst'],
    ['Invalid', 'invalid'],
    ['Invalid, with errors', 'errors']
];
const worker: Column[] = [...verdicts, ['Startup', 'startup'], ['First request', 'first']];
const sdk: Column[] = [verdicts[0], verdicts[3], ['Request, same schema objects', 'reuse'], ['Request, new schema objects', 'rebuild']];

function summary(results: Results): string {
    const { table, corpus, focus, missing } = tables(results);
    return `${corpus}, on Node ${results.versions.node}. Lower is better. Cold start is importing the library, then compiling and calling the ${focus.schemas} schemas of ${focus.name}.

${table({ mean: '' }, [...verdicts, ['Cold start', 'setup/cold'], ['Memory per schema', 'setup/memory'], ['Gzipped', 'gzip']], false)}

[BENCHMARKS.md](BENCHMARKS.md) has the method, each server, and the results in workerd. ${missing}`;
}

export function report(results: Results): string {
    const { table, bySuite, corpus, focus, missing } = tables(results);
    const versions = Object.entries(results.versions).map(entry => entry.join(' '));
    const wrong = results.libraries
        .filter(l => l.wrong.length)
        .map(
            l =>
                `- ${l.label}: ${l.wrong.length} (${l.wrong
                    .slice(0, 3)
                    .map(n => `\`${n}\``)
                    .join(', ')}${l.wrong.length > 3 ? ', ...' : ''})`
        );

    return `# Benchmarks

Generated by \`pnpm bench\` on ${results.date} (${results.machine}) with ${versions.join(', ')}. ${missing}

The corpus is [${corpus}](bench/corpus/README.md), plus the MCP protocol's own schema. The schemas are real, and the tool payloads are generated from them.

Lower is better, and the lowest median is bold. ± is half the range over ${plural(results.rounds, 'round')}, so a gap smaller than that is a tie.

"Valid" shuffles all of a server's payloads, so each call is to a different schema and large generated code misses the CPU's caches. "In bursts" runs one schema's payloads 25 times before moving on, which is the best case for generated code. The invalid columns are shuffled.

## Validating in Node

Time per payload, as the geometric mean over the servers.

${table({ mean: '' }, verdicts)}

${focus.name} alone. The last column parses each payload afresh, to show how much of a real call is validation.

${table({ [`node:${focus.id}`]: '' }, [...verdicts, ['JSON.parse, then valid', 'parse']])}

## Validating in Cloudflare Workers

${focus.name}, in a local workerd. Startup is launching workerd and running global scope, and the first request calls each schema once.

Compiled once in global scope, where eval is allowed:

${table({ 'workerd-startup': '' }, worker)}

Compiled during a request, where it is not:

${table({ 'workerd-request': '' }, worker)}

## Setup cost

In Node. Cold start is importing the bundled library, then compiling and calling the ${focus.schemas} schemas of ${focus.name}. The next three columns are per schema, over every distinct tool schema, in a fresh process. Memory is the heap retained, including anything the library builds lazily, once every payload has been validated, and again after 1.5 seconds of load, when it includes JIT output. Sizes include formats.

${table({ setup: '' }, [
    ['Cold start', 'cold'],
    ['Compile and first call', 'compile'],
    ['Memory', 'memory'],
    ['Memory under load', 'hotMemory'],
    ['Gzipped', 'gzip']
])}

## Through the MCP SDK's interface

${focus.name}, through \`getValidator\`, against the SDK's two providers as it ships them. Its cfworker provider stops at the first error, and its Ajv provider collects them all.

A request is what a stateless server does: create a provider, get a validator for each of the ${focus.schemas} schemas, and validate one payload. The schemas are either module constants (same objects) or literals inside the handler (new objects).

In Node:

${table({ 'sdk-node': '' }, sdk)}

In workerd:

${table({ 'sdk-startup': ' with `precompile`', 'sdk-request': '' }, sdk)}

## Each server in Node

${verdicts.map(([title, metric]) => `### ${title}\n\n${bySuite(metric)}`).join('\n\n')}

## Method

- Each library is bundled and minified the same way, and every measurement gets a fresh process or isolate. The [adapters](bench/adapters) show the exact options.
- pi-schema and ata are built from [pinned commits](bench/competitors.ts). ata runs as pure JavaScript, without its optional native add-on or its build-time compiler, and "ata (no eval)" is its entry point for Workers.
- Formats are checked by every library, each with its own implementation.
- "Valid" and "Invalid" ask for a yes or no in the library's cheapest mode. For Ajv that is without \`allErrors\` or messages, though it still allocates one error object. "With errors" asks for all errors with messages, up to the library's default limit.
- Per-payload timing starts once the JIT has levelled off, which a short-lived isolate may never reach.
- Payloads are parsed once and reused, except in the \`JSON.parse\` column.
- This package was tuned on this corpus, and the other libraries were not.
- Every verdict is checked before and during timing. A schema that any library gets wrong or throws on is timed for none. ${wrong.length ? `Those were:\n${wrong.map(line => `  ${line}`).join('\n')}` : 'There were none.'}

[bench/README.md](bench/README.md) explains how to run this and the profilers.
`;
}

export function publish(results: Results): void {
    writeFileSync(join(root, 'BENCHMARKS.md'), report(results));
    const readme = join(root, 'README.md');
    if (existsSync(readme)) {
        const block = /(?<=<!-- bench:start -->)[^]*(?=<!-- bench:end -->)/;
        writeFileSync(
            readme,
            readFileSync(readme, 'utf8').replace(block, () => `\n\n${summary(results)}\n\n`)
        );
        execFileSync(join(root, 'node_modules/.bin/oxfmt'), [readme]);
    }
}

if (import.meta.main) publish(JSON.parse(readFileSync(join(root, 'bench/results.json'), 'utf8')) as Results);
