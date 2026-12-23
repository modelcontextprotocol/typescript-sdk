// The compiled form of a schema. It holds no reference to the original, so later edits to that change nothing.
import type { Site } from './errors';
import type { DataReference, Default } from './extensions';
import type { Fusion } from './fuse';
import { ANY } from './kinds';
import type { Plan } from './settle';
import type { Choices } from './tags';
import type { Loose, SchemaObject } from './types';
import { copy } from './values';
import type { Step, Visit } from './walk';

// Rule.flags holds the kinds that the rule has keywords for, and these.
export const CONST = 0x4_00;
export const ENUM = 0x8_00;
export const LIMITS = 0x10_00;
export const LOGIC = 0x20_00;
// Has unevaluatedProperties or unevaluatedItems, so the rule cannot be judged apart from its operands.
export const UNEVALUATED = 0x40_00;

// In a contextual schema: whatever the shared loops accept, the walker would accept without side effects.
export const INERT = 0x80_00;

export const isInert = (rule: Rule): boolean => (rule.flags & INERT) !== 0 || rule.keyword === '';

// Properties from this rank on share one bit.
export const LAST_RANK = 29;
export const rankBit = (rank: number): number => 1 << Math.min(rank, LAST_RANK);

// The first required properties weigh one bit each, and the rest weigh OVERFLOW.
export const WEIGHED = 20;
export const OVERFLOW = 0x10_00_00;

// Where Rule.cold starts.
export const COLD = 50;

// With more slots than this, a key that is not the expected one is found through a map.
export const WIDE = 24;

// The constant parts of a property's commonest errors, made when it first has one.
export interface SlotText {
    segment: string;
    // Empty until the property has been missed.
    missingPath: string;
    missingMessage: string;
    // The kinds for which the only error is `type`. None until that has been reported.
    wrongKinds: number;
    typePath: string;
    typeMessage: string;
}

// One property of an object rule. Slots form a ring, so that the next key is usually the first one tried.
export class Slot {
    declare key: string;
    declare next: Slot;
    // A copy of `rule.pass`.
    declare pass: number;
    // 0 if the property is optional.
    declare weight: number;
    // Position in `properties`, from 1. It is 0 for a name that is only in `required`.
    declare rank: number;
    declare rule: Rule;
    declare text: SlotText | null;

    constructor(previous: Slot | null, key: string, rank: number, rule: Rule, pass: number) {
        this.key = key;
        this.next = previous === null ? this : previous.next;
        this.pass = pass;
        this.weight = 0;
        this.rank = rank;
        this.rule = rule;
        this.text = null;
        if (previous !== null) previous.next = this;
    }
}

// The subschemas that apply to the same value as their parent.
export interface Logic {
    // The parent without these keywords.
    body: Rule;
    refs: readonly Rule[];
    not: Rule | null;
    anyOf: Rule[] | null;
    oneOf: Rule[] | null;
    allOf: readonly Rule[];
    condition: Rule | null;
    whenTrue: Rule | null;
    whenFalse: Rule | null;
    visits: number;
    // Undefined until the rule has been visited often enough. Null if its subschemas cannot be fused.
    fusion: Fusion | null | undefined;
}

// Stands for no limit on a size. Unlike Infinity, it is stored unboxed.
export const LARGE = 0x3f_ff_ff_ff;

// Bounds that a value can pass quickly. One that falls outside gets an exact second look.
export interface Limits {
    min: number;
    max: number;
    minLength: number;
    maxLength: number;
    // For arrays and for objects, whichever is tighter.
    minSize: number;
    maxSize: number;
    pattern: { test(text: string): boolean } | null;
    format: ((text: string) => unknown) | null;
    // From `multipleOf` and numeric formats.
    number: ((value: number) => unknown) | null;
}

export interface Pattern {
    test(text: string): boolean;
}

export type Bound =
    | `${'min' | 'max'}${'imum' | 'Length' | 'Items' | 'Properties'}`
    | 'exclusiveMinimum'
    | 'exclusiveMaximum'
    | 'multipleOf';

export interface Extra extends Partial<Record<Bound, number | DataReference>> {
    enum?: DataReference;
    const?: unknown;
    pattern?: string | DataReference;
    format?: string | DataReference;
    regExp?: Pattern;
    formatTest?: { kinds: number; test(v: Loose): unknown };
    codeUnits?: boolean;
    precision?: number;

    uniqueItems?: boolean | DataReference;
    prefixItems?: Rule[] | null;
    additionalItems?: Rule | null;
    unevaluatedItems?: Rule | null;
    contains?: Rule | null;
    minContains?: number;
    maxContains?: number;
    containsEvaluates?: boolean;
    itemKinds?: number;

    required?: string[] | DataReference;
    propertyNames?: Rule | null;
    patternProperties?: [Pattern, Rule][];
    patternsRunOn?: boolean;
    dependencies?: [string, string[] | Rule][];
    dependentRequired?: [string, string[] | Rule][];
    dependentSchemas?: [string, string[] | Rule][];
    unevaluatedProperties?: Rule | null;
    removeUndeclared?: boolean;
    // The slots by name, if there are many.
    index?: Map<string, Slot>;

    // Only in contextual schemas.
    source?: SchemaObject;
    $comment?: (visit: Visit) => void;
    itemDefaults?: Default[];
    propertyDefaults?: Default[];
    discriminator?: { tag: string; branches: Map<unknown, Rule> };
    custom?: (Omit<Step, 'operand'> & { before?: string })[];

    // Made on first use.
    steps?: Step[];
    placedSteps?: Step[];
    properties?: Map<string, Rule>;
    fusions?: Fusion[];
    fused?: number;
    plan?: Plan;
    reach?: Set<string>;
    quick?: (v: unknown) => boolean;
    choices?: Choices | null;
}

// One subschema.
export class Rule {
    // Kinds that are valid without a closer look.
    declare pass: number;
    // Kinds that the shared loops can judge. The others go to the walker.
    declare plain: number;
    // Kinds that `type` admits.
    declare types: number;
    declare flags: number;
    // From `enum` or `const`.
    declare values: unknown[] | null;
    declare limits: Limits | null;
    declare items: Rule | null;
    declare first: Slot | null;
    declare size: number;
    // The total weight of the slots.
    declare needed: number;
    // Counts down over the first objects seen.
    declare cold: number;
    // From `additionalProperties`. Null if that is absent.
    declare rest: Rule | false | null;
    declare logic: Logic | null;
    // The value of `type`, for error messages.
    declare type: unknown;
    declare parent: Rule | null;
    // Leads from the parent, and ends in a slash if `key` follows. With no parent it starts a schemaPath, or is '' in a shared rule.
    declare keyword: string;
    declare key: string;
    declare sites: Site | null;
    // The compiled values of the other keywords, by name, and whatever only the walker needs.
    declare extra: Extra | null;

    constructor(parent: Rule | null, keyword: string, key: string, type: unknown, types: number) {
        this.pass = types;
        this.plain = types;
        this.types = types;
        this.flags = 0;
        this.values = null;
        this.limits = null;
        this.items = null;
        this.first = null;
        this.size = 0;
        this.needed = 0;
        this.cold = COLD;
        this.rest = null;
        this.logic = null;
        this.type = type;
        this.parent = parent;
        this.keyword = keyword;
        this.key = key;
        this.sites = null;
        this.extra = null;
    }

    slots(): Slot[] {
        const slots: Slot[] = [];
        for (let slot = this.first; slot !== null && slots.length < this.size; slot = slot.next) slots.push(slot);
        return slots;
    }

    // A rule with nothing but a type is shared between schemas. To report an error, it needs a copy that knows its path.
    placed(parent: Rule, keyword: string, key: string): Rule {
        return this.keyword === '' ? new Rule(parent, keyword, key, copy(this.type), this.types) : this;
    }
}

export const ALWAYS = new Rule(null, '', '', undefined, ANY);
