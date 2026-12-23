import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import type { Provider } from '../types.ts';

export const provider = (): Provider => new AjvJsonSchemaValidator();
