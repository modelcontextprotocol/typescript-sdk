// Checks and optimisations on the IR.
import {
    ANY,
    bare,
    createNode,
    EMPTY,
    isBare,
    type Node,
    NULL,
    OBJECT,
    SHARED,
    type Union,
    ARRAY,
    CONST,
    UNEVALUATED_ITEMS,
    UNEVALUATED_PROPERTIES
} from './ir.ts';
import { isInherited } from './runtime.ts';
import { SchemaError } from './types.ts';

/** The subschemas that a value may or may not have to pass, depending on the value. */
export function conditionals({ logic, object }: Node): readonly Node[] {
    const nodes = object === null ? [] : object.dependents.map(([, node]) => node);
    if (logic === null) return nodes;
    for (const node of [logic.condition, logic.consequent, logic.alternate]) if (node) nodes.push(node);
    return nodes.concat(logic.anyOf?.branches ?? EMPTY, logic.oneOf?.branches ?? EMPTY);
}

/** How many subschemas may apply to a single value. */
const MAX_FAN_OUT = 100_000;

/** Rejects references that loop, or multiply exponentially, without moving through the data. */
export function checkReferences(targets: readonly Node[]): void {
    const weights = new Map<Node, number>();
    const weigh = (node: Node): number => {
        const { logic, object } = node;
        if (logic === null && !object?.dependents.length) return 1;
        let weight = weights.get(node);
        if (weight === 0) throw new SchemaError('references form an infinite loop');
        if (weight !== undefined) return weight;
        weights.set(node, 0);
        weight = logic?.not ? 1 + weigh(logic.not) : 1;
        for (const child of logic?.allOf ?? EMPTY) weight += weigh(child);
        for (const child of conditionals(node)) weight += weigh(child);
        if (weight > MAX_FAN_OUT) throw new SchemaError('schema is too complex');
        weights.set(node, weight);
        return weight;
    };
    targets.forEach(weigh);
}

/** Turns a union whose branches all have different types, such as "string or null", into one node. */
export function mergeAnyOf(branches: readonly Node[]): Node | null {
    let types = 0;
    let enumerated = 0;
    for (const branch of branches) {
        if (branch.types & types || branch.logic || branch.flags & UNMERGEABLE) return null;
        types |= branch.types;
        if (branch.values !== null) enumerated |= branch.types;
    }
    if (enumerated !== 0 && (types | NULL) !== (enumerated | NULL)) return null;
    const merged = createNode(types);
    for (const branch of branches) {
        merged.flags |= branch.flags & ~CONST;
        merged.number ??= branch.number;
        merged.string ??= branch.string;
        merged.array ??= branch.array;
        merged.object ??= branch.object;
        if (enumerated !== 0 && branch.types !== 0) merged.values = (merged.values ?? []).concat(branch.values ?? [null]);
    }
    return merged.flags === 0 && isBare(merged) ? bare(types) : merged;
}

const UNMERGEABLE = SHARED | UNEVALUATED_PROPERTIES | UNEVALUATED_ITEMS;

/** Finds a required property whose value picks the only branch of a union that can match. */
export function findTag(node: Node): void {
    const { anyOf, oneOf } = node.logic!;
    if (anyOf !== null) tag(anyOf, node);
    if (oneOf !== null) tag(oneOf, node);
}

function tag(union: Union, parent: Node): void {
    if (union.branches.length < 2 || union.branches.some(({ types }) => !(types & OBJECT))) return;
    const first = conjuncts(union.branches[0]!, [parent]);
    let attempts = 0;
    for (const { object } of first) {
        for (const name of object?.required ?? EMPTY) {
            if (++attempts > 32) return;
            if (tagValues(first, name) === null || isInherited(name)) continue;
            union.cases = cases(union.branches, parent, name);
            if (union.cases === null) continue;
            union.tag = name;
            return;
        }
    }
}

function cases(branches: readonly Node[], parent: Node, name: string): Map<unknown, Node> | null {
    const found = new Map<unknown, Node>();
    for (const branch of branches) {
        const values = tagValues(conjuncts(branch, [parent]), name);
        if (values === null || values.length > 64) return null;
        for (const value of values) {
            if (found.has(value)) return null;
            found.set(value, branch);
        }
    }
    return found;
}

/** Some of the nodes that a value has to pass in order to pass this one. */
function conjuncts(node: Node, found: Node[]): Node[] {
    found.push(node);
    for (const child of node.logic?.allOf ?? EMPTY) {
        if (found.length >= 8) break;
        conjuncts(child, found);
    }
    return found;
}

/** The values that the property can have, if the nodes force it to exist and be one of a few primitives. */
function tagValues(nodes: readonly Node[], name: string): unknown[] | null {
    let types = ANY;
    let required = false;
    let values: unknown[] | null = null;
    for (const node of nodes) {
        types &= node.types;
        const { object } = node;
        // Searching wide objects once per reference to them would be quadratic.
        if (object === null || object.names.length + object.required.length > 256) continue;
        required ||= object.required.includes(name);
        const index = object.names.indexOf(name);
        const property = index < 0 ? null : object.nodes[index]!;
        if (!property?.values || property.types & (ARRAY | OBJECT)) continue;
        if (values === null || property.values.length < values.length) values = property.values;
    }
    return types === OBJECT && required ? values : null;
}
