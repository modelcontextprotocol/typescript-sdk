// `unevaluatedProperties` and `unevaluatedItems`, for both engines.
import { conditionals } from './analysis';
import type { Check, Node, Step, Tracked, Union } from './ir';
import {
    ADDITIONAL_PROPERTIES,
    ANY,
    ARRAY,
    arrayRules,
    bare,
    CONTAINS,
    createNode,
    EMPTY,
    isBare,
    ITEMS,
    logicRules,
    OBJECT,
    objectRules,
    SHARED,
    UNEVALUATED_ITEMS,
    UNEVALUATED_PROPERTIES
} from './ir';
import { indexOf, isObject, own, read } from './runtime';

export interface Unevaluated {
    properties: Node | null;
    items: Node | null;
}

type Spend = (cost: number) => void;

const ALL_PROPERTIES = ADDITIONAL_PROPERTIES | UNEVALUATED_PROPERTIES;
const ALL_ITEMS = ITEMS | UNEVALUATED_ITEMS;

/** Rewrites each keyword as an ordinary rule where that is exact, and tracks the rest at run time. */
export function lowerUnevaluated(pending: Map<Node, Unevaluated>, spend: Spend): void {
    for (const [node, rest] of pending) {
        const always = new Set([node]);
        for (const { logic } of always) {
            spend(logic?.allOf.length ?? 0);
            for (const child of logic?.allOf ?? EMPTY) always.add(child);
        }
        const sometimes = new Set<Node>();
        // eslint-disable-next-line unicorn/consistent-function-scoping -- uses the enclosing scope
        const reach = (children: readonly Node[]): void => {
            spend(children.length);
            for (const child of children) if (!always.has(child)) sometimes.add(child);
        };
        for (const member of always) reach(conditionals(member));
        for (const member of sometimes) reach([...conditionals(member), ...(member.logic?.allOf ?? EMPTY)]);
        always.delete(node);

        if (rest.properties && fixProperties(node, rest.properties, [...always], [...sometimes], spend)) rest.properties = null;
        if (rest.items && fixItems(node, rest.items, [...always], [...sometimes], spend)) rest.items = null;
        if (rest.properties === null && rest.items === null) pending.delete(node);
    }

    const locals = new Map<Node, Node>();
    const plans = Array.from(pending.keys(), node => [node, plan(node, pending, locals, spend)] as const);
    for (const [node, tracked] of plans) {
        Object.assign(node, createNode(node.types), { flags: node.flags });
        logicRules(node).tracked = tracked;
    }
}

function fixProperties(node: Node, rest: Node, always: Node[], sometimes: Node[], spend: Spend): boolean {
    if (!(node.types & OBJECT) || node.flags & ADDITIONAL_PROPERTIES || rest === bare(ANY)) return true;
    if (always.some(({ flags }) => flags & ALL_PROPERTIES)) return true;
    const names = new Set(node.object?.names);
    const patterns = new Map(node.object?.patterns);
    for (const { object } of always) {
        if (object === null) continue;
        spend((object.names.length >> 3) + object.patterns.length);
        for (const name of object.names) names.add(name);
        for (const [regex] of object.patterns) if (!patterns.has(regex)) patterns.set(regex, bare(ANY));
    }
    for (const { flags, object } of sometimes) {
        if (flags & ALL_PROPERTIES) return false;
        if (object === null) continue;
        spend((object.names.length >> 3) + object.patterns.length);
        if (object.names.some(name => !names.has(name))) return false;
        if (object.patterns.some(([regex]) => !patterns.has(regex))) return false;
    }
    const rules = objectRules(node);
    rules.names = [...names];
    rules.nodes = pad(rules.nodes, names.size);
    rules.patterns = [...patterns];
    rules.additional = rest;
    return true;
}

function fixItems(node: Node, rest: Node, always: Node[], sometimes: Node[], spend: Spend): boolean {
    if (!(node.types & ARRAY) || node.flags & ITEMS || rest === bare(ANY)) return true;
    if (always.some(({ flags }) => flags & ALL_ITEMS)) return true;
    if (node.flags & CONTAINS || always.some(({ flags }) => flags & CONTAINS)) return false;
    // eslint-disable-next-line unicorn/no-array-reduce -- spreading into Math.max can overflow the stack
    const length = always.reduce((most, member) => Math.max(most, prefixLength(member)), prefixLength(node));
    if (sometimes.some(member => member.flags & (ALL_ITEMS | CONTAINS) || prefixLength(member) > length)) return false;
    spend(length >> 3);
    const rules = arrayRules(node);
    rules.prefixItems = pad(rules.prefixItems, length);
    rules.items = rest;
    return true;
}

function prefixLength({ array }: Node): number {
    return array === null ? 0 : array.prefixItems.length;
}

function pad(nodes: readonly Node[], length: number): Node[] {
    return Array.from({ length }, (_, i) => nodes[i] ?? bare(ANY));
}

function plan(root: Node, pending: Map<Node, Unevaluated>, locals: Map<Node, Node>, spend: Spend): Tracked {
    const indexes = new Map<Node, number>();
    const index = (node: Node | null | undefined): number => {
        if (!node) return -1;
        if (!isBare(node)) node.flags |= SHARED;
        if (!indexes.has(node)) indexes.set(node, indexes.size);
        return indexes.get(node)!;
    };
    const steps = new Map<Node, Step>();
    const step = (node: Node): Step => {
        spend(1);
        let result = steps.get(node);
        if (result !== undefined) return result;
        const { logic } = node;
        const rest = pending.get(node);
        // Pending nodes are about to be overwritten.
        const original = rest ? Object.assign(createNode(ANY), node) : node;
        if (!locals.has(node)) locals.set(node, withoutSteps(original));
        result = {
            node: original,
            local: index(locals.get(node)),
            contains: node.flags & CONTAINS ? index(node.array?.contains) : -1,
            properties: index(rest?.properties),
            items: index(rest?.items),
            allOf: logic?.allOf.map(child => step(child)) ?? EMPTY,
            anyOf: logic?.anyOf?.branches.map(child => step(child)) ?? null,
            oneOf: logic?.oneOf?.branches.map(child => step(child)) ?? null,
            condition: logic?.condition ? step(logic.condition) : null,
            consequent: logic?.consequent ? step(logic.consequent) : null,
            alternate: logic?.alternate ? step(logic.alternate) : null,
            dependents: node.object?.dependents.map(([name, child]) => [name, step(child)] as const) ?? EMPTY
        };
        steps.set(node, result);
        return result;
    };
    return { step: step(root), nodes: [...indexes.keys()] };
}

function withoutSteps(node: Node): Node {
    const { logic, object } = node;
    if (logic === null && !object?.dependents.length) return node;
    const local: Node = Object.assign(createNode(ANY), node, { logic: null, object: null });
    if (logic?.not) logicRules(local).not = logic.not;
    if (object !== null) Object.assign(objectRules(local), object, { dependents: EMPTY });
    return local;
}

/** `checks[i]` is the engine's check for `tracked.nodes[i]`. */
export function checkTracked(tracked: Tracked, checks: readonly Check[], data: unknown): boolean {
    return run(tracked.step, checks, data, []);
}

/** Adds every step that passed, and so evaluated something, to `passed`. */
function run(step: Step, checks: readonly Check[], data: unknown, passed: Step[]): boolean {
    const start = passed.length;
    if (apply(step, checks, data, passed) && checkRest(step, checks, data, passed, start)) return true;
    if (passed.length > start) passed.length = start;
    return false;
}

/** Checks everything but the step's own `unevaluated*`. On success, the step is last in `passed`. */
export function apply(step: Step, checks: readonly Check[], data: unknown, passed: Step[]): boolean {
    if (!checks[step.local]!(data)) return false;
    for (const child of step.allOf) if (!run(child, checks, data, passed)) return false;
    if (step.anyOf !== null && matches(step.node.logic!.anyOf!, step.anyOf, checks, data, passed) === 0) return false;
    if (step.oneOf !== null && matches(step.node.logic!.oneOf!, step.oneOf, checks, data, passed) !== 1) return false;
    if (step.condition !== null) {
        const next = run(step.condition, checks, data, passed) ? step.consequent : step.alternate;
        if (next !== null && !run(next, checks, data, passed)) return false;
    }
    if (step.dependents.length > 0 && isObject(data)) {
        for (const [name, child] of step.dependents) {
            if (own(data, name) !== undefined && !run(child, checks, data, passed)) return false;
        }
    }
    passed.push(step);
    return true;
}

function matches({ branches, tag, cases }: Union, steps: readonly Step[], checks: readonly Check[], data: unknown, passed: Step[]): number {
    if (tag !== null) {
        const branch = isObject(data) ? cases!.get(data[tag]) : undefined;
        return branch && run(steps[branches.indexOf(branch)]!, checks, data, passed) ? 1 : 0;
    }
    let count = 0;
    for (const step of steps) if (run(step, checks, data, passed)) count++;
    return count;
}

function checkRest(step: Step, checks: readonly Check[], data: unknown, passed: Step[], start: number): boolean {
    if (typeof data !== 'object' || data === null) return true;
    if (Array.isArray(data)) {
        if (step.items < 0) return true;
        // eslint-disable-next-line unicorn/no-for-loop -- avoids an iterator in a hot loop
        for (let i = 0; i < data.length; i++) {
            if (!itemEvaluated(passed, start, checks, i, data[i]) && !checks[step.items]!(data[i])) return false;
        }
    } else if (step.properties >= 0) {
        for (const key in data) {
            const value = read(data, key);
            if (value === undefined || propertyEvaluated(passed, start, key)) continue;
            if (!checks[step.properties]!(value)) return false;
        }
    }
    return true;
}

export function propertyEvaluated(passed: readonly Step[], start: number, key: string): boolean {
    for (let i = start; i < passed.length; i++) {
        const { flags, object } = passed[i]!.node;
        if (flags & ALL_PROPERTIES && i < passed.length - 1) return true;
        if (object === null) continue;
        if (indexOf(object.names, key) >= 0) return true;
        for (const [regex] of object.patterns) if (regex.test(key)) return true;
    }
    return false;
}

export function itemEvaluated(passed: readonly Step[], start: number, checks: readonly Check[], index: number, item: unknown): boolean {
    for (let i = start; i < passed.length; i++) {
        const { node, contains } = passed[i]!;
        if ((node.flags & ALL_ITEMS && i < passed.length - 1) || index < prefixLength(node)) return true;
        if (contains >= 0 && checks[contains]!(item)) return true;
    }
    return false;
}

export { type Tracked } from './ir';
