// Reference resolution, from RFC 3986 section 5.
import { charge } from './meter';

const PARTS = /^([^:/?#]+:)?(\/\/[^/?#]*)?([^?#]*)(\?[^#]*)?(#.*)?$/s;

export const normalizeId = (id = ''): string => (id.endsWith('#') ? id.slice(0, -1) : id.endsWith('#/') ? id.slice(0, -2) : id);

export const withoutFragment = (uri: string): string => (uri.includes('#') ? uri.slice(0, uri.indexOf('#')) : uri);

const DEFAULT_PORT = /^(?:(http:\/\/[^/?]*):(?:80)?|(https:\/\/[^/?]*):(?:443)?)(?=[/?]|$)/;

function respellEscape(escape: string): string {
    const character = String.fromCodePoint(Number.parseInt(escape.slice(1), 16));
    return /[\w~-]/.test(character) ? character : escape.toUpperCase();
}

// Gives one spelling to a URI that has no fragment.
export const respell = (uri: string): string =>
    uri
        .replace(DEFAULT_PORT, '$1$2')
        .replace(/^https?:\/\/[^/?]*(?=\?|$)/, '$&/')
        .replaceAll(/%[\da-f]{2}/gi, respellEscape)
        .replaceAll(/[^!-~]+/g, text => encodeURI(text.toWellFormed()));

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

export const isMetaUri = (uri: string): boolean => /^https?:\/\/json-schema\.org\//.test(uri);

export function resolveUri(base: string, ref: string): string {
    charge(ref.startsWith('#') ? 4 + ((base.length + ref.length) >> 2) : 100 + base.length + ref.length);
    if (ref === '' || ref.startsWith('#')) return normalizeId(withoutFragment(base) + ref);
    const [, baseScheme, baseAuthority, basePath = '', baseQuery] = PARTS.exec(base)!;
    const [, scheme, authority, path = '', query, fragment = ''] = PARTS.exec(ref)!;
    const relative = !scheme && !authority;
    const directory = baseAuthority && !basePath ? '/' : basePath.slice(0, basePath.lastIndexOf('/') + 1);
    const merged = !relative || path.startsWith('/') ? path : path ? directory + path : basePath;
    const host = (relative ? baseAuthority : authority) ?? '';
    const origin = (scheme ?? baseScheme ?? '').toLowerCase() + (host.includes('@') ? host : host.toLowerCase());
    return normalizeId(respell(origin + removeDots(merged) + (query ?? (relative && !path ? baseQuery : '') ?? '')) + fragment);
}
