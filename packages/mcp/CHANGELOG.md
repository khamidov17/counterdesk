# Changelog

## 0.2.0

Published to npm as `counterdesk-mcp` (run with `npx -y counterdesk-mcp`) with provenance. Version aligned with the Counterdesk release. Forwards a W3C `traceparent` from the request `_meta` to the helpdesk. The four-tool protocol is unchanged.

## 0.1.2

Distribute the CLI through GitHub Releases with a SHA-256 checksum, verified installation instructions and an interoperability test of the packaged binary. The four-tool protocol is compatible with 0.1.1.

## 0.1.1

Document configuring ticket-bound credentials with the Counterdesk 0.1.1 HTTP service. The four-tool stdio interface is unchanged.

## 0.1.0

Initial stdio server targeting MCP 2025-06-18. Includes four ticket-scoped tools, strict argument validation, bounded network calls and client-supplied idempotency keys.
