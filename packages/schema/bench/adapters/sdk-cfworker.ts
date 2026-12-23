import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/server/validators/cf-worker';
import type { Provider } from '../types.ts';

export const provider = (): Provider => new CfWorkerJsonSchemaValidator();
