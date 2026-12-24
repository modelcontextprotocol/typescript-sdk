// Prints a rule as JavaScript. The code reports the commonest errors, and leaves anything unusual to the shared loops.
import { append, missingFault, placeItems, under, underIndex } from './errors';
import { ALL, ANY, ARRAY, BOOLEAN, FRACTION, INFINITE, INTEGER, kindOf, NULL, OBJECT, OTHER, QUIET, STRING } from './kinds';
import type { Extra, Logic, Rule, Slot } from './rule';
import { OVERFLOW, UNEVALUATED } from './rule';
import type { Check } from './scan';
import { conclude, consult, examine, isTupleOrSet, keysFit, limitsKeys, lists, mistyped, noteProperty, read, wrongKinds } from './scan';
import { split } from './split';
import { escapeKey, findTwins } from './values';
import { effort, PATIENCE } from './walk';

const MAX_SIZE = 4000;
// The most characters of code that count as one rule.
const RULE_LENGTH = 256;
const MAX_DEPTH = 40;
const MAX_KEYS = 200;
const MAX_LITERALS = 32;
// With more keys than this, they are told apart by length first.
const FEW_KEYS = 8;
// An object's values are kept in variables if it names no more than this many, and their paths are short.
const MAX_KEPT = 16;
const MAX_PATH = 80;
// V8 is slow to optimise a long function, so past this size members get their own.
const FUNCTION_SIZE = 40;

// Validators share the targets of references. Each may print only so much of what another has printed already.
const MAX_REPEATS = 150;
const firstPrinted = new WeakMap<Rule, number>();

// V8 shares feedback between identical sources, which would stop it from treating bound values as constants.
let serial = 0;

// `printed` counts the rules in all the code so far.
export const evaluation = { refused: false, printed: 0 };

// Outside QUIET mode, code adds its errors to f under `path`. Unless the mode is ALL, a failure then takes the exit.
interface Spot {
    mode: number;
    exit: string;
    path: string;
}

const spot = (mode: number, exit: string, path = ''): Spot => ({ mode, exit, path });
const stop = ({ mode, exit }: Spot) => (mode === ALL ? '' : exit);

// Returns null if the code would take more than `room` rules. A validator is the same `printer` each time that it asks.
export function emit(root: Rule, reporting: number, printer: number, room = Infinity): Check | null {
    // In the code, f is the faults so far, r some more, k a key, i an index and n the missing weight.
    const bound = new Map<unknown, string>();
    const functions: string[] = [];
    // The functions for the targets of references, by mode.
    const targets: Map<Rule, string>[] = [];
    // How often one of those has been called from a second place.
    let reuses = 0;
    let size = 0;
    let functionStart = 0;
    let repeats = 0;
    let repeating = false;
    let depth = 0;
    let labels = 0;

    const bind = (value: unknown): string => bound.get(value) ?? bound.set(value, `b${bound.size}`).get(value)!;
    // The only way for anything from a schema to reach the source. What is not short and plain is bound instead.
    const quote = (value: unknown) =>
        typeof value === 'number' ? value : typeof value === 'string' && /^[\w .:/-]{0,40}$/.test(value) ? `"${value}"` : bind(value);
    const use = (helper: unknown, rule: Rule, ...args: unknown[]) => `${bind(helper)}(${bind(rule)},${args})`;
    const block = (inside: (leave: string) => string, label = `l${labels++}`) => `${label}:{${inside(`break ${label};`)}}`;
    // The second piece of code runs only if the first leaves early.
    const orElse = (first: (leave: string) => string, second: string) => block(done => block(leave => first(leave) + done) + second);
    const add = (at: Spot, errors: string): string => {
        if (at.mode === QUIET) return at.exit;
        if (at.path) errors = `${bind(under)}(${quote(at.path)},${errors})`;
        return `{f=${at.mode === ALL ? `${bind(append)}(f,${errors})` : errors};${stop(at)}}`;
    };
    const report = (at: Spot, errors: string) => `if(r=${errors})${add(at, 'r')}`;
    const ask = (rule: Rule, v: string, at: Spot, helper = consult) => report(at, use(helper, rule, v, at.mode));
    const judge = (rule: Rule | null, v: string, exit: string) => print(rule, v, spot(QUIET, exit));
    // Goes on to `then` if the value has errors, which are in r with paths that start at the value.
    const apart = (rule: Rule | null, v: string, mode: number, then: string) =>
        mode === QUIET ? judge(rule, v, then) : `{let f=null;${block(leave => print(rule, v, spot(mode, leave)))}r=f}if(r!==null)${then}`;

    // Statements that look for errors in a value, which may be the property that a slot of the owner names.
    function print(rule: Rule | null, v: string, at: Spot, owner?: Rule, slot?: Slot): string {
        if (rule === null || rule.pass === ANY) return '';
        const { mode } = at;
        const known = (targets[mode] ??= new Map());
        const shared = () => ask(rule, v, at);
        if (known.has(rule)) {
            reuses++;
            return report(at, `${bind(effort)}.steps<${PATIENCE}?${known.get(rule)}(${v}):${use(consult, rule, v, mode)}`);
        }
        const [outerStart, outerRepeating] = [functionStart, repeating];
        const isTarget = rule.parent === null && rule.keyword !== '';
        if (isTarget && !firstPrinted.has(rule)) firstPrinted.set(rule, printer);
        const repeated = isTarget ? firstPrinted.get(rule) !== printer : repeating;
        let breadth = 1 + rule.size + (rule.extra?.prefixItems?.length ?? 0) + (isLiteral(rule) ? rule.values!.length >> 2 : 0);
        for (const part of Object.values(rule.logic ?? {})) breadth += Array.isArray(part) ? part.length : 1;
        const start = size;
        size += breadth;
        if (repeated) repeats += breadth;
        const excessive = size > Math.min(room, MAX_SIZE) || breadth > MAX_KEYS || depth > MAX_DEPTH || (repeated && repeats > MAX_REPEATS);
        if (excessive && rule.keyword !== '') return shared();
        repeating = repeated;
        depth++;
        let code;
        let text;
        if (descent(rule) !== 0 && (isTarget || size - functionStart > FUNCTION_SIZE)) {
            const index = functions.push('') - 1;
            if (isTarget) known.set(rule, `f${index}`);
            functionStart = size;
            text = functions[index] =
                `f${index}=v=>{let r,f=null;${keywords(rule, 'v', spot(mode, mode === QUIET ? 'return true;' : 'return f;'))}return f??false}`;
            code = report(at, `f${index}(${v})`);
        } else text = code = keywords(rule, v, at, owner, slot);
        // Long code counts as more rules, so that the limits on size hold for the text too.
        size = Math.max(size, start + Math.floor(text.length / RULE_LENGTH));
        depth--;
        [functionStart, repeating] = [outerStart, outerRepeating];
        return code;
    }

    function keywords(rule: Rule, v: string, at: Spot, owner?: Rule, slot?: Slot): string {
        const { mode, exit, path } = at;
        const { types, plain, values, limits, logic, flags, extra } = rule;
        // A combination can pass some kinds of number and not others.
        const pass = logic === null ? rule.pass : 0;
        const fail = () => (mode === QUIET ? exit : `{${ask(rule, v, at, examine)}}`);
        const shared = () => ask(rule, v, at);
        if (logic !== null && (flags & UNEVALUATED) === 0) return combination(rule, logic, v, at);
        if (isLiteral(rule)) {
            const among = (kinds: number) =>
                values!.map(value => (kindOf(value) & plain & kinds ? `${v}===${quote(value)}||` : '')).join('');
            return `if(!(${is(STRING, v)}?${among(STRING)}false:${among(~STRING)}false))${fail()}`;
        }
        if (values !== null) return shared();
        const bounded = (measure: string, min: number, max: number, code: string) =>
            `if(${measure}>=${quote(min)}&&${measure}<=${quote(max)}){${code};}else ${shared()}`;
        const need = (test: unknown, method = '') => (test ? `if(!${bind(test)}${method}(${v}))${fail()}else ` : '');
        const closer = (kind: number): string => {
            const rare = (plain & kind) === 0;
            if (rare && (kind !== ARRAY || !isTupleOrSet(rule))) {
                const parts = split(rule, kind);
                return parts ? combination(rule, parts, v, at) : shared();
            }
            if (kind === STRING)
                return bounded(`${v}.length`, limits!.minLength, limits!.maxLength, need(limits!.pattern, '.test') + need(limits!.format));
            if (kind === INTEGER) return bounded(v, limits!.min, limits!.max, need(limits!.number));
            const code = rare
                ? orElse(
                      leave =>
                          items(rule, v, spot(QUIET, leave), extra!) + (extra!.uniqueItems ? `if(${bind(findTwins)}(${v}))${leave}` : ''),
                      fail()
                  )
                : (kind === ARRAY ? items : properties)(rule, v, at);
            if (kind === ARRAY) return limits ? bounded(`${v}.length`, limits.minSize, limits.maxSize, code) : code;
            return limitsKeys(rule) ? `if(${use(keysFit, rule, bind(limits), v)}){${code}}else ${shared()}` : code;
        };
        const typed = types !== ANY;
        let code;
        if (slot && (wrongKinds(rule) | types) === ANY && typed)
            code = `{f=${use(mistyped, owner!, bind(slot), quote(path), 'f')};${stop(at)}}`;
        else code = typed ? fail() : logic === null ? ';' : shared();
        for (const kind of [NULL, BOOLEAN, INTEGER, ARRAY, OBJECT, STRING]) {
            if ((typed ? types : ~pass) & kind)
                code = `if(${is(kind, v, typed ? types : ~pass | FRACTION)}){${pass & kind ? '' : closer(kind)}}else ${code}`;
        }
        return code;
    }

    function combination(rule: Rule, logic: Logic, v: string, at: Spot): string {
        const { body, refs, allOf, not, anyOf, oneOf, condition, whenTrue, whenFalse, test } = logic;
        const { mode, exit } = at;
        let reached = 0;
        let twice = 0;
        const operand = (rule: Rule | null, leave: string, inner = spot(QUIET, leave)) => {
            const before = reuses;
            const code = print(rule, v, inner);
            const kinds = reuses > before ? descent(rule!) : 0;
            twice |= reached & kinds;
            reached |= kinds;
            return code;
        };
        const given = (rule: Rule, next: string) => block(leave => operand(rule, leave) + next);
        const each = (rules: readonly Rule[], printer: typeof given, next: string) => rules.map(rule => printer(rule, next)).join('');
        const operands = (fail: string) =>
            (test
                ? `if(${test.only?.[0] ? `(${test.only.map(entry => unmet(entry, v)).join('||')})&&` : ''}!${bind(test)}(${v}))${fail}`
                : '') +
            each([...refs, ...allOf], operand, fail) +
            (not ? given(not, fail) : '') +
            (anyOf ? block(done => each(anyOf, given, done) + fail) : '') +
            (oneOf ? `{let m=0;${each(oneOf, given, 'm++')}if(m!==1)${fail}}` : '') +
            (condition ? block(done => given(condition, operand(whenTrue, fail) + done) + operand(whenFalse, fail)) : '');
        // In a test the body goes first, since it has the literal that rules out most branches of a union.
        const code =
            mode === QUIET
                ? operand(body, exit) + operands(exit)
                : orElse(fail => operands(fail) + operand(body, exit, at), ask(rule, v, at));
        // Work can only multiply where two operands take the same value into shared functions.
        return twice === 0 ? code : `${bind(effort)}.steps++;${code}`;
    }

    // False only if a dependency is met.
    function unmet([key, needs]: [string, string[] | Rule], v: string): string {
        const few =
            Array.isArray(needs) && needs.length < FEW_KEYS && needs.every(name => typeof name === 'string' && !(name in Object.prototype));
        size += few ? needs.length + 1 : 1;
        return `${v}[${quote(key)}]!==undefined&&(${few ? needs.map(name => `${v}[${quote(name)}]===undefined||`).join('') : '!'}false)`;
    }

    function items(rule: Rule, v: string, at: Spot, tuple?: Extra): string {
        const x = `${v}v`;
        const first = tuple?.prefixItems ?? [];
        // A short array leaves at once, so that a long tuple costs no more than the items that are there.
        const start = (done: string) =>
            first.map((item, i) => `if(${v}.length===${i})${done}{const ${x}=${v}[${i}];${print(item, x, at)}}`).join('');
        const rest = tuple?.additionalItems ?? (at.mode === QUIET ? rule.items : rule.items && placeItems(rule));
        return `${block(start)}for(let i=${first.length},l=${v}.length;i<l;i++){const ${x}=${v}[i];${apart(rest, x, at.mode, add(at, `${bind(underIndex)}(i,r)`))}}`;
    }

    // Values that are kept are judged last, so that errors come in Ajv's order and the first can end the call.
    function properties(rule: Rule, v: string, at: Spot): string {
        const { mode, exit, path } = at;
        const quiet = mode === QUIET;
        const x = `${v}v`;
        const slots = rule.slots();
        const { rest } = rule;
        // Each name that is only required has the rule for the rest, which would be printed again for it at every level.
        if (rest && descent(rest) && slots.some(slot => slot.rank === 0)) return ask(rule, v, at);
        const tag = quiet && tagOf(slots);
        const short = slots.every(slot => path.length + slot.key.length < MAX_PATH);
        const byName = short && readsByName(rule, slots);
        const keeps = byName || (short && !quiet && slots.every(slot => slot.rank > 0 && slot.rank <= MAX_KEPT));
        // Nothing can hide from a read by name, so a missing property is reported on the spot.
        const direct = byName && (quiet || rule.needed < OVERFLOW);
        const kept = slots.filter(slot => keeps && slot !== tag);
        // A test leaves the members that nest for last.
        if (quiet) kept.sort((a, b) => descent(a.rule) - descent(b.rule));
        const get = `const ${x}=${bind(read)}(${v},k);`;
        // The errors of any other value wait in w.
        const note = (slot: string) => (quiet ? exit : `w=${use(noteProperty, rule, slot, 'k', x, 'r', mode, 'w')};`);
        const member = (child: Rule | null, leave: string) =>
            child && descent(child) ? apart(child, x, mode, leave) : judge(child, x, `{r=true;${leave}}`);
        const other = (leave: string) => (rest === false ? `r=true;${leave}` : member(rest, leave));
        const code = (doubt: string) => {
            let start = tag ? `{const ${x}=${v}[${quote(tag.key)}];if(${x}===undefined)${exit}${judge(tag.rule, x, exit)}}` : '';
            // In the order of `required`.
            const absent: string[] = [];
            let judged = '';
            start += `let n=${keeps ? 0 : rule.needed},w=null`;
            for (const [i, slot] of kept.entries()) {
                // The later properties of a wide object share a variable and are read twice, so that the stack frame stays small.
                const name = x + Math.min(i, MAX_KEPT);
                const load = byName ? `${name}=${v}[${quote(slot.key)}];` : '';
                const look = (leave: string) =>
                    quiet
                        ? judge(slot.rule, name, leave)
                        : print(slot.rule, name, spot(mode, leave, `${path}/${escapeKey(slot.key)}`), rule, slot);
                const hidden = () =>
                    orElse(
                        leave => `const h=f;${look(leave)}if(f!==h)${leave}`,
                        `if(!${bind(lists)}(${v},${quote(slot.key)}))${doubt}${stop(at)}`
                    );
                if (i <= MAX_KEPT) start += `,${name}`;
                if (slot.weight !== 0) {
                    const place = 32 - Math.clz32(slot.weight);
                    absent[place] =
                        `${absent[place] ?? ''}${load}if(${name}===undefined)${direct ? add(at, use(missingFault, rule, bind(slot))) : `n+=${slot.weight};`}`;
                }
                if (slot.weight === 0 || i >= MAX_KEPT) judged += load;
                judged += `if(${name}!==undefined){${byName && slot.weight === 0 ? hidden() : look(exit)}}`;
            }
            const end =
                direct && (quiet || isOpen(rule))
                    ? ''
                    : `if(n!==0||w!==null){if((r=${use(conclude, rule, v, 'n,w', mode)})===true)${doubt}${add(at, 'r')}}`;
            if (byName) {
                const unknown = slots.map(slot => `k!==${quote(slot.key)}&&`).join('');
                const loop = isOpen(rule)
                    ? ''
                    : `for(const k in ${v})if(${unknown}true){${get}${block(leave => `${other(leave)}continue`)}${note('null')}}`;
                return `${start};${absent.join('')}${loop}${end}${judged}`;
            }
            const members = (leave: string) => {
                const groups: string[] = [];
                for (const [i, { key, weight, rule: child }] of slots.entries()) {
                    const unset = weight > 0 && child.types & OTHER ? `if(${x}===undefined)${leave}` : '';
                    const group = slots.length > FEW_KEYS ? key.length & 31 : 0;
                    groups[group] =
                        `${groups[group] ?? ''}case ${quote(key)}:${keeps ? `${x + i}=${x};` : `i=${i};n-=${weight};${unset}${member(child, leave)}`}continue;`;
                }
                const cases = groups.map((group, length) => `case ${length}:switch(k){${group}}break;`).join('');
                return `switch(${slots.length > FEW_KEYS ? 'k.length&31' : 0}){${cases}}${other(leave)}continue`;
            };
            // Findings share one call, so that the first of them teaches the optimiser about all the others.
            const noted = (quiet ? `if(${x}===undefined)${doubt}` : '') + note(keeps ? 'null' : `${bind([...slots, null])}[i]`);
            const loop = `for(const k in ${v}){let i=${slots.length};${get}${block(members)}${noted}}`;
            // V8 updates an outdated shape on this read. If that happened inside for-in, the loop would stay slow.
            return `${start};if(${v}.constructor!==Object)${doubt}${loop}${absent.join('')}${end}${judged}`;
        };
        return `const g=f;${orElse(code, `f=g;${ask(rule, v, at)}`)}`;
    }

    if (evaluation.refused) return null;
    try {
        const code = print(root, 'v', spot(reporting, 'return f;'));
        if (size > room) return null;
        const main = targets[reporting]?.get(root) ?? `v=>{let r,f=null;${code}return f??false}`;
        evaluation.printed += Math.min(size, MAX_SIZE);
        // Unlike a constant, a parameter is not checked for being ready at each use, which makes V8's code much smaller.
        return new Function(...bound.values(), `"use strict";const ${[...functions, `m=${main}`]};return m//${serial++}`)(...bound.keys());
    } catch (error) {
        if (error instanceof SyntaxError) throw error;
        // Running out of stack says nothing about eval.
        evaluation.refused = !(error instanceof RangeError);
        return null;
    }
}

// INTEGER stands for whichever kinds of number are among `numbers`.
function is(kind: number, v: string, numbers = 0): string {
    if (kind === OBJECT) return `typeof ${v}==="object"&&${v}!==null&&!${is(ARRAY, v)}`;
    if (kind === ARRAY) return `Array.isArray(${v})`;
    if (kind === NULL) return `${v}===null`;
    if (kind !== INTEGER) return `typeof ${v}==="${kind === STRING ? 'string' : 'boolean'}"`;
    if (numbers & INFINITE) return `typeof ${v}==="number"${numbers & FRACTION ? '' : `&&Math.floor(${v})===${v}`}`;
    return `Number.${numbers & FRACTION ? 'isFinite' : 'isInteger'}(${v})`;
}

const isOpen = ({ rest }: Rule) => rest === null || (rest !== false && rest.pass === ANY);

// Reading by name is quickest while objects come in few shapes. With more keys to vary, going by the object's own keys wins.
function readsByName(rule: Rule, slots: Slot[]): boolean {
    if (slots.filter(slot => slot.weight === 0).length > 2) return false;
    return slots.every(slot => !(slot.key in Object.prototype) && (rule.rest === null || slot.rank > 0));
}

// The property that a test reads before it looks at anything else.
export const tagOf = (slots: Slot[]): Slot | undefined => slots.find(slot => slot.weight > 0 && slot.rank > 0 && isLiteral(slot.rule));

// Whether the rule comes down to a short list of scalars.
function isLiteral({ values, limits, plain, types }: Rule): boolean {
    return (
        values !== null &&
        limits === null &&
        values.length <= MAX_LITERALS &&
        plain !== 0 &&
        values.every(value => kindOf(value) & (plain | ~types))
    );
}

// The kinds of value that the rule may hand on to other rules.
const descent = ({ types, pass, logic }: Rule) => (logic === null ? types & ~pass & (ARRAY | OBJECT) : types);
