import { describe, expect, it } from 'vitest';

import { applyBasicAuth } from '../../src/client/auth';

/** Recover the credentials the way a conformant token endpoint does (RFC 6749 §2.3.1). */
function decodeBasic(header: string): { id: string; secret: string } {
    const raw = Buffer.from(header.slice('Basic '.length), 'base64').toString('latin1');
    const index = raw.indexOf(':');
    const decode = (value: string) => new URLSearchParams(`v=${value}`).get('v') ?? '';
    return { id: decode(raw.slice(0, index)), secret: decode(raw.slice(index + 1)) };
}

describe('applyBasicAuth (RFC 6749 §2.3.1)', () => {
    it('form-encodes each half so the endpoint recovers the credentials it was given', () => {
        const headers = new Headers();

        applyBasicAuth('client id', 'sec:ret+with=special', headers);

        expect(decodeBasic(headers.get('Authorization')!)).toEqual({
            id: 'client id',
            secret: 'sec:ret+with=special'
        });
    });

    it('keeps a colon in the client id recoverable', () => {
        const headers = new Headers();

        applyBasicAuth('client:id', 'secret', headers);

        // The endpoint splits on the first raw colon, so an unencoded id colon
        // would corrupt both halves.
        expect(decodeBasic(headers.get('Authorization')!)).toEqual({
            id: 'client:id',
            secret: 'secret'
        });
    });

    it('form-encodes a literal percent sign', () => {
        const headers = new Headers();

        applyBasicAuth('cid', '50%off', headers);

        expect(decodeBasic(headers.get('Authorization')!).secret).toBe('50%off');
    });

    it('does not throw for a secret outside Latin-1', () => {
        const headers = new Headers();

        applyBasicAuth('cid', 'p€ss', headers);

        expect(decodeBasic(headers.get('Authorization')!).secret).toBe('p€ss');
    });

    it('leaves credentials made of unreserved characters unchanged', () => {
        const headers = new Headers();

        applyBasicAuth('cid', 'secret', headers);

        expect(headers.get('Authorization')).toBe(`Basic ${Buffer.from('cid:secret').toString('base64')}`);
    });

    it('still requires a client secret', () => {
        expect(() => applyBasicAuth('cid', undefined, new Headers())).toThrow(/requires a client_secret/);
    });
});
