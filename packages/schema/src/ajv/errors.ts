import { unresolved } from '../engine/document';
import { resolveUri, withoutFragment } from '../engine/uri';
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

export class MissingRefError extends Error {
    readonly missingRef: string;
    readonly missingSchema: string;

    constructor(baseId: string, ref: string, message = unresolved(baseId, ref), target?: string) {
        super(message);
        this.missingRef = target ?? resolveUri(baseId, ref);
        this.missingSchema = withoutFragment(this.missingRef);
    }
}
