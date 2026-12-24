// Ajv compiles some targets of references apart, and their schemaPaths restart at "#". That also shows in which errors it reports.
import type { Fault, Result } from '../engine/errors';
import { errorOf, GIVEN, pathOf } from '../engine/errors';
import { propertiesOf } from '../engine/keywords';
import { Rule } from '../engine/rule';
import type { Loose } from '../engine/types';
import { isContainer } from '../engine/values';
import type { PlacedVisit } from './place';

// The number of keywords in a schema, as the inlineRefs option counts them. Infinite if it has references.
export function sizeOf(schema: Loose): number {
    let size = 0;
    if (Array.isArray(schema)) for (const item of schema) size += sizeOf(item);
    else if (isContainer(schema)) {
        for (const key in schema) {
            size += key[0] === '$' && /^\$(?:ref|(?:dynamic|recursive)(?:Ref|Anchor))$/.test(key) ? Infinity : 1 + sizeOf(schema[key]);
            if (size === Infinity) break;
        }
    }
    return size;
}

// False if the last error came from beyond such a target.
export function isLocal(errors: Fault, visit: object, from: Rule, depth: number): boolean {
    const { instancePath, schemaPath } = errorOf(errors);
    const reach = ((from.extra ??= {}).reach ??= addReach(from, 0, new Set()));
    const below = instancePath.slice((visit as Partial<PlacedVisit>).place?.path().length).split('/').length - 1 - depth;
    return reach.has(below + schemaPath.slice(0, schemaPath.lastIndexOf('/')));
}

// Tells the local errors of a propertyNames subschema which name they are about.
export function markName(errors: Result, visit: object, from: Rule, propertyName: string): void {
    for (let fault = errors; fault !== null; fault = fault.earlier) {
        if (!isLocal(fault, visit, from, 0)) continue;
        fault.params = { ...errorOf(fault), propertyName };
        fault.site = GIVEN;
    }
}

// Lists the depth in the data and the path of each subschema that is reached without a restart.
function addReach(rule: unknown, depth: number, reach: Set<string>): Set<string> {
    if (!(rule instanceof Rule) || rule.keyword === '#' || reach.has(depth + pathOf(rule))) return reach;
    reach.add(depth + pathOf(rule));
    const members = [[...propertiesOf(rule).values()], rule.items?.placed(rule, 'items', ''), rule.rest];
    const { prefixItems, additionalItems, unevaluatedItems, patternProperties, unevaluatedProperties, ...extra } = rule.extra!;
    const operands = [Object.values({ ...rule.logic, body: null, not: null, condition: null }), extra.dependencies, extra.dependentSchemas];
    for (const operand of operands.flat(Infinity)) addReach(operand, depth, reach);
    for (const member of [members, prefixItems, additionalItems, unevaluatedItems, patternProperties, unevaluatedProperties].flat(Infinity))
        addReach(member, depth + 1, reach);
    return reach;
}
