import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AjvJsonSchemaValidator } from '../../src/validators/ajvProvider';
import { CfWorkerJsonSchemaValidator } from '../../src/validators/cfWorkerProvider';

const $id = 'https://example.com/result';
const requires = (name: string) => ({ $id, type: 'object', properties: { [name]: { type: 'string' } }, required: [name] });

afterEach(() => {
    vi.restoreAllMocks();
});

describe.each([
    ['AjvJsonSchemaValidator', () => new AjvJsonSchemaValidator()],
    ['AjvJsonSchemaValidator with a caller-supplied engine', () => new AjvJsonSchemaValidator(new Ajv2020({ strict: false }))],
    ['CfWorkerJsonSchemaValidator', () => new CfWorkerJsonSchemaValidator()]
])('%s with different schemas under one $id', (_name, create) => {
    it('validates each value against its own schema', () => {
        const provider = create();
        const city = provider.getValidator(requires('city'));
        const country = provider.getValidator(requires('country'));

        expect(city({ city: 'Paris' }).valid).toBe(true);
        expect(city({ country: 'France' }).valid).toBe(false);
        expect(country({ country: 'France' }).valid).toBe(true);
        expect(country({ city: 'Paris' }).valid).toBe(false);
        expect(provider.getValidator(requires('city'))({ city: 'Paris' }).valid).toBe(true);
    });
});

describe('AjvJsonSchemaValidator schemas with $id', () => {
    it('compiles equal schemas once', () => {
        const compile = vi.spyOn(Ajv2020.prototype, 'compile');
        const provider = new AjvJsonSchemaValidator();
        provider.getValidator(requires('city'));
        provider.getValidator(requires('city'));
        expect(compile).toHaveBeenCalledTimes(1);
    });

    it("resolves a $ref to another schema's $id when its own $id is taken", () => {
        const provider = new AjvJsonSchemaValidator();
        provider.getValidator({ $id: 'https://example.com/name', type: 'string' });
        provider.getValidator(requires('city'));
        const validate = provider.getValidator({ $id, type: 'array', items: { $ref: 'https://example.com/name' } });
        expect(validate(['Paris']).valid).toBe(true);
        expect(validate([1]).valid).toBe(false);
    });
});

describe.each([
    ['the default engine', () => new AjvJsonSchemaValidator()],
    ['a caller-supplied engine', () => new AjvJsonSchemaValidator(new Ajv2020({ strict: false }))]
])('AjvJsonSchemaValidator with %s and a schema that fails to compile', (_name, create) => {
    const nameId = 'https://example.com/name';
    // The first $ref makes the default engine compile this in the shared engine too.
    const broken = { $id, allOf: [{ $ref: nameId }, { $ref: 'https://example.com/missing' }] };

    it('keeps the schema already registered under its $id', () => {
        const provider = create();
        provider.getValidator({ $id: nameId, type: 'string' });
        provider.getValidator(requires('city'));
        expect(() => provider.getValidator(broken)).toThrow(/can't resolve/);

        // The $ref comes first: compiling the other schema again would register the $id.
        for (const schema of [{ $ref: $id }, requires('city')]) {
            const validate = provider.getValidator(schema);
            expect(validate({ city: 'Paris' }).valid).toBe(true);
            expect(validate({ country: 'France' }).valid).toBe(false);
        }
    });

    it('leaves its $id free for a corrected schema', () => {
        const provider = create();
        expect(() => provider.getValidator(broken)).toThrow(/can't resolve/);
        expect(provider.getValidator(requires('city'))({ city: 'Paris' }).valid).toBe(true);
    });
});
