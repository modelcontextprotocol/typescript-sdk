import type { Adapter, Job } from './types.ts';
import { compileAll, compilers, measure } from './workloads.ts';

/** Called in the Worker's global scope. */
export function createWorker(adapter: Adapter, job: Job) {
    function prepare(): () => unknown {
        if (job.workloads.length) {
            const compiled = compileAll(adapter, job.cases);
            return () => measure(job, adapter, compiled);
        }
        const library = compilers(adapter);
        const validators = job.cases.map(c => library.explain(c.schema));
        return () => ({ calls: job.cases.map((c, i) => validators[i](c.valid[0])).length });
    }

    let run: (() => unknown) | undefined;
    if (job.phase === 'startup') {
        if ('precompile' in adapter) adapter.precompile?.(job.cases.map(c => c.schema));
        else run = prepare();
    }
    return {
        fetch(): Response {
            try {
                return Response.json((run ??= prepare())());
            } catch (error) {
                return new Response(String(error), { status: 500 });
            }
        }
    };
}
