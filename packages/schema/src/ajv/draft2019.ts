import { AjvCore } from './core';
import metaSchemas from './meta/draft2019.json';
import type { Options } from './types';

/** Validates with JSON Schema 2019-09. */
export class Ajv2019 extends AjvCore {
    static default = Ajv2019;
    static Ajv2019 = Ajv2019;

    constructor(options?: Options) {
        super(2019, metaSchemas, options);
    }
}
