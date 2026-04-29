# aws-user-mcp-lambda

Deploys a single Lambda + HTTP API Gateway v2 for an MCP server authenticated by **hereya-cloud user-level OAuth tokens**. Slim sibling of [`hereya/aws-mcp-app-lambda`](../hereya-aws-mcp-app-lambda).

## When to use this vs. `aws-mcp-app-lambda`

| | `aws-mcp-app-lambda` | `aws-user-mcp-lambda` (this) |
|---|---|---|
| Token kind | per-org OAuth (`org_id`) | per-user OAuth (`user_id` + `workspace_ids`) |
| Authorizer enforces | `org_id === BOUND_ORG_ID` | only signature + expiry + `kind === "user"` |
| Workspace consent enforcement | n/a (org-bound) | done by the handler against hereya-cloud APIs |
| Provisions Postgres / S3 / Cognito / Postmark / per-app Lambdas | yes | **no** |
| CloudFront / frontend layer | yes | **no** |
| What it deploys | a multi-tenant per-app platform | a single MCP Lambda + API Gateway |

If your MCP server's tokens carry `user_id`/`workspace_ids` and the server itself talks to hereya-cloud to enforce consent, use this package. Otherwise use `aws-mcp-app-lambda`.

## Resources created

- **MCP Lambda** — code from `{hereyaProjectRootDir}/dist`, Node.js 22.x, 512 MB, configurable timeout.
- **Authorizer Lambda** — verifies the JWT signature against `{oauthServerUrl}/.well-known/jwks.json`, checks `exp`, and rejects anything where `kind !== "user"`. Result cached at API Gateway for 5 min per token.
- **HTTP API (API Gateway v2)** — single `POST /mcp` route, with `OPTIONS /mcp` CORS preflight.
- **Custom domain** — provisioned ACM cert (DNS-validated against the existing hosted zone for `customDomain`'s parent), API Gateway domain mapping, A + AAAA Route53 alias records.

## Parameters

| Name | Required | Default | Notes |
|---|---|---|---|
| `customDomain` | yes | — | Full domain to expose the MCP endpoint at, e.g. `ai-dev.hereyalab.dev`. The parent zone must already exist in Route53 of this account. |
| `oauthServerUrl` | yes | — | OAuth issuer whose `/.well-known/jwks.json` the authorizer fetches. e.g. `https://cloud.hereya.dev`. |
| `hereyaCloudApiUrl` | no | `oauthServerUrl` | Passed to the handler as `HEREYA_CLOUD_API_URL` so it can call `/api/workspaces/me` and `/api/tokens/workspace`. |
| `lambdaTimeout` | no | `30` | Lambda timeout in seconds. |

## Outputs

| Name | Example |
|---|---|
| `MCP_ENDPOINT_URL` | `https://ai-dev.hereyalab.dev/mcp` |
| `LAMBDA_FUNCTION_NAME` | `aws-user-mcp-lambda-Handler-XYZ` |

## Auth model

The authorizer accepts a token iff:

1. `Authorization: Bearer <token>` is present.
2. `header.alg === "RS256"`.
3. The signature verifies against a JWK from `oauthServerUrl`'s JWKS (matched by `kid`).
4. `exp` is in the future.
5. `kind === "user"`. **CLI tokens (`kind: "cli"`) are rejected** — they're for the `hereya` CLI talking to hereya-cloud, not for this MCP endpoint.

On success the authorizer puts `userId` (from `user_id` or `sub`) into `context.lambda.userId`. The handler reads it via `event.requestContext.authorizer.lambda.userId`.

The authorizer does **not** check workspace consent. The handler is expected to enforce that itself by forwarding the bearer to hereya-cloud's `/api/workspaces/me` and `/api/tokens/workspace`, which only return / accept consented workspaces.

## Development

```bash
npm install
npm run build      # tsc
```
