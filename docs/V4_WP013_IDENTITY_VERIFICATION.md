# WP-013 remaining identity verification

The owner [accepted the completed exercise with two exceptions](V4_CURRENT_STATE.md#wp-013-final-human-acceptance)
on 2026-12-13. This procedure records the completed exercise.

Use the [accepted evidence index](V4_CURRENT_STATE.md#wp-013-final-human-acceptance) for
invited sign-in, sessions, CSRF, refresh, fresh authentication, logout, provisioning concurrency,
OpenAPI conformance, and V3 isolation.

## Development scope

Use AWS account `710058944513` in `us-west-2`, profile `shelfstate-wp006b-maintenance-readback`,
and role `AWSReservedSSO_AccountMaintenanceAdmin_1178646f7cac3937`. The runner verifies STS and
requires 25 minutes of SSO validity at startup. Use Cognito pool `us-west-2_CE9uHxYds` and app
client `36kg1h1ervlsrqp0pt6silfduu`, the first previously approved private email destination, and
only the DynamoDB tables `shelfstate-v4-dev-identity-account` and `shelfstate-v4-dev-session-auth`.
Use the direct API `https://k5w1uhxlp4.execute-api.us-west-2.amazonaws.com` and edge
`https://dev.shelfstate.codecorax.com` (distribution `E12TCUGJF32BOD`). Verify the deployed
`shelfstate-v4-dev-auth` Lambda `CodeSha256` with one configuration read against the accepted
WP-012 ZIP SHA-256 `25fcf799a8d4060bb84c169e937aadf2dffc10d10b219f91153d408936090170`.

After approval, use the existing WP-011 helper directory and Node runtime. Create a fresh private
directory outside the repository for this run. The runner creates and syncs `operation.ndjson` there.

```powershell
node v4/scripts/verify-identity-boundary.mjs --execute-development $journal $wp011HelperDirectory $approvedEmailFile
```

1. Verify the address is unused in Cognito and has no matching ShelfState invitation. Create one
   synthetic Cognito user with one native invitation email. Journal the user receipt and exact
   planned keys for one `AuthTransaction`, one `Account`, and one `Session`. Confirm the planned keys
   and identity mapping are absent. The exercise seeds zero application invitations or mappings.
2. Conditionally seed the browser-bound transaction with the existing contract and OAuth code.
   Sign in once in the isolated Chrome window and complete ordinary Cognito prompts. The runner
   aborts the exact top-frame callback before delivery and checks that the transaction remains
   `PENDING`. Its normal expiration governs the run. The owner only interacts with Managed Login.
3. Deliver that callback once with its original binding over the development HTTPS edge. Expect
   `400 AUTH_FLOW_FAILED`, a `USED` transaction with its verifier removed, no session cookies issued,
   and continued absence of an invitation and mapping. Explicitly replay the same callback once.
   Require the same denial and an unchanged `USED` row. Both requests retain only status and safe
   request IDs. Correlate evidence of successful Cognito exchange for the initial delivery. A generic
   denial and consumed transaction alone leave the uninvited-identity check partial.
4. Conditionally seed the single synthetic `ACTIVE` account and one short-lived session in an atomic
   write. The session holds no actual provider credentials. At the direct API, check `GET /api/v1/auth/session`
   without the session cookie (`401`) and with it (`200`, exact server-derived `userId` and `USER`).
   Check `POST /api/v1/auth/logout` with the session and valid Origin but missing CSRF header (`403`),
   then with the same session and correct CSRF header but wrong Origin (`403`). The latter requests
   are expected to be rejected before logout. Pace requests past the known stage rate limit. Stop
   on an unexpected result, including a `429`.
5. Conditionally change only the exact fixture account to `DISABLED` with the same `sessionVersion`.
   Confirm the session still exists. Its unchanged cookie must now yield `401` at both origins.
6. Close the isolated browser. Conditionally delete up to three owned rows in one transaction and
   delete the verified Cognito user once. Strongly consistent exact-key reads verify all owned rows
   and the invitation and mapping keys are absent. `AdminGetUser` verifies user removal. If interrupted,
   allow one cleanup-only invocation after the original PID exits, using the same journal and arguments
   with `--cleanup-development`. Verify ownership from the recorded receipt and row values. Stop on
   ambiguous ownership or an unexpected row and report it. Never scan for additional fixtures.

## Audit and cost evidence

- In the journal's UTC operation window, use at most two single-page `cloudtrail:LookupEvents`
  reads in `us-west-2`, filtered to `cognito-idp.amazonaws.com`. Allow for Event History delivery.
  Inspect in memory for the exact pool, client and synthetic subject or fixture operation, retaining
  only relevant event IDs, names, timing and outcomes. Seek user create/delete and a successful
  token exchange correlated with the first callback. Record the correlation limit if the available
  fields cannot distinguish the event. [Cognito events in CloudTrail](https://docs.aws.amazon.com/cognito/latest/developerguide/logging-using-cloudtrail.html)
- Read one page with `logs:FilterLogEvents`, limited to `/aws/lambda/shelfstate-v4-dev-auth` and the
  run window. Record only correlated request IDs and sanitized results. Accepted logging preserves
  limited detail. Report any missing correlation or inability to inspect the relevant events.
- Read one page of `ce:GetCostAndUsage` via the `us-east-1` billing endpoint. Use daily unblended
  costs grouped by service from the start of the month through the run day, scoped to linked account
  `710058944513` and the existing cost-allocation tags `Project=ShelfState` and `Environment=dev`.
  Record reported totals, estimation flags, and attributable coverage. Compare development charges
  with the existing development WAF estimate of about $6/month before requests and the separate
  $2.70/month Personal model. Report missing tags, permissions, or reporting lag as evidence limits.
  One API page costs $0.01 at the standard rate. [Cost Explorer API](https://docs.aws.amazon.com/cost-management/latest/userguide/ce-api.html) · [Cost Explorer billing and refresh](https://docs.aws.amazon.com/cost-management/latest/userguide/ce-what-is.html)

Retain only private sanitized evidence. Save statuses, safe request IDs, known fixture keys and
ownership hashes, deployed SHA, comparisons, and cleanup confirmation. Exclude passwords, raw
emails, OAuth URLs and codes, tokens, cookie values, and raw log events. Any missing evidence remains
explicit in the WP-013 result. This scope leaves deployment authority closed.
