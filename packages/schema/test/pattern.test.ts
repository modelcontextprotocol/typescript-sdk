import { allowing } from '../src/engine/meter';
import { Ajv2020, safeRegExp } from '../src/index';
import { SchemaValidator } from '../src/provider';

const { raw } = String;
const a = (length: number) => 'a'.repeat(length);
const accepts = (schema: object, data: unknown) => new SchemaValidator().getValidator(schema)(data).valid;

// Fails after enough steps for the matcher to start noting where it has been.
const SLOW_START = '^(?:|){9}[]|';

let seed = 1;
const below = (n: number) => Math.floor(((seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0) / 2 ** 32) * n);
const pick = (choices: string[]) => choices[below(choices.length)]!;
const several = (most: number, make: () => string) => Array.from({ length: below(most + 1) }, make);

const ATOMS = raw`a a b . [ab] [^a] \w \W \p{L} 😀 \ud83d \ud83d\ude00 \u{1F600} \x61 \. [\]\\] \1 \2 \k<n>`.split(' ');
const QUANTIFIERS = ['', '', '', '', '', ...'* + ? *? +? ?? {2} {0} {0,2} {2,} {1,2}?'.split(' ')];

function term(depth: number): string {
    const kind = below(depth > 0 ? 10 : 6);
    if (kind === 0) return pick(['^', '$', raw`\b`]);
    if (kind === 9) return `${pick(['(?=', '(?!', '(?<=', '(?<!'])}${alternatives(depth - 1)})`;
    return (kind < 6 ? pick(ATOMS) : `${pick(['(', '(', '(?:', '(?<n>'])}${alternatives(depth - 1)})`) + pick(QUANTIFIERS);
}

const sequence = (depth: number) => several(3, () => term(depth)).join('');
const alternatives = (depth: number): string => [sequence(depth), ...several(1, () => sequence(depth))].join('|');

test('random patterns match what RegExp matches', () => {
    let compared = 0;
    for (let round = 0; round < 6000; round++) {
        const source = `^(?:${alternatives(2)})${pick(['$', '$', ''])}`;
        let native: RegExp;
        try {
            native = new RegExp(source, 'u');
        } catch {
            expect(() => safeRegExp(source)).toThrow(SyntaxError);
            continue;
        }
        const [plain, noting] = [safeRegExp(source), safeRegExp(SLOW_START + source)];
        for (let i = 0; i < 6; i++, compared++) {
            const text = several(4, () => pick(['a', 'a', 'b', 'b', '.', 'é', '😀', '\ud83d'])).join('');
            const expected = native.test(text);
            if (plain.test(text) !== expected || noting.test(text) !== expected) expect.fail(JSON.stringify([source, text, expected]));
        }
    }
    expect(compared).toBeGreaterThan(10_000);
}, 60_000);

test.each([
    ['b+c', 'abbc', true],
    [raw`\ude00`, '😀', false],
    [raw`(?<=\1(a|b))c`, 'bbc', true],
    [raw`(?<=\1(a|b))c`, 'abc', false],
    [raw`^(?<\u0061>.)\k<a>$`, 'xx', true],
    [raw`a\Bb`, 'ab', true]
])('/%s/ on %j is %s', (source, text, expected) => {
    expect([safeRegExp(source).test(text), new RegExp(source, 'u').test(text)]).toEqual([expected, expected]);
});

test.each([
    ['^(a+)+$', `${a(45)}!`],
    ['^(a|a)*$', `${a(100_000)}!`],
    [raw`^(\w+\s?)*$`, `${'word '.repeat(10_000)}!`],
    ['a+b', a(500_000)],
    [raw`\s+$`, `${' '.repeat(500_000)}x`],
    ['^.*.*.*.*x', a(100_000)]
])('/%s/ gets a verdict although it can match in very many ways', (pattern, text) => {
    expect(accepts({ pattern }, text)).toBe(false);
    expect(accepts({ not: { pattern } }, text)).toBe(true);
    expect(accepts({ patternProperties: { [pattern]: false } }, { [text]: 1 })).toBe(true);
});

test.each([
    [raw`^(a*)*\1b`, a(60)],
    ['^(a{1,5}){1,50}$', `${a(100)}!`],
    ['(?=a*b)', a(200_000)],
    ['(?:(?:){99999}){99999}b', 'a']
])(
    '/%s/ runs out of steps or memory, which no keyword turns into a pass',
    (pattern, text) => {
        expect(() => safeRegExp(pattern).test(text)).toThrow(RangeError);
        for (const schema of [{ pattern }, { not: { pattern } }, { if: { pattern }, then: false }])
            expect(accepts(schema, text)).toBe(false);
        expect(accepts({ patternProperties: { [pattern]: false } }, { [text]: 1 })).toBe(false);
        expect(accepts({ pattern: '^a+$' }, 'aa')).toBe(true);
    },
    30_000
);

test.each(['^[A-Za-z0-9+/]*={0,2}$', '^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$', raw`^(.|\n)*$`])(
    '/%s/ accepts megabytes of text',
    pattern => expect(accepts({ pattern }, a(4_000_000))).toBe(true),
    30_000
);

test.each([
    ['many properties', raw`\p{L}`.repeat(6000)],
    ['many classes that ignore case', `(?i:[${raw`\W`.repeat(16_000)}])`],
    ['many named groups', '(?<n>)|'.repeat(4000)],
    ['deep groups', '('.repeat(16_000) + ')'.repeat(16_000)],
    ['too many characters', a(1_000_000)]
])('a pattern with %s is tested or refused promptly', (_, pattern) => {
    const start = performance.now();
    try {
        safeRegExp(pattern).test('a');
    } catch (error) {
        expect((error as Error).name).toMatch(/^(Range|Syntax)Error$/);
    }
    expect(performance.now() - start).toBeLessThan(2000);
});

test('a schema is refused if its patterns have many references inside many groups', () => {
    const pattern = '('.repeat(8000) + raw`\1`.repeat(8000) + ')'.repeat(8000);
    expect(() => new SchemaValidator().getValidator({ pattern })).toThrow('too complex');
});

test.each([
    [raw`^(\s*([0-9a-zA-Z+/=]){4}\s*)+$`, `${a(76)}\r\n`],
    ['^$|^(?:[0-9a-zA-Z+/]{4})*(?:(?:[0-9a-zA-Z+/]{2}==)|(?:[0-9a-zA-Z+/]{3}=))?$', 'QUJD'],
    [raw`^\S+( \S+)* ?$`, 'plain words ']
])('/%s/ accepts five megabytes', { timeout: 30_000 }, (pattern, unit) => {
    expect(accepts({ pattern }, unit.repeat(5_000_000 / unit.length))).toBe(true);
});

test('a pattern that a schema repeats is paid for once', () => {
    const pattern = `^(?:${'abc|'.repeat(100)}z)$`;
    const properties = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`p${i}`, { pattern: i === 7 ? '^y$' : pattern }]));
    const validate = new SchemaValidator().getValidator({ properties });
    expect([{ p0: 'z', p7: 'y', p1499: 'abc' }, { p7: 'z' }, { p1499: 'y' }].map(data => validate(data).valid)).toEqual([
        true,
        false,
        false
    ]);
});

test('patterns keep working after their programs have been dropped', () => {
    const all = Array.from({ length: 5000 }, (_, i) => safeRegExp(`^[a${String.fromCodePoint(0x4e_00 + i)}]$`));
    for (let round = 0; round < 2; round++) expect(all.every(pattern => pattern.test('a') && !pattern.test('b'))).toBe(true);
}, 30_000);

test.each(['(', raw`\p{Nothing}`, raw`[\p{L}-z]`, '(?ii:a)', '[z-a]', raw`\_`])('/%s/ is a syntax error when it is compiled', pattern => {
    expect(() => new SchemaValidator().getValidator({ pattern })).toThrow('Invalid regular expression');
});

test('the Ajv classes can use it', () => {
    const validate = new Ajv2020({ code: { regExp: safeRegExp } }).compile({ type: 'string', pattern: '^(a+)+$' });
    expect([validate(a(45)), validate(`${a(45)}!`)]).toEqual([true, false]);
    expect(() => safeRegExp('a', '')).toThrow('"u" flag');
});

test.each([
    ['regex', '(?<n>)|'],
    ['uri-template', '{a}']
])('a very long %s is refused, even under not', (format, unit) => {
    expect([accepts({ format }, unit.repeat(500_000)), accepts({ not: { format } }, unit.repeat(500_000))]).toEqual([false, false]);
});

describe('work that leaves no steps behind is counted', () => {
    function unitsOf(task: () => unknown): number {
        const account = { units: 1e8 };
        allowing(account, task);
        return 1e8 - account.units;
    }

    test.each(['(?:)', '()'])('making a program of 1,000 times %s', group => {
        const expression = safeRegExp(group.repeat(1000), 'u');
        expect(unitsOf(() => expression.test(''))).toBeGreaterThan(5000 * group.length);
    });

    test('checking the syntax of many groups', () => {
        expect(unitsOf(() => safeRegExp('()'.repeat(1000), 'u'))).toBeGreaterThan(2 * unitsOf(() => safeRegExp('ab'.repeat(1000), 'u')));
    });

    test('a surrogate against a class with an alternative for each leading surrogate', () => {
        const members = Array.from({ length: 1024 }, (_, i) => String.fromCodePoint(0x1_00_00 + 1024 * i + (i % 1000))).join('');
        const [large, small] = [safeRegExp(`[${members}]`, 'u'), safeRegExp('[ab]', 'u')];
        large.test('');
        small.test('');
        const cost = (text: string) => unitsOf(() => large.test(text)) / unitsOf(() => small.test(text));
        expect(cost('\uD800'.repeat(1000))).toBeGreaterThan(2);
        expect(cost('é'.repeat(1000))).toBe(1);
    });
});

test.each([
    ['(?:a', ')?'],
    ['(a', ')*'],
    ['(?=', ')']
])('groups like %s%s can nest 500 deep, and deeper ones are refused when compiling', (open, close) => {
    const compile = (depth: number) => new SchemaValidator().getValidator({ pattern: open.repeat(depth) + close.repeat(depth) });
    expect(compile(500)('aaa').valid).toBe(true);
    expect(() => compile(501)).toThrow('pattern is too complex');
});

test('many references are refused inside groups that nest no deeper than is allowed', () => {
    const pattern = '('.repeat(500) + raw`\1`.repeat(12_000) + ')'.repeat(500);
    expect(() => new SchemaValidator().getValidator({ pattern })).toThrow('schema is too complex');
});

test('brackets that are escaped, in a class or closed again do not count as nesting', () => {
    const validate = new SchemaValidator().getValidator({ pattern: String.raw`\([(](a)`.repeat(600) });
    expect(validate('((a'.repeat(600)).valid).toBe(true);
});
