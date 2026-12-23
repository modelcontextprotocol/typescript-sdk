// The intermediate representation both engines compile. It has no dialects, references or dynamic
// scope: the frontend has already turned those into plain (possibly cyclic) edges between nodes.

export type Check = (data: unknown) => boolean;

export const NULL = 1;
export const BOOLEAN = 2;
export const INTEGER = 4;
/** A finite number that is not an integer. Never set in `Node.types` without `INTEGER`. */
export const FRACTION = 8;
export const NUMBER = 12;
export const STRING = 16;
export const ARRAY = 32;
export const OBJECT = 64;
/** Not JSON (undefined, NaN, Infinity, bigint, ...). Only set in `Node.types` as part of `ANY`. */
export const OTHER = 128;
export const ANY = 255;

/** The node may have several parents. Every cycle passes through a node with this flag. */
export const SHARED = 1;
/** `values` came from `const` rather than `enum`. */
export const CONST = 2;
// The remaining flags record what the schema said, for `unevaluated*` and errors. Engines ignore them.
export const ADDITIONAL_PROPERTIES = 4;
export const UNEVALUATED_PROPERTIES = 8;
export const ITEMS = 16;
export const UNEVALUATED_ITEMS = 32;
/** `contains` counts its matches as evaluated, which it does from 2020-12. */
export const CONTAINS = 64;
/** The frontend is still filling the node in. */
export const PENDING = 128;

/** A value is valid when it passes every field. Rules are null when `types` excludes their type. */
export interface Node {
    types: number;
    flags: number;
    /** Allowed values. Never empty, and all match `types`, so this can stand in for the type check. */
    values: unknown[] | null;
    number: NumberRules | null;
    string: StringRules | null;
    array: ArrayRules | null;
    object: ObjectRules | null;
    logic: Logic | null;
}

/** Applies when `typeof data === "number"`. NaN and the infinities always fail. */
export interface NumberRules {
    /** Absent bounds are -Infinity or Infinity. */
    minimum: number;
    maximum: number;
    exclusiveMinimum: number;
    exclusiveMaximum: number;
    /** 0 when absent. */
    multipleOf: number;
}

/** The value of an absent `max*` count. A small integer, so V8 stores it unboxed. */
export const UNBOUNDED = 0x3f_ff_ff_ff;

export interface StringRules {
    /** In code points. */
    minLength: number;
    maxLength: number;
    pattern: RegExp | null;
    format: ((value: string) => boolean) | null;
    formatName: string;
}

export interface ArrayRules {
    minItems: number;
    maxItems: number;
    prefixItems: readonly Node[];
    /** Applies after `prefixItems`. Null when anything goes. */
    items: Node | null;
    uniqueItems: boolean;
    contains: Node | null;
    minContains: number;
    maxContains: number;
}

/**
 * A property whose value is `undefined` is absent for every rule, counts and names included.
 * Names that exist on Object.prototype (see `isInherited`) only count as own properties.
 */
export interface ObjectRules {
    /** `properties`, as parallel arrays in schema order. */
    names: readonly string[];
    nodes: readonly Node[];
    /** Has no duplicates, but may hold names that are not in `names`. */
    required: readonly string[];
    patterns: readonly (readonly [RegExp, Node])[];
    /** Applies to properties not matched by `names` or `patterns`. Null when anything goes. */
    additional: Node | null;
    propertyNames: Node | null;
    minProperties: number;
    maxProperties: number;
    /** When the property is present, the object itself must pass the node. */
    dependents: readonly (readonly [string, Node])[];
    /** Caches that the interpreter fills on first use. */
    requiredBits: number;
    lookup: Map<string, number> | null;
    /** The path segment of each name, filled on the first error. */
    segments: string[] | null;
}

/** Subschemas applied to the value itself. These edges and `dependents` never form a cycle. */
export interface Logic {
    allOf: readonly Node[];
    anyOf: Union | null;
    oneOf: Union | null;
    not: Node | null;
    /** When set, at least one of `consequent` and `alternate` is too. */
    condition: Node | null;
    consequent: Node | null;
    alternate: Node | null;
    /**
     * `unevaluated*` whose outcome depends on the data (static cases become ordinary rules).
     * Engines compile each of `tracked.nodes` and call `checkTracked(tracked, checks, data)`.
     */
    tracked: Tracked | null;
}

export interface Union {
    branches: readonly Node[];
    /** When set, the union passes exactly when data is an object that passes `cases.get(data[tag])`. */
    tag: string | null;
    /** Keys are primitives, and values are members of `branches`. */
    cases: Map<unknown, Node> | null;
}

export interface Tracked {
    /** Every node that the steps need checked. */
    nodes: readonly Node[];
    step: Step;
}

/** One subschema applied to the value. Numbers index `Tracked.nodes`, and are -1 when absent. */
export interface Step {
    /** The subschema without its `unevaluated*` keywords. */
    node: Node;
    /** The part of it that has no further steps. */
    local: number;
    contains: number;
    properties: number;
    items: number;
    allOf: readonly Step[];
    anyOf: readonly Step[] | null;
    oneOf: readonly Step[] | null;
    condition: Step | null;
    consequent: Step | null;
    alternate: Step | null;
    dependents: readonly (readonly [string, Step])[];
}

export const EMPTY: readonly never[] = [];

export function createNode(types: number): Node {
    return {
        types,
        flags: 0,
        values: null,
        number: null,
        string: null,
        array: null,
        object: null,
        logic: null
    };
}

/** Whether the node checks nothing but `types`. */
export function isBare(node: Node): boolean {
    return (
        node.values === null &&
        node.number === null &&
        node.string === null &&
        node.array === null &&
        node.object === null &&
        node.logic === null
    );
}

const bareNodes = new Map<number, Node>();

/** The one node, shared by every schema, that checks only these types. */
export function bare(types: number): Node {
    let node = bareNodes.get(types);
    if (node === undefined) bareNodes.set(types, (node = createNode(types)));
    return node;
}

export function numberRules(node: Node): NumberRules {
    return (node.number ??= {
        minimum: -Infinity,
        maximum: Infinity,
        exclusiveMinimum: -Infinity,
        exclusiveMaximum: Infinity,
        multipleOf: 0
    });
}

export function stringRules(node: Node): StringRules {
    return (node.string ??= {
        minLength: 0,
        maxLength: UNBOUNDED,
        pattern: null,
        format: null,
        formatName: ''
    });
}

export function arrayRules(node: Node): ArrayRules {
    return (node.array ??= {
        minItems: 0,
        maxItems: UNBOUNDED,
        prefixItems: EMPTY,
        items: null,
        uniqueItems: false,
        contains: null,
        minContains: 1,
        maxContains: UNBOUNDED
    });
}

export function objectRules(node: Node): ObjectRules {
    return (node.object ??= {
        names: EMPTY,
        nodes: EMPTY,
        required: EMPTY,
        patterns: EMPTY,
        additional: null,
        propertyNames: null,
        minProperties: 0,
        maxProperties: UNBOUNDED,
        dependents: EMPTY,
        requiredBits: -1,
        lookup: null,
        segments: null
    });
}

export function logicRules(node: Node): Logic {
    return (node.logic ??= {
        allOf: EMPTY,
        anyOf: null,
        oneOf: null,
        not: null,
        condition: null,
        consequent: null,
        alternate: null,
        tracked: null
    });
}
