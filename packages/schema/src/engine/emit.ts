// Prints a rule as JavaScript. The code only finds what is wrong, and leaves errors and anything unusual to the shared loops.
import { ALL, ANY, ARRAY, BOOLEAN, FRACTION, INFINITE, INTEGER, kindOf, NULL, OBJECT, OTHER, QUIET, STRING } from './kinds';
import type { Extra, Logic, Rule, Slot } from './rule';
import { OVERFLOW, UNEVALUATED } from './rule';
import type { Check } from './scan';
import { check, conclude, hidesRequired, isTupleOrSet, keysFit, limitsKeys, lists, noteItem, noteProperty, read } from './scan';
import { split } from './split';
import { findTwins } from './values';
import { effort, PATIENCE } from './walk';

const MAX_SIZE = 4000;
const MAX_DEPTH = 40;
const MAX_KEYS = 200;
const MAX_LITERALS = 32;
// With more keys than this, they are told apart by length first.
const FEW_KEYS = 8;
// V8 is slow to optimise a long function, so past this size members get their own.
const FUNCTION_SIZE = 40;

// Validators share the targets of references. Each may print only so much of what another has printed already.
const MAX_REPEATS = 150;
const firstPrinted = new WeakMap<Rule, number>();

// V8 shares feedback between identical sources, which would stop it from treating bound values as constants.
let serial = 0;

// `printed` counts the rules in all the code so far.
export const evaluation = { refused: false, printed: 0 };

// Returns null if the code would take more than `room` rules.
export function emit(root: Rule, reporting: number, room = Infinity): Check | null {
    // In the code, r is a finding, k a key, i an index, f the faults and n the missing weight.
    const bound = new Map<unknown, string>();
    const functions: string[] = [];
    // The functions for the targets of references.
    const tests = new Map<Rule, string>();
    const findings = new Map<Rule, string>();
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
    const ask = (rule: Rule, v: string, mode: number, exit: string) => `if(r=${use(check, rule, v, mode)})${exit}`;

    // Statements that set r and take the exit if they find something. Outside QUIET mode, true only asks for a second look.
    function print(rule: Rule | null, v: string, mode: number, exit: string): string {
        if (rule === null || rule.pass === ANY) return '';
        const known = mode === QUIET ? tests : findings;
        const shared = () => ask(rule, v, mode, exit);
        if (known.has(rule)) {
            reuses++;
            return `if(${bind(effort)}.steps<${PATIENCE}){if(r=${known.get(rule)}(${v}))${exit}}else ${shared()}`;
        }
        const [outerStart, outerRepeating] = [functionStart, repeating];
        const isTarget = rule.parent === null && rule.keyword !== '';
        if (isTarget && !firstPrinted.has(rule)) firstPrinted.set(rule, serial);
        const repeated = isTarget ? firstPrinted.get(rule) !== serial : repeating;
        let breadth = 1 + rule.size + (rule.extra?.prefixItems?.length ?? 0) + (isLiteral(rule) ? rule.values!.length >> 2 : 0);
        for (const part of Object.values(rule.logic ?? {})) breadth += Array.isArray(part) ? part.length : 1;
        size += breadth;
        if (repeated) repeats += breadth;
        const excessive = size > Math.min(room, MAX_SIZE) || breadth > MAX_KEYS || depth > MAX_DEPTH || (repeated && repeats > MAX_REPEATS);
        if (excessive && rule.keyword !== '') return shared();
        repeating = repeated;
        depth++;
        let code;
        if (descent(rule) !== 0 && (isTarget || size - functionStart > FUNCTION_SIZE)) {
            const i = functions.push('') - 1;
            if (isTarget) known.set(rule, `f${i}`);
            functionStart = size;
            functions[i] = `f${i}=v=>{let r;${keywords(rule, 'v', mode, 'return r;')}return false}`;
            code = `if((r=f${i}(${v}))!==false)${exit}`;
        } else code = keywords(rule, v, mode, exit);
        depth--;
        [functionStart, repeating] = [outerStart, outerRepeating];
        return code;
    }

    function keywords(rule: Rule, v: string, mode: number, exit: string): string {
        const { types, plain, values, limits, logic, flags, extra } = rule;
        // A combination can pass some kinds of number and not others.
        const pass = logic === null ? rule.pass : 0;
        const fail = `{r=true;${exit}}`;
        const shared = () => ask(rule, v, mode, exit);
        if (logic !== null && (flags & UNEVALUATED) === 0) return combination(logic, v, mode, exit);
        if (isLiteral(rule)) {
            const among = (kinds: number) =>
                values!.map(value => (kindOf(value) & plain & kinds ? `${v}===${quote(value)}||` : '')).join('');
            return `if(!(${is(STRING, v)}?${among(STRING)}false:${among(~STRING)}false))${fail}`;
        }
        if (values !== null) return shared();
        const bounded = (measure: string, min: number, max: number, code: string) =>
            `if(${measure}>=${quote(min)}&&${measure}<=${quote(max)}){${code}}else ${shared()}`;
        const need = (test: unknown, method = '') => (test ? `if(!${bind(test)}${method}(${v}))${fail}` : '');
        const closer = (kind: number): string => {
            const rare = (plain & kind) === 0;
            if (rare && (kind !== ARRAY || !isTupleOrSet(rule))) {
                const parts = split(rule, kind);
                return parts ? combination(parts, v, mode, exit) : shared();
            }
            if (kind === STRING)
                return bounded(`${v}.length`, limits!.minLength, limits!.maxLength, need(limits!.pattern, '.test') + need(limits!.format));
            if (kind === INTEGER) return bounded(v, limits!.min, limits!.max, need(limits!.number));
            const code = rare
                ? items(rule, v, QUIET, fail, extra!) + (extra!.uniqueItems ? `if(${bind(findTwins)}(${v}))${fail}` : '')
                : (kind === ARRAY ? items : properties)(rule, v, mode, exit);
            if (kind === ARRAY) return limits ? bounded(`${v}.length`, limits.minSize, limits.maxSize, code) : code;
            return limitsKeys(rule) ? `if(${use(keysFit, rule, bind(limits), v)}){${code}}else ${shared()}` : code;
        };
        const typed = types !== ANY;
        let code = typed ? fail : logic === null ? ';' : shared();
        for (const kind of [NULL, BOOLEAN, INTEGER, ARRAY, OBJECT, STRING]) {
            if ((typed ? types : ~pass) & kind)
                code = `if(${is(kind, v, typed ? types : ~pass | FRACTION)}){${pass & kind ? '' : closer(kind)}}else ${code}`;
        }
        return code;
    }

    function combination(
        { body, refs, allOf, not, anyOf, oneOf, condition, whenTrue, whenFalse, test }: Logic,
        v: string,
        mode: number,
        exit: string
    ): string {
        let reached = 0;
        let twice = 0;
        const operand = (rule: Rule | null, leave: string, inner = QUIET) => {
            const before = reuses;
            const code = print(rule, v, inner, leave);
            const kinds = reuses > before ? descent(rule!) : 0;
            twice |= reached & kinds;
            reached |= kinds;
            return code;
        };
        const given = (rule: Rule, next: string) => block(leave => operand(rule, leave) + next);
        const each = (rules: readonly Rule[], printer: typeof given, next: string) => rules.map(rule => printer(rule, next)).join('');
        const operands = (fail: string) =>
            (test ? `if(!${bind(test)}(${v}))${fail}` : '') +
            each([...refs, ...allOf], operand, fail) +
            (not ? given(not, fail) : '') +
            (anyOf ? block(done => each(anyOf, given, done) + fail) : '') +
            (oneOf ? `{let m=0;${each(oneOf, given, 'm++')}if(m!==1)${fail}}` : '') +
            (condition ? block(done => given(condition, operand(whenTrue, fail) + done) + operand(whenFalse, fail)) : '');
        // In a test the body goes first, since it has the literal that rules out most branches of a union.
        const code =
            mode === QUIET
                ? operand(body, exit) + operands(`{r=true;${exit}}`)
                : block(done => `${block(fail => operands(fail) + operand(body, exit, mode) + done)}r=true;${exit}`);
        // Work can only multiply where two operands take the same value into shared functions.
        return twice === 0 ? code : `${bind(effort)}.steps++;${code}`;
    }

    function items(rule: Rule, v: string, mode: number, exit: string, tuple?: Extra): string {
        const x = `v${depth}`;
        const first =
            tuple?.prefixItems?.map((item, i) => `if(${v}.length>${i}){const ${x}=${v}[${i}];${print(item, x, mode, exit)}}`) ?? [];
        const note = `if(f=${use(noteItem, rule, 'i', x, 'r', mode, 'f')})${mode === ALL ? '' : 'break'};`;
        const loop =
            block(leave => `${print(tuple?.additionalItems ?? rule.items, x, mode, mode === QUIET ? exit : leave)}continue`) +
            (mode === QUIET ? '' : note);
        return `{let f=null;${first.join('')}for(let i=${first.length},l=${v}.length;i<l;i++){const ${x}=${v}[i];${loop}}if(f!==null){r=f;${exit}}}`;
    }

    function properties(rule: Rule, v: string, mode: number, exit: string): string {
        const quiet = mode === QUIET;
        const x = `v${depth}`;
        const slots = rule.slots();
        const { rest } = rule;
        const tag = quiet && tagOf(slots);
        const note = (slot: string, key: unknown) => (quiet ? exit : `f=${use(noteProperty, rule, slot, key, x, 'r', mode, 'f')};`);
        const other = (leave: string) => (rest === false ? `r=true;${leave}` : print(rest, x, mode, leave));
        const get = `const ${x}=${bind(read)}(${v},k);`;
        const byName = readsByName(rule, slots);
        const end = `if(n!==0||f!==null){r=${quiet || use(conclude, rule, byName && rule.needed < OVERFLOW ? 'null' : v, 'n,f', mode)};${exit}}`;
        return block(done => {
            const doubt = `{${ask(rule, v, mode, exit)}${done}}`;
            if (byName) {
                const reads = [...new Set([tag || [], slots].flat())].map(slot =>
                    block(next => {
                        const key = quote(slot.key);
                        const absent = slot.weight === 0 ? next : quiet ? `{r=true;${exit}}` : `{n+=${slot.weight};${next}}`;
                        const hidden = slot.weight === 0 ? `if(!${bind(lists)}(${v},${key}))${doubt}` : '';
                        return `const ${x}=${v}[${key}];if(${x}===undefined)${absent}${block(leave => print(slot.rule, x, mode, leave) + next)}${hidden}${note(bind(slot), key)}`;
                    })
                );
                const unknown = slots.map(slot => `k!==${quote(slot.key)}&&`).join('');
                const loop = isOpen(rule)
                    ? ''
                    : `for(const k in ${v})if(${unknown}true){${get}${block(leave => `${other(leave)}continue`)}${note('null', 'k')}}`;
                return `let n=0,f=null;${reads.join('')}${loop}${end}`;
            }
            const members = (leave: string) => {
                const groups: string[] = [];
                for (const [i, { key, weight, rule: child }] of slots.entries()) {
                    const absent = weight > 0 && child.types & OTHER ? `if(${x}===undefined)${leave}` : '';
                    const group = slots.length > FEW_KEYS ? key.length & 31 : 0;
                    groups[group] =
                        `${groups[group] ?? ''}case ${quote(key)}:i=${i};n-=${weight};${absent}${print(child, x, mode, leave)}continue;`;
                }
                const cases = groups.map((group, length) => `case ${length}:switch(k){${group}}break;`).join('');
                return `switch(${slots.length > FEW_KEYS ? 'k.length&31' : 0}){${cases}}${other(leave)}continue`;
            };
            // Findings share one call, so that the first of them teaches the optimiser about all the others.
            const noted = (quiet ? `if(${x}===undefined)${doubt}` : '') + note(`${bind([...slots, null])}[i]`, 'k');
            const loop = `for(const k in ${v}){let i=${slots.length};${get}${block(members)}${noted}}`;
            const first = tag ? `{const ${x}=${v}[${quote(tag.key)}];${print(tag.rule, x, mode, exit)}}` : '';
            // V8 updates an outdated shape on this read. If that happened inside for-in, the loop would stay slow.
            return `${first}if(${v}.constructor!==Object)${doubt}let n=${rule.needed},f=null;${loop}if(n!==0&&${quiet && use(hidesRequired, rule, v, 'n')})${doubt}${end}`;
        });
    }

    if (evaluation.refused) return null;
    try {
        const code = print(root, 'v', reporting, 'return r;');
        if (size > room) return null;
        const main = findings.get(root) ?? `v=>{let r;${code}return false}`;
        const constants = [...[...bound.values()].map((name, i) => `${name}=b[${i}]`), ...functions, `m=${main}`];
        evaluation.printed += size;
        return new Function('b', `"use strict";const ${constants};return m//${serial++}`)([...bound.keys()]);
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
