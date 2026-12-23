// Every pattern here must run in linear time: the strings are untrusted.
// The `plain*` patterns are fast paths that accept only a common subset of their format.

const DATE =
    String.raw`(?:\d{4}-(?:(?:0[1-9]|1[0-2])-(?:0[1-9]|1\d|2[0-8])|(?:0[13-9]|1[0-2])-(?:29|30)|(?:0[13578]|1[02])-31)` +
    String.raw`|(?:\d\d(?:0[48]|[2468][048]|[13579][26])|(?:[02468][048]|[13579][26])00)-02-29)`;
const TIME = String.raw`(?:[01]\d|2[0-3]):[0-5]\d:(?:[0-5]\d|60)(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)`;
const date = new RegExp(`^${DATE}$`);
const time = new RegExp(`^${TIME}$`);
const dateTime = new RegExp(`^${DATE}[Tt]${TIME}$`);
const duration = /^P(?!$)(?:\d+W|(?:\d+Y(?:\d+M(?:\d+D)?)?|\d+M(?:\d+D)?|\d+D)?(?:T(?:\d+H(?:\d+M(?:\d+S)?)?|\d+M(?:\d+S)?|\d+S))?)$/;
const SIX = 0x36;
const minutes = (hhmm: string) => +hhmm.slice(0, 2) * 60 + +hhmm.slice(3, 5);

// Second 60 exists only at 23:59 UTC.
function isLeapSecond(s: string): boolean {
    const offset = /z$/i.test(s) ? 0 : minutes(s.slice(-5)) * (s.at(-6) === '-' ? -1 : 1);
    return (minutes(s) - offset + 1440) % 1440 === 1439;
}

const ipv4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const hexGroups = /^(?:[\dA-Fa-f]{1,4}(?::[\dA-Fa-f]{1,4})*)?$/;

function ipv6(s: string): boolean {
    if (s.length > 45) return false;
    if (s.includes('.')) {
        const tail = s.lastIndexOf(':') + 1;
        if (!ipv4.test(s.slice(tail))) return false;
        s = s.slice(0, tail) + '0:0';
    }
    let groups = 0;
    for (let i = 0; i < s.length; i++) if (s[i] !== ':' && (i === 0 || s[i - 1] === ':')) groups++;
    const gap = s.indexOf('::');
    if (gap === -1) return groups === 8 && hexGroups.test(s);
    return groups < 8 && hexGroups.test(s.slice(0, gap)) && hexGroups.test(s.slice(gap + 2));
}

const CHAR = String.raw`-\w.~!$&'()*+,;=%`;
const SCHEME = String.raw`[A-Za-z][A-Za-z\d+.-]*:`;
const AUTHORITY = String.raw`(?:[${CHAR}:]*@)??(?:[${CHAR}]*|\[[${CHAR}:]+\])(?::\d*)?`;
const REST = `(?://${AUTHORITY}(?![^/?#])|(?!//))[${CHAR}:@/?]*(?:#[${CHAR}:@/?]*)?$`;
const absolute = new RegExp(`^${SCHEME}${REST}`);
const reference = new RegExp(`^(?:${SCHEME}|(?![^/?#:]*:))${REST}`);
const plainUrl = /^https?:\/\/[\w.-]+(?:\/[\w./?&=-]*)?$/;
const badEscape = /%(?![\dA-Fa-f]{2})/;
const ipFuture = /^v[\da-f]+\.[^%]+$/i;
const ucsChar = /[\u00A0-\uD7FF\uF900-\uFDCF\uFDF0-\uFFEF\u{10000}-\u{DFFFF}\u{E1000}-\u{EFFFF}]/gu;
const privateUse = /[\uE000-\uF8FF\u{F0000}-\u{10FFFD}]/gu;

function isUri(s: string, shape: RegExp): boolean {
    if (plainUrl.test(s)) return true;
    if (!shape.test(s) || badEscape.test(s)) return false;
    const open = s.indexOf('[');
    if (open === -1) return true;
    const literal = s.slice(open + 1, s.indexOf(']'));
    return ipv6(literal) || ipFuture.test(literal);
}

// An IRI's extra characters are allowed exactly where a URI allows a percent escape.
function iriToUri(s: string): string {
    return s
        .replaceAll(ucsChar, '%00')
        .replace(/^([^?#]*)(\?[^#]*)/, (_, head: string, query: string) => head + query.replaceAll(privateUse, '%00'));
}

const plainTemplate = /^[\w.:/?&=-]*(?:\{[+#./;?&]?\w+(?:,\w+)*\*?\}[\w.:/?&=-]*)*$/;
const templateLiteral = /^[!\u0023-\u003B=\u003F-\u005B\]_a-z~]*$/;
const templateVariable = /^(?!\.)[\w.%]+(?<!\.)(?::[1-9]\d{0,3}|\*)?$/;
const isVariable = (name: string) => templateVariable.test(name) && !name.includes('..');
const isLiteral = (text: string) => templateLiteral.test(text.replaceAll(ucsChar, '').replaceAll(privateUse, ''));

function uriTemplate(s: string): boolean {
    if (s.length < 2048 && plainTemplate.test(s)) return true;
    const parts = s.split(/\{[+#./;?&]?([^{}]*)\}/);
    return !badEscape.test(s) && parts.every((part, i) => (i % 2 ? part.split(',').every(name => isVariable(name)) : isLiteral(part)));
}

const plainHostname = /^[A-Za-z\d]+(?:[.-][A-Za-z\d]+)*$/;
const asciiLabel = /^(?!-)[A-Za-z\d-]{1,63}(?<!-)$/;

const RTL = '(?:(?=\\p{L})[\u0590-\u08FF]|[\u0660-\u0669])';

// RFC 5892 and 5893. Built on first use, because Unicode property classes are slow to parse.
const idnaRules = () => ({
    allowed: new RegExp(
        '^(?!\\p{M})[-\\p{L}\\p{Nd}\\p{Mn}\\p{Mc}\\p{Join_Control}\u00B7\u0375\u05F3\u05F4\u06FD\u06FE\u0F0B\u3007\u30FB]+$',
        'u'
    ),
    violation: new RegExp(
        '^-|-$|^..--|\u302E|\u302F|[\u0640\u07FA\u3031-\u3035\u303B]|(?<!l)\u00B7|\u00B7(?!l)|\u0375(?!\\p{sc=Grek})' +
            '|(?<!\\p{sc=Hebr})[\u05F3\u05F4]|(?<![\\p{M}\\p{Lo}\\p{sc=Adlm}])\u200C' +
            `|^(?=.*${RTL}).*(?![\u0590-\u08FF])[\\p{Ll}\\p{Lo}]|^(?=.*[\u0660-\u0669]).*[\\d\u06F0-\u06F9]` +
            '|^(?=.*\u30FB)[^\\p{sc=Hira}\\p{sc=Kana}\\p{sc=Hani}]*$',
        'u'
    ),
    rightToLeft: new RegExp(RTL, 'u'),
    digitFirst: new RegExp(String.raw`\.\p{Nd}`, 'u')
});
let idna: ReturnType<typeof idnaRules> | undefined;

// RFC 3492, for labels that the URL parser has already accepted.
function decodePunycode(s: string): string {
    const split = s.lastIndexOf('-');
    const out = [...s].slice(0, Math.max(split, 0));
    for (let at = split + 1, code = 128, bias = 72, i = 0; at < s.length; i++) {
        const start = i;
        for (let weight = 1, k = 36; ; k += 36) {
            const digit = (Number.parseInt(s.charAt(at++), 36) + 26) % 36;
            const threshold = Math.min(Math.max(k - bias, 1), 26);
            i += digit * weight;
            if (!(digit >= threshold)) break;
            weight *= 36 - threshold;
        }
        const size = out.length + 1;
        let delta = Math.floor((i - start) / (start ? 2 : 700));
        delta += Math.floor(delta / size);
        for (bias = 0; delta > 455; bias += 36) delta = Math.floor(delta / 35);
        bias += Math.floor((36 * delta) / (delta + 38));
        code += Math.floor(i / size);
        out.splice((i %= size), 0, String.fromCodePoint(code));
    }
    return out.join('');
}

// The URL parser brings the Unicode tables for mapping, bidi and joiners. ".x" stops it seeing an IP.
const toAscii = (host: string) => new URL(`http://${host}.x`).hostname.slice(0, -2);

function idnHostname(s: string): boolean {
    if (s.length > 1024 || /[^-.A-Za-z\d\u0080-\uFFFF]/.test(s)) return false;
    idna ??= idnaRules();
    try {
        const ascii = toAscii(s);
        if (ascii.length > 253) return false;
        let decoded = '';
        for (let label of ascii.split('.')) {
            if (!asciiLabel.test(label)) return false;
            if (label.startsWith('xn--')) {
                const unicode = decodePunycode(label.slice(4));
                if (toAscii(unicode) !== label || !idna.allowed.test(unicode) || idna.violation.test(unicode)) return false;
                label = unicode;
            }
            decoded += '.' + label;
        }
        return !(idna.rightToLeft.test(decoded) && idna.digitFirst.test(decoded));
    } catch {
        return false;
    }
}

function hostname(s: string): boolean {
    return (s.length < 64 && plainHostname.test(s)) || (/^[\w.-]+$/.test(s) && idnHostname(s));
}

const plainEmail = /^[\w+-]+(?:\.[\w+-]+)*@[A-Za-z\d]+(?:[.-][A-Za-z\d]+)*$/;
const localPart = /^(?:[-\w!#$%&'*+/=?^`{|}~]+(?:\.[-\w!#$%&'*+/=?^`{|}~]+)*|"(?:[ !\u0023-\u005B\u005D-\u007E]|\\[ -~])*")$/;

function isEmail(s: string, international: boolean): boolean {
    if (s.length < 66 && plainEmail.test(s)) return true;
    const at = s.lastIndexOf('@');
    if (at === -1 || at > 64) return false;
    const local = s.slice(0, at);
    const domain = s.slice(at + 1);
    if (!localPart.test(international ? local.replaceAll(/[\u0080-\uFFFF]/g, 'x') : local)) return false;
    const literal = /^\[(IPv6:)?(.*)\]$/i.exec(domain);
    if (literal) return literal[1] ? ipv6(literal[2]!) : ipv4.test(literal[2]!);
    return international ? idnHostname(domain) : hostname(domain);
}

// Parsing a Unicode property takes time and memory for each use, so each is checked once, alone.
function withoutProperties(s: string): string {
    const seen = new Set<string>();
    return s.replaceAll(/\\(?:\\|[Pp]\{[\w=]+\})/g, escape => {
        if (escape === '\\\\') return escape;
        if (!seen.has(escape)) new RegExp(escape, 'u');
        seen.add(escape);
        return String.raw`\w`;
    });
}

function regex(s: string): boolean {
    try {
        new RegExp(withoutProperties(s), 'u');
        return true;
    } catch {
        return false;
    }
}

const HEX4 = String.raw`[\dA-Fa-f]`.repeat(4);
const uuid = new RegExp(`^${HEX4}${`${HEX4}-`.repeat(4)}${HEX4.repeat(3)}$`);
const badTilde = /~(?![01])/;
const relativePointer = /^(?:0|[1-9]\d*)(?:\/|#?$)/;

/** Every format that JSON Schema 2020-12 defines. Pass as `options.formats` to assert them. */
export const formats: Record<string, (value: string) => boolean> = {
    // eslint-disable-next-line unicorn/prefer-code-point -- reads UTF-16 units
    'date-time': s => dateTime.test(s) && (s.charCodeAt(17) !== SIX || isLeapSecond(s.slice(11))),
    date: s => date.test(s),
    // eslint-disable-next-line unicorn/prefer-code-point -- reads UTF-16 units
    time: s => time.test(s) && (s.charCodeAt(6) !== SIX || isLeapSecond(s)),
    duration: s => duration.test(s),
    email: s => isEmail(s, false),
    'idn-email': s => isEmail(s, true),
    hostname,
    'idn-hostname': idnHostname,
    ipv4: s => ipv4.test(s),
    ipv6,
    uri: s => isUri(s, absolute),
    'uri-reference': s => isUri(s, reference),
    iri: s => isUri(iriToUri(s), absolute),
    'iri-reference': s => isUri(iriToUri(s), reference),
    'uri-template': uriTemplate,
    uuid: s => uuid.test(s),
    'json-pointer': s => s === '' || (s[0] === '/' && !badTilde.test(s)),
    'relative-json-pointer': s => relativePointer.test(s) && !badTilde.test(s),
    regex
};
