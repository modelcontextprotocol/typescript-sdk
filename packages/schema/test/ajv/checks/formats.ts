// Every ajv-formats format, on the suite's strings, some more, and seeded mutations of them.
import { formatNames } from 'ajv-formats/dist/formats.js';
import { cases, script, SDK, type Case } from '../harness';
import { random } from './fuzz';
import { groups } from './suite';

const times = ['08:30:06', '08:30:06.25z', '08:30:06+0130', '08:30:06-01', '23:59:60Z', '08:30'];
const dateTimes = times.flatMap(time => [`2024-02-29T${time}`, `2024-02-29 ${time}`]);
const urls = [
    'https://u:p@example.com:8080/a?b=c#d',
    'ftp://1.2.3.4',
    'http://10.0.0.1',
    'http://localhost',
    'file:///a/b',
    'a:',
    'http://é.com',
    'data:text/plain;base64,YQ=='
];
const extra: Record<string, string[]> = {
    time: times,
    'iso-time': times,
    'date-time': dateTimes,
    'iso-date-time': dateTimes,
    uri: urls,
    'uri-reference': urls,
    url: urls,
    email: ['A.b+c@Example.COM', 'a@b', 'a@-b.com'],
    regex: ['^a\\Z', '\\-', '\\p{L}', '(?<n>a)'],
    'json-pointer-uri-fragment': ['#', '#/a/0', '#/a%20b/~0~1', '/a'],
    byte: ['YQ==', 'YWI=', 'YWJj', 'YWJj\nYWJj', 'YQ', '-_-_']
};
const others = ['', ' ', 'text', null, true, [], {}, 0, 1.5, 2 ** 31 - 1, 2 ** 31, -(2 ** 31), -(2 ** 31) - 1, 2 ** 53, 2 ** 64, 1e308];

function samples(format: string) {
    const file = new RegExp(`format-${format.replace('iso-', '')}\\.json$`);
    const strings: string[] = [
        ...groups.filter(g => file.test(g.file)).flatMap(g => g.tests.map((t: any) => t.data)),
        ...(extra[format] ?? [])
    ].filter(x => typeof x === 'string');
    const { int, pick, many } = random(1);
    const mutate = (s: string, at = int(0, s.length)) =>
        s.slice(0, at) + pick(['', '', ...'01269aTZ.-+:/@#%~[]{}=_ \n"é']) + s.slice(at + int(0, 1));
    return [...new Set([...others, ...strings, ...many(400, 400, () => mutate(pick(strings) ?? ''))])];
}

const all = (formats: Case['formats']) =>
    formatNames.map((format): Case => ({ dialect: 2020, options: SDK, formats, schema: { format }, data: samples(format) }));
const limits = Object.entries({
    date: ['2024-02-28', '2024-02-29', '2024-03-01'],
    time: ['10:00:00+02:00', '09:00:00Z', '09:00:01Z'],
    'date-time': ['2024-02-29T10:00:00+02:00', '2024-02-29T09:00:00Z', '2025-01-01T00:00:00Z'],
    'iso-time': ['08:00:00', '09:00:00', '10:00:00+02:00'],
    'iso-date-time': ['2024-02-29T08:00:00', '2024-02-29T09:00:00', '2024-03-01T00:00:00'],
    email: ['a@b.co', 'b@b.co']
}).flatMap(([format, data]) =>
    ['formatMinimum', 'formatMaximum', 'formatExclusiveMinimum', 'formatExclusiveMaximum'].map(
        (keyword): Case => ({
            dialect: 2020,
            options: SDK,
            schema: { format, [keyword]: data[1] },
            data: [...data, 1]
        })
    )
);

export const checks = [
    cases('addFormats', all(undefined)),
    cases('addFormats, fast mode', all({ mode: 'fast' })),
    cases('the real ajv-formats plugin', all('plugin')),
    cases('formatMinimum and friends', limits),
    cases(
        'formatMinimum and friends, from the real plugin',
        limits.map(c => ({ ...c, formats: 'plugin' }))
    ),
    script('addFormats options', ({ make, lib: { addFormats } }) => [
        () => addFormats(make()),
        () => Object.keys(addFormats(make()).formats).sort(),
        () => addFormats(make(), ['date']).validate({ type: 'string', format: 'date' }, 'x'),
        () => addFormats(make(), ['date']).compile({ type: 'string', format: 'email' }),
        () => addFormats(make(), { formats: ['date'] }).compile({ type: 'string', format: 'email' }),
        () => addFormats(make(), ['nope']),
        () => addFormats(make(), { keywords: false }).compile({ type: 'string', format: 'date', formatMinimum: '2020-01-01' }),
        () => addFormats(make()).compile({ type: 'string', formatMinimum: '2020-01-01' }),
        () => addFormats(make()).compile({ type: 'string', format: 'iri' }),
        () => make().addFormat('day', addFormats.get('date')).validate({ type: 'string', format: 'day' }, '2023-02-29'),
        () => addFormats.get('nope')
    ])
];
