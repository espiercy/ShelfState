# ShelfState V4 current-state and handoff index

Updated 2026-11-30. **Evidence index only. Deployment requires separate authorization.**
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
| WP-008 security closeout | The 39 policy simulations passed at acceptance. WP-010 proved the AuthTransaction operations live through the deployed runtime role. WP-011 still requires live verification of the identity-account transaction and its permissions. |
| WP-009 | **Closed and accepted.** Cognito Plus, Managed Login, native invitation, first-login password change, authorization redirect, provider logout, and verified synthetic-user deletion passed real-AWS acceptance. The accepted private invited-user record under `%LOCALAPPDATA%\ShelfState\wp009` has SHA-256 `433247b9789b3c962a4ff757f9d15060b07eda801f917837183c4cacdb420af7`. |
| WP-010 | **Closed and accepted.** Boundary v3 supported the deployed DynamoDB transaction exercise and a successful Cognito browser callback with PKCE and OIDC validation. Exact synthetic user and transaction cleanup was verified. See the [WP-010 contract and deployment handoff](V4_WP010_OAUTH_TRANSACTION.md). |
| Current AWS authority | Both caller windows are CLOSED. West v14, WestEdge v13, and East v6 are the accepted steady-state defaults. |

## Active package

| Field | Current state |
|---|---|
| Active package | WP-011 — IdentityMap and just-in-time Account provisioning |
| Repository state | The OAuth callback resolves an issuer-bound IdentityMap and active Account or atomically provisions a default `USER` against an approved invitation. It returns only the existing browser redirect and transient-cookie clear. WP-012 owns sessions. |
| AWS state | WP-010 remains deployed with boundary v3. The WP-011 runtime permissions, artifact, configuration, fixture seeding, and real-AWS tests require separate authorization. |

## Current handoff

- The private WP-010 browser acceptance record is under
  `%LOCALAPPDATA%\ShelfState\wp010\oauth-acceptance-20261129T155640Z-cef1b28a\wp010-live-browser-acceptance-final.private.json`
  with SHA-256 `ac7460658654066df5a59e1a6d9e3a1c1c52d915b342d43dcc40044e0bc41b5b`.

### WP-011 deployment and integration handoff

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
  Keep `Scan`, `Query`, `DeleteItem`, and standalone identity-account writes outside the role.
  Review both the identity grant and every intersecting explicit boundary deny. The existing family
  policy simulations do not exercise these transactional permissions. Verify positive and negative
  operation/table/key combinations and the real deployed write.
  [AWS transaction IAM](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis-iam.html)
- Both WP-008 tables use the AWS-managed DynamoDB key `bb9ab842-cdc6-41d7-97e0-cd108b8d14fd`.
  Extend the v3 boundary's `kms:Decrypt` table context to include `shelfstate-v4-dev-identity-account`
  alongside `shelfstate-v4-dev-session-auth`. Keep the exact subscriber account and regional
  `dynamodb.us-west-2.amazonaws.com` forwarding condition and deny all other keys, contexts, and
  KMS actions. Preserve Lambda environment decryption on `733c67fd-8f34-489d-8927-909986e76955`
  with the exact existing function ARN context. Verify both table key bindings and the managed
  key policies at deployment preflight.
  [DynamoDB encryption context](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/encryption.usagenotes.html)
- Future deployment needs the reviewed ZIP and an exact `SHELFSTATE_IDENTITY_ACCOUNT_TABLE`
  binding on the existing dev Lambda, plus the narrow runtime grant and boundary version.
  Preserve the session/auth table, logging, provider, routes and infrastructure. Review the
  CloudFormation authority for the exact Lambda update and assigned runtime policy.
  Prove initialization once with the inert event returning generic HTTP 404 and zero writes.
- For the live exercise, seed one pending invite for a confirmed, verified synthetic Cognito identity
  and one expired invite for a second verified synthetic identity. Record both exact invite keys,
  subjects and fixture IDs. Start two separately bound browser attempts for the first identity and
  complete their callbacks as close together as possible. Verify both redirect and read the one
  exact mapping, Account UUID, default role and invitation consumption. Distinguish observed
  DynamoDB contention from convergence when callback overlap cannot be established. For the second
  identity, require generic denial, absence of its exact mapping and preservation of its expired
  invitation. Keep only transaction digests and sanitized observations.
- Under separate cleanup authority, use the recorded Cognito users, hashed AuthTransaction keys,
  invitation IDs and exact Account and IdentityMap keys. Delete the matched Account and mapping
  together with conditions on the fixture identity. Verify exact-key and Cognito-user absence.
  Avoid scans and production access.
