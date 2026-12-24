import { discoverAuthorizationServerMetadata, discoverOAuthMetadata, discoverOAuthProtectedResourceMetadata } from '../../src/client/auth';

const url = 'https://example.com';
const fetchFn = async () =>
    Response.json({
        resource: url,
        issuer: url,
        authorization_endpoint: 'https://example.com/authorize',
        token_endpoint: 'https://example.com/token',
        response_types_supported: ['code'],
        custom: 1,
        ['__proto__']: { extra: 1 }
    });

it.each([
    ['discoverOAuthProtectedResourceMetadata', () => discoverOAuthProtectedResourceMetadata(url, {}, fetchFn)],
    ['discoverOAuthMetadata', () => discoverOAuthMetadata(url, {}, fetchFn)],
    ['discoverAuthorizationServerMetadata', () => discoverAuthorizationServerMetadata(url, { fetchFn })]
])('%s returns a plain object', async (_name, discover) => {
    const metadata = await discover();

    expect(metadata).toMatchObject({ custom: 1 });
    expect(Object.getPrototypeOf(metadata)).toBe(Object.prototype);
});
