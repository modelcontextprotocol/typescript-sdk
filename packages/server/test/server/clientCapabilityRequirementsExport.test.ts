/**
 * Pins that the client-capability requirement helpers are exported from the
 * package root, and that they apply the sub-capability rules there.
 */
import { describe, expect, test } from 'vitest';

import { missingClientCapabilities, requiredClientCapabilitiesForInputRequest } from '../../src/index';

const form = { method: 'elicitation/create', params: { mode: 'form' } };
const url = { method: 'elicitation/create', params: { mode: 'url' } };
const samplingWithTools = { method: 'sampling/createMessage', params: { tools: [] } };

const missing = (request: { method: string; params?: Record<string, unknown> }, declared: object) =>
    missingClientCapabilities(requiredClientCapabilitiesForInputRequest(request)!, declared);

describe('package root exports', () => {
    test('an input request is refused when the client declared only a different sub-capability', () => {
        expect(missing(form, { elicitation: { url: {} } })).toEqual({ elicitation: { form: {} } });
        expect(missing(url, { elicitation: {} })).toEqual({ elicitation: { url: {} } });
        expect(missing(samplingWithTools, { sampling: {} })).toEqual({ sampling: { tools: {} } });
    });

    test('an input request is allowed when the client declared what it needs', () => {
        expect(missing(form, { elicitation: {} })).toBeUndefined();
        expect(missing(url, { elicitation: { url: {} } })).toBeUndefined();
        expect(missing(samplingWithTools, { sampling: { tools: {} } })).toBeUndefined();
    });
});
