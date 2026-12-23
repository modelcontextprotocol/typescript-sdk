import { runInNewContext } from 'node:vm';

export const ENGINES = ['codegen', 'interpreter'] as const;

export function deepFreeze<T>(value: T): T {
    if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
        Object.values(Object.freeze(value)).forEach(deepFreeze);
    }
    return value;
}

/** Fails instead of hanging: a test runner's timeout cannot interrupt synchronous code. */
export function promptly<T>(work: () => T): T {
    return runInNewContext('work()', { work }, { timeout: 4000 });
}
