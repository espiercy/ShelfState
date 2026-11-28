# ShelfState V4 current-state and handoff index

Updated: 2026-11-28. **Evidence index only — not an authorization source.**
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
| WP-008 | **Closed and accepted.** The development stack reached `CREATE_COMPLETE` with two retained DynamoDB tables and four unattached IAM policies. Real DynamoDB tests passed across all four item families, including conditional writes, expiry, concurrent single-use consumption, and cleanup. See the [persistence record](V4_WP008_PERSISTENCE.md#accepted-development-verification). |
| WP-008 security closeout | The 39 policy simulations passed at acceptance. The four family IAM policies remain unattached. Live family-scoped enforcement awaits application runtime roles. |
| WP-009 | **Closed and accepted.** Cognito Plus, Managed Login, native invitation, first-login password change, authorization redirect, provider logout, and verified synthetic-user deletion passed real-AWS acceptance. The accepted private invited-user record under `%LOCALAPPDATA%\ShelfState\wp009` has SHA-256 `433247b9789b3c962a4ff757f9d15060b07eda801f917837183c4cacdb420af7`. |
| Current AWS authority | Both caller windows are CLOSED. West v12 and WestEdge v11 are the accepted exact-pool steady-state defaults. |

## Active package

| Field | Current state |
|---|---|
| Active package | WP-010 — OAuth transaction and callback validation |
| Repository state | Development login and callback handlers, single-use AuthTransaction consumption, and OIDC validation are implemented. See the [WP-010 contract and deployment handoff](V4_WP010_OAUTH_TRANSACTION.md). |
| AWS state | The accepted WP-009 deployment remains active. WP-010 is repository-only and awaits separately authorized deployment and live callback acceptance. |

## Current handoff

- The next AWS gate is separately authorized deployment of the WP-010
  development auth Lambda, API routes and transaction-only runtime authority,
  followed by live Cognito and DynamoDB callback verification.
- WP-011 owns account provisioning. WP-012 owns application sessions.
