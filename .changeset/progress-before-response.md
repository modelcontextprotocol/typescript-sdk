---
'@modelcontextprotocol/sdk': patch
---

Progress notifications that arrive in the same transport read as their request's response (for example one stdio chunk) now reach `onprogress`. They used to be dropped with an "unknown token" error. Except for task-augmented requests, progress that arrives after the response is
still discarded and still reported through `onerror`. When an async `onprogress` callback rejects, the error is now reported through `onerror` instead of becoming an unhandled rejection.
