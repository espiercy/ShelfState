# ShelfState V4 current-state and handoff index

Updated 2026-12-11. **Evidence index only. Deployment requires separate authorization.**
Detailed package rules remain in
[the implementation plan](V4_IMPLEMENTATION_PLAN.md#b2-common-package-rules).

## Accepted baseline

| Subject | Current state |
|---|---|
| Accepted WP-009 baseline | PR #44 merged the Cognito create-time tagging correction at `8dfeaeadb60981dc55cf057eed18d05a268fdae4`. |
| WP-006B release controls | Accepted with the recorded nonblocking limitations in the [dated OIDC/release checkpoint](V4_OIDC_RELEASE_CHECKPOINT.md#916-wp-006b-hosted-proof-acceptance--2026-10-22). This does not grant deployment authority. |
| WP-007 | **Closed and accepted.** The protected development CloudFront distribution, WAF, issued certificate, private S3 origin, API origin, Route 53 alias, inert static proof, and actual custom-domain health endpoint were deployed and verified. `https://dev.shelfstate.codecorax.com/` and `/api/v1/health` passed their accepted checks; V3 remained isolated. |
| WP-007 authority | Temporary deployment/DNS/publication/security authority is closed. No standing AWS mutation permission is carried into WP-008. |
| WP-007 private closeout | `%LOCALAPPDATA%\ShelfState\wp007\final-security-closeout-20261121T224843Z\wp007-final-security-closeout.private.json`; the full recorded digest remains in the accepted private handoff. |
| WP-008 | **Closed and accepted.** The development stack reached `CREATE_COMPLETE` with two retained DynamoDB tables and four IAM family policies. Real DynamoDB tests passed across all four item families, including conditional writes, expiry, concurrent single-use consumption, and cleanup. See the [persistence record](V4_WP008_PERSISTENCE.md#accepted-development-verification). |
| WP-008 security closeout | The 39 policy simulations passed at acceptance. WP-010 proved the AuthTransaction operations live through the deployed runtime role. WP-011 successfully committed the identity-account transaction through its deployed role. |
| WP-009 | **Closed and accepted.** Cognito Plus, Managed Login, native invitation, first-login password change, authorization redirect, provider logout, and verified synthetic-user deletion passed real-AWS acceptance. The accepted private invited-user record under `%LOCALAPPDATA%\ShelfState\wp009` has SHA-256 `433247b9789b3c962a4ff757f9d15060b07eda801f917837183c4cacdb420af7`. |
| WP-010 | **Closed and accepted.** Boundary v3 supported the deployed DynamoDB transaction exercise and a successful Cognito browser callback with PKCE and OIDC validation. Exact synthetic user and transaction cleanup was verified. See the [WP-010 contract and deployment handoff](V4_WP010_OAUTH_TRANSACTION.md). |
| WP-011 | **Accepted for continued development with deferred concurrency evidence.** See the [acceptance decision](#wp-011-acceptance-decision). |
| Current AWS authority | Both caller windows are CLOSED. West v14, WestEdge v13, and East v6 are the accepted steady-state defaults. |

## Active package

| Field | Current state |
|---|---|
| Active package | [WP-012 — Opaque BFF sessions, CSRF, logout, and fresh authentication](V4_IMPLEMENTATION_PLAN.md#wp-012--opaque-bff-sessions-csrf-logout-and-fresh-authentication). Repository slices cover application sessions, current and global logout, server-side Cognito refresh, and fresh authentication. |
| Repository baseline | PR #50 implemented issuer-bound identity resolution and atomic invitation-bound provisioning. |
| Development AWS | WP-011 reached `UPDATE_COMPLETE` after one change-set execution with auth runtime boundary v4. The deployed Lambda smoke check and development HTTPS health check passed. |

## Current handoff

- WP-012 session identifiers are carried in an opaque `__Host-` cookie. The host prefix requires
  `Path=/` and prevents a related domain from setting the cookie. Session expiry and account-version
  checks are enforced server-side. Browser code reads `__Host-shelfstate-v4-csrf` and sends its value
  in `X-CSRF-Token`. Logout verifies the exact development `Origin`, checks the token against the
  current session, deletes that session, and expires both cookies.
- Global logout uses the same request protections and conditionally increments the authenticated
  account's `sessionVersion`. Older sessions are rejected by subsequent authorization checks,
  even while their records remain. A concurrent callback can finish with the older version, which
  authorization rejects. A fresh sign-in reads the current version.
- `POST /api/v1/auth/session/refresh` uses the same request protections and refreshes Cognito
  credentials through the OAuth token endpoint. A conditional session claim guards the exchange.
  A returned replacement refresh token supersedes the prior one. Refresh preserves the idle and
  absolute lifetimes. An explicit `invalid_grant` revokes that session. An interrupted or uncertain
  exchange leaves the refresh claim in place, so another request cannot reuse the same token.
  A new sign-in establishes a new session.
- The [WP-009 client baseline](V4_WP009_COGNITO_LOGIN.md) allows `ALLOW_REFRESH_TOKEN_AUTH` and
  uses a 30-day refresh token with rotation disabled. Enabling rotation and verifying it in
  development remain separately authorized work.
- `POST /api/v1/auth/reauthenticate` uses the same Origin and CSRF checks. Browser code navigates
  to the returned Cognito authorization URL. Managed Login receives `prompt=login` and returns
  to the existing callback. The callback verifies a signed `auth_time` later than the transaction's
  creation second and matches the initiating session and its active issuer-bound identity mapping.
  One transaction replaces the old session and rotates the CSRF value within the original lifetimes.
  The initial implementation uses five minutes from `auth_time` as the freshness window, capped
  by the existing idle and absolute deadlines. Sensitive operations can use `requireFreshMutation`
  after checking the request Origin and method.
- The [WP-012 integration package](../v4/infrastructure/README.md#wp-012-development-integration) prepares
  the five API routes, four exact CloudFront POST path behaviors, scoped runtime access and Cognito
  rotation for three existing development stacks. AWS deployment remains a separate authorization.

- The private WP-010 browser acceptance record is under
  `%LOCALAPPDATA%\ShelfState\wp010\oauth-acceptance-20261129T155640Z-cef1b28a\wp010-live-browser-acceptance-final.private.json`
  with SHA-256 `ac7460658654066df5a59e1a6d9e3a1c1c52d915b342d43dcc40044e0bc41b5b`.

### WP-011 acceptance decision

On 2026-12-11, the owner accepted WP-011 for continued development. The DynamoDB
transaction guarantees, automated concurrency tests, and successful live
provisioning support proceeding with dependent work.

- **Scenario A remains PARTIAL.** Two independently bound callbacks converged on one immutable
  account, one identity mapping, and one invitation consumption. Browser requests overlapped.
  Backend overlap and DynamoDB write contention were not demonstrated.
- **Scenario B is PASS.** The expired invitation was rejected, its state remained unchanged,
  and no account or identity mapping was created. Cleanup was verified for both scenarios.
- **The evidence deferral is limited to timing.** [WP-013](V4_IMPLEMENTATION_PLAN.md#wp-013--identity-vertical-slice-proof)
  must establish real-DynamoDB concurrency correctness before full identity milestone acceptance.
- The sanitized private evidence is in
  `%LOCALAPPDATA%\ShelfState\wp011\live-assisted-20261211T131841Z-39ab44ad`
  (`scenario-A.json`, `scenario-B.json`, and `operation.ndjson`).

### WP-011 deployment preparation record

The following notes preserve the preparation and fixture procedures for the completed deployment and live exercise.

- The existing `IDENTITY#<subject hash>` key stays stable within the single pinned Cognito issuer.
  Version 2 mappings store the exact issuer. Legacy issuer-less mappings remain readable for WP-008
  tooling and deny sign-in until an explicitly verified migration associates an issuer.
  Retired mappings reserve their original key and deny provisioning. A fresh invitation can authorize
  a different subject to create its own account. Email matches never confer ownership.
- `createInvitation` is the offline record constructor for approved development fixtures.
  It stores a SHA-256 key and digest of the trimmed, lowercased address, preserving dots and plus tags,
  with a unique invitation ID and explicit expiry. Approved fixture operators seed only exact
  synthetic records with a conditional put. The runtime consumes them and WP-033 owns administration.
- Strong `GetItem` reads target `IDENTITY#*`, `ACCOUNT#*`, and `INVITATION#*` in
  `arn:aws:dynamodb:us-west-2:710058944513:table/shelfstate-v4-dev-identity-account`.
  One `TransactWriteItems` request uses the underlying `dynamodb:PutItem` for absent Account and
  IdentityMap keys and `dynamodb:UpdateItem` for the pending invitation with its original ID, email
  hash, and issue/expiry timestamps. Grant those write actions only for their respective key families
  with `dynamodb:EnclosingOperation=TransactWriteItems`. Require nonempty, matching `dynamodb:LeadingKeys`.
  The existing AuthRole gains the single `AuthAccountProvisioning` inline policy.
  The boundary scopes the shared item actions to the two existing tables and applies per-table,
  per-action key checks. Separate explicit denies block missing or out-of-family keys and standalone
  identity-account writes. The global action ceiling still blocks `Scan`, `Query`, `DeleteItem`,
  table administration, and Cognito administration. AuthTransaction access and log-stream writes
  remain scoped to their existing table/family and log group.
  The AWS IAM simulation matched 47 effective role decisions and 31 KMS boundary decisions.
  [AWS transaction IAM](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis-iam.html)
- Both WP-008 tables use the AWS-managed DynamoDB key `bb9ab842-cdc6-41d7-97e0-cd108b8d14fd`.
  The boundary candidate admits only `kms:Decrypt` via `dynamodb.us-west-2.amazonaws.com`,
  subscriber `710058944513`, and either exact table-name context
  `shelfstate-v4-dev-identity-account` or `shelfstate-v4-dev-session-auth`.
  It preserves startup decryption on `733c67fd-8f34-489d-8927-909986e76955` with
  `aws:lambda:FunctionArn=arn:aws:lambda:us-west-2:710058944513:function:shelfstate-v4-dev-auth`.
  The AWS-managed key policies provide the service authorizations. Verify both table key bindings
  and the managed key-policy conditions during read-only deployment preflight.
  The candidate boundary SHA-256 is `54b6d65f6a284f99bf614be746c3187e6d781c36cfb22544eb5da443e266f7a8`.
  Its compact size is 5,693 of 6,144 characters. Role inline policies total 1,217 of 10,240.
  [DynamoDB encryption context](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/encryption.usagenotes.html)
- The retained ZIP SHA-256 is `9f23a20e5f8d0df374be200c5d8dbbe468bdf360af618a7d8c0f094ea8eaa2ae`.
  The locked dependency closure and extracted application bytes matched the accepted source.
  The retained artifact returned the expected generic HTTP 404 on an offline inert startup event.
  Publish those exact bytes only under separate approval, to
  `cdk-hnb659fds-assets-710058944513-us-west-2/wp011/<sha256>.zip`, and verify the object version and digest.
- Prepare one `UPDATE` with the existing stack and role, the pinned S3 object version, the prior
  bootstrap parameter, and `CAPABILITY_NAMED_IAM`. The two permitted in-place changes are
  AuthFunction `Code` and `Environment` (adding `SHELFSTATE_IDENTITY_ACCOUNT_TABLE=shelfstate-v4-dev-identity-account`)
  and AuthRole `Policies` (adding `AuthAccountProvisioning`). The accepted physical map, other
  properties, and both complete templates are checked before execution.
  West v14 and WestEdge v13 already cover the existing Lambda update, role inline-policy rollback,
  and versioned asset reads. Their sizes are 5,924 and 5,627 of 6,144 characters. East v6 stays in place.
  The west prepare-only caller window is scoped to `wp011-<template digest>`. Close it after preparation.
  The prepared update has two direct resource modifications. CloudFormation additionally evaluates
  AuthIntegration and both auth invocation permissions through the unchanged `AuthFunction.Arn`
  reference. The WP-011 dependency review checks every property detail, the exact service-held
  template, and the complete accepted physical map. It requires separate digest-pinned authorization
  for possible replacement of `AuthLoginInvokePermission` and `AuthCallbackInvokePermission` on
  this exact change set. Any definite replacement or other resource entry fails review.
  Bind any later execute authority to the full change-set ID and leave the east window closed.
  [CloudFormation replacement evaluation](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_ResourceChange.html)
- The two permissions still target the same function and exact API Gateway routes. Replacement could
  rotate their statement IDs and briefly interrupt auth requests. The installed execution policies
  cover the provider's `lambda:AddPermission`, `lambda:GetPolicy`, and `lambda:RemovePermission` on
  the existing auth function, and GET/PATCH on the existing integration. Rollback has the permissions
  needed to restore the invocation grants. Confirm the effective grants and record any changes in
  the permission IDs after a separately authorized execution or rollback.
- Before authorized execution, verify and activate the reviewed boundary version independently.
  Keep browser traffic out of the mutation and rollback window because CloudFormation updates
  Lambda configuration and code sequentially. Close execute authority at terminal status.
  Read back the exact Lambda code and bindings, the role policy and default boundary, and the
  complete physical map. Perform one real inert initialization with generic HTTP 404 and zero
  writes before the live fixture test. If rollback restores WP-010, verify its code and configuration
  before any separately authorized restoration of boundary v3.
  [Lambda update sequencing](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-lambda-function.html)
- For the live exercise, seed one pending invite for a confirmed, verified synthetic Cognito identity
  and one expired invite for a second verified synthetic identity. Record both exact invite keys,
  subjects and fixture IDs. Start two separately bound browser attempts for the first identity and
  complete their callbacks as close together as possible. Verify both redirect and read the one
  exact mapping, Account UUID, default role and single invitation consumption. Each successful write
  requires the same mapping key to be absent, so another Account cannot commit through the same
  transaction. Compare request timing and any available scoped service evidence for actual overlap.
  Distinguish observed contention from convergence when overlap cannot be established. For both
  callbacks, check that the response clears only the transient binding cookie and issues no
  application-session cookie. Confirm the deployed role explicitly denies `SESSION#*` writes,
  and use only exact, read-only evidence to verify session absence when a specific key is known.
  For the second
  identity, require generic denial, absence of its exact mapping and preservation of its expired
  invitation. Keep only transaction digests and sanitized observations.
- Under separate cleanup authority, verify each recorded Cognito user against its exact pool and
  subject. Match AuthTransaction keys to the recorded digests and creation times. Condition
  invitation deletion on its fixture ID, state and key. Delete the Account and IdentityMap
  together with conditions on the fixture userId and issuer/subject digest. Verify absence with
  exact-key and Cognito-user reads. Avoid scans and production access.
