import { SchemaValidator } from '@modelcontextprotocol/schema/mcp';
import type { Provider } from '../types';

export const provider = (): Provider => new SchemaValidator();
