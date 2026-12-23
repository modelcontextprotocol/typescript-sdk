import { compile } from '@earendil-works/pi-schema';
import { formats } from '@earendil-works/pi-schema/formats';
import type { Check, Explain, Schema } from '../types';

const draft = (schema: Schema) => (/draft-0[67]/.test(String(schema.$schema)) ? '7' : '2020-12');
const create = (schema: Schema) => compile(schema, { formats, draft: draft(schema) });

export const check = (schema: Schema): Check => create(schema).check;

export function explain(schema: Schema): Explain {
    const validator = create(schema);
    return data => validator.validate(data).errors;
}

export const read = (e: { message: string; path: ArrayLike<unknown>; keyword: string }): number =>
    e.message.length + e.path.length + e.keyword.length;
