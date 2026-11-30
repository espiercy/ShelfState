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
| WP-008 security closeout | The 39 policy simulations passed at acceptance. The WP-010 runtime role uses the AuthTransaction family policy. Live enforcement through that role remains part of WP-010 acceptance. |
| WP-009 | **Closed and accepted.** Cognito Plus, Managed Login, native invitation, first-login password change, authorization redirect, provider logout, and verified synthetic-user deletion passed real-AWS acceptance. The accepted private invited-user record under `%LOCALAPPDATA%\ShelfState\wp009` has SHA-256 `433247b9789b3c962a4ff757f9d15060b07eda801f917837183c4cacdb420af7`. |
| Current AWS authority | Both caller windows are CLOSED. West v14 and WestEdge v13 are the accepted steady-state defaults. |

## Active package

| Field | Current state |
|---|---|
| Active package | WP-010 — OAuth transaction and callback validation |
| Repository state | PR #45 implemented the OAuth handlers, single-use AuthTransaction consumption, and OIDC validation. PR #46 added the development deployment integration. PR #47 corrected the Lambda startup boundary. See the [WP-010 contract and deployment handoff](V4_WP010_OAUTH_TRANSACTION.md). |
| AWS state | WP-010 is deployed. A real inert API Gateway-style invocation returned the expected application-level `404 NOT_FOUND` after the Lambda startup fix. The subsequent sign-in reached DynamoDB, where boundary v2 denied decryption of the transaction table key. The repository correction scopes access to both KMS keys. The installation and live transaction exercise are tracked in the private WP-010 operation record. Interactive OAuth acceptance remains paused, and the synthetic user awaits its first password change. |

## Current handoff

- The private runtime startup record is under
  `%LOCALAPPDATA%\ShelfState\wp010\kms-boundary-remediation-20261130T172105Z-920256cb\runtime-readiness-api-event-proof.private.json`
  with SHA-256 `7c36e3708188415854f0eff5496ab7a3e86dc454ab7d05b8b81ebaedd23b7b30`.
  The remaining integration checks are in the [WP-010 live acceptance handoff](V4_WP010_OAUTH_TRANSACTION.md#live-acceptance).
- WP-011 owns account provisioning. WP-012 owns application sessions.
