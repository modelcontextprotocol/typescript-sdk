// Reference resolution, from RFC 3986 section 5.

const PARTS = /^([^:/?#]+:)?(\/\/[^/?#]*)?([^?#]*)(\?[^#]*)?(#.*)?$/s;

export const normalizeId = (id = ''): string => (id.endsWith('#') ? id.slice(0, -1) : id.endsWith('#/') ? id.slice(0, -2) : id);

function removeDots(path: string): string {
    const segments = path.split('/');
    const kept: string[] = [];
    for (const [i, segment] of segments.entries()) {
        if (segment === '..' && (kept.length > 1 || kept[0] !== '')) kept.pop();
        if (segment !== '.' && segment !== '..') kept.push(segment);
        else if (i === segments.length - 1) kept.push('');
    }
    return kept.join('/');
}

export function resolveUri(base: string, ref: string): string {
    if (ref === '' || ref.startsWith('#')) return normalizeId((base.includes('#') ? base.slice(0, base.indexOf('#')) : base) + ref);
    const [, baseScheme, baseAuthority, basePath = '', baseQuery] = PARTS.exec(base)!;
    const [, scheme, authority, path = '', query, fragment = ''] = PARTS.exec(ref)!;
    const relative = !scheme && !authority;
    const directory = baseAuthority && !basePath ? '/' : basePath.slice(0, basePath.lastIndexOf('/') + 1);
    const merged = !relative || path.startsWith('/') ? path : path ? directory + path : basePath;
    const host = (relative ? baseAuthority : authority) ?? '';
    const origin = (scheme ?? baseScheme ?? '').toLowerCase() + (host.includes('@') ? host : host.toLowerCase());
    return normalizeId(origin + removeDots(merged) + (query ?? (relative && !path ? baseQuery : '') ?? '') + fragment);
}
