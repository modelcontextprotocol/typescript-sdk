import { describe, expect, it } from 'vitest';

import { AjvJsonSchemaValidator } from '../../src/validators/ajvProvider';
import { fromJsonSchema } from '../../src/validators/fromJsonSchema';
import type { JsonSchemaType } from '../../src/validators/types';

/** Peeks at the provider's private engine slots without triggering the lazy getters. */
function engineSlots(provider: AjvJsonSchemaValidator) {
    return provider as unknown as {
        _ajv: unknown;
        _ajv2019: unknown;
        _ajvDraft7: unknown;
    };
}

function engineSlot(provider: AjvJsonSchemaValidator): unknown {
    return engineSlots(provider)._ajv;
}

describe('AjvJsonSchemaValidator lazy engine construction', () => {
    it('does not construct the default Ajv engine until the first getValidator call', () => {
        const provider = new AjvJsonSchemaValidator();
        expect(engineSlot(provider)).toBeUndefined();

        const validate = provider.getValidator<{ a?: string }>({ type: 'object', properties: { a: { type: 'string' } } });
        expect(engineSlot(provider)).toBeDefined();
        expect(validate({ a: 'x' }).valid).toBe(true);
        expect(validate({ a: 1 }).valid).toBe(false);
    });

    it('reuses one engine across getValidator calls', () => {
        const provider = new AjvJsonSchemaValidator();
        provider.getValidator({ type: 'string' });
        const first = engineSlot(provider);
        provider.getValidator({ type: 'number' });
        expect(engineSlot(provider)).toBe(first);
    });

    it('uses a caller-supplied engine immediately and never replaces it', () => {
        let compiles = 0;
        const fake = {
            compile: () => {
                compiles += 1;
                return Object.assign(() => true, { errors: undefined });
            },
            getSchema: (): undefined => {},
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            errorsText: (_errors?: any) => ''
        };
        const provider = new AjvJsonSchemaValidator(fake);
        expect(engineSlot(provider)).toBe(fake);

        const validate = provider.getValidator({ type: 'object' });
        expect(compiles).toBe(1);
        expect(validate({}).valid).toBe(true);
        expect(engineSlot(provider)).toBe(fake);
    });

    it('still rejects unknown $schema dialects before constructing the default engine', () => {
        const provider = new AjvJsonSchemaValidator();
        expect(() => provider.getValidator({ $schema: 'http://json-schema.org/draft-04/schema#', type: 'object' })).toThrow(
            /unsupported dialect/
        );
        // The dialect check fires before engine construction — no engine was built for the rejected schema.
        expect(engineSlot(provider)).toBeUndefined();
    });

    it('a draft-07 schema builds only the draft-07 engine, not the 2020-12 one', () => {
        const provider = new AjvJsonSchemaValidator();
        const validate = provider.getValidator({ $schema: 'http://json-schema.org/draft-07/schema#', type: 'object' });
        expect(validate({}).valid).toBe(true);
        expect(engineSlot(provider)).toBeUndefined();
        expect(engineSlots(provider)._ajvDraft7).toBeDefined();
    });

    it('a 2019-09 schema builds only the 2019-09 engine', () => {
        const provider = new AjvJsonSchemaValidator();
        const validate = provider.getValidator({ $schema: 'https://json-schema.org/draft/2019-09/schema', type: 'object' });
        expect(validate({}).valid).toBe(true);
        expect(engineSlot(provider)).toBeUndefined();
        expect(engineSlots(provider)._ajvDraft7).toBeUndefined();
        expect(engineSlots(provider)._ajv2019).toBeDefined();
    });
});

describe('AjvJsonSchemaValidator per-dialect options ({ options })', () => {
    it('applies useDefaults across 2020-12, 2019-09, and draft-07 lazily while preserving dialect dispatch', () => {
        const provider = new AjvJsonSchemaValidator({ options: { useDefaults: true } });
        expect(engineSlot(provider)).toBeUndefined();
        expect(engineSlots(provider)._ajv2019).toBeUndefined();
        expect(engineSlots(provider)._ajvDraft7).toBeUndefined();

        // Tuple `items` + `unevaluatedProperties` requires Ajv2019 (Ajv2020 rejects array `items`).
        const v2019 = provider.getValidator<{ pair: [number, string]; nested: { role: string } }>({
            $schema: 'https://json-schema.org/draft/2019-09/schema',
            type: 'object',
            properties: {
                pair: { type: 'array', items: [{ type: 'number' }, { type: 'string' }], default: [1, 'ok'] },
                nested: {
                    type: 'object',
                    default: {},
                    properties: { role: { type: 'string', default: 'reader' } }
                }
            },
            unevaluatedProperties: false
        } as unknown as JsonSchemaType);

        expect(engineSlot(provider)).toBeUndefined();
        expect(engineSlots(provider)._ajv2019).toBeDefined();

        const out2019 = v2019({});
        expect(out2019.valid).toBe(true);
        expect(out2019.data).toEqual({ pair: [1, 'ok'], nested: { role: 'reader' } });
        expect(v2019({ extra: true }).valid).toBe(false);

        const vDraft7 = provider.getValidator<{ retries: number }>({
            $schema: 'http://json-schema.org/draft-07/schema#',
            type: 'object',
            properties: { retries: { type: 'integer', default: 3 } }
        });
        expect(engineSlots(provider)._ajvDraft7).toBeDefined();
        expect(engineSlot(provider)).toBeUndefined();
        expect(vDraft7({})).toEqual({ valid: true, data: { retries: 3 }, errorMessage: undefined });

        const v2020 = provider.getValidator<{ mode: string; tuple?: [string] }>({
            type: 'object',
            properties: {
                mode: { type: 'string', default: 'fast' },
                tuple: { type: 'array', prefixItems: [{ type: 'string' }], items: false }
            }
        } as unknown as JsonSchemaType);
        expect(engineSlot(provider)).toBeDefined();
        expect(v2020({})).toEqual({ valid: true, data: { mode: 'fast' }, errorMessage: undefined });
        expect(v2020({ tuple: ['a', 'b'] }).valid).toBe(false);
    });

    it('supports useDefaults: "empty" and propagates filled defaults through fromJsonSchema', async () => {
        const provider = new AjvJsonSchemaValidator({ options: { useDefaults: 'empty' } });
        const schema = fromJsonSchema<{ host: string; port: number }>(
            {
                type: 'object',
                properties: {
                    host: { type: 'string', default: '127.0.0.1' },
                    port: { type: 'integer', default: 8080 }
                }
            },
            provider
        );

        const result = await schema['~standard'].validate({ host: '' });
        expect(result).toEqual({ value: { host: '127.0.0.1', port: 8080 } });
    });

    it('keeps ajv-formats active and lets caller options.formats add and override formats', () => {
        const provider = new AjvJsonSchemaValidator({
            options: {
                formats: {
                    slug: /^[a-z0-9-]+$/,
                    email: /^internal@/
                }
            }
        });
        const validate = provider.getValidator({
            type: 'object',
            properties: {
                slug: { type: 'string', format: 'slug' },
                mail: { type: 'string', format: 'email' },
                homepage: { type: 'string', format: 'uri' }
            }
        });

        expect(validate({ slug: 'team-1', mail: 'internal@corp', homepage: 'https://modelcontextprotocol.io' }).valid).toBe(true);
        expect(validate({ slug: 'BAD SLUG', mail: 'internal@corp', homepage: 'https://modelcontextprotocol.io' }).valid).toBe(false);
        expect(validate({ slug: 'team-1', mail: 'user@example.com', homepage: 'https://modelcontextprotocol.io' }).valid).toBe(false);
        expect(validate({ slug: 'team-1', mail: 'internal@corp', homepage: 'not a uri' }).valid).toBe(false);
    });

    it('allows overriding internal default flags such as validateFormats and coerceTypes', () => {
        const provider = new AjvJsonSchemaValidator({
            options: { validateFormats: false, coerceTypes: true }
        });
        const validate = provider.getValidator<{ count: number; site: string }>({
            type: 'object',
            properties: {
                count: { type: 'integer' },
                site: { type: 'string', format: 'uri' }
            }
        });

        const res = validate({ count: '42', site: 'not a uri' });
        expect(res.valid).toBe(true);
        expect(res.data).toEqual({ count: 42, site: 'not a uri' });
    });

    it('still rejects unsupported $schema dialects before constructing any engine when { options } is supplied', () => {
        const provider = new AjvJsonSchemaValidator({ options: { useDefaults: true } });
        expect(() => provider.getValidator({ $schema: 'http://json-schema.org/draft-04/schema#', type: 'object' })).toThrow(
            /unsupported dialect/
        );
        expect(engineSlot(provider)).toBeUndefined();
    });

    it('accepts an empty config object {} and rejects unwrapped or ambiguous constructor arguments', () => {
        const emptyConfig = new AjvJsonSchemaValidator({});
        expect(engineSlot(emptyConfig)).toBeUndefined();
        expect(emptyConfig.getValidator({ type: 'string' })('ok').valid).toBe(true);

        expect(() => new AjvJsonSchemaValidator({ useDefaults: true } as never)).toThrow(TypeError);

        const ambiguous = {
            compile: () => Object.assign(() => true, { errors: undefined }),
            getSchema: (): undefined => {},
            errorsText: () => '',
            options: { useDefaults: true }
        };
        expect(() => new AjvJsonSchemaValidator(ambiguous as never)).toThrow(TypeError);
        expect(() => new AjvJsonSchemaValidator(new Map() as never)).toThrow(TypeError);
        expect(() => new AjvJsonSchemaValidator({ options: { formats: 'bad' as never } })).toThrow(TypeError);
        expect(() => new AjvJsonSchemaValidator({ options: { formats: [] as never } })).toThrow(TypeError);

        class CustomAjvWithOptionsField {
            options = { custom: true };
            compile() {
                return Object.assign(() => true, { errors: undefined });
            }
            getSchema(): undefined {}
            errorsText() {
                return '';
            }
        }
        const custom = new CustomAjvWithOptionsField();
        expect(engineSlot(new AjvJsonSchemaValidator(custom))).toBe(custom);
    });
});
