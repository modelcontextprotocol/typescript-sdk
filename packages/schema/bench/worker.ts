import type { Adapter, Job } from './types';
import { compileAll, compilers, measure } from './workloads';

/** Called in the Worker's global scope. */
export function createWorker(adapter: Adapter, job: Job) {
    function prepare(): () => unknown {
        if (job.workloads.length) {
            const compiled = compileAll(adapter, job.cases);
            return () => measure(job, adapter, compiled);
        }
        const library = compilers(adapter);
        const validators = job.cases.map(c => library.explain(c.schema));
        let requests = 0;
        return () => {
            const called = requests++ ? job.cases : job.cases.slice(0, 1);
            return { calls: called.map((c, i) => validators[i]!(c.valid[0])).length };
        };
    }

    let run = job.phase === 'startup' ? prepare() : undefined;
    if (job.phase === 'precompile' && 'precompile' in adapter) {
        adapter.precompile?.(job.cases.map(c => c.schema));
    }
    return {
        fetch(): Response {
            try {
                return Response.json((run ??= prepare())());
            } catch (error) {
                const { name, message } = error as Error;
                return new Response(`${name}: ${message}`, { status: 500 });
            }
        }
    };
}
