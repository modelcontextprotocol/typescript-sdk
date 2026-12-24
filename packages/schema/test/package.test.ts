// Builds the package, then checks that programs written for Ajv behave the same with only the package name changed.
import { execFile } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

import { build } from 'esbuild';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const NAME = '@modelcontextprotocol/schema';
const root = fileURLToPath(new URL('..', import.meta.url));
let project: string;
let files = 0;

beforeAll(async () => {
    project = mkdtempSync(path.join(tmpdir(), 'mcp-schema-'));
    const installed = path.join(project, 'node_modules', NAME);
    mkdirSync(installed, { recursive: true });
    copyFileSync(path.join(root, 'package.json'), path.join(installed, 'package.json'));
    for (const name of ['ajv', 'ajv-formats']) {
        symlinkSync(realpathSync(path.join(root, 'node_modules', name)), path.join(project, 'node_modules', name), 'junction');
    }
    await node([path.join(root, 'node_modules/tsdown/dist/run.mjs'), '--out-dir', path.join(installed, 'dist')], root);
});

afterAll(() => rmSync(project, { recursive: true, force: true }));

async function node(args: string[], cwd = project): Promise<string> {
    const { stdout } = await promisify(execFile)(process.execPath, args, { cwd }).catch(error => {
        throw new Error(error.message + error.stdout);
    });
    return stdout;
}

function write(source: string, extension: string): string {
    const file = path.join(project, `main${files++}.${extension}`);
    writeFileSync(file, source);
    return file;
}

const swap = (source: string) => source.replaceAll("'ajv-formats'", `'${NAME}/formats'`).replaceAll(/'ajv(?=['/])/g, `'${NAME}`);

async function compare(source: string, extension: string) {
    const [theirs, ours] = await Promise.all([source, swap(source)].map(text => node([write(text, extension)])));
    expect(ours).toBe(theirs);
}

const DIALECT = `const ajv = new A({ strict: false });
    console.log(ajv.validate({ prefixItems: [false] }, [1]), ajv.validate({ dependentRequired: { a: ['b'] } }, { a: 1 }));`;
const FORMATS = `console.log(f(new A()).validate({ type: 'string', format: 'date' }, 'x'));`;
const CLASSES = [
    ['Ajv', 'ajv'],
    ['Ajv2019', 'ajv/dist/2019.js'],
    ['Ajv2020', 'ajv/dist/2020.js']
] as const;

test.each([
    ...CLASSES.flatMap(([name, from]) => [
        [`import A from '${from}';`, DIALECT],
        [`import { ${name} as A } from '${from}';`, DIALECT],
        [`import M from '${from}'; const A = M.default;`, DIALECT],
        [
            `import A, { MissingRefError, ValidationError } from '${from}';`,
            'console.log(A.MissingRefError === MissingRefError, A.ValidationError === ValidationError);'
        ]
    ]),
    [`import A from 'ajv'; import f from 'ajv-formats';`, FORMATS],
    [`import A from 'ajv/dist/2020.js'; import M from 'ajv-formats'; const f = M.default;`, FORMATS]
])('%s', (imports, body) => compare(imports + body, 'mjs'));

test.each([
    ...CLASSES.flatMap(([name, from]) => [
        [`const A = require('${from.replace('.js', '')}');`, DIALECT],
        [`const A = require('${from}').default;`, DIALECT],
        [`const A = require('${from}').${name};`, DIALECT]
    ]),
    [`const A = require('ajv'), f = require('ajv-formats');`, FORMATS],
    [`const A = require('ajv/dist/2020'), f = require('ajv-formats').default;`, FORMATS],
    [`const meta = require('ajv/dist/refs/json-schema-draft-07.json');`, 'console.log(meta.$id);'],
    [`const meta = require('ajv/lib/refs/json-schema-draft-06.json');`, 'console.log(meta.$id);'],
    [
        `const A = require('ajv'), meta = require('ajv/dist/refs/json-schema-draft-06.json');`,
        `console.log(new A().addMetaSchema(meta).validate({ $schema: meta.$id, type: 'string' }, 1));`
    ]
])('%s', (imports, body) => compare(imports + body, 'cjs'));

test.each([
    ['mjs', `import { SchemaValidator } from '${NAME}/mcp';`],
    ['cjs', `const { SchemaValidator } = require('${NAME}/mcp');`]
])('the MCP entry works as %s where eval is forbidden', async (extension, imports) => {
    const body = `console.log(new SchemaValidator({ eval: 'always' }).getValidator({ required: ['a'] })({}).errorMessage);`;
    const output = await node(['--disallow-code-generation-from-strings', write(imports + body, extension)]);
    expect(output.trim()).toBe("data must have required property 'a'");
});

test('installed as ajv, it has the files that ajv-formats and Fastify load', async () => {
    const modules = path.join(project, 'override/node_modules');
    for (const [from, to] of Object.entries({ [NAME]: 'ajv', 'ajv-formats': 'ajv-formats' })) {
        cpSync(realpathSync(path.join(project, 'node_modules', from)), path.join(modules, to), { recursive: true });
    }
    const source = `const A = require('ajv'), f = require('ajv-formats'); ${FORMATS}
        for (const b of [1, 2]) console.log(require('ajv/dist/runtime/equal').default({ a: [1] }, { a: [b] }));
        for (const name of ['jtd', 'standalone']) {
            const loaded = require('ajv/dist/' + name).default;
            require('node:assert').throws(() => new loaded(), /not supported/);
        }`;
    expect(await node(['-e', source], path.dirname(modules))).toBe('false\ntrue\nfalse\n');
});

test("Ajv's types carry over", async () => {
    const source = swap(`
        import type { AnySchema, AnySchemaObject, AsyncValidateFunction, DefinedError, ErrorObject, Format, FuncKeywordDefinition,
            JSONSchemaType, KeywordDefinition, Logger, Options, Plugin, Schema, SchemaObject, ValidateFunction } from 'ajv';
        import Default, { Ajv } from 'ajv';
        import { Ajv2020 } from 'ajv/dist/2020.js';
        import formats from 'ajv-formats';
        const options: Options = { strict: 'log', coerceTypes: 'array' };
        const ajv: Ajv = new Ajv2020(options).addKeyword({ keyword: 'k', validate: (schema: number, data: number) => schema === data });
        formats(new Default());
        formats.default(new Default.default());
        const schema: JSONSchemaType<{ n: number }> = { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] };
        const validate = ajv.compile(schema);
        const typed: ValidateFunction<string> = ajv.compile<string>({});
        declare const data: unknown;
        if (validate(data)) data.n.toFixed();
        // @ts-expect-error n is a number
        if (validate(data)) data.n.trim();
        const list: JSONSchemaType<number[]> = { type: 'array', items: { type: 'number' } };
        const text: JSONSchemaType<string> = { type: 'string' };
        if (ajv.compile(list)(data)) data[0]?.toFixed();
        if (ajv.validate(text, data)) data.trim();
        declare const known: { n: number };
        if (!ajv.validate({ type: 'object' }, known)) known.n.toFixed();
        // @ts-expect-error a plain schema says nothing about the type
        if (ajv.validate({ type: 'object', properties: { n: { type: 'number' } } }, data)) data.n;
        if (ajv.validate<string>({}, data)) data.trim();
        const errors: ErrorObject[] | null | undefined = validate.errors;
        for (const error of errors as DefinedError[]) if (error.keyword === 'required') error.params.missingProperty.trim();
        // @ts-expect-error
        new Ajv({ allErrors: 'yes' });`);
    const tsc = path.join(root, 'node_modules/typescript/bin/tsc');
    await node([tsc, '--noEmit', '--strict', '--module', 'nodenext', '--lib', 'es2022', write(source, 'mts'), write(source, 'cts')]);
});

test.each([
    {
        name: 'everything',
        limit: 50_000,
        source: `import A from 'ajv/dist/2020.js'; import f from 'ajv-formats'; export * from 'ajv'; ${FORMATS}`
    },
    { name: 'the draft-07 class', limit: 44_600, source: `import A from 'ajv'; import f from 'ajv-formats'; ${FORMATS}` },
    {
        name: 'the MCP entry',
        limit: 37_000,
        source: `import { SchemaValidator } from '${NAME}/mcp'; console.log(new SchemaValidator().getValidator({ format: 'date' })('x').valid);`
    }
])('a minified bundle of $name works and gzips to under $limit bytes', async ({ source, limit }) => {
    const { outputFiles } = await build({
        entryPoints: [write(swap(source), 'mjs')],
        bundle: true,
        minify: true,
        format: 'esm',
        write: false
    });
    expect(await node([write(outputFiles[0]!.text, 'mjs')])).toContain('false');
    expect(gzipSync(outputFiles[0]!.contents).length).toBeLessThan(limit);
});
