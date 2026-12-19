---
'@modelcontextprotocol/server': minor
'@modelcontextprotocol/express': minor
---

`mcpAuthMetadataRouter`, `oauthMetadataResponse` and `buildOAuthProtectedResourceMetadata` accept `authorizationServers`, a list of issuer URLs, so a resource server no longer needs its authorization server's full RFC 8414 document to publish its protected resource metadata. `oauthMetadata` is now optional; without it the `/.well-known/oauth-authorization-server` mirror is not served.
