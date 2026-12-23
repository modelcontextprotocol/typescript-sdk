// The official suite covers each format's grammar. These add independent oracles and hostile input.
import { isIPv6 } from 'node:net';
import { domainToASCII } from 'node:url';
import { expect, test } from 'vitest';
import { formats } from '../src/formats';

/** Seeded random strings of one to nine pieces. */
function joined(...pieces: string[]): string[] {
    let seed = 2020;
    const below = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    const one = () => Array.from({ length: 1 + below(9) }, () => pieces[below(pieces.length)]).join('');
    return Array.from({ length: 20_000 }, one);
}

test('date agrees with the calendar', () => {
    const pad = (n: number, width: number) => String(n).padStart(width, '0');
    const wrong: string[] = [];
    for (let year = 1600; year <= 2000; year++) {
        for (let month = 0; month <= 13; month++) {
            for (let day = 0; day <= 32; day++) {
                const text = [pad(year, 4), pad(month, 2), pad(day, 2)].join('-');
                const exists = new Date(Date.UTC(year, month - 1, day)).toISOString().startsWith(text);
                if (formats.date!(text) !== exists) wrong.push(text);
            }
        }
    }
    expect(wrong).toEqual([]);
});

test('ipv6 agrees with node:net', () => {
    const addresses = joined('1:', '1:', 'ab:Cd:', '0:0:0:', 'ffff', '1', ':', '::', '1.2.3.4', 'g');
    expect(addresses.filter(s => isIPv6(s)).length).toBeGreaterThan(100);
    expect(addresses.filter(s => formats.ipv6!(s) !== isIPv6(s))).toEqual([]);
});

test('an internationalised host name and its Punycode get the same verdict', () => {
    const names = joined('l', 'ü', '·', 'π', '例', 'え', '・', '☃', '𐐨', '-', '.');
    expect(names.filter(s => formats['idn-hostname']!(s) !== formats.hostname!(domainToASCII(s)))).toEqual([]);
    expect(formats.hostname!(domainToASCII('例え𐐨üπ.example'))).toBe(true);
    expect(formats.hostname!(domainToASCII('例え☃üπ.example'))).toBe(false);
});

test('uri accepts a large data URI', () => {
    expect(formats.uri!('data:image/png;base64,' + 'AAAA%2B'.repeat(3_000_000))).toBe(true);
});

test.each(Object.keys(formats))(
    '%s stays linear on hostile input',
    name => {
        // Quadratic behaviour on any of these would take minutes, far past the test's timeout.
        for (const prefix of ['', 'http://', 'http://a/', 'a:', 'a@', '//[v', 'P', 'PT', '{', '00:00:00.', 'xn--']) {
            for (const unit of ['a', '1', '.', 'a.', 'a-', 'a:', 'a/', '@', '%41', '{', '{a}', 'a,', '~0', '?', 'é']) {
                expect(formats[name]!(prefix + unit.repeat(200_000) + '\\')).toBeTypeOf('boolean');
            }
        }
    },
    30_000
);
