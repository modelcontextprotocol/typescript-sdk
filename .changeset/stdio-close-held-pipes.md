---
'@modelcontextprotocol/client': patch
---

`StdioClientTransport.close()` fires `onclose` when the server process exits during `close()` but a process it started still holds its stdio, as happens on Windows when a server launched through a `.cmd` shim such as `npx` does not exit on stdin EOF and `close()` terminates the shim. Previously `onclose` waited for that process to exit, and the open pipes kept the client's event loop alive until then.
