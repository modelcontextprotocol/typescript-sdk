import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/server/validators/cf-worker';
import type { Provider } from '../types';

export const provider = (): Provider => new CfWorkerJsonSchemaValidator();
