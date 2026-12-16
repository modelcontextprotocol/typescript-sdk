---
"@modelcontextprotocol/client": patch
---

Form-encode `client_id` and `client_secret` in the `client_secret_basic` Authorization header, as RFC 6749 Appendix B requires.

A credential containing `+`, `/`, `=`, `%`, `:` or a space is now percent-encoded (a space becomes `+`) before base64, so a token endpoint that form-decodes the header, as the RFC specifies, recovers exactly the credential it was given. Servers that only base64-decode and split on the first colon will now see the encoded form for those characters; that is the wire-format change this entry records.
