import { AjvCore } from './core';
import metaSchemas from './meta/draft07.json';
import type { Options } from './types';

/** Validates with JSON Schema draft-07. */
export class Ajv extends AjvCore {
    static default = Ajv;
    static Ajv = Ajv;

    constructor(options?: Options) {
        super(7, metaSchemas, options);
    }
}
