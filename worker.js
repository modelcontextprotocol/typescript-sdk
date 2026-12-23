import page from './page.html';
import corpus from './vendor/corpus.js';
import { CfWorkerJsonSchemaValidator, createMcpHandler, fromJsonSchema, McpServer, SchemaValidator } from './vendor/sdk.js';

const providers = { ours: new SchemaValidator(), cfworker: new CfWorkerJsonSchemaValidator() };
const MAX_CALLS = { ours: 400_000, cfworker: 20_000 };
const MAX_SCHEMAS = { ours: 30_000, cfworker: 10_000 };

function clone(value) {
    if (typeof value !== 'object' || value === null) return value;
    if (Array.isArray(value)) return value.map(clone);
    const copy = { ...value };
    for (const key in copy) if (typeof copy[key] === 'object') copy[key] = clone(copy[key]);
    return copy;
}

function tryEval() {
    try {
        return new Function('return "allowed"')();
    } catch (error) {
        return error.name;
    }
}

// Counts the functions that SchemaValidator generates in global scope.
let generated = 0;
const NativeFunction = Function;
globalThis.Function = new Proxy(NativeFunction, {
    construct(target, args) {
        const made = new target(...args);
        generated++;
        return made;
    }
});
const servers = new Map();
for (const [id, cases] of Object.entries(corpus)) {
    const compiled = {};
    for (const lib in providers) compiled[lib] = cases.map(c => providers[lib].getValidator(clone(c.schema)));
    servers.set(id, { cases, compiled, valid: traffic(cases, 'valid'), errors: traffic(cases, 'invalid') });
}
globalThis.Function = NativeFunction;
const evalAtStartup = tryEval();

// A long random order, because the CPU would learn a short one.
function traffic(cases, kind) {
    const pool = cases.flatMap((c, index) => c[kind].map(data => ({ index, data })));
    let seed = 7;
    return Array.from({ length: 30_000 }, () => pool[(seed = (seed * 48271) % 2147483647) % pool.length]);
}

const inputSchema = fromJsonSchema({ type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }, providers.ours);
const mcp = createMcpHandler(() => {
    const server = new McpServer({ name: 'probe', version: '1.0.0' }, { jsonSchemaValidator: providers.ours });
    server.registerTool('greet', { inputSchema }, async ({ name }) => ({ content: [{ type: 'text', text: 'Hello, ' + name }] }));
    return server;
});

let cursor = 0;
function calls(server, lib, work, asked) {
    const n = Math.min(asked, MAX_CALLS[lib]);
    const order = server[work];
    const compiled = server.compiled[lib];
    const expected = work === 'valid';
    let at = cursor;
    let wrong = 0;
    let chars = 0;
    for (let i = 0; i < n; i++) {
        const { index, data } = order[at];
        if (++at === order.length) at = 0;
        const result = compiled[index](data);
        if (result.valid !== expected) wrong++;
        if (!result.valid) chars += result.errorMessage.length;
    }
    cursor = at;
    return { n, wrong, chars };
}

// What a stateless server does: compile fresh copies of every schema, then validate one call.
function rebuild({ cases, valid }, lib, asked) {
    const n = Math.min(asked, Math.floor(MAX_SCHEMAS[lib] / cases.length));
    let wrong = 0;
    for (let i = 0; i < n; i++) {
        const compiled = cases.map(c => providers[lib].getValidator(clone(c.schema)));
        if (!compiled[valid[i].index](valid[i].data).valid) wrong++;
    }
    return { n, wrong };
}

// 'late' compiles during the request, with an extra property so that nothing from startup is reused.
let serial = 0;
function verdicts({ cases, compiled }, lib, from) {
    let n = 0;
    let wrong = 0;
    for (let i = from; i < Math.min(from + 8, cases.length); i++) {
        const { schema, valid, invalid } = cases[i];
        const validate =
            lib === 'late'
                ? providers.ours.getValidator(clone({ ...schema, properties: { ...schema.properties, ['late' + serial++]: { type: 'string' } } }))
                : compiled[lib][i];
        for (const data of valid) if (!validate(data).valid) wrong++;
        for (const data of invalid) if (validate(data).valid) wrong++;
        n += valid.length + invalid.length;
    }
    return { n, wrong };
}

function run(query) {
    const [work, lib, server] = [query.get('work'), query.get('lib'), servers.get(query.get('server'))];
    const n = Math.max(0, Number.parseInt(query.get('n'), 10) || 0);
    if (work === 'none') return {};
    if (!server) return;
    if (work === 'verdicts' && lib === 'late') return verdicts(server, lib, n);
    if (!Object.hasOwn(providers, lib)) return;
    if (work === 'verdicts') return verdicts(server, lib, n);
    if (work === 'rebuild') return rebuild(server, lib, n);
    if (work === 'valid' || work === 'errors') return calls(server, lib, work, n);
}

export default {
    fetch(request) {
        const { pathname, searchParams } = new URL(request.url);
        if (pathname === '/') return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8' } });
        if (request.method === 'POST') {
            if (pathname === '/mcp') return mcp.fetch(request);
            if (pathname === '/info') {
                const schemas = Object.fromEntries([...servers].map(([id, s]) => [id, s.cases.length]));
                return Response.json({ build: 'd7e6313', colo: request.cf?.colo, evalAtStartup, evalInRequest: tryEval(), generated, schemas });
            }
            const result = pathname === '/run' && run(searchParams);
            if (result) return Response.json(result);
        }
        return new Response('Not found', { status: 404 });
    }
};
