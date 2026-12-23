import { generate } from './codegen.ts';
import type { Program } from './frontend.ts';
import { interpret } from './interpreter.ts';
import type { Check } from './ir.ts';
import { isStackOverflow } from './runtime.ts';
import { SchemaError } from './types.ts';

// Workers allow eval only until startup ends, so one refusal holds for the rest of the isolate's life.
let evalRefused = false;

export function interpreted(program: Program): Check {
    return program.unbounded ? guard(interpret(program.root)) : interpret(program.root);
}

/** Throws if the runtime refuses eval. */
export function generated(program: Program): Check {
    try {
        return program.unbounded ? guard(generate(program.root)) : generate(program.root);
    } catch (error) {
        throw isStackOverflow(error) ? new SchemaError('schema is nested too deeply') : error;
    }
}

/** Null if the runtime refuses eval, or the schema is too deep or large to generate code for. */
export function tryGenerated(program: Program): Check | null {
    if ((evalRefused ||= !canEval())) return null;
    try {
        return generated(program);
    } catch (error) {
        if (error instanceof SchemaError || error instanceof EvalError) return null;
        throw error;
    }
}

function canEval(): boolean {
    try {
        // oxlint-disable-next-line typescript/no-implied-eval
        return typeof new Function('') === 'function';
    } catch {
        return false;
    }
}

/** Data that is too deep to check is invalid. */
function guard(check: Check): Check {
    return data => {
        try {
            return check(data);
        } catch (error) {
            if (isStackOverflow(error)) return false;
            throw error;
        }
    };
}
