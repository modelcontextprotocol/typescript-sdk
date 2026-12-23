// Prints a rule as JavaScript. The code only finds what is wrong, and leaves errors and anything unusual to the shared loops.
import { ALL, ANY, ARRAY, BOOLEAN, FRACTION, INFINITE, INTEGER, NULL, OBJECT, OTHER, QUIET, STRING } from './kinds';
import type { Logic, Slot } from './rule';
import { Rule, UNEVALUATED } from './rule';
import type { Check } from './scan';
import { check, conclude, hidesRequired, lists, noteItem, noteProperty, read, readsByName } from './scan';
import { certainNames, split } from './split';
import type { Loose } from './types';
import { codePoints, has, isContainer, isUnique } from './values';
import { effort, PATIENCE } from './walk';

const MAX_RULES = 2000;
const MAX_DEPTH = 40;
const MAX_KEYS = 200;
// With more keys than this, they are told apart by length first.
const FEW_KEYS = 8;
// With more values than this, an enum becomes a set.
const FEW_LITERALS = 16;

// A loop by key has to read v once before it starts: if V8 updated an outdated shape inside for-in, the loop would stay slow.
const SETTLE = 'if(w>0){w--;v.constructor}';

const COMPARISONS = Object.entries({ minimum: '>=', maximum: '<=', exclusiveMinimum: '>', exclusiveMaximum: '<' });

const quiet = (rule: Rule, v: unknown) => check(rule, v, QUIET) === null;

// V8 shares feedback between identical sources, which would stop it from treating bound values as constants.
let serial = 0;

// Throws where eval is refused. Schema text reaches the source only as a number, or as a string through JSON.stringify.
export function emit(root: Rule, mode: number): Check {
    const printer = new Printer(mode);
    const main = asFunction(printer.finding(root, 'v'));
    const constants = [...printer.bound.values()].map((name, i) => `const ${name}=b[${i}];`).join('');
    const source = `"use strict";let w=2000;${constants}${printer.functions.join('')}return ${main}//${serial++}`;
    return new Function('b', source)([...printer.bound.keys()]);
}

// In the printed functions, v is the value, x and k a member and its key, r a finding, and f or e the faults or errors so far.
class Printer {
    readonly bound = new Map<unknown, string>();
    readonly functions: string[] = [];
    // How many more rules may be printed.
    private room = MAX_RULES;
    private readonly mode: number;
    private depth = 0;
    // The functions for the targets of references.
    private readonly tests = new Map<Rule, string>();
    private readonly findings = new Map<Rule, string>();
    private names = 0;
    // How often one of those has been called from a second place.
    private reuses = 0;

    constructor(mode: number) {
        this.mode = mode;
    }

    // An expression that is false if the value is valid, and a Finding otherwise.
    finding(rule: Rule, v: string): string {
        const kinds = rule.plain & ~rule.pass & (ARRAY | OBJECT);
        if (kinds !== ARRAY && kinds !== OBJECT) return `!${this.test(rule, v)}`;
        const shared = () => `(${this.use(check, this.bind(rule), v, this.mode)}??false)`;
        return this.enter(rule, v, this.findings, shared, value =>
            kinds === OBJECT ? this.objectFinding(rule, value) : this.arrayFinding(rule, value)
        );
    }

    // An expression that is truthy if the value is valid.
    private test(rule: Rule | null | undefined, v: string): string {
        if (!rule || rule.pass === ANY || rule.types === 0) return String(rule?.types !== 0);
        const { logic } = rule;
        return this.enter(
            rule,
            v,
            this.tests,
            () => this.ask(rule, v),
            value => {
                if (logic === null) return this.ownTest(rule, value);
                return rule.flags & UNEVALUATED
                    ? `(${isObject(value)}?${this.rareObjectTest(rule, value)}:${this.ask(rule, value)})`
                    : this.logicTest(logic, value);
            }
        );
    }

    private enter(rule: Rule, v: string, known: Map<Rule, string>, shared: () => string, print: (v: string) => string | null): string {
        if (known.has(rule)) {
            this.reuses++;
            return `(${this.bind(effort)}.steps<${PATIENCE}?${known.get(rule)}(${v}):${shared()})`;
        }
        if (this.room-- <= 0 || rule.size > MAX_KEYS || this.depth > MAX_DEPTH) return shared();
        const name = rule.parent === null && descent(rule) !== 0 ? `f${this.names++}` : null;
        if (name !== null) known.set(rule, name);
        this.depth++;
        const printed = print(name === null ? v : 'v');
        this.depth--;
        if (name === null) return printed ?? shared();
        this.functions.push(`const ${name}=${asFunction(printed ?? this.ask(rule, 'v'))};`);
        return `${name}(${v})`;
    }

    private logicTest(logic: Logic, v: string): string {
        const reusing: Rule[] = [];
        const test = (rule: Rule | null) => {
            const { reuses } = this;
            const printed = this.test(rule, v);
            if (this.reuses > reuses) reusing.push(rule!);
            return printed;
        };
        const terms = [logic.body, ...logic.refs, ...logic.allOf].map(rule => test(rule));
        if (logic.not) terms.push(`!${test(logic.not)}`);
        if (logic.anyOf) terms.push(any(logic.anyOf.map(rule => test(rule))));
        if (logic.oneOf) terms.push(`${count(logic.oneOf.map(rule => test(rule)))}===1`);
        if (logic.condition) terms.push(`(${test(logic.condition)}?${test(logic.whenTrue)}:${test(logic.whenFalse)})`);
        // Work can only multiply where two operands take the same value into shared functions.
        return all([overlapping(reusing) ? this.step() : 'true', ...terms]);
    }

    private ownTest(rule: Rule, v: string): string | null {
        const { types, pass } = rule;
        if (rule.values !== null) return isLiteral(rule) ? this.literals(rule, v) : null;
        const whole = types & FRACTION ? '' : `&&Math.floor(${v})===${v}`;
        const finite = `Number.${types & FRACTION ? 'isFinite' : 'isInteger'}(${v})`;
        const groups: [kind: number, is: string, holds?: () => string][] = [
            [STRING, `typeof ${v}==="string"`, () => this.stringTest(rule.extra!, v)],
            [
                INTEGER,
                (types === ANY ? ~pass : types) & INFINITE ? `typeof ${v}==="number"${whole}` : finite,
                () => this.numberTest(rule, v)
            ],
            [BOOLEAN, `typeof ${v}==="boolean"`],
            [NULL, `${v}===null`],
            [ARRAY, `Array.isArray(${v})`, () => this.arrayTest(rule, v)],
            [OBJECT, isObject(v), () => this.objectTest(rule, v)]
        ];
        if (types === ANY) return all(groups.map(([kind, is, holds]) => (pass & kind ? 'true' : `(!(${is})||${holds!()})`)));
        return any(groups.flatMap(([kind, is, holds]) => (types & kind ? (pass & kind ? is : `${is}&&${holds!()}`) : [])));
    }

    private literals(rule: Rule, v: string): string {
        const valid = rule.values!.filter(value => quiet(rule, value));
        if (valid.length > FEW_LITERALS) return `${this.bind(new Set(valid))}.has(${v})`;
        const texts = valid.filter(value => typeof value === 'string').map(text => `${v}===${quote(text)}`);
        const others = valid.filter(value => typeof value !== 'string').map(value => `${v}===${this.bind(value)}`);
        return any(texts.length > 0 ? [`typeof ${v}==="string"&&${any(texts)}`, ...others] : others);
    }

    private stringTest({ minLength, maxLength, codeUnits, regExp, formatTest }: Loose, v: string): string {
        const length = codeUnits ? `${v}.length` : this.use(codePoints, v);
        return all([
            // A code point takes one or two code units.
            minLength > 0 ? `(${v}.length>=${Math.ceil(minLength) * 2 - 1}||${length}>=${+minLength})` : 'true',
            maxLength < Infinity ? `(${v}.length<=${+maxLength}||${length}<=${+maxLength})` : 'true',
            regExp ? `${this.bind(regExp)}.test(${v})` : 'true',
            formatTest?.kinds === STRING ? this.use(formatTest.test, v) : 'true'
        ]);
    }

    private numberTest(rule: Rule, v: string): string {
        const { extra, limits } = rule;
        if ((rule.plain & INTEGER) === 0) return this.ask(rule, v);
        const terms = COMPARISONS.map(([keyword, operator]) =>
            extra![keyword] === undefined ? 'true' : `${v}${operator}${+extra![keyword]}`
        );
        return all([...terms, limits!.number ? this.use(limits!.number, v) : 'true']);
    }

    private arrayTest(rule: Rule, v: string): string {
        const { prefixItems, additionalItems, contains, uniqueItems } = rule.extra ?? {};
        if (rule.flags & UNEVALUATED) return this.ask(rule, v);
        const parts = contains && split(rule, ARRAY);
        if (contains) return parts ? all([this.test(parts.common, v), this.use(parts.rare, v)]) : this.ask(rule, v);
        const tuple: Rule[] = prefixItems ?? [];
        const rest = additionalItems ?? rule.items;
        const first = tuple.map((item, i) => `if(v.length===${i})return true;x=v[${i}];if(!${this.test(item, 'x')})return false;`).join('');
        const loop = rest ? `for(let i=${tuple.length};i<v.length;i++){x=v[i];if(!${this.test(rest, 'x')})return false}` : '';
        const members = first || loop ? this.call(`let x;${first}${loop}return true`, v) : 'true';
        return all([sized(`${v}.length`, rule, 'Items'), members, uniqueItems ? this.use(isUnique, v) : 'true']);
    }

    private arrayFinding(rule: Rule, v: string): string {
        const note = `e=${this.use(noteItem, this.bind(rule), 'i,x,r', this.mode, 'e')}${this.mode === ALL ? '' : ';if(e!==null)break'}`;
        const loop = rule.items ? `for(let i=0;i<v.length;i++){const x=v[i],r=${this.finding(rule.items, 'x')};if(r){${note}}}` : '';
        const otherwise = rule.pass & NULL ? 'v!==null' : true;
        return this.call(
            `if(!Array.isArray(v)||!${sized('v.length', rule, 'Items')})return ${otherwise};let e=null;${loop}return e??false`,
            v
        );
    }

    private keysTest(rule: Rule, v: string): string {
        const names: Rule | undefined = rule.extra?.propertyNames;
        const loop = names && (names.pass & STRING) === 0 && `for(const k in v)if(!${this.test(names, 'k')})return false;return true`;
        return all([sized(`Object.keys(${v}).length`, rule, 'Properties'), loop ? this.call(loop, v) : 'true']);
    }

    private objectTest(rule: Rule, v: string): string {
        const slots = rule.slots();
        if ((rule.plain & OBJECT) === 0) return this.rareObjectTest(rule, v);
        const { reuses } = this;
        const ask = `return ${this.ask(rule, 'v')}`;
        const other = isOpen(rule) ? '' : `if(!${rule.rest && this.test(rule.rest, 'x')})return false`;
        if (readsByName(rule, slots)) {
            // Literals go first, since they are what rules out most branches of a union.
            const reads = slots
                .toSorted((a, b) => Number(isLiteral(b.rule)) - Number(isLiteral(a.rule)))
                .map(slot => {
                    const [key, test] = [quote(slot.key), this.test(slot.rule, 'x')];
                    if (slot.weight > 0) return `x=v[${key}];if(x===undefined||!${test})return false;`;
                    return `x=v[${key}];if(x!==undefined&&!${test}){if(${this.use(lists, 'v', key)})return false;${ask}}`;
                });
            return all([
                this.call(`let x;${reads.join('')}${other && this.otherKeys(slots, other)}return true`, v),
                this.keysTest(rule, v)
            ]);
        }
        const members = slots.map(slot => `if(!${this.test(slot.rule, 'x')})return false;${seen(slot)}continue;`);
        const start = this.reuses > reuses ? `if(v.constructor!==Object)${ask};` : SETTLE;
        const loop = `for(const k in v){const x=${this.use(read, 'v,k')};if(x===undefined)${ask};${byKey(slots, members)}${other}}`;
        const call = this.call(`let n=${rule.needed},c=0;${start}${loop}if(${this.hides(rule, slots)})${ask};return n===0`, v);
        const tag = tagOf(rule);
        return all([tag ? this.literals(tag.rule, `${v}[${quote(tag.key)}]`) : 'true', call, this.keysTest(rule, v)]);
    }

    private rareObjectTest(rule: Rule, v: string): string {
        const parts = split(rule, OBJECT);
        if (parts === null) return this.ask(rule, v);
        const { reuses } = this;
        const { patternProperties, dependencies, dependentRequired, dependentSchemas, unevaluatedProperties } = rule.extra!;
        const dependents: [string, string[] | Rule][] = [dependencies, dependentRequired, dependentSchemas].flatMap(list => list ?? []);
        const present = (key: string) =>
            key in Object.prototype ? this.use(has, v, this.bind(key)) : `${v}[${quote(String(key))}]!==undefined`;
        const terms = [
            this.test(parts.common, v),
            patternProperties ? this.patternTest(rule, patternProperties, v) : 'true',
            ...dependents.map(
                ([key, needs]) =>
                    `(!(${present(key)})||${Array.isArray(needs) ? all(needs.map(name => present(name))) : this.test(needs, v)})`
            ),
            unevaluatedProperties
                ? this.call(`let x;${this.otherKeys([...certainNames(rule)], `return ${this.use(parts.rare, 'v')}`)}return true`, v)
                : 'true'
        ];
        return all([this.reuses > reuses ? this.step() : 'true', ...terms]);
    }

    private patternTest(rule: Rule, patterns: [RegExp, Rule][], v: string): string {
        const matches = patterns.map(
            ([pattern, child]) => `if(${this.bind(pattern)}.test(k)){r=true;if(!${this.test(child, 'x')})return false}`
        );
        const declared = any(['r', ...rule.slots().map(slot => `k===${quote(slot.key)}`)]);
        const other = isOpen(rule) ? '' : `if(!${declared}&&!${rule.rest && this.test(rule.rest, 'x')})return false`;
        return this.call(`for(const k in v){let x=${this.use(read, 'v,k')},r=false;${matches.join('')}${other}}return true`, v);
    }

    private objectFinding(rule: Rule, v: string): string {
        const { reuses } = this;
        const slots = rule.slots();
        const note = (slot: string, key: string) => `f=${this.use(noteProperty, this.bind(rule), slot, key, 'x,r', this.mode, 'f')}`;
        const other = isOpen(rule) ? '' : `r=${!rule.rest || this.finding(rule.rest, 'x')}`;
        const start = `if(!${all([isObject('v'), this.keysTest(rule, 'v')])})return ${rule.pass & NULL ? 'v!==null' : true};let x,r,f=null;`;
        const end = `return(n!==0||f!==null)&&${this.use(conclude, this.bind(rule), 'v,n,f', this.mode)}`;
        if (readsByName(rule, slots)) {
            const reads = slots.map(slot => {
                const hidden = slot.weight > 0 ? '' : `if(!${this.use(lists, 'v', quote(slot.key))})return true;`;
                const present = `if(r=${this.finding(slot.rule, 'x')}){${hidden}${note(this.bind(slot), '""')}}`;
                return `x=v[${quote(slot.key)}];if(x===undefined)n+=${slot.weight};else ${present}`;
            });
            return this.call(
                `${start}let n=0;${reads.join('')}${other && this.otherKeys(slots, `if(${other})${note('null', 'k')}`)}${end}`,
                v
            );
        }
        const members = slots.map((slot, i) => {
            const finding = (slot.weight > 0 && slot.rule.types & OTHER ? 'x===undefined||' : '') + this.finding(slot.rule, 'x');
            const outranked = this.mode === ALL || slot.rule.flags === 0 ? '' : `if(f!==null&&f.rank<${slot.rank}&&x!==undefined)continue;`;
            return `${seen(slot)}${outranked}if(${finding.startsWith('!') ? finding.slice(1) : `!(r=${finding})`})continue;i=${i};break s;`;
        });
        // Findings share one call, so that the first of them teaches the optimiser about all the others.
        const pick = `s:{${byKey(slots, members)}if(!(${other || false}))continue}${note(`${this.bind([...slots, null])}[i]`, 'k')}`;
        const loop = `for(const k in v){let i=${slots.length};x=${this.use(read, 'v,k')};r=true;${pick}}`;
        // Giving up after the loop would take quadratic time in a recursive schema.
        const settle = this.reuses > reuses ? 'if(v.constructor!==Object)return true;' : SETTLE;
        return this.call(`${start}let n=${rule.needed},c=0;${settle}${loop}if(${this.hides(rule, slots)})return true;${end}`, v);
    }

    private otherKeys(known: (Slot | string)[], body: string): string {
        const unknown = all(known.map(name => `k!==${quote(typeof name === 'string' ? name : name.key)}`));
        return `for(const k in v)if(${unknown}){x=${this.use(read, 'v,k')};${body}}`;
    }

    // Whether a loop by key may have passed over a property.
    private hides(rule: Rule, slots: Slot[]): string {
        const optional = slots.filter(slot => slot.weight === 0).length;
        return `(n!==0||c!==${optional})&&v.constructor!==Object||n!==0&&${this.use(hidesRequired, this.bind(rule), 'v,n')}`;
    }

    private step(): string {
        return `++${this.bind(effort)}.steps`;
    }

    private ask(rule: Rule, v: string): string {
        return this.use(quiet, this.bind(rule), v);
    }

    private use(helper: unknown, ...args: (string | number)[]): string {
        return `${this.bind(helper)}(${args})`;
    }

    private bind(value: unknown): string {
        if (!this.bound.has(value)) this.bound.set(value, `b${this.bound.size}`);
        return this.bound.get(value)!;
    }

    private call(body: string, v: string): string {
        const name = `f${this.names++}`;
        this.functions.push(`const ${name}=function(v){${body}};`);
        return `${name}(${v})`;
    }
}

const quote = (text: string) => JSON.stringify(text);
const isObject = (v: string) => `typeof ${v}==="object"&&${v}!==null&&!Array.isArray(${v})`;
const any = (terms: string[]) => `(${terms.join('||') || false})`;
const count = (terms: string[]) => `0${terms.map(term => `+(${term}?1:0)`).join('')}`;
const asFunction = (expression: string) => (/^f\d+\(v\)$/.test(expression) ? expression.slice(0, -3) : `v=>${expression}`);

function all(terms: string[]): string {
    const needed = terms.filter(term => term !== 'true');
    return needed.length === 0 ? 'true' : `(${needed.join('&&')})`;
}

function sized(size: string, { extra }: Rule, unit: string): string {
    const [min, max] = [extra?.[`min${unit}`], extra?.[`max${unit}`]];
    return all([min > 0 ? `${size}>=${+min}` : 'true', max < Infinity ? `${size}<=${+max}` : 'true']);
}

// A loop by key keeps the weight n of the required properties that it has not seen, and the count c of optional ones that it has.
const seen = ({ weight }: Slot) => (weight > 0 ? `n-=${weight};` : 'c++;');

function byKey(slots: Slot[], members: string[]): string {
    const groups = new Map<number, string>();
    for (const [i, slot] of slots.entries()) {
        const group = slots.length > FEW_KEYS ? slot.key.length : 0;
        groups.set(group, `${groups.get(group) ?? ''}case ${quote(slot.key)}:${members[i]}`);
    }
    if (slots.length <= FEW_KEYS) return `switch(k){${groups.get(0) ?? ''}}`;
    return `switch(k.length){${[...groups].map(([length, cases]) => `case ${length}:switch(k){${cases}}break;`).join('')}}`;
}

const isOpen = ({ rest }: Rule) => rest === null || (rest !== false && rest.pass === ANY);

// Whether the rule comes down to a list of scalars. A format might not give the same answer every time.
function isLiteral({ values, logic, extra }: Rule): boolean {
    return values !== null && logic === null && !extra?.formatTest && !values.some(value => isContainer(value) || Number.isNaN(value));
}

// The property that a test of this rule looks at before any other.
function tagOf(rule: Rule): Slot | undefined {
    return rule.slots().find(slot => slot.weight > 0 && slot.rank > 0 && slot.rule.values?.length === 1 && isLiteral(slot.rule));
}

// The kinds of value that the rule may hand on to other rules.
const descent = ({ types, pass, logic }: Rule) => (logic === null ? types & ~pass & (ARRAY | OBJECT) : types);

// Whether tests of both rules may go further into the same value.
function overlap(a: Rule, b: Rule): boolean {
    const kinds = descent(a) & descent(b);
    if (kinds !== OBJECT || (a.plain & b.plain & OBJECT) === 0) return kinds !== 0;
    const [first, second] = [tagOf(a), tagOf(b)];
    return !first || first.key !== second?.key || first.rule.values![0] === second.rule.values![0];
}

const overlapping = (rules: Rule[]) => rules.length > MAX_KEYS || rules.some((a, i) => rules.slice(0, i).some(b => overlap(a, b)));

// Roughly how many rules emit() would print.
export function sizeOf(root: Rule): number {
    const rules = new Set([root]);
    let size = 0;
    for (const rule of rules) {
        if ((size += 1 + rule.size) > MAX_RULES) return MAX_RULES;
        const related = [rule.items, rule.rest, rule.slots().map(slot => slot.rule), ...Object.values(rule.logic ?? {})];
        for (const other of related.flat()) if (other instanceof Rule) rules.add(other);
    }
    return size;
}
