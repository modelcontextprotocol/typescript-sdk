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
});
