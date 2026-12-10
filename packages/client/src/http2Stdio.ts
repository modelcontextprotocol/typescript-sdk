// Subpath entry for the HTTP/2-over-stdio client transport.
//
// Node-only: the entry pulls in `node:http2`, `node:child_process` and `cross-spawn`, so it lives outside the
// browser-safe root barrel, next to `./stdio`.

export { MCP_STDIO_ORIGIN } from './client/http2Stdio/pipe';
export type { Http2StdioServerParameters } from './client/http2Stdio/transport';
export { Http2StdioClientTransport } from './client/http2Stdio/transport';
