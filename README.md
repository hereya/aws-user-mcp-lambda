# aws-user-mcp-lambda

Deploys a single Lambda + HTTP API Gateway v2 for an MCP server authenticated by **hereya-cloud user-level OAuth tokens**. Slim sibling of [`hereya/aws-mcp-app-lambda`](../hereya-aws-mcp-app-lambda).

## When to use this vs. `aws-mcp-app-lambda`

| | `aws-mcp-app-lambda` | `aws-user-mcp-lambda` (this) |
|---|---|---|
| Token kind | per-org OAuth (`org_id`) | per-user OAuth (`user_id` + `workspace_ids`) |
| Auth check | API Gateway authorizer enforces `org_id === BOUND_ORG_ID` | MCP Lambda verifies `kind === "user"` itself |
| Workspace consent enforcement | n/a (org-bound) | done by the handler against hereya-cloud APIs |
| Provisions Postgres / S3 / Cognito / Postmark / per-app Lambdas | yes | **no** |
| CloudFront / frontend layer | yes | **no** |
| What it deploys | a multi-tenant per-app platform | a single MCP Lambda + API Gateway |

If your MCP server's tokens carry `user_id`/`workspace_ids` and the server itself talks to hereya-cloud to enforce consent, use this package. Otherwise use `aws-mcp-app-lambda`.

## Resources created

- **MCP Lambda** — code from `{hereyaProjectRootDir}/dist`, Node.js 22.x, 512 MB, configurable timeout. Verifies the bearer itself and serves the OAuth discovery routes.
- **HTTP API (API Gateway v2)** — three routes, all hitting the same Lambda:
  - `POST /mcp` — the MCP transport. Auth happens inside the Lambda.
  - `GET /.well-known/oauth-protected-resource` — RFC 9728 discovery. Unauthenticated.
  - `GET /.well-known/oauth-authorization-server` — convenience redirect to the upstream OAuth server's metadata. Unauthenticated.
  - Plus auto-generated `OPTIONS` preflight for each route.
- **Custom domain** — provisioned ACM cert (DNS-validated against the existing hosted zone for `customDomain`'s parent), API Gateway domain mapping, A + AAAA Route53 alias records.

## Why no API Gateway authorizer?

Earlier versions (≤ 0.1.0) used an HTTP API v2 *simple* Lambda authorizer. It works for accepting/rejecting requests, but it cannot set response headers when denying — meaning a 401 cannot carry the `WWW-Authenticate: Bearer resource_metadata="..."` header that the MCP authorization spec (and RFC 9728) requires for client-side OAuth discovery. We moved auth into the MCP Lambda so it can emit a proper 401.

## Parameters

| Name | Required | Default | Notes |
|---|---|---|---|
| `customDomain` | yes | — | Full domain to expose the MCP endpoint at, e.g. `ai-dev.hereyalab.dev`. The parent zone must already exist in Route53 of this account. |
| `oauthServerUrl` | yes | — | OAuth issuer. The handler advertises it in `/.well-known/oauth-protected-resource` and fetches its JWKS to verify bearers. e.g. `https://cloud.hereya.dev`. |
| `hereyaCloudApiUrl` | no | `oauthServerUrl` | Passed to the handler as `HEREYA_CLOUD_API_URL` so it can call `/api/workspaces/me` and `/api/tokens/workspace`. |
| `lambdaTimeout` | no | `30` | Lambda timeout in seconds. |

## Outputs

| Name | Example |
|---|---|
| `MCP_ENDPOINT_URL` | `https://ai-dev.hereyalab.dev/mcp` |
| `LAMBDA_FUNCTION_NAME` | `aws-user-mcp-lambda-Handler-XYZ` |

## Environment passed to the MCP Lambda

| Var | Value |
|---|---|
| `OAUTH_SERVER_URL` | from the `oauthServerUrl` parameter |
| `HEREYA_CLOUD_API_URL` | from the `hereyaCloudApiUrl` parameter (defaults to `OAUTH_SERVER_URL`) |
| `MCP_RESOURCE_URL` | `https://${customDomain}/mcp`, derived |

## Auth model

The handler accepts a `POST /mcp` iff:

1. `Authorization: Bearer <token>` is present.
2. The signature verifies against `${OAUTH_SERVER_URL}/.well-known/jwks.json`.
3. `exp` is in the future.
4. `kind === "user"`. **CLI tokens (`kind: "cli"`) are rejected** — they're for the `hereya` CLI talking to hereya-cloud, not for this MCP endpoint.

On any failure the handler returns 401 with `WWW-Authenticate: Bearer realm="...", resource_metadata="<MCP_RESOURCE_URL>/.well-known/oauth-protected-resource"` so MCP clients can discover the OAuth issuer.

The handler does **not** check workspace consent. It is expected to enforce that itself by forwarding the bearer to hereya-cloud's `/api/workspaces/me` and `/api/tokens/workspace`, which only return / accept consented workspaces.

## Development

```bash
npm install
npm run build      # tsc
```
