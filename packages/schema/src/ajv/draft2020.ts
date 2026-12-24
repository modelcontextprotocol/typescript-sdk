import { AjvCore } from './core';
import metaSchemas from './meta/draft2020.json';
import type { Options } from './types';

/** Validates with JSON Schema 2020-12. */
export class Ajv2020 extends AjvCore {
    static default = Ajv2020;
    static Ajv2020 = Ajv2020;

    constructor(options?: Options) {
        super(2020, metaSchemas, options);
    }
}
