import type { Result } from './errors';
import type { Check, Fault, Finding } from './scan';

/** Checks an object. `members` alternates keys and their checks, and `seen` has a bit for each pair. */
export type ObjectBlank = (
    isObject: (v: unknown) => boolean,
    read: (object: Record<string, unknown>, key: string) => unknown,
    onFinding: (member: number, key: string, v: unknown, finding: Finding, faults: Fault | null, object: object) => Fault | null,
    onFailure: (object: object, seen: number, faults: Fault | null) => Finding | false,
    required: number,
    rest: Check | null,
    ...members: (string | Check | null)[]
) => Check;

/** Loops over an array's items. */
export type ArrayBlank = (
    minItems: number,
    maxItems: number,
    stopAtFirst: boolean,
    onFinding: (index: number, v: unknown, finding: Finding, errors: Result) => Result,
    item: Check
) => Check;

// The number is how many members each copy takes.
export function byName2(): ObjectBlank[];
export function byKey5(): ObjectBlank[];
export function byKey12(): ObjectBlank[];
export function byKey24(): ObjectBlank[];
export function byIndex(): ArrayBlank[];

/** Each reads one property. */
export function readers(): ((key: string) => (object: unknown) => unknown)[];

/** Each gives a check, and the small checks that it calls, a function of their own to be inlined into. */
export function wrappers(): ((check: Check) => Check)[];
