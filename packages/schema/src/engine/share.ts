// Equal schemas share one validator. They are compared as built rules, which is all that validation depends on.
import type { Extra } from './rule';
import { Rule } from './rule';
import type { DataValidationCxt, EngineOptions, ErrorObject, Loose, Validator } from './types';
import { validator } from './validator';
import { copy, isContainer } from './values';

interface Shared {
    // The rules as they were built, flattened.
    tokens: unknown[];
    validate: Validator;
}

// An ordinary server compiles fewer schemas than this, and pays nothing.
const SHARE_AFTER = 500;
const MAX_SIGHTINGS = 16_000;
const ENTRY_WEIGHT = 100;

// Without WeakRef, as in Workers with an old compatibility date, the table keeps its validators alive and has to be smaller.
const WEAK = typeof WeakRef === 'function';
const CAPACITY = WEAK ? 2_000_000 : 150_000;

const table = new Map<number, { held: { deref(): Shared | undefined }; weight: number }>();
// A schema seen only once leaves nothing but its hash.
const sightings = new Set<number>();
let compiled = 0;
let weight = 0;

class Trace {
    readonly tokens: unknown[] = [];
    hash = 0;
    weight = ENTRY_WEIGHT;
    private targets: Map<Rule, number> | undefined;

    constructor(
        private readonly root: Rule,
        private readonly borrowed: Set<Rule> | null
    ) {}

    value(v: Loose): void {
        if (typeof v === 'string') this.text(v);
        else if (typeof v === 'number') this.token(v, Number.isInteger(v) ? v ^ (v / 2 ** 32) : v * 65_599);
        else if (v instanceof Rule) this.rule(v);
        else if (Array.isArray(v)) {
            this.token(Array, v.length);
            for (let i = 0; i !== v.length; i++) this.value(v[i]);
            this.token(Trace, 1);
        } else if (isContainer(v) && Object.getPrototypeOf(v) === Object.prototype) {
            this.token(Object, 2);
            for (const key in v) {
                this.text(key);
                this.value(v[key]);
            }
            this.token(Trace, 1);
        } else this.token(v, v === true ? 3 : v === false ? 4 : 5);
    }

    private token(token: unknown, hash: number): void {
        this.tokens.push(token);
        this.weight += typeof token === 'string' ? 1 + (token.length >> 5) : 1;
        this.hash = Math.imul(this.hash ^ hash ^ (this.hash >>> 15), 0x9e_37_79_b1);
    }

    private text(text: string): void {
        let hash = 0;
        for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.codePointAt(i)!, 0x01_00_01_93);
        this.token(text, hash);
    }

    private rule(rule: Rule | false | null): void {
        if (!rule || rule.keyword === '' || this.borrowed?.has(rule)) return this.token(rule, rule ? rule.types : rule === null ? 6 : 7);
        this.token(Rule, 8);
        if (rule.parent === null && (rule !== this.root || this.tokens.length > 1)) {
            const seen = rule === this.root ? 0 : this.targets?.get(rule);
            if (seen !== undefined) return this.token(seen, seen);
            (this.targets ??= new Map()).set(rule, this.tokens.length);
        }
        const { logic, extra } = rule;
        this.token(rule.keyword, rule.keyword.length);
        this.token(rule.key, 9);
        this.token(rule.types | (rule.plain << 10) | (rule.pass << 20), rule.types);
        this.token(rule.flags, rule.flags);
        this.value(rule.type);
        this.value(rule.values);
        this.rule(rule.items);
        this.rule(rule.rest);
        this.token(rule.size, rule.size);
        for (let slot = rule.first!, left = rule.size; left > 0; slot = slot.next, left--) {
            this.text(slot.key);
            this.token(slot.rank > 0 ? slot.weight : ~slot.weight, slot.weight);
            if (slot.rank > 0) this.rule(slot.rule);
        }
        // The body, the limits and the index repeat what is here.
        this.value(
            logic && [logic.refs, logic.not, logic.anyOf, logic.oneOf, logic.allOf, logic.condition, logic.whenTrue, logic.whenFalse]
        );
        for (const name in extra) {
            this.token(name, name.length);
            if (name === 'regExp') this.value(describe(extra.regExp));
            else if (name === 'patternProperties') this.value(extra[name]?.map(([pattern, child]) => [describe(pattern), child]));
            else if (name !== 'index') this.value(extra[name as keyof Extra]);
        }
        this.token(Trace, 1);
    }
}

const describe = (pattern: unknown) =>
    pattern instanceof RegExp && Object.getPrototypeOf(pattern) === RegExp.prototype
        ? String(pattern)
        : ((pattern as Loose)?.fingerprint ?? pattern);

function sameTokens(a: unknown[], b: unknown[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i !== a.length; i++) if (!Object.is(a[i], b[i])) return false;
    return true;
}

function forget(hash: number): void {
    weight -= table.get(hash)?.weight ?? 0;
    table.delete(hash);
}

function remember(hash: number, size: number, shared: Shared): Shared {
    const entry = { held: WEAK ? new WeakRef(shared) : { deref: () => shared }, weight: size };
    forget(hash);
    table.set(hash, entry);
    weight += entry.weight;
    while (weight > CAPACITY) forget(table.keys().next().value!);
    return shared;
}

export function sharedValidator(rule: Rule, opts: EngineOptions, borrowed: Set<Rule> | null): unknown {
    // A table that keeps its validators alive could not tell how much their borrowed rules weigh.
    if (++compiled <= SHARE_AFTER || (borrowed && !WEAK)) return validator(rule, opts);
    const trace = new Trace(rule, borrowed);
    trace.value(rule);
    for (const option of [opts.allErrors, opts.eval, opts.metered, opts.messages, opts.code?.regExp]) trace.value(option);
    const { tokens } = trace;
    const hash = trace.hash >> 2;
    const known = table.get(hash)?.held.deref();
    if (known && sameTokens(known.tokens, tokens)) return borrow(known);
    if (!known && sightings.has(hash))
        return borrow(remember(hash, trace.weight, { tokens: [...tokens], validate: validator(rule, opts) as Validator }));
    if (sightings.size === MAX_SIGHTINGS) sightings.clear();
    sightings.add(hash);
    return validator(rule, opts);
}

function borrow(shared: Shared): unknown {
    let copies: Map<unknown, unknown> | undefined;
    shared.validate.errors = null;
    return function validate(data: unknown, context?: DataValidationCxt) {
        const self = validate as Validator;
        const inner = shared.validate;
        if (inner(data, context)) {
            if (self.errors !== null) self.errors = null;
            return true;
        }
        self.errors = inner.errors;
        inner.errors = null;
        for (const error of self.errors!) copies = detach(error, copies);
        return false;
    };
}

// Three errors quote an array or object from the rules. Each borrower gets a copy of its own, in case it edits that.
function detach({ keyword, params }: ErrorObject, copies: Map<unknown, unknown> | undefined): typeof copies {
    const quoted =
        keyword === 'type' ? params.type : keyword === 'enum' ? params.allowedValues : keyword === 'const' && params.allowedValue;
    if (!isContainer(quoted)) return copies;
    copies ??= new Map();
    if (!copies.has(quoted)) copies.set(quoted, copy(quoted));
    params[keyword === 'type' ? 'type' : keyword === 'enum' ? 'allowedValues' : 'allowedValue'] = copies.get(quoted);
    return copies;
}
