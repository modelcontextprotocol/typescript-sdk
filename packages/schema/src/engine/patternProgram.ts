// Turns a regular expression in Unicode mode into a graph of steps. Its syntax has already been checked.
import { charge, meter } from './meter';
import { LARGE } from './rule';

export const RUN = 0;
export const CHOICE = 1;
export const START = 2;
export const END = 3;
export const MATCH = 4;
export const EDGE = 5;
export const LOOK = 6;
export const MARK = 7;
export const COUNT = 8;
export const CLEAR = 9;
export const BELOW = 10;
export const MOVED = 11;
const SAME = 12;

const MAX_STEPS = 50_000;
export const YES = 1;
const NO = 2;

export class Step {
    next: Step = this;
    other: Step = this;
    set: CharSet | null = null;
    // Finds an EDGE, or compares the two characters of a SAME that ignores case.
    native: RegExp | null = null;
    min = 0;
    max = 0;
    register = 0;
    direction = 1;
    negated = false;
    // Its row in the table of visits, or -1 if what follows depends on more than the position.
    row = -1;

    constructor(
        readonly kind: number,
        readonly id: number
    ) {}
}

// One character of a pattern. The native engine is only ever asked about one character, which leaves it nothing to backtrack over.
class CharSet {
    readonly ascii = new Uint8Array(128);
    private readonly literal: number;
    private native: RegExp | undefined;

    constructor(
        private readonly source: string,
        private readonly flags: string
    ) {
        const literal = !flags.includes('i') && /^(?:[^.]|\\\W)$/u.test(source);
        this.literal = literal ? source.codePointAt(source.startsWith('\\') ? 1 : 0)! : -1;
    }

    has(code: number): boolean {
        return code < 128 ? (this.ascii[code] ||= this.ask(code) ? YES : NO) === YES : this.ask(code);
    }

    private ask(code: number): boolean {
        if (this.literal >= 0) return code === this.literal;
        // A large class can have an alternative for each of the 1,024 leading surrogates, and they are tried in turn.
        charge(code < 0xd8_00 ? 2 : 2 + Math.min(this.source.length >> 8, 6));
        return (this.native ??= new RegExp(this.source, this.flags)).test(String.fromCodePoint(code));
    }
}

// The units of work in parsing a class natively, which sorts its members in quadratic time.
export const costOf = (source: string): number =>
    source.length < 64 ? 0 : (source.replaceAll(/\\u(?:\{\w{1,6}\}|\w{4})/g, '.').length ** 2) >> 6;

// At least the bytes that a set takes. Ignoring case is what costs the native engine most.
function weightOf(source: string, flags: string): number {
    const properties = source.split(/\\p/i).length - 1;
    if (flags.includes('i')) return 4000 * source.length + 100 * source.length ** 2 + 1_000_000 * properties;
    return source.length < 3 ? 400 : 4000 + 100 * source.length + 100_000 * properties;
}

const TOKEN =
    /\\(?:[pu]\{[^}]*\}|k<[^>]*>|ud[89ab]..\\ud[c-f]..|u....|x..|c.|[1-9]\d*|.)|\[(?:\\.|[^\\\]])*\]|\((?:\?(?:<?[=!]|<[^>]*>|[ims-]*:))?|./isuy;
const QUANTIFIER = /(?:([*+?])|\{(\d+)(,?)(\d*)\})(\??)/y;

const nameIn = (token: string) =>
    token.slice(3, -1).replaceAll(/\\u(?:\{(\w+)\}|(\w{4}))/g, (_, a, b) => String.fromCodePoint(Number.parseInt(a ?? b, 16)));

interface Part {
    // Whether it may match without taking a character.
    empty: boolean;
    set?: CharSet;
    // Steps are made from last to first. They are pure if only the position decides what they lead to.
    link(next: Step, direction: number, pure: boolean): Step;
}

// The sets that programs share, and roughly the bytes taken by them and the programs.
export const compiled = { sets: new Map<string, CharSet>(), weight: 0 };
export const MAX_WEIGHT = 8_000_000;

export class Program {
    readonly steps: Step[] = [];
    readonly first: Step;
    // Where each group starts and ends, and then what the loops keep. All start at -1.
    readonly registers: number[] = [];
    rows = 0;
    private at = 0;
    private groups = 0;
    private readonly names = new Map<string, number[]>();
    private readonly captures: boolean;

    constructor(private readonly source: string) {
        this.grow(200 + 2 * source.length);
        this.captures = /\\[1-9k]/.test(source);
        const whole = this.alternatives('u');
        while (this.captures && this.registers.length < 2 * this.groups) this.register();
        this.first = whole.link(this.add(MATCH), 1, !this.captures);
    }

    private grow(weight: number): void {
        charge(weight >> 3);
        compiled.weight += weight;
        if (compiled.weight > 2 * MAX_WEIGHT * meter.scale || this.steps.length > MAX_STEPS * meter.scale)
            throw new RangeError('pattern is too complex');
    }

    private add(kind: number, fields?: Partial<Step>): Step {
        this.grow(120);
        const step = Object.assign(new Step(kind, this.steps.length), fields);
        this.steps.push(step);
        return step;
    }

    private register(): number {
        return this.registers.push(-1) - 1;
    }

    private take(expression: RegExp): RegExpExecArray | null {
        expression.lastIndex = this.at;
        const match = expression.exec(this.source);
        if (match) this.at = expression.lastIndex;
        return match;
    }

    // Reads up to and past the end of a group.
    private alternatives(flags: string): Part {
        const options: Part[][] = [[]];
        for (let token; (token = this.take(TOKEN)?.[0]) && token !== ')'; ) {
            this.grow(40);
            const { groups } = this;
            if (token === '|') options.push([]);
            else options.at(-1)!.push(this.quantified(this.atom(token, flags), groups));
        }
        // A group around one character is then repeated as a run, which keeps nothing for each round.
        if (options.length === 1 && options[0]!.length === 1) return options[0]![0]!;
        return {
            empty: options.some(parts => parts.every(part => part.empty)),
            link: (exit, direction, pure) => {
                let other: Step | undefined;
                for (const parts of options.toReversed()) {
                    let next = exit;
                    for (const part of direction > 0 ? parts.toReversed() : parts) next = part.link(next, direction, pure);
                    other = other ? this.add(CHOICE, { next, other, row: pure ? this.rows++ : -1 }) : next;
                }
                return other!;
            }
        };
    }

    private atom(token: string, flags: string): Part {
        if (token.startsWith('(')) return this.group(token, flags);
        if (/^(?:[$^]|\\b)/i.test(token)) {
            const kind = token.length > 1 || flags.includes('m') ? EDGE : token === '^' ? START : END;
            return { empty: true, link: next => this.add(kind, { next, native: kind === EDGE ? new RegExp(token, `${flags}y`) : null }) };
        }
        if (/^\\[1-9k]/.test(token)) return this.backreference(token, flags);
        const key = `${flags}/${token}`;
        let set = compiled.sets.get(key);
        if (!set) {
            charge(4 * costOf(token));
            this.grow(weightOf(token, flags));
            compiled.sets.set(key, (set = new CharSet(token, flags)));
        }
        return { ...this.run(set, 1, 1), set };
    }

    private run(set: CharSet, min: number, max: number): Part {
        return {
            empty: min === 0,
            link: (next, direction, pure) => this.add(RUN, { next, set, min, max, direction, row: pure && min < max ? this.rows++ : -1 })
        };
    }

    private group(token: string, flags: string): Part {
        // A group may leave no step behind, so reading it and its flags is paid for here.
        charge(8 * token.length);
        if (token === '(?:') return this.alternatives(flags);
        if (token.endsWith(':')) {
            const [on, off = ''] = token.slice(2, -1).split('-');
            return this.alternatives([...new Set(flags + on)].filter(flag => !off.includes(flag)).join(''));
        }
        if (/[=!]$/.test(token)) {
            const { link } = this.alternatives(flags);
            const other = () => link(this.add(MATCH), token.includes('<') ? -1 : 1, false);
            return { empty: true, link: next => this.add(LOOK, { next, other: other(), negated: token.endsWith('!') }) };
        }
        const register = 2 * this.groups++;
        if (token !== '(') {
            const name = nameIn(token);
            if (!this.names.get(name)?.push(register)) this.names.set(name, [register]);
        }
        const body = this.alternatives(flags);
        if (!this.captures) return body;
        return {
            empty: body.empty,
            link: (next, direction) =>
                this.add(MARK, { register, next: body.link(this.add(MARK, { register: register + 1, next }), direction, false) })
        };
    }

    private backreference(token: string, flags: string): Part {
        charge(2 * token.length);
        const native = flags.includes('i') ? /^(.)-\1$/isu : null;
        return {
            empty: true,
            link: (next, direction) => {
                // Of groups with one name only one can have matched, and the others stand for nothing.
                const registers = token[1] === 'k' ? this.names.get(nameIn(token))! : [2 * Number(token.slice(1)) - 2];
                for (const register of registers) next = this.add(SAME, { next, register, direction, native });
                return next;
            }
        };
    }

    private quantified(body: Part, firstGroup: number): Part {
        const match = this.take(QUANTIFIER);
        if (!match) return body;
        const [, sign, low, comma, high, lazy] = match;
        const min = Math.min(sign ? Number(sign === '+') : Number(low), LARGE);
        const max = sign === '?' ? 1 : sign || comma ? Math.min(Number(high || LARGE), LARGE) : min;
        if (body.set && !lazy) return this.run(body.set, min, max);
        const { groups } = this;
        const counted = min > (body.empty ? 0 : 1) || (max !== LARGE && sign !== '?');
        const link = (exit: Step, direction: number, pure: boolean) => {
            pure &&= !counted;
            const choice = this.add(CHOICE, { row: pure ? this.rows++ : -1 });
            const register = counted ? this.register() : 0;
            const below = (rounds: number, next: Step, other: Step) => this.add(BELOW, { register, max: rounds - 1, next, other });
            const head = counted ? below(min, exit, below(max, choice, exit)) : choice;
            const again = sign === '?' ? exit : head;
            let round = again;
            // Once there have been enough rounds, one that takes nothing does not count.
            const start = body.empty ? this.register() : 0;
            if (body.empty) round = this.add(MOVED, { register: start, next: again });
            if (body.empty && counted) round = below(min + 1, again, round);
            round = body.link(round, direction, pure);
            if (body.empty) round = this.add(MARK, { register: start, next: round });
            if (this.captures) round = this.add(CLEAR, { min: 2 * firstGroup, max: 2 * groups, next: round });
            if (counted) round = head.next = this.add(COUNT, { register, next: round });
            [choice.next, choice.other] = lazy ? [exit, round] : [round, exit];
            return counted ? this.add(CLEAR, { min: register, max: register + 1, next: head }) : min > 0 ? round : choice;
        };
        return { empty: min === 0 || body.empty, link };
    }
}
