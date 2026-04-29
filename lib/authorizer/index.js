"use strict";

/**
 * User-OAuth JWT authorizer for the MCP HTTP API.
 *
 * What it checks:
 *  - Bearer token present in `Authorization` header
 *  - Header.alg === "RS256"
 *  - Signature verifies against a key from the OAuth server's JWKS (kid match)
 *  - `exp` claim is in the future
 *  - `kind` claim is exactly "user". CLI tokens (kind: "cli") are rejected
 *    here — they are for the hereya CLI talking to hereya-cloud, not for
 *    talking to this MCP endpoint.
 *
 * Notably it does NOT check `org_id` — user-level OAuth tokens carry
 * `user_id` + `workspace_ids` instead. Workspace-level consent is enforced
 * downstream by the MCP handler via hereya-cloud API calls.
 *
 * On success the userId (from `user_id` or `sub`) is passed through to the
 * handler via `event.requestContext.authorizer.lambda.userId`.
 */

const crypto = require("crypto");
const https = require("https");

let cachedJwks = null;
let jwksCachedAt = 0;
const JWKS_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(e);
          }
        });
      })
      .on("error", reject);
  });
}

async function getJwks() {
  const now = Date.now();
  if (cachedJwks && now - jwksCachedAt < JWKS_CACHE_TTL_MS) return cachedJwks;
  const jwksUrl = `${process.env.OAUTH_SERVER_URL}/.well-known/jwks.json`;
  const jwks = await fetchJson(jwksUrl);
  cachedJwks = jwks;
  jwksCachedAt = now;
  return jwks;
}

function base64urlDecode(str) {
  const padded = str + "=".repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function verifyRS256(token, jwk) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = parts;
  const key = crypto.createPublicKey({
    key: { kty: jwk.kty, n: jwk.n, e: jwk.e },
    format: "jwk",
  });
  const signature = base64urlDecode(signatureB64);
  const isValid = crypto.verify(
    "sha256",
    Buffer.from(`${headerB64}.${payloadB64}`),
    { key, padding: crypto.constants.RSA_PKCS1_PADDING },
    signature
  );
  if (!isValid) return null;
  return JSON.parse(base64urlDecode(payloadB64).toString());
}

exports.handler = async function (event) {
  const authHeader =
    event.headers?.authorization ?? event.headers?.Authorization;
  if (!authHeader?.startsWith("Bearer ")) return { isAuthorized: false };

  const token = authHeader.slice(7);
  try {
    const headerB64 = token.split(".")[0];
    const header = JSON.parse(base64urlDecode(headerB64).toString());
    if (header.alg !== "RS256") return { isAuthorized: false };

    const jwks = await getJwks();
    const jwk = header.kid
      ? jwks.keys.find((k) => k.kid === header.kid)
      : jwks.keys[0];
    if (!jwk) return { isAuthorized: false };

    const payload = verifyRS256(token, jwk);
    if (!payload) return { isAuthorized: false };

    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp === "number" && payload.exp < now) {
      return { isAuthorized: false };
    }

    // Reject CLI tokens — they are for hereya-cloud, not for this MCP server.
    if (payload.kind !== "user") return { isAuthorized: false };

    const userId = String(payload.user_id ?? payload.sub ?? "");
    if (!userId) return { isAuthorized: false };

    return {
      isAuthorized: true,
      context: {
        userId,
      },
    };
  } catch {
    return { isAuthorized: false };
  }
};
