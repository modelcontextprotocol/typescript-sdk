import type { ErrorObject } from './types';

/** What the validator of a `$async` schema rejects with. */
export class ValidationError extends Error {
    readonly errors: Partial<ErrorObject>[];
    readonly ajv = true;
    readonly validation = true;

    constructor(errors: Partial<ErrorObject>[]) {
        super('validation failed');
        this.errors = errors;
    }
}

export const unsupported = (feature: string): Error => new Error(`${feature} is not supported by @modelcontextprotocol/schema`);
