// Turns results into Markdown. `tsx bench/report.ts` rewrites it from the saved results.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Results } from './types';
import { median } from './workloads';

const root = join(import.meta.dirname, '..');

/** Samples, or the reason there are none. */
type Cell = number[] | string | undefined;
type Column = [title: string, metric: string];

const round = (n: number) => String(Number(n.toPrecision(3)));

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function unit(metric: string, n: number): string {
    if (/memory|gzip/i.test(metric)) return n < 999_500 ? `${round(n / 1e3)} kB` : `${round(n / 1e6)} MB`;
    if (n >= 999_500_000) return `${round(n / 1e9)} s`;
    if (n < 999.5) return `${round(n)} ns`;
    return n < 999_500 ? `${round(n / 1e3)} µs` : `${round(n / 1e6)} ms`;
}

function markdown([head = [], ...rows]: string[][]): string {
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
        // Without a server's id, these mean the geometric mean over the servers.
        if (!['node', 'bun', 'sdk'].includes(scenario))
            return results.samples[`${scenario}/${id}/${metric}`] ?? results.failures[`${scenario}/${id}`];
        const each = servers.map(s => results.samples[`${scenario}:${s.id}/${id}/${metric}`]!);
        return each[0]?.map((_, i) => Math.exp(each.reduce((sum, s) => sum + Math.log(s[i]!), 0) / each.length));
    }

    /** One row for each library in each scenario. A metric can name its own, as in "node-setup/cold". */
    function table(scenarios: Record<string, string>, columns: Column[], spread = true): string {
        const read = (scenario: string, id: string, path: string) => {
            const [metric = '', own] = path.split('/').toReversed();
            return cell(own ?? scenario, id, metric);
        };
        const rows = Object.entries(scenarios).flatMap(([scenario, suffix]) =>
            results.libraries
                .filter(l => l.id !== 'none' && read(scenario, l.id, columns[0]![1]))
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
        const body = rows.map((r, i) => [r.label, ...cells.map(column => column[i]!)]);
        const last = Object.keys(scenarios).at(-1);
        const floor = columns.map(
            ([, path]) => compare(path, [results.samples[`${last}/none/${path}`] ?? results.samples[`workerd/none/${path}`]], spread)[0]!
        );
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
        corpus: `${servers.reduce((sum, s) => sum + s.schemas, 0)} tool schemas (${results.distinct} distinct) from ${plural(servers.length, 'MCP server')}`,
        missing: results.missing.length
            ? `Not measured, because they were not installed: ${results.missing.map(m => `\`${m}\``).join(', ')}.`
            : ''
    };
}

const valid: Column = ['Valid', 'valid'];
const mixed: Column = ['20% invalid', 'mixed'];
const errors: Column = ['Invalid, all errors', 'errors'];
const verdicts: Column[] = [valid, ['Valid, in bursts', 'burst'], mixed, ['Invalid, yes or no', 'invalid'], errors];
const coldWorker: Column[] = [
    ['Cold start, one call', 'coldOne'],
    ['Cold start, all called', 'coldAll']
];
const sdk: Column[] = [valid, mixed, errors];
const gateway: Column[] = [['Compile and call all', 'compile'], mixed, ['Memory', 'memory'], ['Memory under load', 'hotMemory']];
const rebuild: Column = ['Request that rebuilds its schemas', 'rebuild'];

function summary(results: Results): string {
    const { table, corpus, focus, missing } = tables(results);
    return `${corpus}, with generated payloads, on Node ${results.versions.node}. Lower is better.

${table({ node: '' }, [valid, mixed, errors, ['Cold start', 'node-setup/cold'], ['Memory', 'node-setup/memory'], ['Memory under load', 'node-setup/hotMemory'], ['Gzipped', 'gzip']], false)}

The first three columns are per payload, as the geometric mean over the servers. Cold start is importing the library, then compiling and calling the ${focus.schemas} schemas of ${focus.name}. Memory is per schema, after valid data only and then after sustained mixed traffic.

This package was tuned on this corpus. [BENCHMARKS.md](BENCHMARKS.md) has the method, each server, and the results in Bun and workerd. ${missing}`;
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

Calls come in a long random order, so each is to a different schema and large generated code misses the CPU's caches. The exception is "in bursts", which runs one schema's payloads 25 times before moving on and is the best case for generated code.

## Validating in Node

Time per payload, as the geometric mean over the servers.

${table({ node: '' }, verdicts)}

${focus.name} alone. The last column parses each payload afresh, to show how much of a real call is validation.

${table({ [`node:${focus.id}`]: '' }, [...verdicts, ['JSON.parse, then valid', 'parse']])}

## Validating in Bun

Time per payload, as the geometric mean over the servers. Cold start is as under [Setup cost](#setup-cost).

${table({ bun: '' }, [...verdicts, ['Cold start', 'bun-setup/cold']])}

${focus.name} alone:

${table({ [`bun:${focus.id}`]: '' }, verdicts)}

## Validating in Cloudflare Workers

In a local workerd. Cold start runs from launching workerd, through compiling all ${focus.schemas} schemas, to the end of a request that calls one of them, and then of a second that calls them all.

### Compiled in global scope, where eval is allowed

${focus.name}:

${table({ 'workerd-startup': '' }, [...verdicts, ...coldWorker])}

Playwright, a small server:

${table({ 'small-startup': '' }, verdicts)}

### Compiled during a request, where it is not

${focus.name}:

${table({ 'workerd-request': '' }, [...verdicts, ...coldWorker])}

Playwright:

${table({ 'small-request': '' }, verdicts)}

### Memory in the isolate

How much the library and the ${focus.schemas} validators of ${focus.name}, made in global scope, add to the heap after garbage collection. Measured once.

${table({ 'workerd-heap': '' }, [
    ['After startup', 'memory'],
    ['Under load', 'hotMemory']
])}

## Setup cost

In Node. Cold start is importing the bundled library, then compiling and calling the ${focus.schemas} schemas of ${focus.name}. The next four columns are per schema, over every distinct tool schema, in a fresh process. Memory is the heap retained once the valid payloads have been checked, then the invalid ones, and then after 1.5 seconds of both, when it includes JIT output. It counts whatever a library builds lazily, so fixed costs such as caches are spread over the schemas. Sizes include formats.

${table({ 'node-setup': '' }, [
    ['Cold start', 'cold'],
    ['Compile and first call', 'compile'],
    ['Memory', 'memory'],
    ['Memory after errors', 'errorMemory'],
    ['Memory under load', 'hotMemory'],
    ['Gzipped', 'gzip']
])}

## Through the MCP SDK's interface

Through \`getValidator\` on one shared provider, against the SDK's two providers as it ships them. Its cfworker provider stops at the first error, and its Ajv provider collects them all. On a server, tools declared with Zod never reach the provider.

The request column is the cost of writing JSON Schemas inline in a handler that runs on every request: get a validator for a new copy of each of the ${focus.schemas} schemas, then validate one payload. A server that makes its validators once does not pay it.

In Node, as the geometric mean over the servers:

${table({ sdk: '' }, sdk)}

${focus.name} alone:

${table({ [`sdk:${focus.id}`]: '' }, [...sdk, rebuild])}

In workerd, with validators made in global scope. ${focus.name}:

${table({ 'sdk-startup': '' }, [...sdk, ...coldWorker])}

Playwright:

${table({ 'small-sdk': '' }, sdk)}

${focus.name} in workerd, with validators made in each request:

${table({ 'sdk-request': '' }, [rebuild])}

## Other use cases

Each is measured once, so read small gaps as ties.

### A gateway with 10,000 schemas

In Node. The tool schemas are repeated as if for many tenants, and each is its own object. Memory is the total, not counting the schemas themselves. The load lasts a few seconds, so each schema gets few calls, and a library that compiles lazily may still be compiling. Where the repeats are equal:

${table({ 'gateway-duplicated': '' }, gateway)}

Where each has one extra property of its own, so that no two are equal:

${table({ 'gateway-distinct': '' }, gateway)}

### Schemas that arrive in requests

In workerd, one long-lived instance or provider compiles a schema that it has not seen, calls it once and drops the validator. Memory that keeps growing means that the schemas are being retained. These schemas differ by one property name. In a separate run where each also had its own enum and pattern and was sent invalid data, this package's provider grew the heap by up to 15 MB before levelling off.

${table({ churn: '' }, [
    ['Copy, compile and call', 'compile'],
    ['Heap growth after 10,000', 'memory'],
    ['After 20,000', 'hotMemory']
])}

### Outside MCP

In Node, with one [synthetic schema](bench/use-cases.ts) at a time: an order sent to an API, a 1 MB array of 12,000 rows, and a recursive tree of 364 nodes. Each invalid payload has one error.

${table({ body: '' }, [
    ['API body', 'valid'],
    ['invalid', 'errors'],
    ['1 MB array', 'array/valid'],
    ['invalid', 'array/errors'],
    ['Tree', 'tree/valid'],
    ['invalid', 'tree/errors']
])}

## Each server in Node

${verdicts.map(([title, metric]) => `### ${title}\n\n${bySuite(metric)}`).join('\n\n')}

## Method

- Only validators that compile at run time are compared. Build-time compilation, such as Ajv's standalone mode or \`ata build\`, also works in Workers and avoids compiling at startup, for schemas known in advance. \`@exodus/schemasafe\` is not measured.
- Each library is bundled and minified the same way, and every measurement gets a fresh process or isolate. The [adapters](bench/adapters) show the exact options.
- pi-schema and ata are built from [pinned commits](bench/competitors.ts). ata runs as pure JavaScript, without its optional native add-on or its build-time compiler, and "ata (no eval)" is its entry point for Workers.
- The mean weighs every server equally, however few schemas it has.
- Formats are checked by every library, each with its own implementation.
- This package and Ajv run through [the same adapter](bench/adapters/ajv-api.ts) with the same options. As in the SDK, strict mode and schema validation are off.
- The valid columns and "yes or no" use each library's cheapest mode. For Ajv's API that is without \`allErrors\` or messages, though it still allocates one error object.
- "20% invalid" and "all errors" ask for errors with messages without stopping at the first, up to the library's default limit, and read the fields of each. This package and Ajv build the same errors. The other libraries build their own, which differ in number and detail.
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
        execFileSync(join(root, 'node_modules/.bin/prettier'), ['--write', readme]);
    }
}

if (import.meta.main) publish(JSON.parse(readFileSync(join(root, 'bench/results.json'), 'utf8')) as Results);
