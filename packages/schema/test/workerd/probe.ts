// A Worker that validates the same cases with schemas compiled at startup and in a request, and counts its uses of eval.
import { traffic } from '../../src/engine/validator';
import { SchemaValidator } from '../../src/provider';
import type { CorpusCase } from '../helpers';

declare const CASES: CorpusCase[];

traffic.work = 500;

const evals = { allowed: 0, refused: 0 };
function counted(target: FunctionConstructor, args: string[]) {
    try {
        const made = target(...args);
        evals.allowed++;
        return made;
    } catch (error) {
        evals.refused++;
        throw error;
    }
}
globalThis.Function = new Proxy(Function, { construct: counted, apply: (target, _this, args) => counted(target, args) });

const compile = (provider = new SchemaValidator()) => CASES.map(({ schema }) => provider.getValidator(schema));
const atStartup = compile();
const startupEvals = { ...evals };

export default {
    fetch(request: Request): Response {
        const validators = new URL(request.url).pathname === '/startup' ? atStartup : compile();
        const messages = CASES.map(({ valid, invalid }, i) => {
            // Enough calls for the schema to count as hot.
            for (let call = 0; call < 2500; call++) validators[i]!(valid[0]);
            return [...valid, ...invalid].map(data => validators[i]!(data).errorMessage ?? null);
        });
        return Response.json({ messages, startupEvals, evals });
    }
};
