import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AjvJsonSchemaValidator } from '../../src/validators/ajvProvider';

afterEach(() => {
    vi.restoreAllMocks();
});

describe('AjvJsonSchemaValidator schemas without $id', () => {
    it('compiles the same schema object once', () => {
        const compile = vi.spyOn(Ajv2020.prototype, 'compile');
        const provider = new AjvJsonSchemaValidator();
        const schema = { minLength: 1 };
        provider.getValidator(schema);
        expect(provider.getValidator(schema)('').valid).toBe(false);
        expect(compile).toHaveBeenCalledTimes(1);
    });

    it("resolves a $ref to another schema's $id", () => {
        const provider = new AjvJsonSchemaValidator();
        provider.getValidator({ $id: 'https://example.com', type: 'string' });
        const validate = provider.getValidator({ $ref: 'https://example.com' });
        expect(validate('a').valid).toBe(true);
        expect(validate(1).valid).toBe(false);
    });

    it('keeps an unresolvable schema out of the shared engine', () => {
        const compile = vi.spyOn(Ajv2020.prototype, 'compile');
        expect(() => new AjvJsonSchemaValidator().getValidator({ $ref: 'https://example.com/missing' })).toThrow(/can't resolve/);
        expect(compile).toHaveBeenCalledTimes(1);
    });

    it("uses a caller-supplied engine's configuration", () => {
        const provider = new AjvJsonSchemaValidator(new Ajv2020({ formats: { upper: /^[A-Z]+$/ } }));
        expect(provider.getValidator({ type: 'string', format: 'upper' })('a').valid).toBe(false);
    });

    it('forwards { options } to throwaway engines and caches per schema object', () => {
        const compile = vi.spyOn(Ajv2020.prototype, 'compile');
        const provider = new AjvJsonSchemaValidator({
            options: { useDefaults: true, formats: { upper: /^[A-Z]+$/ } }
        });
        const schema = {
            type: 'object' as const,
            properties: {
                code: { type: 'string' as const, format: 'upper', default: 'OK' }
            }
        };
        const first = provider.getValidator<{ code: string }>(schema);
        const second = provider.getValidator<{ code: string }>(schema);
        expect(first({})).toEqual({ valid: true, data: { code: 'OK' }, errorMessage: undefined });
        expect(second({ code: 'bad' }).valid).toBe(false);
        expect(compile).toHaveBeenCalledTimes(1);
    });

    it('forwards { options } when resolving a $ref to a registered $id schema', () => {
        const provider = new AjvJsonSchemaValidator({ options: { useDefaults: true } });
        provider.getValidator({
            $id: 'https://example.com/with-default',
            type: 'object',
            properties: { role: { type: 'string', default: 'member' } }
        });
        const validate = provider.getValidator<{ role: string }>({ $ref: 'https://example.com/with-default' });
        expect(validate({})).toEqual({ valid: true, data: { role: 'member' }, errorMessage: undefined });
    });
});
