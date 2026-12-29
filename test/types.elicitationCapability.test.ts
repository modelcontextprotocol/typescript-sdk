import { ClientCapabilitiesSchema } from '../src/types.js';

test('keeps every member of the elicitation capability', () => {
    const elicitation = { form: { applyDefaults: true, a: 1 }, url: { b: [2] }, c: { d: 3 } };
    expect(ClientCapabilitiesSchema.parse({ elicitation })).toEqual({ elicitation });
});
