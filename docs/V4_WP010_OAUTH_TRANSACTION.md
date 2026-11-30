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

## Development deployment

The `oauth-api` CDK phase updates `shelfstate-v4-dev-library-api` in account
`710058944513` and `us-west-2`. It uses the existing logical `Api` on
`k5w1uhxlp4`. The two GET routes share a Lambda proxy integration with
payload format 2.0 and a 15-second deadline. Each invoke permission names
API Gateway, the exact source account, API, `$default` stage, GET method and
route path. The template guard requires exact preservation of the WP-007
template after removing the eight additions.

| Logical ID | Development resource |
|---|---|
| `AuthFunction` | `shelfstate-v4-dev-auth`, Node.js 24 arm64, `backend/auth/handler.handler`, 256 MB, 15 seconds, reserved concurrency 2 |
| `AuthRole` | Lambda-only trust, `shelfstate-v4-dev-auth-transaction-persistence` attachment, scoped log-stream writes, and independent `ShelfStateV4DevAuthBoundary` |
| `AuthLogGroup` | `/aws/lambda/shelfstate-v4-dev-auth`, seven days, JSON, Lambda application FATAL and system WARN |
| `AuthIntegration` | `AWS_PROXY`, Lambda invoke via POST to the auth function |
| `AuthLoginRoute`, `AuthCallbackRoute` | `GET /api/v1/auth/login`, `GET /api/v1/auth/callback` |
| `AuthLoginInvokePermission`, `AuthCallbackInvokePermission` | One route-scoped invoke grant per route, in place before the route auto-deploys |

The function binds the accepted pool `us-west-2_CE9uHxYds`, public client
`36kg1h1ervlsrqp0pt6silfduu`, Managed Login prefix
`shelfstate-v4-dev-auth-710058944513`, and table
`shelfstate-v4-dev-session-auth` in its four server-side environment variables.
The role can use `GetItem`, `PutItem` and `UpdateItem` only on
`AUTH_TRANSACTION#*` leading keys of that table. The independent boundary
explicitly denies missing or mismatched leading keys. Cognito token exchange
and JWKS retrieval use public HTTPS. CloudFormation cannot administer the
boundary or attach it as a managed data policy.

Lambda startup decrypts its environment configuration with the AWS-managed
`alias/aws/lambda` key. The original boundary explicitly denied this operation
before the handler could initialize. The corrected boundary permits only
`kms:Decrypt` on the resolved key ARN with an exact
`aws:lambda:FunctionArn` encryption context for `shelfstate-v4-dev-auth`.
Authenticated CloudTrail readback confirmed that context for this function's
encrypted configuration. The AWS-managed key policy supplies the matching
authorization. The runtime role keeps its original identity policies, and the
boundary explicitly denies decryption on other keys or with missing or different
function context.
[Lambda environment encryption](https://docs.aws.amazon.com/lambda/latest/dg/configuration-envvars-encryption.html)

### Packaging and synthesis

Use the pinned V4 Node version and npm 11.6.2. From a clean V4 install
(`npm ci`), run `node scripts/package-auth-lambda.mjs dist/wp010/auth-runtime.zip`.
The archive includes the unchanged handler and its transitive source imports
and the 32 locked runtime packages. It uses the platform ZIP tool and prints
the digest of the exact ZIP bytes. Preserve that archive for review and
publication. A new build needs its own digest and review.

The established private CDK asset bucket
`cdk-hnb659fds-assets-710058944513-us-west-2` receives the reviewed ZIP at
`wp010/<sha256>.zip` under a separately authenticated publication. Bind the
verified S3 object version and digest when synthesizing the existing CDK app.
Set `SHELFSTATE_DEV_AWS_ACCOUNT_ID=710058944513`,
`shelfstateEnvironment=dev`, `shelfstateInitializationPhase=oauth-api` and
`shelfstateInitializationBindings={"sha256":"<zip digest>","versionId":"<S3 version ID>"}`
as the account environment variable and CDK context. Set the context using
`CDK_CONTEXT_JSON` with a JSON object value for
`shelfstateInitializationBindings`. Run the existing local app directly
with `node infrastructure/bin/app.mjs` and an isolated `CDK_OUTDIR`, as
in the WP-007 offline synthesis checks. Select only the Library API template
for the native CloudFormation change-set mechanism.

### Public exposure, logging, and cost

The accepted CloudFront behavior forwards query strings and cookies through
the uncached `/api/*` path. The attached WAF rate rule evaluates 120 requests
per IP over 60 seconds. The existing HTTP API stage applies a target rate
of 1 request per second with burst 5 per route. The regional execute-api
endpoint also serves the routes and uses the same API Gateway throttles
independently of CloudFront WAF. Assess that residual public exposure before
authorizing deployment. API Gateway throttling is best effort and the WAF
rate rule applies per IP. Neither establishes a request or billing ceiling.
Lambda's reserved concurrency, memory and timeout bound simultaneous compute.
[API Gateway throttling](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-throttling.html)

The accepted API stage has no access log destination. Require live readback
that CloudFront standard and real-time logging, WAF logging and WAF sampled
requests are disabled for this path. Include CloudWatch delivery sources for
CloudFront standard logging v2 by the exact distribution ARN. The handler
emits no request logs, catches provider and SDK errors,
and returns generic errors. Verify the Lambda configuration, logging settings
and sanitized telemetry during later acceptance. Application expiration and
DynamoDB conditional writes still govern creation and single-use consumption.

Using the personal scenario in [architecture §23.2](V4_ARCHITECTURE.md#232-approved-modeling-scenarios),
allocating all 100,000 requests and 250,000 read and 100,000 write units to
WP-010 yields about $0.38/month for HTTP API, Lambda Arm at 256 MB and 250 ms,
DynamoDB requests, WAF inspection and one Cognito Plus MAU before free tiers,
CloudFront traffic, CloudWatch Logs, and storage/backup. The already deployed
WAF, Cognito and DynamoDB resources carry their existing costs. Real traffic,
including rejected or distributed traffic, can generate material additional
public request charges. Recheck Oregon rates, runtime duration, observed
bytes and the full development run rate before separate authorization.
[HTTP API](https://aws.amazon.com/api-gateway/pricing/)
[Lambda](https://aws.amazon.com/lambda/pricing/)
[DynamoDB](https://aws.amazon.com/dynamodb/pricing/)
[WAF](https://aws.amazon.com/waf/pricing/)
[Cognito](https://aws.amazon.com/cognito/pricing/)

### AWS preparation, execution, and closeout

1. Authenticate using the approved maintenance identity. Verify the exact
   account, `us-west-2`, Library API stack ARN and attached execution role.
   Verify the provider's original stack template, complete resource map,
   exact health integration and routes, stage/throttling, and readback of
   the edge forwarding and logging assumptions above. Verify WP-008 table
   and policy and WP-009 pool, client and prefix bindings. Confirm the three
   named auth resources are absent, both caller windows are CLOSED, there is
   no overlapping stack change, and regional deployment-role isolation still
   holds. Independently bind the installed West v12, WestEdge v11 and East
   v6 policy documents.
2. Obtain separate authorization to publish and verify the exact ZIP version,
   install `oauthRuntimeBoundary()` under independent maintenance ownership,
   and install only the candidate initialization versions of the two West
   execution policies. Verify bucket ownership, versioning, asset bytes and
   current policy documents. Authenticate `GetObject` for the exact
   published version and match its SHA-256 to the reviewed clean-install
   artifact before opening any window. Reconcile the CloudFormation provider
   permissions and check effective IAM.
3. Keep East CLOSED. Authenticate and digest-pin the preflight evidence and
   use `validateOAuthApiPreparation` to project a single inline
   `CreateChangeSet` UPDATE request. Use the exact physical stack ARN,
   `wp010-<template digest>`, existing execution role, previous bootstrap
   parameter, and normal rollback. Named IAM requires
   `CAPABILITY_NAMED_IAM`. AWS prohibits sending `ResourceTypes` in the
   same request, so the positive template and complete addition-only
   change-set reviews enforce the type allowlist. The prepare caller cannot
   execute the proposal.
   [CloudFormation CreateChangeSet](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_CreateChangeSet.html)
4. Close preparation. Authenticate and inspect all change-set pages and the
   AWS-stored original template. Pin the recorded request, exact eight Add
   changes, resolved bootstrap value, status, caller closure, and full
   immutable change-set ID with `validateOAuthApiReview`. Reject any previous
   resource change, replacement, import, or unchecked change. Have the
   authorized reviewer approve that ID for execution. The execute window
   cannot create a replacement change set or pass a different role. Use
   the reviewed execution request once with `DisableRollback: false`
   and no retention override, then close caller authority.
5. Wait for the stack to stabilize. Confirm prior resource IDs, AWS
   configuration, exact new route/integration IDs, function code SHA-256,
   concurrency, invoke grants, boundary, policy attachments, and both
   caller windows. During initialization, API Gateway assigns integration
   and route IDs and does not expose a route-key IAM condition. Only the
   exact API child collections and their provisional read/rollback paths
   are added. No competing updates are allowed in that window. Bind
   steady permissions to the three authenticated child IDs and remove
   the initialization grants. Verify installed hashes and effective
   positive/negative permissions. Use `validateOAuthApiClosure` to check
   the authenticated success record and policy binding. A completed rollback requires prior
   resource/inventory readback and restoration of the accepted policy
   defaults. Unexpected provider permissions or incomplete rollback
   require explicit recovery review before another operation.

The existing West and WestEdge statements retain their order and content,
including AWS's already accepted exact WP-007, WP-008 and WP-009 grants.
The existing regional template-asset read grant covers the ZIP. East v6
stays at `58ecb5899b04ad3b855f90c4bb72ccff8cf460723a1ae32155def3583b2c5916`.
The following use compact JSON character counts and canonical JSON SHA-256.

| Phase | Partition | Characters of 6,144 | SHA-256 |
|---|---|---:|---|
| Initialization | West | 6017 | `a95d2f0a5d2281804f3419ef7f8e582b1aa873b9825e101b70773d7cbe52387c` |
| Initialization | WestEdge | 6102 | `c490aaa6f1ae8a307a0c687c701fdce2de5b98b7679564d79dad236895b8e8f8` |
| Example steady | West | 5924 | `64aa3a4da2f9931d64ee45518b86fadf320d6916e80667c541203933ca7393b5` |
| Steady | WestEdge | 5627 | `4d3c92abc94c2e0928406f100e76b1825022f8945ca0edf5167e7dd08e3fff42` |

Example steady West uses `a123456`, `b123456`, and `c123456` for the
integration, login route, and callback route. Regenerate and verify the
actual West document after authenticated readback.

### Live acceptance

Use one approved synthetic Cognito invitation and the actual development
origin. Verify login initiation, the Secure/HttpOnly/SameSite browser binding,
real DynamoDB transaction creation, PKCE S256, backend exchange,
OIDC validation and atomic single-use consumption. Verify replay rejection,
expiry, and missing or mismatched browser-binding failures. Inspect only
redacted evidence for token or internal-identity exposure. Confirm no
application account, application session, or session cookie is created.
Verify the existing actual-domain health endpoint and V3 isolation.

Carry forward WP-008's effective data-access proof through the real Lambda
runtime principal. Verify allowed transaction Get/Put/Update and denied
access to other families, the other table, Scan, Query, and unrelated
services. For operations the deployed handler never attempts, use a
separately authorized temporary Lambda probe with the same execution role
and authenticated invocation only. Remove the probe, synthetic Cognito user,
and test records under separately authorized maintenance. Retain sanitized
evidence, exact operation IDs and the deployed ZIP digest.

WP-011 owns account and identity-map provisioning. WP-012 owns durable
sessions, refresh, and application logout.
