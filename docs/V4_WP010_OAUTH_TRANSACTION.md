# WP-010 development OAuth transaction and callback

The backend owns `GET /api/v1/auth/login` and the exact WP-009 callback
`GET /api/v1/auth/callback`. The [OpenAPI fragment](../v4/contracts/oauth.openapi.json)
defines their public redirects and generic errors. The only return target is
`/` on the existing development origin.

Each attempt generates 256 random bits independently for state, nonce, the
PKCE verifier, and the browser binding. The [WP-008 transaction contract](V4_WP008_PERSISTENCE.md)
persists state, nonce, and binding digests with the verifier and authoritative
ten-minute expiration. The browser carries a Secure, HttpOnly, SameSite=Lax
binding cookie with a ten-minute lifetime. The `__Host-` prefix requires
`Path=/` and forbids Domain cookies of the same name, preventing a related
host from choosing the binding. Only the callback reads this cookie. The
Cognito redirect carries the protocol-required state, challenge and nonce.
The verifier and internal identity never appear in a browser response.

The callback validates the raw query and cookie binding before a strongly
consistent read and conditional update claim the transaction. The update
matches pending status, expiration, creation time, and the binding digest,
then marks it used and removes the stored verifier in the same write. Only
the winning writer receives the previous verifier for exchange. The callback
rechecks the deadline before exchange and before returning an identity. Earlier
used records that carry the verifier remain readable and terminal.
DynamoDB TTL remains cleanup metadata. A bound Cognito error or failed
exchange also leaves the transaction consumed. Terminal responses clear
the binding even when validation fails.

The pinned public client exchanges the code over HTTPS with the original
PKCE verifier and the exact callback. JOSE validates the RS256 signature,
Cognito issuer, exact client audience, expiry and any not-before claim.
The backend requires an ID token, a recent issuance time, and a
constant-time match on the nonce digest. The JWKS URL is derived from the
configured development pool. The cache has bounded freshness, a refresh
cooldown, and a request timeout. Tokens, raw claims, and request errors
stay out of responses and logs. The internal result projects issuer,
subject, email and verification status for later provisioning. Neither
subject nor email confers ShelfState ownership.

## Separately authorized deployment and live acceptance

- Package the pinned Node.js 24 runtime dependencies and
  `backend/auth/handler.handler` in a development Lambda. Configure the
  accepted Cognito pool, public app-client ID, and Managed Login prefix via
  `SHELFSTATE_COGNITO_USER_POOL_ID`, `SHELFSTATE_COGNITO_CLIENT_ID`, and
  `SHELFSTATE_COGNITO_MANAGED_LOGIN_PREFIX`. Set
  `SHELFSTATE_SESSION_AUTH_TABLE` to the existing development session-auth table.
- Add the two exact HTTP API GET routes and one payload-format 2.0 Lambda
  integration. Scope the Lambda invoke permission to those routes. Preserve
  the health integration. The existing uncached `/api/*` edge behavior
  already forwards query strings and cookies.
- Give the Lambda its own development execution role. Attach only the
  existing WP-008 AuthTransaction data policy for DynamoDB
  `GetItem`, `PutItem`, and `UpdateItem` on `AUTH_TRANSACTION#*`
  keys of the exact session-auth table. Scope logging to its log group.
  Keep request data, cookies and callback query strings out of edge, API,
  and Lambda logs. Cognito token and JWKS endpoints use public HTTPS and
  require no Cognito admin permissions.
- After separate deployment authorization, use an approved synthetic
  invitation on the actual development origin to verify the Cognito/DynamoDB
  callback, cookie behavior, retries and racing callbacks,
  expiry and tampering failures, and redacted telemetry. Verify the health
  endpoint remains intact. Record the deployed artifact SHA and sanitized
  evidence. Use the existing cost model and recheck request and retention
  assumptions with live observations.

WP-011 owns account and identity-map provisioning. WP-012 owns durable
sessions, refresh, and application logout.
