// What each of Ajv's entry points exports besides its class.
import { unsupported } from './errors';

export { MissingRefError } from '../engine/index';
export { ValidationError } from './errors';
export type * from './types';

// A plain function, so that it also throws when called with new.
function codeGenerator(): never {
    throw unsupported("Ajv's code generator");
}

export {
    codeGenerator as _,
    codeGenerator as CodeGen,
    codeGenerator as KeywordCxt,
    codeGenerator as Name,
    codeGenerator as nil,
    codeGenerator as str,
    codeGenerator as stringify
};
