// Fusion judges all the subschemas that apply to one value in one pass. Each is a bit, so their combination is mask arithmetic.
import { cache, extraOf, grow } from './growth';
import { ARRAY, kindOf, OBJECT, QUIET } from './kinds';
import { charge, chargeKeys, chargeLookup } from './meter';
import type { Rule } from './rule';
import { UNEVALUATED, WIDE } from './rule';
import { check, inspect, read } from './scan';
import type { Loose } from './types';
import { sameText } from './values';

const WIDTH = 30;
const MAX_FUSIONS = 8;
// Together these keep the memory that fusions take in proportion to the schema.
const FEW_KEYS = 8;
const MAX_USES = 1024;

// A rule whose failure sets `bit`.
interface Use {
    rule: Rule;
    bit: number;
    next: Use | null;
}

// Sets `bit` from the bits of its operands. `keys` is a mask of the required keys that the pass must have seen.
interface Gate {
    bit: number;
    keys: number;
    all: number;
    any: number;
    one: number;
    not: number;
    condition: number;
    whenTrue: number;
    whenFalse: number;
    next: Gate | null;
}

interface Literal {
    value: unknown;
    failed: number;
    next: Literal | null;
}

// What a list of uses makes of one kind of value. Types and literals are decided in advance.
interface Sieve {
    kind: number;
    next: Sieve | null;
    // The bits that fail for a value that is not among the literals.
    failed: number;
    literals: Literal | null;
    undecided: Use | null;
    // The undecided uses, fused.
    fusion: Fusion | null | undefined;
}

// Everything that the fused subschemas say about one key, or about any other member. Members form a ring, like slots.
class Member {
    declare key: string;
    declare next: Member;
    declare sieves: Sieve | null;
    declare keyBit: number;
    declare forbidden: number;
    declare uses: Use | null;

    constructor(key: string, keyBit: number, parts: Use[], pick: (rule: Rule) => Rule | false | null) {
        this.key = key;
        this.next = this;
        this.sieves = null;
        this.keyBit = keyBit;
        this.forbidden = 0;
        this.uses = null;
        for (const { rule, bit } of parts) {
            const child = pick(rule);
            if (child === false) this.forbidden |= bit;
            else if (child !== null) this.uses = { rule: child, bit, next: this.uses };
        }
    }
}

// A fusion specialised to one kind of value.
interface Plan {
    kind: number;
    next: Plan | null;
    // The subschemas that judge the value whole, outside the pass over its members.
    whole: Sieve;
    gates: Gate | null;
    first: Member | null;
    index: Map<string, Member> | null;
    other: Member | null;
    // The subschemas that the pass stands in for.
    merged: Use[];
    // The required keys, in the order of their bits.
    required: string[];
}

export interface Fusion {
    roots: Rule[];
    rootBits: number[];
    // Operands come before the rules that combine them.
    rules: Rule[];
    plans: Plan | null;
}

// Returns null if there are more subschemas than bits, or if they contain themselves.
export function fuse(roots: Rule[]): Fusion | null {
    const rules: Rule[] = [];
    const counted: Rule[] = [];
    let room = WIDTH;
    const add = (rule: Rule | null): boolean => {
        if (rule === null || rules.includes(rule)) return true;
        if (room-- === 0) return false;
        const costly = rule !== roots[0] && (rule.logic !== null || rule.size > FEW_KEYS);
        if (costly && rule.extra?.fused === MAX_FUSIONS) return false;
        if (costly) counted.push(rule);
        if (rule.logic !== null) {
            const { refs, allOf, anyOf, oneOf, not, condition, whenTrue, whenFalse } = rule.logic;
            const operands = [...refs, ...allOf, ...(anyOf ?? []), ...(oneOf ?? []), not, condition, whenTrue, whenFalse];
            charge(operands.length >> 2);
            if (anyOf?.length === 0 || oneOf?.length === 0 || !operands.every(operand => add(operand))) return false;
        }
        rules.push(rule);
        return true;
    };
    if (!roots.every(root => add(root))) return null;
    for (const rule of counted) cache(extraOf(rule), 'fused', (rule.extra!.fused ?? 0) + 1, 0);
    grow(24 + rules.length);
    return { roots, rootBits: roots.map(root => 1 << rules.indexOf(root)), rules, plans: null };
}

// Members share their fusions, so that recursive schemas stay finite.
function fuseUses(uses: Use): Fusion | null {
    const roots: Rule[] = [];
    for (let use: Use | null = uses; use !== null; use = use.next) roots.push(use.rule);
    const known = uses.rule.extra?.fusions ?? [];
    const found = known.find(other => other.roots.length === roots.length && other.roots.every((root, i) => root === roots[i]));
    if (found || known.length === MAX_FUSIONS) return found ?? null;
    const fusion = fuse(roots);
    if (fusion) cache(extraOf(uses.rule), 'fusions', [...known, fusion], 8);
    return fusion;
}

function sieveFor(uses: Use | null, kind: number, failed: number, next: Sieve | null): Sieve {
    const sieve: Sieve = { kind, next, failed, literals: null, undecided: null, fusion: undefined };
    const accepted = new Map<unknown, number>();
    for (let use = uses; use !== null; use = use.next) {
        const { rule, bit } = use;
        grow(3);
        const values = (rule.plain & kind) === 0 ? null : rule.values;
        if ((rule.pass & kind) !== 0) continue;
        if (values !== null && accepted.size + values.length <= WIDTH) {
            for (const value of values) {
                if (kindOf(value) === kind && check(rule, value, QUIET) === null) accepted.set(value, (accepted.get(value) ?? 0) | bit);
            }
            sieve.failed |= bit;
        } else if ((rule.types & kind & ~(rule.logic?.not?.pass ?? 0)) === 0) sieve.failed |= bit;
        else sieve.undecided = { rule, bit, next: sieve.undecided };
    }
    grow(5 + 3 * accepted.size);
    for (const [value, bits] of accepted) sieve.literals = { value, failed: sieve.failed & ~bits, next: sieve.literals };
    return sieve;
}

function gateFor({ logic }: Rule, bit: number, keys: number, rules: Rule[], next: Gate | null): Gate {
    grow(6);
    const gate: Gate = { bit, keys, all: 0, any: 0, one: 0, not: 0, condition: 0, whenTrue: 0, whenFalse: 0, next };
    if (logic === null) return gate;
    const bitOf = (rule: Rule | null) => (rule === null ? 0 : 1 << rules.indexOf(rule));
    gate.not = bitOf(logic.not);
    gate.condition = bitOf(logic.condition);
    gate.whenTrue = bitOf(logic.whenTrue);
    gate.whenFalse = bitOf(logic.whenFalse);
    for (const rule of [...logic.refs, ...logic.allOf]) gate.all |= bitOf(rule);
    for (const rule of logic.anyOf ?? []) gate.any |= bitOf(rule);
    for (const rule of logic.oneOf ?? []) {
        // A branch that is listed twice can never be the only match.
        gate.not |= gate.one & bitOf(rule);
        gate.one |= bitOf(rule);
    }
    return gate;
}

// The part of a rule that is not left to its gate.
const ownPart = (rule: Rule) => (rule.logic === null || rule.flags & UNEVALUATED ? rule : rule.logic.body);

function planFor(fusion: Fusion, kind: number): Plan {
    const { rules } = fusion;
    const canMerge = (rule: Rule) => kind >= ARRAY && rule.limits === null && (rule.plain & ~rule.pass & kind) !== 0;
    // A subschema with no rival for this kind of value is quicker in the ordinary loop.
    const rivals = rules.filter(rule => canMerge(ownPart(rule)));
    const uses = rivals.reduce((sum, rule) => sum + rule.size, 0) * (1 + rivals.filter(rule => rule.rest).length);
    const contested = rivals.length > 1 && uses <= MAX_USES;
    const merged: Use[] = [];
    const keyBits = new Map<string, number>();
    let separate: Use | null = null;
    let gates: Gate | null = null;
    for (let i = rules.length - 1; i >= 0; i--) {
        const rule = ownPart(rules[i]!);
        const bit = 1 << i;
        const required = kind === OBJECT ? rule.slots().filter(slot => slot.weight > 0) : [];
        let keys = 0;
        if (contested && canMerge(rule) && keyBits.size + required.length <= WIDTH) {
            merged.push({ rule, bit, next: null });
            for (const { key } of required) {
                if (!keyBits.has(key)) keyBits.set(key, 1 << keyBits.size);
                keys |= keyBits.get(key)!;
            }
        } else separate = { rule, bit, next: separate };
        if (rules[i]!.logic !== null || keys !== 0) gates = gateFor(rules[i]!, bit, keys, rules, gates);
    }
    const plan: Plan = {
        kind,
        next: fusion.plans,
        whole: sieveFor(separate, kind, 0, null),
        gates,
        first: null,
        index: null,
        other: null,
        merged,
        required: [...keyBits.keys()]
    };
    if (merged.length > 0) plan.other = new Member('', 0, merged, rule => (kind === ARRAY ? rule.items : rule.rest));
    if (merged.length > 0 && kind === OBJECT) addMembers(plan, keyBits);
    return cache(fusion, 'plans', plan, 20 + 2 * rules.length);
}

function addMembers(plan: Plan, keyBits: Map<string, number>): void {
    const tables = new Map(plan.merged.map(({ rule }) => [rule, new Map(rule.slots().map(slot => [slot.key, slot.rule]))]));
    const keys = new Set([...tables.values()].flatMap(table => [...table.keys()]));
    const ring = [...keys].map(key => new Member(key, keyBits.get(key) ?? 0, plan.merged, rule => tables.get(rule)!.get(key) ?? rule.rest));
    grow(ring.length * (8 + 3 * plan.merged.length));
    for (const [i, member] of ring.entries()) member.next = ring[(i + 1) % ring.length]!;
    plan.first = ring[0] ?? plan.other;
    if (ring.length > WIDE) plan.index = new Map(ring.map(member => [member.key, member]));
}

function sift(sieve: Sieve, v: unknown): number {
    let literal = sieve.literals;
    if (literal === null) return sieve.failed;
    charge(2);
    if (typeof v === 'string') while (literal !== null && !sameText(literal.value, v)) literal = literal.next;
    else while (literal !== null && literal.value !== v) literal = literal.next;
    return literal === null ? sieve.failed : literal.failed;
}

function decide(uses: Use | null, v: unknown, kind: number, failed: number): number {
    for (let use = uses; use !== null; use = use.next) {
        charge(1);
        if ((failed & use.bit) === 0 && inspect(use.rule, v, kind, QUIET) !== null) failed |= use.bit;
    }
    return failed;
}

function scanMember(member: Member, v: unknown, failed: number): number {
    const kind = kindOf(v);
    let sieve = member.sieves;
    while (sieve !== null && sieve.kind !== kind) sieve = sieve.next;
    sieve ??= cache(member, 'sieves', sieveFor(member.uses, kind, member.forbidden, member.sieves), 0);
    failed |= sift(sieve, v);
    if (sieve.undecided === null) return failed;
    return kind >= ARRAY && sieve.undecided.next !== null ? descend(sieve, v, failed) : decide(sieve.undecided, v, kind, failed);
}

// While several subschemas are still in the running, they stay fused on the way down.
function descend(sieve: Sieve, v: unknown, failed: number): number {
    let running = 0;
    for (let use = sieve.undecided; use !== null; use = use.next) if ((failed & use.bit) === 0) running++;
    if (running > 1 && sieve.fusion === undefined) cache(sieve, 'fusion', fuseUses(sieve.undecided!), 0);
    const { fusion } = sieve;
    if (running < 2 || !fusion) return decide(sieve.undecided, v, sieve.kind, failed);
    const inner = scanFused(fusion, v, sieve.kind);
    for (let use = sieve.undecided, i = 0; use !== null; use = use.next, i++) if ((inner & fusion.rootBits[i]!) !== 0) failed |= use.bit;
    return failed;
}

function seek(plan: Plan, expected: Member, key: string): Member {
    if (plan.index !== null) {
        chargeLookup(key, plan.index.size);
        return plan.index.get(key) ?? plan.other!;
    }
    for (let member = expected.next; member !== expected; member = member.next) if (member.key === key) return member;
    return plan.other!;
}

// Class instances and undefined values are not JSON, so each subschema is asked in turn.
function askEach(plan: Plan, v: unknown, failed: number): number {
    for (const { rule, bit } of plan.merged) if ((failed & bit) === 0 && check(rule, v, QUIET) !== null) failed |= bit;
    return applyGates(plan, v, failed, -1);
}

// Returns the bits of the subschemas that the value fails.
export function scanFused(fusion: Fusion, v: Loose, kind: number): number {
    let plan = fusion.plans;
    while (plan !== null && plan.kind !== kind) plan = plan.next;
    plan ??= planFor(fusion, kind);
    let failed = sift(plan.whole, v);
    let expected = plan.first;
    let seen = 0;
    if (plan.whole.undecided !== null) failed = decide(plan.whole.undecided, v, kind, failed);
    if (expected !== null) {
        if (v.constructor !== Object) return askEach(plan, v, failed);
        let count = 0;
        for (const key in v) {
            const value = read(v, key);
            count++;
            if (value === undefined) return askEach(plan, v, failed);
            const member: Member = expected.key === key ? expected : seek(plan, expected, key);
            if (member !== plan.other) expected = member.next;
            failed = scanMember(member, value, failed);
            seen |= member.keyBit;
        }
        chargeKeys(count);
    } else if (plan.other !== null) {
        charge(v.length);
        for (let i = 0; i !== v.length; i++) failed = scanMember(plan.other, v[i], failed);
    }
    charge(fusion.rules.length >> 1);
    return applyGates(plan, v, failed, seen);
}

function applyGates(plan: Plan, v: Loose, failed: number, seen: number): number {
    for (let gate = plan.gates; gate !== null; gate = gate.next) {
        if ((failed & gate.bit) !== 0) continue;
        const missing = gate.keys & ~seen;
        // A required property counts even if for-in does not list it.
        if (missing !== 0 && plan.required[31 - Math.clz32(missing)]! in v) return askEach(plan, v, failed);
        const one = gate.one & ~failed;
        const needed = gate.all | ((failed & gate.condition) === 0 ? gate.whenTrue : gate.whenFalse);
        const broken = missing | (needed & failed) | (gate.not & ~failed) | (one & (one - 1));
        if (broken !== 0 || (gate.one !== 0 && one === 0) || (gate.any !== 0 && (gate.any & ~failed) === 0)) failed |= gate.bit;
    }
    return failed;
}
