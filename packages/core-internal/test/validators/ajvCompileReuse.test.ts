import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it, vi } from 'vitest';

import { AjvJsonSchemaValidator } from '../../src/validators/ajvProvider';

const outputSchema = {
    type: 'object',
    properties: { count: { type: 'number' } },
    required: ['count']
};

/** A schema as it arrives again from the wire: equal content, a new object. */
const refetched = (schema: object) => JSON.parse(JSON.stringify(schema)) as typeof outputSchema;

function providerWithCompileSpy() {
    const ajv = new Ajv2020({ strict: false, validateSchema: false, allErrors: true });
    const compile = vi.spyOn(ajv, 'compile');
    return { provider: new AjvJsonSchemaValidator(ajv), compile };
}

describe('AjvJsonSchemaValidator compiled validator reuse', () => {
    it('compiles an equal schema without an $id once, even when it arrives as a new object', () => {
        const { provider, compile } = providerWithCompileSpy();

        const validators = Array.from({ length: 5 }, () => provider.getValidator<{ count: number }>(refetched(outputSchema)));

        expect(compile).toHaveBeenCalledTimes(1);
        for (const validate of validators) {
            expect(validate({ count: 1 })).toEqual({ valid: true, data: { count: 1 }, errorMessage: undefined });
            expect(validate({ count: 'x' }).valid).toBe(false);
        }
    });

    it('compiles schemas with different content separately', () => {
        const { provider, compile } = providerWithCompileSpy();

        const numeric = provider.getValidator({ type: 'number' });
        const textual = provider.getValidator({ type: 'string' });

        expect(compile).toHaveBeenCalledTimes(2);
        expect(numeric(1).valid).toBe(true);
        expect(numeric('1').valid).toBe(false);
        expect(textual('1').valid).toBe(true);
        expect(textual(1).valid).toBe(false);
    });

    it('still reuses a schema with an $id through the engine instead of the content cache', () => {
        const { provider, compile } = providerWithCompileSpy();

        provider.getValidator({ $id: 'urn:test:with-id', type: 'string' });
        provider.getValidator({ $id: 'urn:test:with-id', type: 'string' });

        expect(compile).toHaveBeenCalledTimes(1);
    });
});
