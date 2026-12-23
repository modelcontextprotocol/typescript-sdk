// The formats of ajv-formats, in linear time. They follow the RFCs, except where ajv-formats is seen to accept or reject otherwise.
import { charge, meter } from './engine/meter';

type Test = (text: string) => boolean;
type Compare = (a: string, b: string) => number | undefined;

/** A format, in the shapes that `addFormat` takes. */
export type BuiltInFormat = true | Test | { validate: Test; compare: Compare } | { type: 'number'; validate: (value: number) => boolean };
export type FormatMode = 'fast' | 'full';
export type FormatName = keyof typeof fullFormats;

const { raw } = String;

// Matches a whole string. The expression is built on first use.
function whole(source: string, flags = 'i'): Test {
    let pattern: RegExp | undefined;
    return text => (pattern ??= new RegExp(`^(?:${source})$`, flags)).test(text);
}

// Pays for work that takes many times the memory of a text. A metered call cannot afford that for a long one.
const chargeHeavily = ({ length }: string) => charge(length > 16_384 * meter.scale ? 1e9 * meter.scale : 64 + 8 * length);

// ---- Dates and times ----

const SEPARATOR = /[t\s]/i;
const DATE = /^(\d{4})-(\d\d)-(\d\d)$/;
const TIME = /^(\d\d):(\d\d):(\d\d(?:\.\d+)?)(z|([+-])(\d\d)(?::?(\d\d))?)?$/i;

function date(text: string): boolean {
    charge(32);
    const [, year = 0, month = 0, day = 0] = DATE.exec(text)?.map(Number) ?? [];
    const february = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
    return month >= 1 && month <= 12 && day >= 1 && day <= (month === 2 ? february : 30 + ((month + (month >> 3)) & 1));
}

function time(text: string, zoned: boolean): boolean {
    charge(32);
    const parts = TIME.exec(text);
    if (!parts || (zoned && !parts[4])) return false;
    const [hour = 0, minute = 0, second = 0, zoneHour = 0, zoneMinute = 0] = [1, 2, 3, 6, 7].map(i => Number(parts[i] ?? 0));
    if (zoneHour > 23 || zoneMinute > 59) return false;
    if (hour < 24 && minute < 60 && second < 60) return true;
    // Anything else must fall in the last minute of a UTC day, which may have a leap second.
    const sign = parts[5] === '-' ? -1 : 1;
    const utcMinute = minute - sign * zoneMinute;
    const utcHour = hour - sign * zoneHour - (utcMinute < 0 ? 1 : 0);
    return second < 61 && (utcHour === 23 || utcHour === -1) && (utcMinute === 59 || utcMinute === -1);
}

const USUAL_DATE = raw`\d{4}-(?:(?:0[1-9]|1[0-2])-(?:0[1-9]|1\d|2[0-8])|(?:0[13-9]|1[0-2])-(?:29|30)|(?:0[13578]|1[02])-31)`;
const USUAL_TIME = raw`(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-][01]\d:[0-5]\d)`;

function dateTime(zoned: boolean): Test {
    const usual = whole(`${USUAL_DATE}T${USUAL_TIME}${zoned ? '' : '?'}`, '');
    return text => usual(text) || (SEPARATOR.test(text.charAt(10)) && date(text.slice(0, 10)) && time(text.slice(11), zoned));
}

const usualDate = whole(USUAL_DATE, '');

// A comparison gives undefined, which passes, for what it cannot order. As in ajv-formats, that includes the epoch itself.
const compareText: Compare = (a, b) => (a && b ? Number(a > b) - Number(a < b) : undefined);
const compareInstants: Compare = (a, b) => (Date.parse(a) && Date.parse(b) ? Date.parse(a) - Date.parse(b) : undefined);
const compareTimes: Compare = (a, b) => compareInstants(`2000-01-01T${a}`, `2000-01-01T${b}`);
const clockOf = (text: string) => TIME.exec(text)?.slice(1, 4).join('') ?? '';
const compareClocks: Compare = (a, b) => compareText(clockOf(a), clockOf(b));

function compareDaysThenTimes(a: string, b: string): number | undefined {
    const [dayA = '', timeA = ''] = a.split(SEPARATOR, 2);
    const [dayB = '', timeB = ''] = b.split(SEPARATOR, 2);
    const order = compareText(dayA, dayB);
    return order === 0 ? compareTimes(timeA, timeB) : order;
}

const ordered = (validate: Test, compare: Compare) => ({ validate, compare });

// ---- Addresses ----

const OCTET = raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
const ipv4 = whole(raw`(?:${OCTET}\.){3}${OCTET}`);
const paddedIpv4 = whole(raw`(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\.(?!$)|$)){4}`);
const hextet = whole(raw`[\da-f]{1,4}`);

function ipv6(text: string, embedded: Test): boolean {
    if (text.length > 45) return false;
    charge(24 + 2 * text.length);
    const last = text.lastIndexOf(':') + 1;
    const halves = (embedded(text.slice(last)) ? `${text.slice(0, last)}0:0` : text).split('::');
    const groups = halves.flatMap(half => (half ? half.split(':') : []));
    return groups.every(group => hextet(group)) && (halves.length === 1 ? groups.length === 8 : halves.length === 2 && groups.length < 8);
}

const BAD_PERCENT = /%(?![\da-f]{2})/i;
const BAD_TILDE = /~(?![01])/;
const SCHEME = raw`[a-z][a-z\d+.-]*:`;
const uriChar = (more: string) => raw`[\w.~!$&'()*+,;=${more}-]`;
const futureAddress = whole(raw`v[\da-f]+\.${uriChar(':')}+`);

function uri(start: string, quote: string): Test {
    const literal = raw`//?(?:${uriChar(':%')}*@)?\[[^\]]+\](?::\d*)?(?![^/?#])`;
    const shape = whole(`${start}(?:${literal})?${uriChar(`:@/?%${quote}`)}*(?:#${uriChar(`:@/?%${quote}`)}*)?`);
    const usual = whole(`${start}${uriChar(':@/?')}*`);
    return text => {
        if (usual(text)) return true;
        charge(4 + (text.length >> 1));
        if (!shape(text) || (text.includes('%') && BAD_PERCENT.test(text))) return false;
        const address = text.includes('[') && text.slice(text.indexOf('[') + 1, text.indexOf(']'));
        return !address || ipv6(address, paddedIpv4) || futureAddress(address);
    };
}

const WEB_SCHEME = /^(?:https?|ftp):\/\//iu;
const PRIVATE_NETWORK = /^(?:10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./;
const unicast = whole(raw`(?:22[0-3]|2[01]\d|1\d\d|[1-9]\d?)(?:\.(?:${OCTET}|0\d)){2}\.(?!0|255)${OCTET}`);
const domain = whole(raw`(?![.-]|.*[.-]{2})[a-z\d.\u00A1-\uFFFF-]+\.[a-z\u00A1-\uFFFF]{2,}`, 'is');

// A web address with a public host. Anything may come before an "@", so the host is looked for after each one.
function url(text: string): boolean {
    const rest = text.replace(WEB_SCHEME, '');
    if (rest === text) return false;
    charge(16 + rest.length);
    const firstSpace = (rest + ' ').search(/\s/);
    const lastSpace = rest.search(/\s\S*$/);
    for (const { 0: found, 1: host = '', index } of rest.matchAll(/(?<![^@])([^@/:]+)(?::\d{2,5})?(?=\/|$)/g)) {
        charge(16);
        if (index === 1 || index > firstSpace || index + found.length <= lastSpace) continue;
        if (unicast(host) ? !PRIVATE_NETWORK.test(host) : domain(host) && !/[\u{10000}-\u{10FFFF}]/u.test(host)) return true;
    }
    return false;
}

const LOCAL_PART = raw`[\w!#$%&'*+/=?^\u0060{|}~.-]+`;
const LABEL = raw`[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?`;
const label = whole(LABEL);
const emailShape = whole(raw`${LOCAL_PART}@[a-z\d][a-z\d-]*\.[a-z\d.-]*[a-z\d]`);
const usualEmail = whole(raw`[\w+-]+(?:\.[\w+-]+)*@[a-z\d]+(?:-[a-z\d]+)*\.[a-z\d]+(?:[.-][a-z\d]+)*`, '');
const looseEmailShape = whole(raw`${LOCAL_PART}@[a-z\d.-]+`);

// ---- Other text ----

const OPERATOR = /^[+#./;?&=,!@|]/;
const variable = whole(raw`[\w%]+(?::[1-9]\d{0,3}|\*)?`);
const literals = whole(raw`[^\0- "'<>\\^\u0060{|}]*`);

const usualTemplate = whole(raw`[\w.:/?&=-]*(?:\{[+?]?\w+\}[\w.:/?&=-]*){0,8}`, '');

function uriTemplate(text: string): boolean {
    if (usualTemplate(text)) return true;
    chargeHeavily(text);
    // Splitting puts the expressions at the odd positions.
    const parts = text.split(/\{([^{}]*)\}/);
    return (
        !BAD_PERCENT.test(text) &&
        parts.every((part, i) =>
            i % 2 === 0
                ? literals(part)
                : part
                      .replace(OPERATOR, '')
                      .split(',')
                      .every(name => variable(name))
        )
    );
}

function regex(text: string): boolean {
    // Other languages read \Z as the end of the text, where JavaScript would read a letter.
    if (/[^\\]\\Z/.test(text)) return false;
    chargeHeavily(text);
    // Parsing a class takes quadratic time.
    charge(Math.min(Math.floor(text.length ** 2 / 64), 1e9 * meter.scale));
    try {
        return Boolean(new RegExp(text));
    } catch {
        charge(400);
        return false;
    }
}

const BASE64_LINE = /^[A-Za-z\d+/]*={0,2}$/gm;

// As in ajv-formats, any one line is enough, even an empty one.
function byte(text: string): boolean {
    charge(2 + (text.length >> 2));
    BASE64_LINE.lastIndex = 0;
    for (let line; (line = BASE64_LINE.exec(text)); charge(4)) if (line[0].length % 4 === 0) return true;
    return false;
}

const fragmentShape = whole(`#(?:/${uriChar(':@/%')}*)?`);
const numeric = (validate: (value: number) => boolean) => ({ type: 'number' as const, validate });

/** The default mode of ajv-formats. */
export const fullFormats = {
    date: ordered(text => usualDate(text) || date(text), compareText),
    time: ordered(text => time(text, true), compareTimes),
    'date-time': ordered(dateTime(true), compareInstants),
    'iso-time': ordered(text => time(text, false), compareClocks),
    'iso-date-time': ordered(dateTime(false), compareDaysThenTimes),
    duration: whole(raw`P(?:\d+W|(?=.)(?:\d+Y)?(?:\d+M)?(?:\d+D)?(?:T(?=.)(?:\d+H)?(?:\d+M)?(?:\d+S)?)?)`, ''),
    uri: uri(`${SCHEME}(?=[^?#])`, ''),
    'uri-reference': uri(`(?:${SCHEME})?`, '"'),
    'uri-template': uriTemplate,
    url,
    email: (text: string) =>
        (text.length < 255 && usualEmail(text)) ||
        (text.includes('@') && emailShape(text) && !/^\.|\.[.@]/.test(text) && !/\.-|-\./.test(text.slice(text.indexOf('@')))),
    hostname: whole(raw`(?=.{1,253}\.?$)${LABEL}(?:\.${LABEL})*\.?`),
    ipv4,
    ipv6: (text: string) => ipv6(text, ipv4),
    regex,
    // Spelling out the digits is three times as fast as counting them.
    uuid: whole('(?:urn:uuid:)?xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'.replaceAll('x', '[0-9a-f]')),
    'json-pointer': (text: string) => (text === '' || text[0] === '/') && !BAD_TILDE.test(text),
    'json-pointer-uri-fragment': (text: string) => fragmentShape(text) && !BAD_PERCENT.test(text) && !BAD_TILDE.test(text),
    'relative-json-pointer': (text: string) => /^(?:0|[1-9]\d*)(?:#?$|\/)/.test(text) && !BAD_TILDE.test(text),
    byte,
    int32: numeric(value => Math.imul(value, 1) === value),
    int64: numeric(Number.isInteger),
    float: numeric(() => true),
    double: numeric(() => true),
    password: true,
    binary: true
} satisfies Record<string, BuiltInFormat>;

const LOOSE_DATE = raw`\d{4}-[01]\d-[0-3]\d`;
const LOOSE_TIME = raw`(?:[0-2]\d:[0-5]\d:[0-5]\d|23:59:60)(?:\.\d+)?(?:z|[+-]\d\d(?::?\d\d)?)`;

/** The "fast" mode of ajv-formats, which checks the shape of a few formats and not their ranges. */
export const fastFormats: Record<FormatName, BuiltInFormat> = {
    ...fullFormats,
    date: ordered(whole(LOOSE_DATE), compareText),
    time: ordered(whole(LOOSE_TIME), compareTimes),
    'date-time': ordered(whole(`${LOOSE_DATE}t${LOOSE_TIME}`), compareInstants),
    'iso-time': ordered(whole(`${LOOSE_TIME}?`), compareClocks),
    'iso-date-time': ordered(whole(raw`${LOOSE_DATE}[t\s]${LOOSE_TIME}?`), compareDaysThenTimes),
    uri: whole(raw`${SCHEME}\S*`),
    'uri-reference': whole(raw`(?!\\)[^\s#]*(?:#[^\s\\]*)?`),
    email: text =>
        looseEmailShape(text) &&
        text
            .slice(text.indexOf('@') + 1)
            .split('.')
            .every(part => label(part))
};

export const formatNames = Object.keys(fullFormats) as FormatName[];
