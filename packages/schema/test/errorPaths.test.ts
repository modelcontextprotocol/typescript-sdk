// Every error has a path, and a peer chooses how deep the data is and how long its keys are.
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { stamping } from '../src/engine/stamp';
import { Ajv2020 } from '../src/index';
import { SchemaValidator } from '../src/provider';

vi.setConfig({ testTimeout: 60_000 });
setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');

const TREE = { type: 'object', properties: { children: { type: 'array', items: { $ref: '#' } } } };
const filled = (length: number, value: unknown) => Array.from({ length }, () => value);
const shown = (path: string) => (path.length > 1000 ? `${path.slice(0, 1000)}...` : path);

function branch(depth: number, errors: number): object {
    let node = { children: filled(errors, 0) };
    for (let i = 1; i < depth; i++) node = { children: [node] };
    return node;
}

function heap(): number {
    gc();
    return process.memoryUsage().heapUsed;
}

describe.each(['shared loops', 'stamped loops', 'generated code'])('with %s', tier => {
    const when = tier === 'generated code' && 'always';

    function compile(schema: object) {
        stamping.reuse = tier === 'stamped loops';
        try {
            return new SchemaValidator({ eval: when }).getValidator(schema);
        } finally {
            stamping.reuse = false;
        }
    }

    test.each([1, 2, 16])('deep branches with %d errors each take little memory', errors => {
        const validate = compile(TREE);
        let during = 0;
        const last = {
            get children() {
                during = Math.max(during, heap());
                return [];
            }
        };
        const data = { children: [...filled(Math.ceil(1000 / errors), branch(500, errors)), last] };
        const before = heap();
        const { errorMessage } = validate(data);
        expect(errorMessage!.split(', ')[0]).toBe(`data${shown('/children/0'.repeat(501))} must be object`);
        expect(during).toBeGreaterThan(0);
        expect(during - before).toBeLessThan(8e6);
    });

    test('a long key does not use up the steps, however many errors are under it', () => {
        const validate = compile({ allOf: filled(20, { additionalProperties: { type: 'string' } }) });
        const { errorMessage } = validate({ ['~'.repeat(2e6)]: 0 });
        expect(errorMessage).toBe(`${`data${shown(`/${'~0'.repeat(1000)}`)} must be string, `.repeat(10)}and 10 more`);
    });

    test.each([1, 62, 63, 64, 497, 498, 499, 500, 997, 998, 999, 1000, 1001, 3000])(
        'a path with keys of %d characters is shown from its start',
        length => {
            for (const key of ['k', '~', '😀'].map(text => text.repeat(length).slice(0, length))) {
                const inner = { properties: { [key]: { type: 'string' } } };
                const segment = `/${key.replaceAll('~', '~0')}`;
                for (const outer of ['a', key]) {
                    const path = (outer === key ? segment : '/a') + segment;
                    for (const schema of [{ properties: { [outer]: inner } }, { additionalProperties: inner }]) {
                        const { errorMessage } = compile(schema)({ [outer]: { [key]: 0 } });
                        expect(errorMessage!.toWellFormed()).toBe(`data${shown(path)} must be string`.toWellFormed());
                    }
                }
            }
        }
    );

    test('the classes leave out errors in very deep data, and keep whole paths', () => {
        const validate = new Ajv2020({ allErrors: true, eval: when }).compile(TREE);
        expect(validate({ children: filled(300, branch(500, 16)) })).toBe(false);
        expect(validate.errors!.length).toBeLessThan(300 * 16);
        expect(validate.errors![0]!.instancePath).toBe('/children/0'.repeat(501));
        validate({ children: filled(30, branch(500, 16)) });
        expect(validate.errors).toHaveLength(30 * 16);
    });
});

test('the paths of earlier calls do not count against a later one', () => {
    const filler = new Ajv2020({ useDefaults: true, strict: false }).compile({ properties: { n: { default: 1 } } });
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile({ properties: { rows: { items: { required: ['a', 'b'] } } } });
    const data = { rows: Array.from({ length: 2000 }, () => ({})) };
    const lengths = new Set<number>();
    for (let i = 0; i < 600; i++) {
        filler({});
        validate(data);
        lengths.add(validate.errors!.length);
    }
    expect([...lengths]).toEqual([4000]);
});
