import { SchemaValidator } from '@modelcontextprotocol/schema/mcp';
import type { Provider } from '../types.ts';

export { precompile } from '@modelcontextprotocol/schema/mcp';

export const provider = (): Provider => new SchemaValidator();
