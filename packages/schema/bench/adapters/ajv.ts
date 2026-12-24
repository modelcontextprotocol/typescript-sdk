import { Ajv } from 'ajv';
import addFormats from 'ajv-formats';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { adapt } from './ajv-api';

export { read } from './ajv-api';

export const { check, explain } = adapt((draft07, options) => addFormats(new (draft07 ? Ajv : Ajv2020)(options)));
