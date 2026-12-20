---
'@modelcontextprotocol/client': patch
---

`extractWWWAuthenticateParams` now parses the `WWW-Authenticate` header into challenges (RFC 9110 §11.6.1) and reads parameters only from the Bearer or DPoP challenge. Previously it returned nothing when another scheme came first (`Basic realm="api", Bearer resource_metadata="…"`, or two header lines), and it could read `scope=` from inside a quoted `error_description`, a longer parameter name, or another scheme's parameters, so step-up could request a malformed scope. Parameter names now match case-insensitively and quoted values are unescaped.
