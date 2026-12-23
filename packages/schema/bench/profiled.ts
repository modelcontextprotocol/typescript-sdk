// The process that `profile.ts` puts under a profiler.
import { readFileSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { pathToFileURL } from 'node:url';
import type { Adapter, Job } from './types';
import { compileAll, createPass, sink, slice, steadyState } from './workloads';

const [tool, bundle, file, output] = process.argv.slice(2) as [string, string, string, string];
const job = JSON.parse(readFileSync(file, 'utf8')) as Job;
const adapter = (await import(pathToFileURL(bundle).href)) as Adapter;

const pass = createPass(job.workloads[0]!, adapter, compileAll(adapter, job.cases));
const run = () => console.error(`${slice(pass, 3000).toFixed(1)} ns per operation`);
steadyState(pass);

const session = new Session();
if (tool === 'cpu') {
    session.connect();
    await session.post('Profiler.enable');
    await session.post('Profiler.setSamplingInterval', { interval: 200 });
    await session.post('Profiler.start');
    run();
    writeFileSync(output, JSON.stringify((await session.post('Profiler.stop')).profile));
} else if (tool === 'alloc') {
    session.connect();
    const options = {
        samplingInterval: 32768,
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: true
    };
    await session.post('HeapProfiler.startSampling', options);
    run();
    writeFileSync(output, JSON.stringify((await session.post('HeapProfiler.stopSampling')).profile));
} else if (tool === 'pprof') {
    const { encodeSync, heap, time } = await import('@datadog/pprof');
    time.start({ intervalMicros: 1000, lineNumbers: true });
    run();
    writeFileSync(`${output}.cpu.pb.gz`, encodeSync(time.stop()));
    heap.start(256, 32);
    sink.last = compileAll(adapter, job.cases);
    gc!();
    writeFileSync(`${output}.heap.pb.gz`, encodeSync(heap.profile()));
} else run();
