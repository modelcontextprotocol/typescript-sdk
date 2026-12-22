import { checkResourceAllowed, resourceUrlFromServerUrl, withoutIssuer, withoutNullFields } from '../../src/shared/authUtils';

describe('auth-utils', () => {
    describe('resourceUrlFromServerUrl', () => {
        it('should remove fragments', () => {
            expect(resourceUrlFromServerUrl(new URL('https://example.com/path#fragment')).href).toBe('https://example.com/path');
            expect(resourceUrlFromServerUrl(new URL('https://example.com#fragment')).href).toBe('https://example.com/');
            expect(resourceUrlFromServerUrl(new URL('https://example.com/path?query=1#fragment')).href).toBe(
                'https://example.com/path?query=1'
            );
        });

        it('should return URL unchanged if no fragment', () => {
            expect(resourceUrlFromServerUrl(new URL('https://example.com')).href).toBe('https://example.com/');
            expect(resourceUrlFromServerUrl(new URL('https://example.com/path')).href).toBe('https://example.com/path');
            expect(resourceUrlFromServerUrl(new URL('https://example.com/path?query=1')).href).toBe('https://example.com/path?query=1');
        });

        it('should keep everything else unchanged', () => {
            // Case sensitivity preserved
            expect(resourceUrlFromServerUrl(new URL('https://EXAMPLE.COM/PATH')).href).toBe('https://example.com/PATH');
            // Ports preserved
            expect(resourceUrlFromServerUrl(new URL('https://example.com:443/path')).href).toBe('https://example.com/path');
            expect(resourceUrlFromServerUrl(new URL('https://example.com:8080/path')).href).toBe('https://example.com:8080/path');
            // Query parameters preserved
            expect(resourceUrlFromServerUrl(new URL('https://example.com?foo=bar&baz=qux')).href).toBe(
                'https://example.com/?foo=bar&baz=qux'
            );
            // Trailing slashes preserved
            expect(resourceUrlFromServerUrl(new URL('https://example.com/')).href).toBe('https://example.com/');
            expect(resourceUrlFromServerUrl(new URL('https://example.com/path/')).href).toBe('https://example.com/path/');
        });
    });

    describe('resourceMatches', () => {
        it('should match identical URLs', () => {
            expect(
                checkResourceAllowed({ requestedResource: 'https://example.com/path', configuredResource: 'https://example.com/path' })
            ).toBe(true);
            expect(checkResourceAllowed({ requestedResource: 'https://example.com/', configuredResource: 'https://example.com/' })).toBe(
                true
            );
        });

        it('should not match URLs with different paths', () => {
            expect(
                checkResourceAllowed({ requestedResource: 'https://example.com/path1', configuredResource: 'https://example.com/path2' })
            ).toBe(false);
            expect(
                checkResourceAllowed({ requestedResource: 'https://example.com/', configuredResource: 'https://example.com/path' })
            ).toBe(false);
        });

        it('should not match URLs with different domains', () => {
            expect(
                checkResourceAllowed({ requestedResource: 'https://example.com/path', configuredResource: 'https://example.org/path' })
            ).toBe(false);
        });

        it('should not match URLs with different ports', () => {
            expect(
                checkResourceAllowed({ requestedResource: 'https://example.com:8080/path', configuredResource: 'https://example.com/path' })
            ).toBe(false);
        });

        it('should not match URLs where one path is a sub-path of another', () => {
            expect(
                checkResourceAllowed({ requestedResource: 'https://example.com/mcpxxxx', configuredResource: 'https://example.com/mcp' })
            ).toBe(false);
            expect(
                checkResourceAllowed({
                    requestedResource: 'https://example.com/folder',
                    configuredResource: 'https://example.com/folder/subfolder'
                })
            ).toBe(false);
            expect(
                checkResourceAllowed({ requestedResource: 'https://example.com/api/v1', configuredResource: 'https://example.com/api' })
            ).toBe(true);
        });

        it('should handle trailing slashes vs no trailing slashes', () => {
            expect(
                checkResourceAllowed({ requestedResource: 'https://example.com/mcp/', configuredResource: 'https://example.com/mcp' })
            ).toBe(true);
            expect(
                checkResourceAllowed({ requestedResource: 'https://example.com/folder', configuredResource: 'https://example.com/folder/' })
            ).toBe(false);
        });
    });

    describe('withoutIssuer', () => {
        it('should drop issuer and keep everything else', () => {
            const body = { access_token: 'at', token_type: 'Bearer', issuer: 'https://as.example.com', extra: 1 };
            expect(withoutIssuer(body)).toEqual({ access_token: 'at', token_type: 'Bearer', extra: 1 });
            expect(withoutIssuer(body)).not.toHaveProperty('issuer');
            expect(body.issuer).toBe('https://as.example.com');
        });

        it('should drop an issuer that is not an own property', () => {
            expect((withoutIssuer(Object.create({ issuer: 'https://as.example.com' })) as { issuer?: unknown }).issuer).toBeUndefined();
        });

        it('should return anything that is not a plain object unchanged', () => {
            const list = [{ issuer: 'https://as.example.com' }];
            expect(withoutIssuer(list)).toBe(list);
            expect(withoutIssuer('issuer')).toBe('issuer');
            expect(withoutIssuer(null)).toBeNull();
            expect(withoutIssuer(undefined)).toBeUndefined();
        });
    });

    describe('withoutNullFields', () => {
        it('should drop top-level members that are null and keep everything else', () => {
            const body = { access_token: 'at', refresh_token: null, scope: null, expires_in: 0, contacts: [], client_name: '' };
            expect(withoutNullFields(body)).toEqual({ access_token: 'at', expires_in: 0, contacts: [], client_name: '' });
            expect(body.refresh_token).toBeNull();
        });

        it('should leave nested nulls alone', () => {
            const body = { jwks: { keys: [null] }, extra: { value: null } };
            expect(withoutNullFields(body)).toEqual(body);
        });

        it('should return anything that is not a plain object unchanged', () => {
            const list = [null, 'a'];
            expect(withoutNullFields(list)).toBe(list);
            expect(withoutNullFields('x')).toBe('x');
            expect(withoutNullFields(null)).toBeNull();
            expect(withoutNullFields(undefined)).toBeUndefined();
        });
    });
});
