// Regular expressions whose time and memory are limited: a backtracking matcher that counts its steps and avoids repeating them.
import { charge, meter } from './meter';
import type { Step } from './patternProgram';
import {
    BELOW,
    CHOICE,
    CLEAR,
    compiled,
    costOf,
    COUNT,
    EDGE,
    END,
    LOOK,
    MARK,
    MATCH,
    MAX_WEIGHT,
    MOVED,
    Program,
    RUN,
    START,
    YES
} from './patternProgram';
import { LARGE } from './rule';

const MAX_LENGTH = 32_768;
const MAX_NAMES = 1000;
// A program is made by recursion at its first test, when some of the stack is in use already.
const MAX_DEPTH = 500;
// Even outside a metered call, a test gets only this many steps, and this many more for each character.
const FREE_STEPS = 5_000_000;
const STEPS_PER_CHARACTER = 32;
const BATCH = 1024;
// These come to 24 MB, or half that for a text under 1 MB, and 8 MB. They last for one test.
const MAX_ENTRIES = 1 << 21;
const MAX_VISITS = 1 << 26;

// An entry is a step to resume, its position and how far it can give back, or the complement of a register and its old value.
const SMALL_STACK = /* @__PURE__ */ new Int32Array(3 << 8);

// Nothing that a test calls can start another.
const state = {
    text: '',
    program: null as Program | null,
    stack: SMALL_STACK,
    visits: null as Int32Array | null,
    unpaid: 0,
    paid: 0
};

function pay(): void {
    const { text, unpaid } = state;
    state.paid += unpaid;
    state.unpaid = 0;
    charge(unpaid);
    if (state.paid > meter.scale * (FREE_STEPS + STEPS_PER_CHARACTER * text.length)) throw new RangeError('pattern takes too many steps');
    const size = state.program!.rows * (text.length + 1);
    if (state.visits !== null || state.paid < text.length >> 1 || size > MAX_VISITS * Math.min(meter.scale, 16)) return;
    state.unpaid = size >> 8;
    state.visits = new Int32Array((size >> 5) + 1);
}

// Notes a visit, and says whether there was one before. Whatever follows from that one has failed or is still to be tried.
function revisits({ row }: Step, at: number): boolean {
    const { visits } = state;
    if (visits === null || row < 0) return false;
    const index = row * (state.text.length + 1) + at;
    const word = visits[index >> 5]!;
    return (visits[index >> 5] = word | (1 << index)) === word;
}

function push(top: number, id: number, value: number, floor: number): number {
    if (top === state.stack.length) {
        const most = 3 * Math.ceil(Math.min(Math.max(state.text.length, MAX_ENTRIES / 2), MAX_ENTRIES) * meter.scale);
        if (top >= most) throw new RangeError('pattern takes too much memory');
        const larger = new Int32Array(Math.min(top * 4, most));
        larger.set(state.stack);
        state.stack = larger;
    }
    const { stack } = state;
    stack[top] = id;
    stack[top + 1] = value;
    stack[top + 2] = floor;
    return top + 3;
}

function store(top: number, registers: number[], register: number, value: number): number {
    const old = registers[register]!;
    registers[register] = value;
    return old === value ? top : push(top, ~register, old, 0);
}

// The code point after a position or before it, or -1 at the edge of the text.
function codeAt(text: string, at: number, direction: number): number {
    if (direction > 0) return at < text.length ? text.codePointAt(at)! : -1;
    const pair = at > 1 ? text.codePointAt(at - 2)! : 0;
    return pair > 0xff_ff ? pair : at > 0 ? text.codePointAt(at - 1)! : -1;
}

const width = (code: number, direction: number) => (code > 0xff_ff ? 2 * direction : direction);

// The position after one character of a run, or -1.
function advance({ set, direction }: Step, text: string, at: number): number {
    const code = codeAt(text, at, direction);
    return code >= 0 && set!.has(code) ? at + width(code, direction) : -1;
}

// False if a step would fail at once, so that it need not be kept as an alternative.
function mayStart(step: Step, text: string, at: number): boolean {
    if (step.kind === RUN) return step.min === 0 || advance(step, text, at) >= 0;
    return step.kind === END ? at === text.length : step.kind !== START || at === 0;
}

// Takes characters until there are `most`. Returns the position after them, or -1 if that many are needed and there are fewer.
function take(step: Step, text: string, at: number, most: number, needed: boolean): number {
    const noted = !needed && state.visits !== null && step.max === LARGE;
    const { ascii } = step.set!;
    for (let next; most > 0; most--, at = next) {
        if (step.direction > 0 && !noted) {
            const from = at;
            const end = Math.min(text.length, at + most);
            for (let code; at < end && (code = text.codePointAt(at)!) < 128 && ascii[code] === YES; ) at++;
            state.unpaid += (at - from) >> 3;
            if ((most -= at - from) === 0) break;
        }
        next = advance(step, text, at);
        if (next < 0 || (noted && revisits(step, next))) return needed ? -1 : at;
        state.unpaid++;
    }
    return at;
}

// The position after the text that a group took, or -1 if that text is not here.
function repeat({ register, direction, native }: Step, text: string, at: number, registers: number[]): number {
    const [opened, closed] = [registers[register]!, registers[register + 1]!];
    if (closed < 0) return at;
    const end = direction > 0 ? Math.max(opened, closed) : Math.min(opened, closed);
    for (let from = opened + closed - end; from !== end; ) {
        const wanted = codeAt(text, from, direction);
        const code = codeAt(text, at, direction);
        state.unpaid += native && code !== wanted ? 8 : 1;
        if (code !== wanted && (code < 0 || !native?.test(String.fromCodePoint(wanted, 45, code)))) return -1;
        from += width(wanted, direction);
        at += width(code, direction);
    }
    return at;
}

// Once a lookaround has matched, its alternatives are dropped, but its changes to registers still have to be undone later.
function commit(base: number, top: number): number {
    const { stack } = state;
    state.unpaid += (top - base) >> 2;
    let kept = base;
    for (let i = base; i < top; i += 3) if (stack[i]! < 0) kept = push(kept, stack[i]!, stack[i + 1]!, 0);
    return kept;
}

// Returns the height of the stack on a match, and otherwise -1, with the registers as they were.
function match(program: Program, step: Step, text: string, at: number, base: number): number {
    const { steps, registers } = program;
    let top = base;
    for (;;) {
        if (++state.unpaid > BATCH) pay();
        let { next } = step;
        switch (step.kind) {
            case RUN: {
                const { min, max } = step;
                const floor = min === 0 ? at : min === 1 ? advance(step, text, at) : take(step, text, at, min, true);
                at = floor < 0 || min === max ? floor : revisits(step, floor) ? -1 : take(step, text, floor, max - min, false);
                if (at >= 0 && at !== floor && (next.kind !== END || step.direction < 0)) top = push(top, step.id, at, floor);
                break;
            }
            case CHOICE: {
                if (revisits(step, at)) at = -1;
                else if (!mayStart(next, text, at)) next = step.other;
                else if (mayStart(step.other, text, at)) top = push(top, step.other.id, at, -1);
                break;
            }
            case START:
            case END: {
                if (at !== (step.kind === END ? text.length : 0)) at = -1;
                break;
            }
            case MATCH: {
                return top;
            }
            case EDGE: {
                step.native!.lastIndex = at;
                state.unpaid += 2;
                if (!step.native!.test(text)) at = -1;
                break;
            }
            case LOOK: {
                const height = match(program, step.other, text, at, top);
                if (height >= 0) top = commit(top, height);
                if (height >= 0 === step.negated) at = -1;
                break;
            }
            case MARK:
            case COUNT: {
                top = store(top, registers, step.register, step.kind === MARK ? at : registers[step.register]! + 1);
                break;
            }
            case CLEAR: {
                for (let register = step.min; register < step.max; register++) top = store(top, registers, register, -1);
                state.unpaid += (step.max - step.min) >> 1;
                break;
            }
            case BELOW: {
                if (registers[step.register]! >= step.max) next = step.other;
                break;
            }
            case MOVED: {
                if (registers[step.register] === at) at = -1;
                break;
            }
            default: {
                at = repeat(step, text, at, registers);
            }
        }
        while (at < 0) {
            if (top === base) return -1;
            const { stack } = state;
            top -= 3;
            const id = stack[top]!;
            if (id < 0) {
                registers[~id] = stack[top + 1]!;
                continue;
            }
            next = steps[id]!;
            at = stack[top + 1]!;
            const floor = stack[top + 2]!;
            if (floor < 0) break;
            const back = -next.direction;
            next = next.next;
            do {
                at += width(codeAt(text, at, back), back);
                state.unpaid++;
            } while (at !== floor && !mayStart(next, text, at));
            if (at !== floor) top = push(top, id, at, floor);
        }
        step = next;
    }
}

function search(program: Program, text: string): boolean {
    const { first, registers } = program;
    for (let i = 0; i < registers.length; i++) registers[i] = -1;
    state.unpaid = registers.length >> 3;
    if (first.kind === START) return match(program, first.next, text, 0, 0) >= 0;
    for (let at = 0; at <= text.length; at += width(codeAt(text, at, 1), 1)) {
        if (mayStart(first, text, at) && match(program, first, text, at, 0) >= 0) return true;
        state.unpaid++;
    }
    return false;
}

// Programs are all dropped when they take too much memory, and are then made again as they are needed.
let owners: SafeRegExp[] = [];

class SafeRegExp {
    private program: Program | null = null;

    constructor(readonly source: string) {}

    test(text: string): boolean {
        const program = (state.program = this.program ?? this.compile());
        state.text = text;
        state.paid = 0;
        try {
            const found = search(program, text);
            charge(state.unpaid);
            return found;
        } finally {
            state.text = '';
            state.stack = SMALL_STACK;
            state.visits = null;
        }
    }

    toString(): string {
        return `/${this.source}/u`;
    }

    // Expressions with the same fingerprint are interchangeable.
    get fingerprint(): string {
        return this.source;
    }

    private compile(): Program {
        if (compiled.weight > MAX_WEIGHT) {
            for (const owner of owners) owner.program = null;
            owners = [];
            compiled.sets.clear();
            compiled.weight = 0;
        }
        const program = new Program(this.source);
        owners.push(this);
        return (this.program = program);
    }
}

const ESCAPE = /\\(?:p\{[\w=]{1,99}\}|.)/gis;
const COSTLY = /\\(?:[pP]\{[\w=]{1,99}\}|.)|\[(?:\\.|[^\\\]])*|\(\?(?:[ims-]{1,9}:|<(?![=!]))|[()]/gs;
// Only valid ones are added, and there are only so many of those.
const checked = new Set<string>();

function checkOnce(source: string): void {
    // The copy keeps a slice from holding on to its whole pattern.
    if (!checked.has(source)) checked.add([...new RegExp(source, 'u').source].join(''));
}

function plainEscape(escape: string): string {
    if (escape.length === 2) return escape;
    checkOnce(escape);
    return String.raw`\d`;
}

// Unicode properties and modifiers can cost the native parser a great deal, so they are checked apart and replaced with plain syntax.
function checkSyntax(pattern: string): void {
    // A numeral is always valid, and numerals can be chosen to collide in the native parser's cache.
    if (/^\d+$/.test(pattern)) return;
    let names = 0;
    let references = 0;
    let depth = 0;
    const plain = pattern.replaceAll(COSTLY, token => {
        charge(4);
        if (token === ')') depth--;
        if (token.startsWith('(') && ++depth > MAX_DEPTH * meter.scale) throw new RangeError('pattern is too complex');
        if (token.length === 1) return token;
        if (/^\\[1-9k]/.test(token)) references++;
        if (token === '(?<' && ++names > MAX_NAMES * meter.scale) throw new RangeError('pattern is too complex');
        if (token.startsWith('[')) charge(costOf(token));
        if (!token.startsWith('(')) return token.includes('{') ? token.replaceAll(ESCAPE, plainEscape) : token;
        if (token === '(?<') return token;
        checkOnce(`${token})`);
        return '(?:';
    });
    // Each name and reference is compared with the groups around it and the names before it.
    charge(((names + references) * (pattern.split('(').length + 2 * names)) >> 2);
    try {
        new RegExp(plain, 'u');
    } catch (error) {
        throw new SyntaxError((error as Error).message.replace(`/${plain}/`, () => `/${pattern}/`));
    }
}

export function matcherFor(pattern: string, flags = 'u'): { test(text: string): boolean } {
    if (flags !== 'u') throw new Error('safeRegExp only supports the "u" flag');
    if (pattern.length > MAX_LENGTH * meter.scale) throw new RangeError(`pattern is longer than ${MAX_LENGTH * meter.scale} characters`);
    charge(32 + 2 * pattern.length);
    checkSyntax(pattern);
    return new SafeRegExp(pattern);
}

/**
 * A regular expression engine for patterns or text that cannot be trusted, to pass as the `code.regExp` option.
 *
 * It matches what `RegExp` matches with the `u` flag, which is the only one it supports.
 * A test that would take too much time or memory throws a `RangeError`.
 */
export const safeRegExp = /* @__PURE__ */ Object.assign(matcherFor, { code: 'safeRegExp' });
