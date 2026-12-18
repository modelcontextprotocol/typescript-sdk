/**
 * Customisation entry point for the AJV validator. Re-exports `Ajv` + `addFormats` from the
 * SDK's bundled copy, so customising the validator needs no extra installs.
 *
 * @example
 * ```ts
 * import { Ajv, addFormats, AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';
 *
 * const ajv = new Ajv({ strict: true, allErrors: true });
 * addFormats(ajv);
 * const validator = new AjvJsonSchemaValidator(ajv);
 * ```
 */
export type { AjvJsonSchemaValidatorConfig, AjvOptions } from '@modelcontextprotocol/core-internal/validators/ajv';
export { addFormats, Ajv, AjvJsonSchemaValidator } from '@modelcontextprotocol/core-internal/validators/ajv';
