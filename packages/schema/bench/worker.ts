import type { Adapter, Job } from './types';
import { compileAll, compilers, measure, sink, variant } from './workloads';

/** Called in the Worker's global scope. */
export function createWorker(adapter: Adapter, job: Job) {
    function prepare(): () => unknown {
        if (job.workloads.length) {
            const compiled = compileAll(adapter, job);
            return () => measure(job, adapter, compiled);
        }
        const library = compilers(adapter);
        const { churn } = job;
        if (churn) {
            let made = 0;
            return () => {
                const start = performance.now();
                for (let i = 0; i < churn; i++) {
                    const { schema, valid } = job.cases[i % job.cases.length]!;
                    sink.last = library.explain(variant(schema, made++))(valid[0]);
                }
                return { compile: ((performance.now() - start) * 1e6) / churn };
            };
        }
        const validators = job.cases.map(c => library.explain(c.schema));
        let requests = 0;
        return () => {
            const called = requests++ ? job.cases : job.cases.slice(0, 1);
            return { calls: called.map((c, i) => validators[i]!(c.valid[0])).length };
        };
    }

    let run = job.phase === 'startup' ? prepare() : undefined;
    return {
        fetch(request: Request): Response {
            if (request.url.endsWith('/gc')) {
                gc!();
                gc!();
                return new Response();
            }
            try {
                return Response.json((run ??= prepare())());
            } catch (error) {
                const { name, message } = error as Error;
                return new Response(`${name}: ${message}`, { status: 500 });
            }
        }
    };
}
