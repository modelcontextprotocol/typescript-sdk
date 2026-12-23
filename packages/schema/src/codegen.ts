// The eval engine: turns the IR into JavaScript source and compiles it with `new Function`.
// Schemas are untrusted, so everything taken from one must enter the source through `literal`.
import type { ArrayRules, Check, Logic, Node, NumberRules, ObjectRules, StringRules, Union } from './ir';
import { ANY, ARRAY, BOOLEAN, FRACTION, INTEGER, isBare, NULL, NUMBER, OBJECT, SHARED, STRING, UNBOUNDED } from './ir';
import type { JsonObject } from './runtime';
import { codePoints, includes, isInherited, isMultipleOf, isUnique, own, read } from './runtime';
import { SchemaError } from './types';
import { checkTracked } from './unevaluated';

// The lengths past which a hash lookup beats a chain of comparisons.
const MAX_VALUES = 16;
const MAX_CASES = 64;
// Objects with fewer optional properties are always read by name, and wider ones always by key.
const MIN_OPTIONAL = 4;
const MAX_NAMED = 256;
// References can copy a small schema's strings into a great many places.
const MAX_LITERAL = 200;
const MAX_SOURCE = 4_000_000;

/** Throws whatever `new Function` throws where the runtime refuses it. */
export function generate(root: Node): Check {
    return new Generator().build(root);
}

/**
 * Reading properties by name is almost free until V8 has seen more than four layouts at that spot,
 * and can then be over 10 times slower than looping over the keys. Optional properties, which tool
 * arguments are full of, cause exactly that. Such objects get both versions, and this picks one.
 */
class Layouts {
    varied = false;
    wait = 0;
    samples = 0;
    seen: number[] = [];
    maxKeys: number;

    constructor(maxKeys: number) {
        this.maxKeys = maxKeys;
    }

    sample(object: JsonObject): boolean {
        let hash = 0;
        let keys = 0;
        for (const key in object) {
            // eslint-disable-next-line unicorn/prefer-code-point -- reads UTF-16 units
            hash = (hash * 131 + key.length * 29 + key.charCodeAt(0)) & 0x7f_ff_ff;
            keys++;
        }
        // Sample ever more rarely, and stop if a loop would mostly visit undeclared keys.
        this.wait = keys > this.maxKeys ? UNBOUNDED : this.samples++ >> 3;
        if (keys > this.maxKeys || this.seen.includes(hash)) return false;
        this.seen = [...this.seen, hash];
        return (this.varied = this.seen.length > 4);
    }
}

// Each array, object and combinator becomes a small function of `d`, which V8 compiles on first use
// and inlines where that pays. `v` holds a child, `k` a key, and `n` and `m` counts.
class Generator {
    constants = new Map<unknown, string>();
    functions = new Map<Node, string>();
    declarations = '';
    lists = 0;

    build(root: Node): Check {
        let main = '';
        this.reference(root);
        // The map grows during the loop, which visits every function without recursing.
        for (const [node, name] of this.functions) {
            const code = block(this.body(node));
            if (node === root) main = code;
            else this.declarations += `function ${name}${code}`;
            if (main.length + this.declarations.length > MAX_SOURCE) throw new SchemaError('schema is too large to generate code for');
        }
        // The parentheses make V8 compile the root now rather than parse it twice.
        const source = `"use strict";const f0=(function${main});${this.declarations}return f0`;
        const factory = new Function('C', source) as (constants: unknown[]) => Check;
        return factory([...this.constants.keys()]);
    }

    reference(node: Node): string {
        let name = this.functions.get(node);
        if (name === undefined) this.functions.set(node, (name = `f${this.functions.size}`));
        return name;
    }

    /** Spells out short JSON primitives, and passes anything else in by reference. */
    literal(value: unknown): string {
        if (typeof value === 'string' && value.length <= MAX_LITERAL) return JSON.stringify(value);
        if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value);
        let name = this.constants.get(value);
        if (name === undefined) {
            const index = this.constants.size;
            this.constants.set(value, (name = `c${index}`));
            this.declarations += `const ${name}=C[${index}];`;
        }
        return name;
    }

    /** An expression that is truthy when the variable `value` is valid. It binds as tightly as `&&`. */
    test(node: Node, value: string): string {
        const inline = node.flags & SHARED ? isBare(node) : !(node.array || node.object || node.logic);
        return inline ? this.scalar(node, value) || 'true' : `${this.reference(node)}(${value})`;
    }

    /** Statements that return false when `d` is invalid. */
    body(node: Node): string {
        let code = demand(this.scalar(node, 'd'));
        if (node.array) code += when(guard(node.types, ARRAY), this.array(node.array));
        if (node.object) code += when(guard(node.types, OBJECT), this.object(node.object));
        return node.logic ? code + this.logic(node.logic) : code;
    }

    /** The type, value, number and string rules as one expression, empty when there are none. */
    scalar({ types, values, number, string }: Node, value: string): string {
        // Checking for a string first keeps the comparisons specialised after a value of another type.
        let code = values && types !== STRING ? '' : typeTest(types, value);
        if (values) code = and(code, this.values(values, value));
        if (number) {
            const rules = and(types === ANY ? typeTest(NUMBER, value) : '', this.number(number, value));
            code = and(code, rules && types & ~NUMBER ? `(typeof ${value}!=="number"||${rules})` : rules);
        }
        if (string) {
            const rules = this.string(string, value);
            code = and(code, rules && types !== STRING ? `(typeof ${value}!=="string"||${rules})` : rules);
        }
        return code;
    }

    values(values: unknown[], value: string): string {
        if (values.some(item => typeof item === 'object' && item !== null)) {
            return `${this.literal(includes)}(${this.literal(values)},${value})`;
        }
        if (values.length > MAX_VALUES) return `${this.literal(new Set(values))}.has(${value})`;
        return `(${values.map(item => `${value}===${this.literal(item)}`).join('||')})`;
    }

    number(rules: NumberRules, value: string): string {
        let code = '';
        if (rules.minimum > -Infinity) code = `${value}>=${this.literal(rules.minimum)}`;
        if (rules.maximum < Infinity) code = and(code, `${value}<=${this.literal(rules.maximum)}`);
        if (rules.exclusiveMinimum > -Infinity) {
            code = and(code, `${value}>${this.literal(rules.exclusiveMinimum)}`);
        }
        if (rules.exclusiveMaximum < Infinity) {
            code = and(code, `${value}<${this.literal(rules.exclusiveMaximum)}`);
        }
        if (rules.multipleOf === 0) return code;
        return and(code, `${this.literal(isMultipleOf)}(${value},${this.literal(rules.multipleOf)})`);
    }

    string({ minLength, maxLength, pattern, format }: StringRules, value: string): string {
        let code = minLength === 1 ? `${value}!==""` : '';
        if (minLength > 1) {
            const exact = `${this.literal(codePoints)}(${value})>=${this.literal(minLength)}`;
            code = `(${value}.length>=${this.literal(minLength * 2 - 1)}||${exact})`;
        }
        if (maxLength < UNBOUNDED) {
            const exact = `${this.literal(codePoints)}(${value})<=${this.literal(maxLength)}`;
            code = and(code, `(${value}.length<=${this.literal(maxLength)}||${exact})`);
        }
        if (pattern) code = and(code, `${this.literal(pattern)}.test(${value})`);
        return format ? and(code, `${this.literal(format)}(${value})`) : code;
    }

    range(count: string, min: number, max: number): string {
        const atLeast = min > 0 ? `${count}>=${this.literal(min)}` : '';
        return demand(and(atLeast, max < UNBOUNDED ? `${count}<=${this.literal(max)}` : ''));
    }

    array(rules: ArrayRules): string {
        const { prefixItems, items, contains, minContains, maxContains } = rules;
        let code = this.range('d.length', rules.minItems, rules.maxItems);
        for (const [i, node] of prefixItems.entries()) {
            code += demand(`d.length<=${i}||(v=d[${i}],${this.test(node, 'v')})`);
        }
        if (items) code += eachItem(prefixItems.length, demand(this.test(items, 'v')));
        if (contains) {
            const enough = this.literal(maxContains < UNBOUNDED ? maxContains + 1 : minContains);
            code += 'm=0;' + eachItem(0, `if(${this.test(contains, 'v')}&&++m>=${enough})break`);
            code += this.range('m', minContains, maxContains);
        }
        return rules.uniqueItems ? code + demand(`${this.literal(isUnique)}(d)`) : code;
    }

    property(object: string, name: string): string {
        const key = this.literal(name);
        return isInherited(name) ? `${this.literal(own)}(${object},${key})` : `${object}[${key}]`;
    }

    object(rules: ObjectRules): string {
        const { names, required, additional } = rules;
        const fields = listFields(rules);
        const needsKeys =
            (additional !== null && (additional.types !== 0 || fields.length > names.length)) ||
            rules.patterns.length > 0 ||
            rules.propertyNames !== null ||
            rules.minProperties > required.length ||
            rules.maxProperties < UNBOUNDED;

        let code: string;
        if (needsKeys || fields.length > MAX_NAMED) {
            code = this.byKey(rules, fields);
        } else if (fields.length - required.length < MIN_OPTIONAL) {
            code = this.byName(rules, fields);
        } else {
            const layouts = this.literal(new Layouts(fields.length * 2));
            const byKey = block(this.byKey(rules, fields));
            this.declarations += `function k${layouts}${byKey}`;
            code = `if(${layouts}.varied||--${layouts}.wait<0&&${layouts}.sample(d))`;
            code += `{${demand(`k${layouts}(d)`)}}else{${this.byName(rules, fields)}}`;
        }
        for (const [name, node] of rules.dependents) {
            code += demand(`${this.property('d', name)}===void 0||${this.test(node, 'd')}`);
        }
        return code;
    }

    /** Reads each declared property. A closed object must have no more keys than that finds. */
    byName(rules: ObjectRules, fields: Field[]): string {
        const closed = rules.additional !== null;
        let all = '';
        for (const { name, node, required } of fields) {
            const load = `v=${this.property('o', name)}`;
            const test = node ? this.test(node, 'v') : 'true';
            if (!required) all = and(all, `((${load})===void 0||${test}${closed ? '&&++n' : ''})`);
            else if (!node || node.types === ANY) all = and(all, `(${load})!==void 0&&${test}`);
            else all = and(all, `(${load},${test})`);
        }
        const code = all && `var o=d.constructor===Object?d:${this.literal(toPlain)}(d);${demand(all)}`;
        if (!closed) return code;
        const recount = `for(const k in d)if(${this.literal(read)}(d,k)!==void 0&&--n<0)return false;`;
        return `n=${rules.required.length};${code}m=0;for(const k in d)m++;if(m>n)${recount}`;
    }

    /** Loops over the keys that the object has. */
    byKey(rules: ObjectRules, fields: Field[]): string {
        const { patterns, additional, propertyNames } = rules;
        const size = this.range('m', rules.minProperties, rules.maxProperties);
        const mark = additional && patterns.length > 0 ? 'matched=true;' : '';
        const rest = additional ? demand(this.test(additional, 'v')) : '';
        const cases = fields.map(({ name, node, required }): Case => {
            let code = required ? 'n++;' : '';
            if (node) code += demand(this.test(node, 'v')) + mark;
            // A name that is required but not declared is still an additional property.
            else if (additional && !mark) code += demand(`${this.reference(additional)}(v)`);
            return [name, code];
        });

        let body = (size && 'm++;') + (mark && 'let matched=false;');
        if (propertyNames) body += demand(this.test(propertyNames, 'k'));
        body += this.dispatch('k', cases, mark ? '' : rest);
        for (const [pattern, node] of patterns) {
            body += when(`${this.literal(pattern)}.test(k)`, demand(this.test(node, 'v')) + mark);
        }
        if (mark) body += when('!matched', rest);
        const found = this.range('n', rules.required.length, UNBOUNDED);
        return `n=m=0;for(const k in d)if((v=${this.literal(read)}(d,k))!==void 0){${body}}${found}${size}`;
    }

    dispatch(subject: string, cases: Case[], fallback: string): string {
        if (cases.length === 0) return fallback;
        const indexes = cases.length > MAX_CASES && new Map(cases.map(([label], i) => [label, i]));
        let code = `switch(${indexes ? `${this.literal(indexes)}.get(${subject})` : subject}){`;
        for (const [i, [label, body]] of cases.entries()) {
            code += `case ${indexes ? i : this.literal(label)}:${body}break;`;
        }
        return `${code}default:${fallback}}`;
    }

    logic({ allOf, anyOf, oneOf, not, condition, consequent, alternate, tracked }: Logic): string {
        // eslint-disable-next-line unicorn/consistent-function-scoping -- uses the enclosing scope
        const test = (node: Node | null): string => (node ? this.test(node, 'd') : 'true');
        let code = allOf.map(node => demand(test(node))).join('');
        if (anyOf) code += this.union(anyOf, false);
        if (oneOf) code += this.union(oneOf, true);
        if (not) code += `if(${test(not)})return false;`;
        if (condition) code += demand(`${test(condition)}?${test(consequent)}:${test(alternate)}`);
        if (!tracked) return code;
        const list = `l${this.lists++}`;
        const checks = tracked.nodes.map(node => this.reference(node));
        this.declarations += `const ${list}=[${checks.join(',')}];`;
        return code + demand(`${this.literal(checkTracked)}(${this.literal(tracked)},${list},d)`);
    }

    union({ branches, tag, cases }: Union, exclusive: boolean): string {
        if (tag !== null && cases) {
            const calls = Array.from(cases, ([key, node]): Case => [key, demand(`${this.reference(node)}(d)`)]);
            return demand(typeTest(OBJECT, 'd')) + this.dispatch(this.property('d', tag), calls, 'return false;');
        }
        const onMatch = exclusive ? 'if(m++)return false;' : 'break any;';
        const tests = branches.map(node => `if(${this.test(node, 'd')})${onMatch}`).join('');
        return exclusive ? `m=0;${tests}${demand('m')}` : `any:{${tests}return false}`;
    }
}

type Case = [label: unknown, body: string];

interface Field {
    name: string;
    node: Node | null;
    required: boolean;
}

/** Required names come first, as they are the likeliest to be present and the quickest to fail. */
function listFields({ names, nodes, required }: ObjectRules): Field[] {
    const fields = new Map<string, Field>();
    for (const name of required) fields.set(name, { name, node: null, required: true });
    for (const [i, name] of names.entries()) fields.set(name, { name, node: nodes[i]!, required: fields.has(name) });
    return [...fields.values()];
}

/** Copies what a loop over the keys would see, which leaves out a class instance's getters. */
function toPlain(object: JsonObject): JsonObject {
    const copy = Object.create(null) as JsonObject;
    for (const key in object) copy[key] = object[key];
    return copy;
}

function typeTest(types: number, value: string): string {
    if (types === ANY) return '';
    const tests: string[] = [];
    if (types & STRING) tests.push(`typeof ${value}==="string"`);
    if (types & FRACTION) tests.push(`Number.isFinite(${value})`);
    else if (types & INTEGER) tests.push(`Number.isInteger(${value})`);
    if (types & BOOLEAN) tests.push(`typeof ${value}==="boolean"`);
    if (types & NULL) tests.push(`${value}===null`);
    if (types & ARRAY) tests.push(`Array.isArray(${value})`);
    if (types & OBJECT) tests.push(`typeof ${value}==="object"&&${value}!==null&&!Array.isArray(${value})`);
    return tests.length > 1 ? `(${tests.join('||')})` : (tests[0] ?? 'false');
}

/** The cheapest test for one type, given that `d` has one of `types`. */
function guard(types: number, type: number): string {
    return types === type ? '' : types === (type | NULL) ? 'd!==null' : typeTest(type, 'd');
}

function block(code: string): string {
    return `(d){var v,n,m;${code}return true}`;
}

function eachItem(start: number, code: string): string {
    return `for(let i=${start};i<d.length;i++){v=d[i];${code}}`;
}

function when(condition: string, code: string): string {
    return condition ? `if(${condition}){${code}}` : code;
}

function and(left: string, right: string): string {
    return left && right ? `${left}&&${right}` : left || right;
}

function demand(condition: string): string {
    return condition && `if(!(${condition}))return false;`;
}
