import { Ajv } from 'ajv';
import ajvFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';

import type { FormatMode, FormatName } from '../src/formats';
import { fastFormats } from '../src/ajv/fastFormats';
import { fullFormats } from '../src/formats';

const addFormats = ajvFormats as unknown as typeof ajvFormats.default;
const formats = { full: fullFormats, fast: fastFormats };

function ours(name: FormatName, mode: FormatMode): (value: string) => boolean {
    const format = formats[mode][name];
    if (typeof format === 'function') return format;
    return typeof format === 'object' && 'compare' in format ? format.validate : () => true;
}

const times = ['08:30:06.25z', '08:30:06+0130', '23:59:60Z', '00:00:60+00:01', '24:59:00+01:00', '08:30:06'];
const instants = times.flatMap(time => [`2024-02-29T${time}`, `1900-02-28 ${time}`]);
const addresses = [
    'https://u:p@a-b.co:80/a?b=%41#d',
    'ftp://1.2.3.4',
    'http://172.16.0.1',
    'http://é.com',
    'a://[::1.2.3.4]/',
    'a:/[v1.a]',
    'a:b'
];
const seeds: Partial<Record<FormatName, string[]>> = {
    date: ['2024-02-29', '1900-02-29', '2000-02-29', '2021-04-30'],
    time: times,
    'iso-time': times,
    'date-time': instants,
    'iso-date-time': instants,
    duration: ['P1Y2M3DT4H5M6S', 'P1W', 'PT1S'],
    uri: addresses,
    'uri-reference': [...addresses, '//a/b', 'a?b#c'],
    url: addresses,
    'uri-template': ['/a%41{+b,c:12}{d*}'],
    email: ['A.b+c@ex-ample.COM', 'a@b'],
    hostname: ['a-b.c.', `${'a'.repeat(63)}.b`],
    ipv4: ['255.0.10.1'],
    ipv6: ['1:2:3:4:5:6:7:8', '::ffff:1.2.3.4', '1::'],
    regex: [String.raw`^a\Z`, '(?<n>[a])'],
    uuid: ['urn:uuid:2eb8aa08-AA98-11ea-b4aa-73b441d16380'],
    'json-pointer': ['/a~0/~1'],
    'json-pointer-uri-fragment': ['#/a%20/~0'],
    'relative-json-pointer': ['0#', '10/a~1'],
    byte: ['YQ==', 'YWI=', 'YWJj\nY']
};

/** The text, and every text one edit away from it. */
function* neighbours(text: string): Generator<string> {
    for (let at = 0; at <= text.length; at++) {
        for (const character of ['', ...'012369afTZ.,-+*:/\\@#?%~[]{}()=_ \n"\'é🎉']) {
            yield text.slice(0, at) + character + text.slice(at);
            yield text.slice(0, at) + character + text.slice(at + 1);
        }
    }
}

describe.each(['full', 'fast'] as const)('%s formats', mode => {
    const ajv = addFormats(new Ajv({ strict: false }), { mode });

    it('has the names of ajv-formats', () => {
        expect(Object.keys(fullFormats)).toEqual(Object.keys(ajv.formats));
    });

    it.each(Object.keys(seeds) as FormatName[])('%s accepts what ajv-formats accepts', name => {
        const theirs = ajv.compile({ format: name });
        const texts = seeds[name]!.flatMap(seed => [...neighbours(seed)]);
        expect(texts.filter(text => ours(name, mode)(text) !== theirs(text))).toEqual([]);
    });

    // A quadratic check would need minutes for these.
    it.each(Object.keys(seeds) as FormatName[])('%s takes linear time', name => {
        for (const start of ['', 'a:', 'http://', 'a@', '{', '#/', 'P']) {
            for (const unit of ['a', '1', 'a.', '/', 'a@', '-', ' ', '\n!']) {
                expect(ours(name, mode)(`${start}${unit.repeat(50_000)} \\`)).toBeTypeOf('boolean');
            }
        }
    });
});

it.each(['date', 'time', 'date-time', 'iso-time', 'iso-date-time'] as const)('%s is ordered as in ajv-formats', name => {
    const { compare } = addFormats.get(name) as { compare: (a: string, b: string) => number | undefined };
    const texts = [...times, ...instants, '2024-02-29', '1970-01-01T00:00:00Z', 'x', ''];
    const table = (order: typeof compare) => texts.map(a => texts.map(b => order(a, b)));
    expect(table(fullFormats[name].compare)).toEqual(table(compare));
});

it('checks many megabytes of base64', () => {
    const data = 'YWJj'.repeat(5_000_000);
    expect([fullFormats.byte(data), fullFormats.uri(`data:image/png;base64,${data}`)]).toEqual([true, true]);
});
