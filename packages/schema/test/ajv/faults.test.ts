// Proves that the tests can fail: each fault is planted in a wrapper around the library, and every area named with it must notice.
import { expect, test } from 'vitest';
import { checks as api } from './checks/api';
import { checks as corpus } from './checks/corpus';
import { checks as formats } from './checks/formats';
import { checks as fuzz, generate, minimize } from './checks/fuzz';
import { checks as options } from './checks/options';
import { checks as suite } from './checks/suite';
import { compare, failure, ours, type Check, type Lib } from './harness';

const wrap = (extend: (Base: any) => any): Lib => ({
    ...ours,
    Ajv: extend(ours.Ajv),
    Ajv2019: extend(ours.Ajv2019),
    Ajv2020: extend(ours.Ajv2020)
});
const subclass = (extend: (Base: any) => any) => wrap(Base => Object.defineProperty(extend(Base), 'name', { value: Base.name }));
const option = (change: (options: any) => object | false) =>
    subclass(
        Base =>
            class extends Base {
                constructor(options = {}) {
                    super({ ...options, ...change(options) });
                }
            }
    );
const method = (name: string, change: (original: any, ...args: any[]) => unknown) =>
    subclass(
        Base =>
            class extends Base {
                [name](...args: unknown[]) {
                    return change(super[name].bind(this), ...args);
                }
            }
    );
/** Runs after each validation, and may return another verdict. */
const afterwards = (change: (validate: any, data: any) => boolean | void) => {
    const wrapped = new WeakMap();
    return method('compile', (compile, ...args) => {
        const validate = compile(...args);
        const apply = (_: unknown, self: unknown, input: unknown[]) =>
            (valid => change(validate, input[0]) ?? valid)(validate.apply(self, input));
        return wrapped.get(validate) ?? wrapped.set(validate, new Proxy(validate, { apply })).get(validate);
    });
};
const eachError = (keyword: string, change: (error: any) => unknown) =>
    afterwards(v => v.errors?.filter((e: any) => e.keyword === keyword).forEach(change));
const format = (name: string, pattern: RegExp): Lib => ({
    ...ours,
    addFormats: Object.assign((ajv: any, o: any) => ours.addFormats(ajv, o).addFormat(name, pattern), ours.addFormats)
});

const faults: [fault: string, areas: string, lib: Lib][] = [
    [
        'a wrong verdict',
        'corpus fuzz',
        afterwards(v => (v.errors?.length === 1 && v.errors[0].keyword === 'minimum' ? !(v.errors = null) : undefined))
    ],
    [
        'a wrong verdict inside an allowed difference',
        'suite',
        afterwards((v, data) => (v.schema.contains && v.errors && data?.length === 0 ? !(v.errors = null) : undefined))
    ],
    ['errors in reverse order', 'suite corpus fuzz', afterwards(v => void v.errors?.reverse())],
    ['a reworded message', 'suite', eachError('required', e => (e.message += '.'))],
    ['a missing param', 'suite fuzz', eachError('oneOf', e => delete e.params.passingSchemas)],
    ['an unescaped instancePath', 'options', eachError('type', e => (e.instancePath = e.instancePath.replace('~1', '/')))],
    ['a schemaPath that forgets $ref', 'suite fuzz', eachError('type', e => (e.schemaPath = e.schemaPath.replace(/\/\$defs\/\w+/, '')))],
    ['errors left undefined on success', 'suite', afterwards(v => void (v.errors ??= undefined))],
    [
        'a reused errors array',
        'suite',
        afterwards(v => void (v.errors &&= Object.assign((v.kept ??= []), v.errors, { length: v.errors.length })))
    ],
    ['reordered data', 'fuzz', afterwards((_, data) => void (data?.a === 1 && delete data.a && (data.a = 1)))],
    ['a mutated schema', 'corpus', afterwards(v => void delete v.schema.$schema)],
    ['a fault in hot validators only', 'corpus fuzz', afterwards(v => void ((v.calls = (v.calls ?? 0) + 1) > 1000 && v.errors?.splice(1)))],
    [
        'length in UTF-16 units',
        'suite',
        option(o => o.logger && { unicode: false, logger: { ...o.logger, warn: (m: string) => /DEPRECATED/.test(m) || o.logger.warn(m) } })
    ],
    ['no array coercion', 'options fuzz', option(o => o.coerceTypes && { coerceTypes: true })],
    ['useDefaults "empty" ignored', 'options fuzz', option(o => o.useDefaults && { useDefaults: true })],
    ['removeAdditional "failing" ignored', 'options fuzz', option(o => o.removeAdditional === 'failing' && { removeAdditional: true })],
    ['no tuple warnings', 'options fuzz', option(() => ({ strictTuples: false }))],
    ['unknown keywords accepted', 'options', option(() => ({ strictSchema: false }))],
    [
        'a MissingRefError that the SDK cannot catch',
        'api',
        subclass(
            Base =>
                class extends Base {
                    static MissingRefError = class extends Error {};
                }
        )
    ],
    ['removeSchema ignoring a RegExp', 'api', method('removeSchema', (remove, what) => remove(what instanceof RegExp ? 'nothing' : what))],
    ['errorsText ignoring its options', 'api', method('errorsText', (text, errors) => text(errors))],
    [
        'a code keyword silently ignored',
        'api',
        method('addKeyword', (add, d, ...rest) => add(d.keyword === 'even' ? d.keyword : d, ...rest))
    ],
    ['a lax date', 'formats', format('date', /^\d{4}-\d\d-\d\d$/)],
    ['a lax email', 'formats', format('email', /^\S+@\S+$/)]
];

// The first check of a large area has to be enough.
const areas: Record<string, Check[]> = {
    api,
    options,
    formats,
    suite: suite.slice(0, 1),
    corpus: corpus.slice(0, 1),
    fuzz: fuzz.slice(0, 1)
};

async function notices(area: string, lib: Lib) {
    for (const check of areas[area]!) if (failure(await check.run(lib, true))) return true;
    return false;
}

const pairs = faults.flatMap(([fault, names, lib]) => names.split(' ').map(area => ({ fault, area, lib })));
test.for(pairs)('$area notices $fault', { timeout: 120_000 }, async ({ area, lib }) => {
    expect(await notices(area, lib)).toBe(true);
});

test.for(['api', 'options', 'suite', 'corpus', 'fuzz'])(
    '%s does not notice a wrapper without a fault',
    { timeout: 120_000 },
    async area => {
        expect(await notices(area, area === 'api' ? option(() => false) : afterwards(() => {}))).toBe(false);
    }
);

test('the fuzzer shrinks a failure to its cause', { timeout: 120_000 }, () => {
    const lib = eachError('maxLength', e => e.params.limit++);
    let seed = 1;
    while (JSON.stringify(generate(seed).schema).length < 300 || !failure(compare(lib, generate(seed)))) seed++;
    const { schema, data } = minimize(lib, generate(seed));
    expect({ schema, data }).toEqual({ schema: { maxLength: expect.any(Number) }, data: [expect.any(String)] });
});
