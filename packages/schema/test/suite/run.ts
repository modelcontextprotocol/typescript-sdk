// Imports types only, so the Workers test can run it against the built package.
import type { compile } from '../../src/index.ts';
import type { Dialect, SuiteCase } from './load.ts';

type Options = NonNullable<Parameters<typeof compile>[1]>;

export interface Library {
    compile: typeof compile;
    formats: NonNullable<Options['formats']>;
    metaschemas: NonNullable<Options['schemas']>;
}

export interface Failure {
    id: string;
    reason: string;
}

/** Compiles now and validates when `run` is called, which in a Worker are different phases. */
export function prepare(
    library: Library,
    suiteCase: SuiteCase,
    dialect: Dialect,
    engine: NonNullable<Options['engine']>
): { engine: string; run(): Failure[] } {
    const id = (test: { description: string }) => `${suiteCase.file} > ${suiteCase.description} > ${test.description}`;
    const options: Options = {
        dialect,
        engine,
        schemas: { ...library.metaschemas, ...suiteCase.externalSchemas }
    };
    // The format-assertion vocabulary also needs the checks to be passed in.
    if (suiteCase.tags?.includes('format-assertion') || suiteCase.file === 'optional/format-assertion.json')
        options.formats = library.formats;

    try {
        const validator = library.compile(suiteCase.schema, options);
        const problem = (data: unknown, valid: boolean): string | undefined => {
            try {
                if (validator.check(data) !== valid) return `check() should be ${valid}`;
                const result = validator.validate(data);
                if (result.valid !== valid) return `validate() should be ${valid}`;
                return !result.valid && result.errors.length === 0 ? 'rejected without an error' : undefined;
            } catch (error) {
                return String(error);
            }
        };
        return {
            engine: validator.engine,
            run: () =>
                suiteCase.tests.flatMap(test => {
                    const reason = problem(test.data, test.valid);
                    return reason ? [{ id: id(test), reason }] : [];
                })
        };
    } catch (error) {
        return {
            engine: 'none',
            run: () => suiteCase.tests.map(test => ({ id: id(test), reason: String(error) }))
        };
    }
}
