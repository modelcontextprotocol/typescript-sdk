import { describe, expect, it, vi } from 'vitest';

import { Ajv, AjvJsonSchemaValidator } from '../../src/validators/ajvProvider';
import type { JsonSchemaType } from '../../src/validators/types';

/**
 * Ajv retains every compiled schema in its own scope, so compiling the same
 * schema again on each call grows the heap without bound. These tests pin the
 * content-keyed cache that keeps the number of compilations bounded.
 */
function newAjv() {
    return new Ajv({ strict: false, validateFormats: true, validateSchema: false, allErrors: true });
}

describe('AjvJsonSchemaValidator compilation cache', () => {
    it('compiles a schema without $id once across calls with identical content', () => {
        const ajv = newAjv();
        const compile = vi.spyOn(ajv, 'compile');
        const provider = new AjvJsonSchemaValidator(ajv);

        provider.getValidator({ type: 'object', properties: { a: { type: 'string' } } });
        provider.getValidator({ type: 'object', properties: { a: { type: 'string' } } });

        expect(compile).toHaveBeenCalledTimes(1);
    });

    it('reuses the cached validator for distinct objects with identical content', () => {
        const ajv = newAjv();
        const compile = vi.spyOn(ajv, 'compile');
        const provider = new AjvJsonSchemaValidator(ajv);

        const first = provider.getValidator({ type: 'object', properties: { a: { type: 'string' } } });
        const second = provider.getValidator({ type: 'object', properties: { a: { type: 'string' } } });

        expect(compile).toHaveBeenCalledTimes(1);
        expect(first({ a: 'x' }).valid).toBe(true);
        expect(second({ a: 'x' }).valid).toBe(true);
        expect(second({ a: 1 }).valid).toBe(false);
    });

    it('compiles again when the schema content changes', () => {
        const ajv = newAjv();
        const compile = vi.spyOn(ajv, 'compile');
        const provider = new AjvJsonSchemaValidator(ajv);

        provider.getValidator({ type: 'object', properties: { a: { type: 'string' } } });
        provider.getValidator({ type: 'object', properties: { a: { type: 'number' } } });

        expect(compile).toHaveBeenCalledTimes(2);
    });

    it('validates against the new content after a caller mutates the schema in place', () => {
        const provider = new AjvJsonSchemaValidator(newAjv());
        const schema: JsonSchemaType = {
            type: 'object',
            properties: { a: { type: 'string' }, b: { type: 'string' } },
            required: ['a']
        };

        const before = provider.getValidator(schema);
        expect(before({ a: 'x' }).valid).toBe(true);

        (schema as { required: string[] }).required = ['a', 'b'];
        const after = provider.getValidator(schema);

        expect(after({ a: 'x' }).valid).toBe(false);
        expect(after({ a: 'x', b: 'y' }).valid).toBe(true);
    });

    it('does not serve a stale validator to a later schema that carries the mutated content', () => {
        const provider = new AjvJsonSchemaValidator(newAjv());
        const mutable: JsonSchemaType = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] };

        provider.getValidator(mutable);
        (mutable as { required: string[] }).required = ['a', 'b'];
        provider.getValidator(mutable);

        const fresh = provider.getValidator({ type: 'object', properties: { a: { type: 'string' } }, required: ['a', 'b'] });

        expect(fresh({ a: 'x' }).valid).toBe(false);
    });

    it('keeps the $id path on the engine registry', () => {
        const registered = Object.assign(() => true, { errors: undefined });
        let compiles = 0;
        const fake = {
            compile: () => {
                compiles += 1;
                return registered;
            },
            getSchema: () => registered,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            errorsText: (_errors?: any) => ''
        };
        const provider = new AjvJsonSchemaValidator(fake);

        const schema: JsonSchemaType = { $id: 'https://example.test/schema.json', type: 'object' };
        provider.getValidator(schema);
        provider.getValidator({ ...schema });

        expect(compiles).toBe(0);
    });

    it('compiles a non-serialisable schema without caching it', () => {
        let compiles = 0;
        const fake = {
            compile: () => {
                compiles += 1;
                return Object.assign(() => true, { errors: undefined });
            },
            getSchema: () => undefined,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            errorsText: (_errors?: any) => ''
        };
        const provider = new AjvJsonSchemaValidator(fake);

        const cyclic: Record<string, unknown> = { type: 'object' };
        cyclic.properties = { self: cyclic };

        provider.getValidator(cyclic as JsonSchemaType);
        provider.getValidator(cyclic as JsonSchemaType);

        expect(compiles).toBe(2);
    });

    it('keeps separate caches per provider instance', () => {
        const firstAjv = newAjv();
        const secondAjv = newAjv();
        const firstCompile = vi.spyOn(firstAjv, 'compile');
        const secondCompile = vi.spyOn(secondAjv, 'compile');

        new AjvJsonSchemaValidator(firstAjv).getValidator({ type: 'object' });
        new AjvJsonSchemaValidator(secondAjv).getValidator({ type: 'object' });

        expect(firstCompile).toHaveBeenCalledTimes(1);
        expect(secondCompile).toHaveBeenCalledTimes(1);
    });
});
