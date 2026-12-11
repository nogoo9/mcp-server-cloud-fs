# Authentication & Authorization

Authentication is **disabled by default** and only applies to HTTP and WebSocket transports. STDIO mode never requires auth.

<!-- @image-prompt auth-flow.png: A sequence diagram on a dark navy background showing OAuth 2.1 Resource Server JWT validation for an MCP server with an external Identity Provider. Participants (colored boxes at top): "MCP Client" (teal), "External IdP" (blue), "MCP Server (RS)" (purple). Flow: 1. Client → External IdP: "OAuth 2.1 Authorization Code + PKCE / Client Credentials". 2. External IdP → Client: "Access Token (JWT)". 3. Client → MCP Server (RS): "Tool Request + Bearer JWT". 4. MCP Server (RS): "Verify JWT via JWKS + Bind Mcp-Session-Id" (self-arrow). 5. MCP Server (RS): "Filter tools/list & Enforce Per-Command Scopes" (self-arrow). 6. MCP Server (RS) → Client: "Tool Response". Clean lines, dark navy #1a1a2e background, white text. -->
![OAuth 2.1 Authorization Code flow with PKCE](/images/auth-flow.png)

## Auth Modes

| Mode | Flag | Description |
|---|---|---|
| `none` | `--auth none` (default) | No authentication. Suitable for local/trusted networks. |
| `external` | `--auth external` | OAuth 2.1 Resource Server — validates bearer JWTs against your IdP's JWKS endpoint (Okta, Auth0, Keycloak, Entra ID). |

## External IdP (`--auth external`)

In `v1.0.0`, `cloud-fs-mcp` acts purely as an **OAuth 2.1 Resource Server** — delegating user login, PKCE consent, client registration, and token issuance to your Identity Provider:

- **JWKS validation** — fetches and caches signing keys from `--auth-jwks-uri` using `jose` (`createRemoteJWKSet`)
- **Issuer & audience verification** — requires `--auth-issuer` (and optional `--auth-audience`)
- **RFC 9728 Metadata Discovery** — serves `GET /.well-known/oauth-protected-resource` and `GET /.well-known/oauth-protected-resource/mcp`, and returns `401 Unauthorized` with `WWW-Authenticate: Bearer resource_metadata="..."` on missing or invalid tokens
- **Per-session isolation & session binding** — each session builds an isolated `McpServer` filtered to the token's scopes (`scope`, `scp`, `permissions` claims), and binds `Mcp-Session-Id` to `(subject, scopeHash)` (`403` on mismatch)
- **WebSocket auth** — accepts `Authorization: Bearer <token>` or RFC 6455 `Sec-WebSocket-Protocol: mcp, bearer.<token>` (echoing only `"mcp"`), and enforces per-message token expiration (`4401`)

```bash
cloud-fs-mcp s3 s3://my-bucket \
  --transport http --port 3000 --host 0.0.0.0 \
  --auth external \
  --auth-issuer https://login.example.com/ \
  --auth-jwks-uri https://login.example.com/.well-known/jwks.json \
  --auth-audience https://cloud-fs.example.com \
  --cors-origin https://app.example.com
```

::: info Removed in v1.0.0
Self-hosted `--auth builtin`, `--auth-client-credentials`, `--auth-enterprise-idp`, and `EnterpriseAuthVerifier` were removed in `v1.0.0`. Passing those flags fails fast with migration guidance to `--auth external`.
:::

## OAuth Scopes

When `grantedScopes` is populated from a verified token, per-session `tools/list` only registers tools authorized for that client, and runtime handlers enforce least-privilege checks:

| Scope | Tools & Capabilities |
|---|---|
| `cloud-fs:read` | `read_file`, `read_text_file`, `read_media_file`, `read_multiple_files`, `read_file_range`, `read_file_chunk`, `get_file_info`, `list_allowed_directories`, `get_presigned_url` (`get`), `get_object_metadata`, `list_versions`, `get_file_schema`, `summarize_file`, `resources/read` (objects) |
| `cloud-fs:write` | `write_file`, `edit_file`, `create_directory`, `copy_file`, `set_object_tags`, `restore_version`, `patch_file`, `get_presigned_url` (`put` runtime check) |
| `cloud-fs:delete` | `delete_file` (with `--enable-delete`), and required alongside `cloud-fs:write` for `move_file` (with `--enable-delete`) |
| `cloud-fs:search` | `search_files`, `grep_file`, `grep_files`, `list_directory`, `list_directory_with_sizes`, `directory_tree`, `search_by_tag`, `resources/read` (directories & roots) |
| `cloud-fs:shell` | `shell`, `shell_app` (with `--enable-shell`); individual shell commands also enforce `read`/`search`/`write`/`delete` scopes and redirection checks (`<`, `>`, `>>`) |
| `cloud-fs:admin` | Full access to all tools, resources, and shell commands |

Tokens with insufficient scopes receive an explicit `"Insufficient scope: ..."` error response.
