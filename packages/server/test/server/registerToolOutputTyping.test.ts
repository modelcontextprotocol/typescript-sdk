/**
 * Compile-time contract for `McpServer.registerTool` handler results (SEP-2106 / #2754).
 *
 * Mostly type-level tests: every `@ts-expect-error` line must fail to compile and every other
 * registration must compile; `pnpm typecheck` enforces both. The last describe block covers the
 * runtime text block for results that omit `content`.
 */
import type { StandardSchemaWithJSON } from '@modelcontextprotocol/core-internal';
import { toStandardJsonSchema } from '@valibot/to-json-schema';
import { type } from 'arktype';
import * as v from 'valibot';
import { describe, expectTypeOf, it } from 'vitest';
import * as z from 'zod/v4';

import type { CallToolResult, ServerContext, ToolCallback, ToolResultFor, ToolStructuredContent } from '../../src/index';
import { fromJsonSchema, inputRequired, McpServer } from '../../src/index';
import { invoke } from '../../src/server/invoke';
import type { LegacyToolCallback, ZodRawShape } from '../../src/server/mcp';

const server = new McpServer({ name: 's', version: '1' });

// registerTool also takes unchecked callbacks, so the negative cases go through the opt-in callback types.
interface CheckedRegisterTool {
    <O extends StandardSchemaWithJSON | undefined = undefined, I extends StandardSchemaWithJSON | undefined = undefined>(
        name: string,
        config: { description?: string; inputSchema?: I; outputSchema?: O },
        cb: ToolCallback<I, O>
    ): void;
    <I extends ZodRawShape, O extends ZodRawShape | StandardSchemaWithJSON | undefined = undefined>(
        name: string,
        config: { inputSchema?: I; outputSchema?: O },
        cb: LegacyToolCallback<I, O>
    ): void;
}
const checked = server as unknown as { registerTool: CheckedRegisterTool };

describe('ToolCallback<Input, Output>: structuredContent is typed from outputSchema', () => {
    it('rejects the exact #2754 repro', () => {
        // The issue's snippet verbatim, with the callback opened on the registerTool line: tsc reports
        // overload errors at the call and tsgo at the callback, so one line keeps both compilers honest.
        // prettier-ignore
        // @ts-expect-error structuredContent is a string but outputSchema is an object
        checked.registerTool('ping', { description: 'Returns a string pong with a timestamp', outputSchema: z.object({ data: z.string() }) }, async () => {
            const str = `Pong at ${new Date().toISOString()}`;
            return {
                content: [{ type: 'text', text: str }],
                structuredContent: str
            };
        });

        server.registerTool('ping-ok', { outputSchema: z.object({ data: z.string() }) }, async () => {
            const str = `Pong at ${new Date().toISOString()}`;
            return { content: [{ type: 'text', text: str }], structuredContent: { data: str } };
        });
    });

    it('checks object fields, missing fields and missing structuredContent', () => {
        const outputSchema = z.object({ data: z.string(), count: z.number() });
        server.registerTool('obj', { outputSchema }, () => ({ content: [], structuredContent: { data: 'ok', count: 1 } }));

        // @ts-expect-error missing required field
        checked.registerTool('obj-missing-field', { outputSchema }, () => ({ content: [], structuredContent: { data: 'x' } }));
        // @ts-expect-error wrong field type
        checked.registerTool('obj-wrong-field', { outputSchema }, () => ({ content: [], structuredContent: { data: 'x', count: '1' } }));
        // @ts-expect-error successful results must carry structuredContent when outputSchema is declared
        checked.registerTool('obj-no-structured', { outputSchema }, () => ({ content: [{ type: 'text', text: 'no structured' }] }));
        // @ts-expect-error runtime treats undefined structuredContent as absent
        checked.registerTool('obj-undefined', { outputSchema }, () => ({ content: [], structuredContent: undefined }));
        // @ts-expect-error isError: false is a success and is validated
        checked.registerTool('obj-false-error', { outputSchema }, () => ({ content: [], isError: false }));
    });

    it('works with inputSchema, sync and async handlers', () => {
        const inputSchema = z.object({ n: z.number() });
        const outputSchema = z.object({ doubled: z.number() });
        server.registerTool('sync', { inputSchema, outputSchema }, ({ n }) => {
            expectTypeOf(n).toEqualTypeOf<number>();
            return { content: [], structuredContent: { doubled: n * 2 } };
        });
        server.registerTool('async', { inputSchema, outputSchema }, async ({ n }) => ({
            content: [],
            structuredContent: { doubled: n * 2 }
        }));
        // @ts-expect-error wrong type with an inputSchema present too
        checked.registerTool('async-bad', { inputSchema, outputSchema }, async ({ n }) => ({
            content: [],
            structuredContent: { doubled: `${n}` }
        }));
    });

    it('supports non-object output roots (SEP-2106)', () => {
        server.registerTool('arr', { outputSchema: z.array(z.number()) }, () => ({ content: [], structuredContent: [1, 2] }));
        // @ts-expect-error array schema rejects a string
        checked.registerTool('arr-bad', { outputSchema: z.array(z.number()) }, () => ({ content: [], structuredContent: 'nope' }));
        server.registerTool('str', { outputSchema: z.string() }, () => ({ content: [], structuredContent: 'ok' }));
        // @ts-expect-error string schema rejects a number
        checked.registerTool('str-bad', { outputSchema: z.string() }, () => ({ content: [], structuredContent: 1 }));
        server.registerTool('nul', { outputSchema: z.null() }, () => ({ content: [], structuredContent: null }));
        server.registerTool('unk', { outputSchema: z.unknown() }, () => ({ content: [], structuredContent: null }));
        // @ts-expect-error an optional root still requires a defined value at runtime
        checked.registerTool('opt-undef', { outputSchema: z.string().optional() }, () => ({ content: [], structuredContent: undefined }));
        server.registerTool('opt-val', { outputSchema: z.string().optional() }, () => ({ content: [], structuredContent: 'x' }));
    });

    it('requires values valid on both sides of the schema (defaults, coercion, transforms)', () => {
        // Defaults: the advertised (output-side) JSON Schema requires `n`, so the handler must supply it.
        const withDefault = z.object({ n: z.number().default(0) });
        expectTypeOf<ToolStructuredContent<typeof withDefault>>().toEqualTypeOf<{ n: number }>();
        // @ts-expect-error the value is sent unparsed, so the default is never applied on the wire
        checked.registerTool('default-missing', { outputSchema: withDefault }, () => ({ content: [], structuredContent: {} }));

        // Coercion: input is unknown, output is number — a number satisfies both.
        expectTypeOf<ToolStructuredContent<z.ZodCoercedNumber>>().toEqualTypeOf<number>();
        // @ts-expect-error a string passes coercion at runtime but does not match the advertised schema
        checked.registerTool('coerce-str', { outputSchema: z.coerce.number() }, () => ({ content: [], structuredContent: '1' }));

        // Transforms: the runtime validates and sends the raw value; a string → number transform has
        // no value that is valid input AND matches the output-side schema.
        const transformed = z.string().transform(s => s.length);
        expectTypeOf<ToolStructuredContent<typeof transformed>>().toEqualTypeOf<never>();
    });

    it('allows isError results and input-required results without structuredContent', () => {
        const inputSchema = z.object({ ok: z.boolean() });
        const outputSchema = z.object({ data: z.string() });
        server.registerTool('err', { outputSchema }, () => ({ content: [{ type: 'text', text: 'failed' }], isError: true }));
        server.registerTool('err-any-structured', { outputSchema }, () => ({
            content: [],
            isError: true,
            structuredContent: 'diagnostic'
        }));
        server.registerTool('mixed', { inputSchema, outputSchema }, async ({ ok }) =>
            ok ? { content: [], structuredContent: { data: 'ok' } } : { content: [], isError: true }
        );
        server.registerTool('ir', { outputSchema }, () => inputRequired({ requestState: 'opaque' }));

        // prettier-ignore
        // @ts-expect-error a bad success branch cannot hide behind a valid error branch
        checked.registerTool('mixed-bad', { inputSchema, outputSchema }, ({ ok }) => (ok ? { content: [], structuredContent: { data: 1 } } : { content: [], isError: true }));
    });

    it('lets typed successes omit content (the server sends structuredContent as JSON text)', () => {
        const outputSchema = z.object({ data: z.string() });
        server.registerTool('no-content', { outputSchema }, () => ({ structuredContent: { data: 'x' } }));
        // The rest of CallToolResult keeps its types on the typed branch.
        server.registerTool('meta', { outputSchema }, () => ({ _meta: { trace: 'abc' }, structuredContent: { data: 'x' } }));
        // @ts-expect-error content blocks are still checked when supplied
        server.registerTool('bad-block', { outputSchema }, () => ({ content: [{ type: 'bogus' }], structuredContent: { data: 'x' } }));
        // Schema-less and error results keep the CallToolResult contract (content required).
        // @ts-expect-error content is required without an outputSchema
        server.registerTool('schemaless-no-content', {}, () => ({ structuredContent: 'x' }));
        // @ts-expect-error content is required on error results
        server.registerTool('err-no-content', { outputSchema }, () => ({ isError: true }));

        // update({ callback }) accepts the same content-less typed result.
        const tool = server.registerTool('updatable', { outputSchema }, () => ({ structuredContent: { data: 'x' } }));
        tool.update({ callback: () => ({ structuredContent: { data: 'y' } }) });
        const typed = (): ToolResultFor<typeof outputSchema> => ({ structuredContent: { data: 'z' } });
        tool.update({ callback: typed });
        // @ts-expect-error update still requires content when there is no structuredContent
        tool.update({ callback: () => ({}) });
    });

    it('leaves schema-less tools unchanged', () => {
        server.registerTool('none', {}, () => ({ content: [], structuredContent: 'anything' }));
        server.registerTool('none-input', { inputSchema: z.object({ v: z.string() }) }, ({ v }) => ({
            content: [],
            structuredContent: v.length
        }));
        expectTypeOf<ToolResultFor<undefined>>().toEqualTypeOf<CallToolResult>();
        // A schema that is only possibly present stays broad when spelled out explicitly...
        expectTypeOf<ToolResultFor<z.ZodString | undefined>>().toEqualTypeOf<CallToolResult>();
        // ...and registerTool takes it with any result.
        const maybe = (on: boolean): z.ZodObject<{ a: z.ZodString }> | undefined => (on ? z.object({ a: z.string() }) : undefined);
        server.registerTool('maybe', { outputSchema: maybe(false) }, () => ({ content: [], structuredContent: { a: 'x' } }));
        const maybeSchema = maybe(false);
        const unchecked: ToolCallback<undefined, typeof maybeSchema> = () => ({ content: [], structuredContent: 42 });
        server.registerTool('maybe-unchecked', { outputSchema: maybeSchema }, unchecked);
    });

    it('is provider-agnostic (any StandardSchemaWithJSON)', () => {
        const objectOut = {} as StandardSchemaWithJSON<{ answer: string }, { answer: string }>;
        server.registerTool('std', { outputSchema: objectOut }, () => ({ content: [], structuredContent: { answer: 'ok' } }));
        // @ts-expect-error provider-agnostic: wrong field type
        checked.registerTool('std-bad', { outputSchema: objectOut }, () => ({ content: [], structuredContent: { answer: 1 } }));
    });

    it('works with ArkType and Valibot output schemas', () => {
        const ark = type({ result: 'string' });
        server.registerTool('ark', { outputSchema: ark }, () => ({ content: [], structuredContent: { result: 'ok' } }));
        // @ts-expect-error ArkType: wrong field type
        checked.registerTool('ark-bad', { outputSchema: ark }, () => ({ content: [], structuredContent: { result: 1 } }));

        const valibot = toStandardJsonSchema(v.object({ result: v.string() }));
        server.registerTool('valibot', { outputSchema: valibot }, () => ({ content: [], structuredContent: { result: 'ok' } }));
        // @ts-expect-error Valibot: missing required field
        checked.registerTool('valibot-bad', { outputSchema: valibot }, () => ({ content: [], structuredContent: {} }));
    });

    it('covers the deprecated raw-shape overload', () => {
        const inputSchema = { n: z.number() };
        const outputSchema = { result: z.string() };
        server.registerTool('raw', { inputSchema, outputSchema }, ({ n }) => {
            expectTypeOf(n).toEqualTypeOf<number>();
            return { content: [], structuredContent: { result: String(n) } };
        });
        // @ts-expect-error raw output shape: wrong field type
        checked.registerTool('raw-bad', { inputSchema, outputSchema }, ({ n }) => ({ content: [], structuredContent: { result: n } }));
        // Raw input shape with a Standard Schema output.
        server.registerTool('raw-in-std-out', { inputSchema, outputSchema: z.array(z.number()) }, ({ n }) => ({
            content: [],
            structuredContent: [n]
        }));
        // prettier-ignore
        // @ts-expect-error raw input shape with a Standard Schema output: wrong root
        checked.registerTool('raw-in-std-out-bad', { inputSchema, outputSchema: z.array(z.number()) }, ({ n }) => ({ content: [], structuredContent: n }));
        server.registerTool('raw-err', { inputSchema, outputSchema }, () => ({ content: [], isError: true }));
    });

    it('keeps every config the base overloads accepted compiling', () => {
        // A forwarded, possibly-undefined raw input shape (v1 wrapper idiom).
        const maybeRawInput = (on: boolean): { n: z.ZodNumber } | undefined => (on ? { n: z.number() } : undefined);
        server.registerTool('fwd-raw-in', { inputSchema: maybeRawInput(true) }, args => ({
            content: [{ type: 'text', text: String(args.n) }]
        }));
        const config: { inputSchema?: { n: z.ZodNumber } } = {};
        server.registerTool('cfg-raw-in', config, () => ({ content: [] }));

        // A raw output shape typed as possibly undefined, or as a union with a Standard Schema.
        const maybeRawOutput = (on: boolean): { r: z.ZodString } | undefined => (on ? { r: z.string() } : undefined);
        server.registerTool('fwd-raw-out', { outputSchema: maybeRawOutput(true) }, () => ({ content: [], structuredContent: { r: 'x' } }));
        const rawOrStd = (on: boolean): { r: z.ZodString } | z.ZodObject<{ r: z.ZodString }> =>
            on ? { r: z.string() } : z.object({ r: z.string() });
        server.registerTool('raw-or-std-out', { outputSchema: rawOrStd(true) }, () => ({ content: [], structuredContent: { r: 'x' } }));

        // An `any`-typed schema resolves to the Standard Schema overload as on main (not the deprecated
        // raw-shape one, which would type args as Record<string, unknown> and reject this annotation).
        const anySchema = z.object({ city: z.string() }) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
        server.registerTool('any-in', { inputSchema: anySchema }, async (args: { city: string }) => ({
            content: [],
            _meta: { city: args.city }
        }));

        // No inputSchema: the callback still receives only the context.
        server.registerTool('ctx-only', {}, ctx => {
            expectTypeOf(ctx).toEqualTypeOf<ServerContext>();
            return { content: [] };
        });
    });

    it('leaves the result untyped when the schema output is unknown (runtime validation only)', () => {
        expectTypeOf<ToolResultFor<StandardSchemaWithJSON<unknown, unknown>>>().toEqualTypeOf<CallToolResult>();
        expectTypeOf<ToolResultFor<z.ZodUnknown>>().toEqualTypeOf<CallToolResult>();

        // A proxy mirroring an upstream tool: untyped, possibly absent schema.
        const upstream = {} as { outputSchema?: Record<string, unknown>; result: CallToolResult };
        server.registerTool(
            'proxy',
            { outputSchema: upstream.outputSchema ? fromJsonSchema(upstream.outputSchema) : undefined },
            async () => upstream.result
        );
        // A typed fromJsonSchema<T> is checked like any other schema.
        const typed = fromJsonSchema<{ a: number }>({ type: 'object' });
        // @ts-expect-error typed JSON Schema output: wrong field type
        checked.registerTool('json-typed-bad', { outputSchema: typed }, () => ({ content: [], structuredContent: { a: 'x' } }));
    });

    it('types standalone callbacks via ToolCallback<Input, Output>', () => {
        const inputSchema = z.object({ q: z.string() });
        const outputSchema = z.object({ hits: z.number() });
        const cb: ToolCallback<typeof inputSchema, typeof outputSchema> = ({ q }) => ({
            content: [],
            structuredContent: { hits: q.length }
        });
        server.registerTool('standalone', { inputSchema, outputSchema }, cb);
        // @ts-expect-error standalone callback: wrong structuredContent
        const bad: ToolCallback<typeof inputSchema, typeof outputSchema> = () => ({ content: [], structuredContent: { hits: 'x' } });
        void bad;
        // A result typed as plain CallToolResult does not fit the opt-in type.
        // prettier-ignore
        // @ts-expect-error CallToolResult has optional, untyped structuredContent
        checked.registerTool('widened', { inputSchema, outputSchema }, async (): Promise<CallToolResult> => ({ content: [], structuredContent: { hits: 1 } }));
        // Branded outputs require branded values.
        const branded = z.object({ id: z.string().brand<'Id'>() });
        // @ts-expect-error a plain string is not a branded Id
        checked.registerTool('brand', { outputSchema: branded }, () => ({ content: [], structuredContent: { id: 'x' } }));
        // The one-argument form stays broad (unchanged for existing annotations).
        const broad: ToolCallback<typeof inputSchema> = () => ({ content: [], structuredContent: 'anything' });
        void broad;
    });
});

describe('registerTool: callbacks that compiled on 2.4.0 still compile', () => {
    const inputSchema = z.object({ city: z.string() });
    const outputSchema = z.object({ sky: z.enum(['clear', 'cloudy']) });

    it('accepts results that are not checked against outputSchema', () => {
        const helper = (data: Record<string, unknown>): CallToolResult => ({ content: [], structuredContent: data });
        const failed = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
        const wider = {} as { sky: string };
        const broad: ToolCallback<typeof inputSchema> = () => helper({});

        server.registerTool('annotated', { inputSchema, outputSchema }, async (): Promise<CallToolResult> => helper({ sky: 'clear' }));
        server.registerTool('helper', { inputSchema, outputSchema }, () => helper({ sky: 'clear' }));
        server.registerTool('inferred-error', { inputSchema, outputSchema }, ({ city }) => failed(city));
        server.registerTool('wider', { inputSchema, outputSchema }, () => ({ content: [], structuredContent: wider }));
        server.registerTool('broad', { inputSchema, outputSchema }, broad);
    });

    it('accepts generic wrappers and reads the raw-shape overload from Parameters<>', () => {
        const define = <I extends StandardSchemaWithJSON, O extends StandardSchemaWithJSON>(i: I, o: O, cb: ToolCallback<I>) =>
            server.registerTool('generic', { inputSchema: i, outputSchema: o }, cb);
        void define;
        const config: Parameters<McpServer['registerTool']>[1] = { inputSchema: { city: z.string() } };
        void config;
    });
});

describe('registerTool: runtime content for typed successes', () => {
    const call = async (s: McpServer, name: string): Promise<CallToolResult> => {
        const response = await invoke(
            s,
            { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } },
            { classification: { era: 'legacy' } }
        );
        return ((await response.json()) as { result: CallToolResult }).result;
    };

    it('sends structuredContent as a JSON text block when content is omitted', async () => {
        const s = new McpServer({ name: 's', version: '1' });
        s.registerTool('obj', { outputSchema: z.object({ data: z.string() }) }, () => ({ structuredContent: { data: 'x' } }));
        s.registerTool('arr', { outputSchema: z.array(z.number()) }, () => ({ structuredContent: [1, 2] }));
        s.registerTool('empty', { outputSchema: z.object({ data: z.string() }) }, () => ({
            content: [],
            structuredContent: { data: 'x' }
        }));

        const obj = await call(s, 'obj');
        expect(obj.isError).toBeUndefined();
        expect(obj.content).toEqual([{ type: 'text', text: '{"data":"x"}' }]);
        expect(obj.structuredContent).toEqual({ data: 'x' });

        const arr = await call(s, 'arr');
        expect(arr.content).toEqual([{ type: 'text', text: '[1,2]' }]);

        // Explicit content, even empty, is left alone.
        expect((await call(s, 'empty')).content).toEqual([]);
    });

    it('applies to schema-less tools, error results and callbacks swapped in with update()', async () => {
        const s = new McpServer({ name: 's', version: '1' });
        s.registerTool('schemaless', {}, (() => ({ structuredContent: { a: 1 } })) as never);
        s.registerTool('error', {}, (() => ({ isError: true, structuredContent: { why: 'x' } })) as never);
        const tool = s.registerTool('updated', { outputSchema: z.object({ n: z.number() }) }, () => ({ structuredContent: { n: 1 } }));
        tool.update({ callback: () => ({ structuredContent: { n: 2 } }) });

        expect((await call(s, 'schemaless')).content).toEqual([{ type: 'text', text: '{"a":1}' }]);
        const error = await call(s, 'error');
        expect(error.isError).toBe(true);
        expect(error.content).toEqual([{ type: 'text', text: '{"why":"x"}' }]);
        expect((await call(s, 'updated')).content).toEqual([{ type: 'text', text: '{"n":2}' }]);
    });

    it('does not turn a content-less result carrying another result family into a success', async () => {
        const s = new McpServer({ name: 's', version: '1' });
        for (const key of ['task', 'inputRequests', 'requestState']) {
            s.registerTool(key, {}, (() => ({ structuredContent: { a: 1 }, [key]: {} })) as never);
        }
        for (const key of ['task', 'inputRequests', 'requestState']) {
            const response = await invoke(
                s,
                { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: key, arguments: {} } },
                { classification: { era: 'legacy' } }
            );
            const body = (await response.json()) as { result?: CallToolResult; error?: { code: number } };
            expect(body.result?.content, key).toBeUndefined();
            expect(body.error?.code, key).toBe(-32602);
        }
    });
});
