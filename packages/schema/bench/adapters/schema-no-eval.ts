import { addFormats, Ajv, Ajv2020 } from '@modelcontextprotocol/schema';
import { adapt } from './ajv-api';

export { read } from './ajv-api';

export const { check, explain } = adapt((draft07, options) => addFormats(new (draft07 ? Ajv : Ajv2020)({ ...options, eval: false })));
