import { compile } from '@modelcontextprotocol/schema';
import { formats } from '@modelcontextprotocol/schema/formats';
import { metaschemas } from '@modelcontextprotocol/schema/metaschemas';
import type { SuiteCase } from '../suite/load.ts';
import { prepare } from '../suite/run.ts';

/** The official 2020-12 suite as JSON, inlined by the test. */
declare const SUITE: string;

const compileSuite = (engine: 'auto' | 'codegen') =>
    (JSON.parse(SUITE) as SuiteCase[]).map(c => prepare({ compile, formats, metaschemas }, c, '2020-12', engine));

const startup = compileSuite('auto');

export default {
    fetch(request: Request): Response {
        const { pathname } = new URL(request.url);
        const prepared = pathname === '/startup' ? startup : compileSuite(pathname === '/forced' ? 'codegen' : 'auto');
        return Response.json({
            engines: [...new Set(prepared.map(p => p.engine))],
            failures: prepared.flatMap(p => p.run())
        });
    }
};
