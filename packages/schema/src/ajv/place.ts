// The walker for contextual schemas, whose options or keywords change the data or need to know where a value is.
import type { Params, Result } from '../engine/errors';
import { append, errorOf, fail, faultAt, GIVEN, pathOf, placeItems } from '../engine/errors';
import type { Run, Step } from '../engine/keywords';
import { declares, KEYWORDS, operandsOf, propertiesOf, step, stepsOf, withType } from '../engine/keywords';
import { ALL, ARRAY, BRANCH, FIRST, kindOf, OBJECT, QUIET } from '../engine/kinds';
import { meter } from '../engine/meter';
import type { Rule } from '../engine/rule';
import { ALWAYS, LAST_RANK, rankBit, UNEVALUATED, WIDE } from '../engine/rule';
import { badSize, check, hidesProperties, read } from '../engine/scan';
import type { DataValidationCxt, ErrorObject, Loose, Validator } from '../engine/types';
import { validator } from '../engine/validator';
import { countValues, escapeKey, has } from '../engine/values';
import { effort, Visit } from '../engine/walk';
import { assign, coerce, coercion, fill, fillDefaults, isInert } from './extensions';
import type { Options } from './types';

// One call of a validator.
export interface Call {
    opts: Options;
    draft: number;
    // `this` for custom keywords.
    self: unknown;
    // Set if no step may be skipped, because custom code can run or only own properties count.
    stepwise: boolean;
    rootData: unknown;
    // The number of rules in the schema.
    rules: number;
    // How many more rules may be applied.
    fuel: number;
    errors: number;
}

// Where a value is.
export class Place {
    declare readonly call: Call;
    declare value: Loose;
    declare readonly holder: Loose;
    declare readonly key: Loose;
    // The place of the holder or, at the top, the start of every instancePath.
    declare readonly above: Place | string;
    // Set under keywords such as anyOf, where defaults are not assigned.
    declare tentative: boolean;
    // Set if the value is the name of a property.
    declare propertyName: string | undefined;
    // Kept for the unevaluated keywords, because applying a rule again could give another answer once the data has changed.
    declare verdicts: Map<Rule, boolean> | undefined;

    constructor(
        call: Call,
        value: unknown,
        holder: unknown,
        key: unknown,
        above: Place | string,
        tentative = false,
        propertyName?: string
    ) {
        this.call = call;
        this.value = value;
        this.holder = holder;
        this.key = key;
        this.above = above;
        this.tentative = tentative;
        this.propertyName = propertyName;
        this.verdicts = undefined;
    }

    // Errors get their whole path, so there is no quiet mode.
    apply(rule: Rule, mode: number, tentative = false): Result {
        const before = this.tentative;
        this.tentative ||= tentative;
        const errors = rule === ALWAYS ? null : visitAt(rule, this, mode === QUIET ? BRANCH : mode);
        this.tentative = before;
        this.verdicts?.set(rule, errors === null);
        return errors;
    }

    at(key: string | number, member: unknown): Place {
        return new Place(this.call, member, this.value, key, this, this.tentative);
    }

    path(): string {
        const { above, key } = this;
        if (typeof above === 'string') return above;
        if (this.propertyName !== undefined) return above.path();
        return above.path() + (this.call.opts.jsPropertySyntax ? accessor(key) : `/${typeof key === 'number' ? key : escapeKey(key)}`);
    }

    context(): DataValidationCxt {
        return {
            instancePath: this.path(),
            parentData: this.holder,
            parentDataProperty: this.key,
            rootData: this.call.rootData,
            dynamicAnchors: {}
        };
    }
}

export const accessor = (key: Loose): string => (/^[a-z$_][\w$]*$/i.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`);

function visitAt(rule: Rule, place: Place, mode: number): Result {
    const { call, value, verdicts } = place;
    spend(call, 1);
    // Ajv starts afresh where a schemaPath restarts.
    if (rule.keyword === '#') {
        place =
            place.propertyName === undefined
                ? new Place(call, value, place.holder, place.key, place.above)
                : new Place(call, value, undefined, undefined, place.path());
        place.verdicts = verdicts;
        mode = call.opts.allErrors ? ALL : FIRST;
    }
    if (rule.flags & UNEVALUATED) place.verdicts ??= new Map();
    const before = call.errors;
    let errors = visitPlain(rule, place, mode);
    if (errors === undefined)
        errors = new PlacedVisit(rule, place, mode).run(((rule.extra ??= {}).placedSteps ??= placedSteps(rule, call.opts)));
    if (errors === null) call.errors = before;
    return before > meter.maxErrors && errors ? faultAt(GIVEN, errors.params, errors.path, 0) : errors;
}

// Verdicts cannot be remembered when the data may change, so the work is limited in proportion to the input.
function spend(call: Call, steps: number): void {
    if ((call.fuel -= steps) > 0) return;
    if (call.rules === 0) throw new RangeError('validation takes too many steps');
    call.fuel = 4 * call.rules * countValues(call.rootData);
    call.rules = 0;
}

// Whether the shared loops can vouch for a value.
function isSettled(rule: Rule, v: unknown, call: Call): boolean {
    if (!isInert(rule)) return false;
    const kind = kindOf(v);
    if ((rule.pass & kind) !== 0) return true;
    if ((rule.types & kind) === 0) return false;
    if (kind < ARRAY && (rule.plain & kind) !== 0) return check(rule, v, QUIET) === null;
    const valid = quickValidator(rule, call.opts)(v);
    spend(call, effort.steps);
    return valid;
}

// Does what the steps would do for an ordinary array or object. Undefined if the value needs the steps after all.
function visitPlain(rule: Rule, place: Place, mode: number): Result | undefined {
    const { items, rest, extra } = rule;
    const { value, call } = place;
    const kind = call.stepwise ? 0 : rule.plain & kindOf(value);
    let errors: Result = null;
    if (kind === ARRAY && items !== null && !badSize(rule, value)) {
        for (let i = 0; i < value.length && (errors === null || mode === ALL); i++)
            if (!settle(items, value, i, call)) errors = join(call, errors, visitAt(placeItems(rule), place.at(i, value[i]), mode));
        return errors;
    }
    if (kind !== OBJECT || rule.limits !== null) return undefined;
    if (extra?.propertyDefaults && !place.tentative) fill(value, extra.propertyDefaults);
    const pending = survey(rule, value, call);
    if (pending < 0) return undefined;
    if (pending & UNDECLARED) {
        const remove = call.opts.removeAdditional;
        if (rest === false && remove) {
            for (const key in value) if (!declares(rule, key)) delete value[key];
        } else if (rest ? typeof remove === 'string' : rest === false || extra?.removeUndeclared) return undefined;
        else if (rest) for (const key in value) if (!declares(rule, key) && !isSettled(rest, read(value, key), call)) return undefined;
    }
    for (
        let slot = rule.first!, left = pending > UNDECLARED ? rule.size : 0;
        left > 0 && (errors === null || mode === ALL);
        slot = slot.next, left--
    ) {
        const { rank, key, rule: inner } = slot;
        if (pending & rankBit(rank) && (rank < LAST_RANK || has(value, key)) && !settle(inner, value, key, call))
            errors = join(call, errors, visitAt(inner.keyword ? inner : propertiesOf(rule).get(key)!, place.at(key, value[key]), mode));
    }
    return errors;
}

// Whether a member is valid as it is, or once it has been coerced.
function settle(rule: Rule, holder: Loose, key: string | number, call: Call): boolean {
    if (!isInert(rule)) return false;
    const v = holder[key];
    if (isSettled(rule, v, call)) return true;
    const { coerceTypes } = call.opts;
    if (!coerceTypes || rule.logic !== null || typeof v === 'object' || rule.types & kindOf(v)) return false;
    const coerced = coercion(rule, v, coerceTypes);
    if (coerced === undefined || !isSettled(rule, coerced, call)) return false;
    assign(holder, key, coerced);
    return true;
}

function join(call: Call, errors: Result, more: Result): Result {
    if (more === null) return errors;
    // The quick checks reset the shared count.
    effort.errors = call.errors;
    const joined = append(errors, more);
    if (more !== joined) call.errors -= more.length;
    return joined;
}

// The bit of rank 0.
const UNDECLARED = 1;

// A bit for each of an object's properties that needs a closer look, or -1 if the keys alone do not tell.
function survey(rule: Rule, object: Loose, call: Call): number {
    const index = rule.size > WIDE && rule.extra!.index;
    let slot = rule.first;
    let unseen = rule.size;
    let missing = rule.needed;
    let pending = 0;
    if (slot === null) return -1;
    for (const key in object) {
        const v = read(object, key);
        if (index) slot = index.get(key) ?? slot;
        else for (let left = rule.size; left > 0 && slot.key !== key; left--) slot = slot.next;
        if (slot.key !== key) {
            pending |= UNDECLARED;
            continue;
        }
        if (v === undefined || slot.rank === 0) return -1;
        if (typeof v === 'object' || !isSettled(slot.rule, v, call)) pending |= rankBit(slot.rank);
        missing -= slot.weight;
        unseen--;
        slot = slot.next;
    }
    return missing === 0 && (unseen === 0 || object.constructor === Object || !hidesProperties(rule, object)) ? pending : -1;
}

const quickValidator = (rule: Rule, opts: Options): ((data: unknown) => boolean) =>
    ((rule.extra ??= {}).quick ??= validator(rule, { eval: opts.eval }) as Validator);

export class PlacedVisit extends Visit {
    declare readonly place: Place;

    constructor(rule: Rule, place: Place, mode: number) {
        super(rule, place.value, kindOf(place.value), mode);
        this.place = place;
        // With unevaluated keywords in the dialect, Ajv tries every branch, which shows if they change the data.
        this.exhaustive = place.call.draft > 7;
    }

    override add(errors: Result): boolean {
        this.errors = join(this.place.call, this.errors, errors);
        return errors !== null && this.mode !== ALL;
    }

    override fail(keyword: string, params: Params, causes: Result = null, varies?: boolean): boolean {
        return this.report(errorOf(fail(this.rule, keyword, params, varies || this.place.call.opts.$data)), causes);
    }

    // Like fail(), with the message given.
    refuse(keyword: string, params: Params, message: string, causes: Result = null): boolean {
        return this.report({ instancePath: '', schemaPath: `${pathOf(this.rule)}/${keyword}`, keyword, params, message }, causes);
    }

    private report(made: ErrorObject, causes: Result): boolean {
        const { place } = this;
        const { messages, verbose } = place.call.opts;
        place.call.errors++;
        if (messages === false) delete made.message;
        if (verbose) {
            const parentSchema = this.rule.extra!.source ?? false;
            Object.assign(made, { schema: parentSchema && parentSchema[made.keyword], parentSchema, data: place.value });
        }
        if (place.propertyName !== undefined) made.propertyName = place.propertyName;
        return this.add(append(causes, faultAt(GIVEN, made, place.path(), 0)));
    }

    override operand(rule: Rule, mode: number, tentative?: boolean): Result {
        const { place } = this;
        if (isSettled(rule, this.value, place.call)) {
            place.verdicts?.set(rule, true);
            return null;
        }
        const errors = place.apply(rule, mode, tentative);
        this.refresh();
        return errors;
    }

    override passes(branch: Rule, union?: Rule): boolean {
        const dispatch = union?.extra?.discriminator;
        if (dispatch && this.kind === OBJECT) return dispatch.branches.get(this.value[dispatch.tag]) === branch;
        return this.place.verdicts?.get(branch) ?? super.passes(branch);
    }

    override member(rule: Rule, key: string | number, mode = this.mode, tentative?: boolean): Result {
        const { place, value } = this;
        return settle(rule, value, key, place.call) ? null : place.at(key, value[key]).apply(rule, mode, tentative);
    }

    override name(rule: Rule, key: string, mode: number): Result {
        const { place } = this;
        return new Place(place.call, key, place.holder, place.key, place, true, key).apply(rule, mode);
    }

    override has(key: string): boolean {
        return super.has(key) && (!this.place.call.opts.ownProperties || Object.hasOwn(this.value, key));
    }

    override keys(): string[] {
        return this.place.call.opts.ownProperties ? Object.keys(this.value) : super.keys();
    }

    // Picks up a value that was coerced or replaced.
    refresh(): void {
        this.value = this.place.value;
        this.kind = kindOf(this.value);
    }
}

const [FOR_ANY, FOR_NUMBERS, FOR_STRINGS, FOR_ARRAYS, FOR_OBJECTS] = KEYWORDS as Loose[];

const TABLES: Record<string, Run>[] = [
    FOR_ANY,
    FOR_NUMBERS,
    FOR_STRINGS,
    { itemDefaults: fillDefaults, ...FOR_ARRAYS },
    { propertyDefaults: fillDefaults, body, ...FOR_OBJECTS, additionalProperties, properties, discriminator }
];

// A combination's own keywords for objects, which come last.
function body(visit: PlacedVisit, rule: Rule): boolean {
    const errors = visitPlain(rule, visit.place, visit.mode);
    visit.add(errors ?? null);
    return errors !== undefined;
}

function additionalProperties(visit: PlacedVisit, rest: Rule | false): boolean {
    const remove = visit.place.call.opts.removeAdditional;
    if (!remove || (rest && remove !== 'all' && remove !== 'failing')) return FOR_OBJECTS.additionalProperties(visit, rest);
    for (const key of visit.keys())
        if (!declares(visit.rule, key) && (!rest || remove === 'all' || visit.member(rest, key, QUIET, true))) delete visit.value[key];
    return false;
}

function properties(visit: PlacedVisit, entries: unknown): boolean {
    if (visit.rule.extra!.removeUndeclared) additionalProperties(visit, false);
    return FOR_OBJECTS.properties(visit, entries);
}

function discriminator(visit: PlacedVisit, { tag, branches }: { tag: string; branches: Map<unknown, Rule> }): boolean {
    const tagValue = visit.value[tag];
    const branch = branches.get(tagValue);
    if (branch) return visit.add(visit.operand(branch, visit.mode));
    const [error, message] =
        typeof tagValue === 'string' ? ['mapping', `value of tag "${tag}" must be in oneOf`] : ['tag', `tag "${tag}" must be string`];
    return visit.refuse('discriminator', { error, tag, tagValue }, message);
}

function placedSteps(rule: Rule, { coerceTypes }: Options): Step[] {
    const { $comment, fed, custom = [], discriminator } = rule.extra!;
    const operands = { ...operandsOf(rule, rule.flags), ...fed };
    if (discriminator) operands.oneOf = operands.body = undefined;
    let steps = stepsOf(rule, rule.flags, TABLES, operands);
    for (const each of steps) each.run = fed?.[each.keyword]?.(each.run) ?? each.run;

    for (const added of custom) {
        const { group, operand: before } = added;
        const order = Object.keys(TABLES[group] ?? {});
        const later = new Set(order.includes(before as string) ? order.slice(order.indexOf(before as string)) : [before]);
        const at = steps.findIndex(
            other =>
                other.group > group ||
                (other.group === group && (later.has(other.keyword) || (later.size > 1 && other.operand === undefined)))
        );
        steps.splice(at === -1 ? steps.length : at, 0, added);
    }

    steps = withType(
        steps,
        rule,
        coerceTypes && [rule.type].flat().some(type => type !== 'object' && (type !== 'array' || coerceTypes === 'array'))
    );
    const { keyword, group, run } = steps[0] ?? {};
    if (coerceTypes && keyword === 'type' && group === 0 && !custom.includes(steps[0]!))
        steps[0]!.run = visit => !coerce(visit) && run!(visit, undefined, keyword);
    return $comment ? [step('$comment', -1, 0, $comment), ...steps] : steps;
}
