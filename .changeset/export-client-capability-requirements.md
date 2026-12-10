---
'@modelcontextprotocol/server': minor
---

Export `requiredClientCapabilitiesForInputRequest` and `missingClientCapabilities`, the functions the server uses to decide whether a client declared what an input request needs (for example `elicitation.url` for a URL-mode elicitation, or `sampling.tools` for sampling with tools). Code that sends input requests outside the SDK's own paths can now apply the same rules. No behavior change.
