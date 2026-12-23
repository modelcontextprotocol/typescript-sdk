// The quick way through coerceTypes, useDefaults and removeAdditional: the walker's changes in its order, undone if it is needed.
import { emitSurvey } from './emit';
import type { Default } from './extensions';
import { coercion, lacks } from './extensions';
import { ARRAY, kindOf, OBJECT, QUIET } from './kinds';
import type { Logic, Rule, Slot } from './rule';
import { isInert, LARGE, LAST_RANK, rankBit, WIDE } from './rule';
import { check, hidesProperties, hidesRequired, keysFit, limitsKeys, read } from './scan';
import type { DataValidationCxt, EngineOptions, Loose } from './types';
import { evaluate } from './validator';
import { assign, copy, has } from './values';
import { effort, PATIENCE, quickValidator, resetEffort } from './walk';

// Keep going after a failure.
const THOROUGH = 1;
// Inside a subschema that is allowed to fail, where defaults are not assigned.
const TENTATIVE = 2;

// The bit of rank 0.
const UNDECLARED = 1;

// An array item that follows fewer references than this is free, so that long arrays do not use up the fuel.
const ALLOWANCE = 100;

interface Change {
    holder: Loose;
    // Null if `before` is a copy of the whole object.
    key: string | number | null;
    before: Loose;
    earlier: Change | null;
}

export type Survey = (settlement: Settlement, object: object, fill: boolean) => number;

export interface Plan {
    defaults: Default[];
    // The number of objects to go until the rule gets a survey of its own.
    wait: number;
    survey: Survey | null;
}

const NONE: Default[] = [];

function planFor(rule: Rule, opts: EngineOptions): Plan {
    const defaults: Default[] = rule.extra?.propertyDefaults ?? NONE;
    const printable = opts.eval !== false && rule.size <= WIDE * 4 && !defaults.some(entry => entry.empty || entry.inherited);
    return ((rule.extra ??= {}).plan = { defaults, wait: printable ? (opts.eval === 'always' ? 1 : 2000) : 0, survey: null });
}

export class Settlement {
    declare private readonly opts: EngineOptions;
    declare private readonly exhaustive: boolean;
    // The value that the last rule was applied to, as that rule left it.
    declare value: Loose;
    declare changes: Change | null;
    // The weight of the required properties that the last survey did not see.
    declare missing: number;
    // Set once a value may have been judged both before and after a change.
    declare private revisited: boolean;
    // Set once coerceTypes has moved a type error ahead of others.
    declare private reordered: boolean;
    // Negative once the attempt is given up.
    declare private fuel: number;

    constructor(opts: EngineOptions, draft: number) {
        this.opts = opts;
        this.exhaustive = draft > 7;
        this.value = undefined;
        this.changes = null;
        this.missing = 0;
        this.revisited = this.reordered = false;
        this.fuel = PATIENCE;
    }

    // Returns false only if the shared loops would now find the walker's errors, and undefined if the walker is needed.
    attempt(rule: Rule, data: unknown, context: DataValidationCxt | undefined): boolean | undefined {
        resetEffort();
        const valid = this.apply(
            rule,
            data,
            context?.parentData ?? {},
            context?.parentDataProperty ?? '',
            this.opts.allErrors ? THOROUGH : 0
        );
        return this.fuel < 0 || (!valid && (this.reordered || (this.revisited && this.changes !== null))) ? undefined : valid;
    }

    undo(): void {
        for (let change = this.changes; change !== null; change = change.earlier) undo(change);
    }

    private giveUp(): boolean {
        this.fuel = -LARGE;
        return false;
    }

    // Without `before`, the property is new.
    record(holder: Loose, key: Change['key'], before?: unknown): void {
        this.changes = { holder, key, before, earlier: this.changes };
    }

    private member(rule: Rule, holder: Loose, key: string | number, how: number): boolean {
        const v = holder[key];
        const kind = kindOf(v);
        if ((rule.types & kind) !== 0 && isInert(rule)) {
            if ((rule.pass & kind) !== 0) return true;
            this.fuel -= effort.steps >> 6;
            resetEffort();
            if (kind < ARRAY || how & TENTATIVE ? check(rule, v, QUIET) === null : quickValidator(rule, this.opts)(v)) return true;
        }
        return this.apply(rule, v, holder, key, how);
    }

    private apply(rule: Rule, v: unknown, holder: Loose, key: Loose, how: number): boolean {
        if (rule.parent !== null || rule.keyword === '') return this.judge(rule, v, holder, key, how);
        // Only references can make the work grow beyond the size of the schema times that of the data.
        if (--this.fuel < 0) return this.giveUp();
        if (rule.keyword !== '#') return this.judge(rule, v, holder, key, how);
        const valid = this.judge(rule, v, holder, key, this.opts.allErrors ? THOROUGH : 0);
        this.revisited ||= this.value !== v;
        this.value = v;
        return valid;
    }

    private judge(rule: Rule, v: Loose, holder: Loose, key: Loose, how: number): boolean {
        const { logic } = rule;
        let kind = kindOf(v);
        this.value = v;
        if ((rule.types & kind) === 0) {
            const { coerceTypes } = this.opts;
            if (coerceTypes === 'array' && kind === ARRAY && v.length === 1) return this.giveUp();
            const coerced = coerceTypes ? coercion(rule, v, coerceTypes) : undefined;
            // Ajv goes on to some other keywords after a wrong type, and they might change the data.
            if (coerced === undefined && coerceTypes && rule.types !== OBJECT && (logic !== null || rule.values !== null))
                this.reordered = true;
            if (coerced === undefined)
                return (logic !== null || (kind >= ARRAY && (rule.flags & kind) !== 0)) && this.mistyped(rule, v, holder, key, how);
            this.record(holder, key, v);
            this.value = v = coerced;
            kind = kindOf(v);
            assign(holder, key, v);
        }
        if (logic === null) return this.own(rule, rule, v, kind, how);
        if (rule.values !== null) return this.giveUp();
        const valid = this.combine(rule, logic, holder, key, how);
        if (!valid && (how & THOROUGH) === 0) return false;
        v = this.value;
        const ownValid = this.own(rule, logic.body, v, kindOf(v), how) && valid;
        const dispatch = rule.extra?.discriminator;
        if (dispatch === undefined || kind !== OBJECT || !(ownValid || how & THOROUGH)) return ownValid;
        const branch = dispatch.branches.get(v[dispatch.tag]);
        return branch !== undefined && this.apply(branch, v, holder, key, how) && ownValid;
    }

    private mistyped(rule: Rule, v: unknown, holder: unknown, key: unknown, how: number): boolean {
        // This is the usual case: a lone type that is reported after the combinations, together with that type's keywords.
        const late = rule.type === 'object' && rule.types === OBJECT && (rule.flags & OBJECT) !== 0;
        if (rule.logic === null || rule.values !== null || !(late || how & THOROUGH)) return this.giveUp();
        this.combine(rule, rule.logic, holder, key, how);
        return (rule.flags & (kindOf(v) | kindOf(this.value)) & (ARRAY | OBJECT)) !== 0 && this.giveUp();
    }

    private combine(rule: Rule, logic: Logic, holder: unknown, key: unknown, how: number): boolean {
        const { refs, not, anyOf, oneOf, allOf, condition, whenTrue, whenFalse } = logic;
        const thorough = (how & THOROUGH) !== 0;
        let valid = true;
        this.revisited = true;
        for (let i = 0; i !== refs.length && (valid || thorough); i++) valid = this.apply(refs[i]!, this.value, holder, key, how) && valid;
        if (not !== null && (valid || thorough)) valid = !this.apply(not, this.value, holder, key, TENTATIVE) && valid;
        if (anyOf !== null && (valid || thorough)) valid = this.count(anyOf, this.exhaustive ? LARGE : 1, holder, key, how) > 0 && valid;
        if (oneOf !== null && (valid || thorough) && !rule.extra?.discriminator)
            valid = this.count(oneOf, 2, holder, key, how) === 1 && valid;
        for (let i = 0; i !== allOf.length && (valid || thorough); i++)
            valid = this.apply(allOf[i]!, this.value, holder, key, how) && valid;
        if ((whenTrue?.keyword || whenFalse?.keyword) && (valid || thorough)) {
            const clause = this.apply(condition!, this.value, holder, key, TENTATIVE) ? whenTrue : whenFalse;
            if (clause !== null) valid = this.apply(clause, this.value, holder, key, how) && valid;
        }
        return valid;
    }

    private count(branches: Rule[], enough: number, holder: unknown, key: unknown, how: number): number {
        let matches = 0;
        for (let i = 0; i !== branches.length && matches < enough; i++)
            if (this.apply(branches[i]!, this.value, holder, key, how | TENTATIVE)) matches++;
        return matches;
    }

    // The keywords for one kind of value. `body` is the rule without its combinations.
    private own(rule: Rule, body: Rule, v: Loose, kind: number, how: number): boolean {
        if ((body.types & kind) === 0) return (body.flags & kind) === 0 || this.giveUp();
        if ((body.pass & kind) !== 0) return true;
        if (kind < ARRAY || (body.flags & kind) === 0) return check(body, v, QUIET) === null;
        if ((body.plain & kind) === 0) return this.giveUp();
        if (kind === ARRAY && rule.extra?.itemDefaults) return this.giveUp();
        const valid = kind === ARRAY ? this.array(body, v, how) : this.object(body, v, rule.extra?.plan ?? planFor(rule, this.opts), how);
        this.value = v;
        return valid;
    }

    private array({ items, limits }: Rule, array: unknown[], how: number): boolean {
        if (limits !== null && (array.length < limits.minSize || array.length > limits.maxSize)) return this.giveUp();
        let valid = true;
        for (let i = 0; items !== null && i !== array.length && (valid || how & THOROUGH) && this.fuel >= 0; i++) {
            const { fuel } = this;
            valid = this.member(items, array, i, how) && valid;
            if (i > 0 && fuel - this.fuel < ALLOWANCE) this.fuel = fuel;
        }
        return valid;
    }

    // Fills in defaults and sets `missing`. Returns a bit for each rank that needs a closer look, or -1 if the walker is needed.
    private survey(rule: Rule, object: Loose, defaults: Default[]): number {
        for (const entry of defaults) {
            if (!lacks(object, entry)) continue;
            // A setter's work could not be undone.
            if (entry.key in object) return -1;
            this.record(object, entry.key);
            assign(object, entry.key, copy(entry.value));
        }
        let slot = rule.first!;
        let unseen = rule.size;
        let pending = 0;
        this.missing = rule.needed;
        for (const key in object) {
            const v = read(object, key);
            const found = find(rule, slot, key);
            if (v === undefined) return -1;
            if (found === undefined || found.rank === 0) pending |= UNDECLARED;
            if (found === undefined) continue;
            this.missing -= found.weight;
            unseen--;
            slot = found.next;
            if ((found.pass & kindOf(v)) === 0 || !isInert(found.rule)) pending |= rankBit(found.rank);
        }
        return unseen !== 0 && object.constructor !== Object && hidesProperties(rule, object) ? -1 : pending;
    }

    private object(rule: Rule, object: Loose, plan: Plan, how: number): boolean {
        const fill = (how & TENTATIVE) === 0;
        if (plan.wait > 0 && --plan.wait === 0) plan.survey = evaluate(emitSurvey.bind(null, rule, plan.defaults));
        let pending = plan.survey === null ? -1 : plan.survey(this, object, fill);
        if (pending === -1) pending = this.survey(rule, object, fill ? plan.defaults : NONE);
        const { missing } = this;
        if (pending === -1 || (missing !== 0 && hidesRequired(rule, object, missing))) return this.giveUp();
        if (limitsKeys(rule)) {
            const names = rule.extra!.propertyNames;
            if ((names && !isInert(names)) || !keysFit(rule, rule.limits!, object)) return this.giveUp();
            this.revisited = true;
        }
        const thorough = (how & THOROUGH) !== 0;
        let valid = missing === 0;
        if (pending & UNDECLARED && (valid || thorough)) valid = this.undeclared(rule, object, how) && valid;
        let slot = rule.first!;
        for (let left = pending > UNDECLARED ? rule.size : 0; left > 0 && (valid || thorough); left--, slot = slot.next) {
            if (slot.rank === 0 || (pending & rankBit(slot.rank)) === 0) continue;
            if (slot.rank < LAST_RANK || has(object, slot.key)) valid = this.member(slot.rule, object, slot.key, how) && valid;
        }
        return valid;
    }

    private undeclared(rule: Rule, object: Loose, how: number): boolean {
        const { rest } = rule;
        const { removeAdditional } = this.opts;
        if (rest === null && !rule.extra?.removeUndeclared) return true;
        if (rest === false && !removeAdditional) return false;
        let valid = true;
        let saved = false;
        for (const key in object) {
            const slot = find(rule, rule.first!, key);
            if (slot?.rank) continue;
            if (slot !== undefined) this.revisited = true;
            if (rest && removeAdditional !== 'all' && removeAdditional !== 'failing') {
                valid = this.member(rest, object, key, how) && valid;
                if (!valid && (how & THOROUGH) === 0) break;
            } else if (!rest || removeAdditional === 'all' || !this.member(rest, object, key, TENTATIVE)) {
                if (!saved) this.record(object, null, { ...object });
                saved = true;
                delete object[key];
            }
        }
        return valid;
    }
}

function find(rule: Rule, from: Slot, key: string): Slot | undefined {
    if (rule.size > WIDE) return from.key === key ? from : rule.extra!.index!.get(key);
    for (let slot = from, left = rule.size; left > 0; slot = slot.next, left--) if (slot.key === key) return slot;
    return undefined;
}

function undo({ holder, key, before }: Change): void {
    if (key === null) {
        // Every property is put back, to restore their order.
        for (const name of Object.keys(before)) {
            delete holder[name];
            assign(holder, name, before[name]);
        }
    } else if (before === undefined) delete holder[key];
    else assign(holder, key, before);
}
