import { describe, expect, it } from 'vitest';

import { localhostAllowedHostnames, validateHostHeader } from '../../src/server/middleware/hostHeaderValidation';

describe('validateHostHeader', () => {
    it('allows hostnames on the allowlist, port-agnostic', () => {
        expect(validateHostHeader('localhost:3000', localhostAllowedHostnames()).ok).toBe(true);
        expect(validateHostHeader('[::1]:3000', localhostAllowedHostnames()).ok).toBe(true);
    });

    it('allows trailing-dot hostnames matching an allowlist entry', () => {
        expect(validateHostHeader('localhost.:3000', localhostAllowedHostnames()).ok).toBe(true);
        expect(validateHostHeader('example.com.', ['example.com']).ok).toBe(true);
        expect(validateHostHeader('example.com', ['example.com.']).ok).toBe(true);
        expect(validateHostHeader('example.com', ['EXAMPLE.COM.']).ok).toBe(true);
    });

    it('rejects trailing-dot hostnames that are not on the allowlist', () => {
        expect(validateHostHeader('evil.example.com.', localhostAllowedHostnames()).ok).toBe(false);
        expect(validateHostHeader('localhost.evil.example.com.', localhostAllowedHostnames()).ok).toBe(false);
    });

    it('strips only one trailing dot', () => {
        expect(validateHostHeader('localhost..:3000', localhostAllowedHostnames()).ok).toBe(false);
        expect(validateHostHeader('example.com..', ['example.com']).ok).toBe(false);
        expect(validateHostHeader('example.com', ['example.com..']).ok).toBe(false);
    });

    it('allows the percent-encoded trailing dot the URL parser decodes', () => {
        expect(validateHostHeader('localhost%2E:3000', localhostAllowedHostnames()).ok).toBe(true);
    });
});
