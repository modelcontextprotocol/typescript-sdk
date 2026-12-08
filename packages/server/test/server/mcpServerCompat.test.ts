import { describe, expect, it, vi } from 'vitest';

import type { McpServerOptions, ServerContext } from '../../src/index';
import { McpServer } from '../../src/index';

describe('McpServer keeps 2.4.0 subclass and options behaviour', () => {
    it('honours options inherited from a prototype', () => {
        class Options {
            get capabilities() {
                return { logging: {} };
            }
        }
        const server = new McpServer({ name: 's', version: '1' }, new Options());
        // `logging` is needed to register this handler, so it throws if the inherited option is lost.
        expect(() => server.server.setRequestHandler('logging/setLevel', () => ({}))).not.toThrow();
    });

    it('honours inherited options when extensions are passed', () => {
        const options = Object.assign(Object.create({ capabilities: { logging: {} } }), { extensions: [] }) as McpServerOptions;
        const server = new McpServer({ name: 's', version: '1' }, options);
        expect(() => server.server.setRequestHandler('logging/setLevel', () => ({}))).not.toThrow();
    });

    it.each([
        ['a Proxy', (server: McpServer) => new Proxy(server, { get: (target, key, receiver) => Reflect.get(target, key, receiver) })],
        ['Object.create', (server: McpServer) => Object.create(server) as McpServer]
    ])('works and keeps its logger when wrapped with %s', (_name, wrap) => {
        const warn = vi.fn();
        const server = wrap(new McpServer({ name: 's', version: '1' }, { logger: { warn } }));
        server.registerTool('bad name!', {}, (_ctx: ServerContext) => ({ content: [] }));
        expect(warn).toHaveBeenCalled();
    });

    it('lets a subclass own a `_logger` field', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        class Custom extends McpServer {
            private _logger = null;
            hasLogger = () => this._logger !== null;
        }
        const server = new Custom({ name: 's', version: '1' });
        server.registerTool('bad name!', {}, (_ctx: ServerContext) => ({ content: [] }));

        expect(server.hasLogger()).toBe(false);
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });
});
