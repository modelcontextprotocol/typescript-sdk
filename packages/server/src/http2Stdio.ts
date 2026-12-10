// Subpath entry for the HTTP/2-over-stdio server transport.
//
// Node-only: the entry pulls in `node:http2` and `node:stream`, so it lives outside the runtime-neutral root
// barrel, next to `./stdio`.

export type { Http2StdioConnection, Http2StdioServerOptions } from './server/http2Stdio/serve';
export { serveHttp2Stdio } from './server/http2Stdio/serve';
