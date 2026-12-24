/**
 * Node.js runtime shims for server package
 *
 * This file is selected via package.json export conditions when running in Node.js.
 */
export { AjvJsonSchemaValidator as DefaultJsonSchemaValidator } from '@modelcontextprotocol/core-internal/validators/ajv';
export { default as process } from 'node:process';

// Whether a timer, and the work it starts, goes on after the request that set it ends.
export const TIMERS_OUTLIVE_REQUESTS: boolean = true;
