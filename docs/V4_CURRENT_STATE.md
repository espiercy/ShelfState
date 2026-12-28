# ShelfState V4 current-state and handoff index

Updated 2026-12-28. **Evidence index only. Deployment requires separate authorization.**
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
| WP-011 | **Accepted.** The owner closed the deferred single-winner requirement after the [WP-013 live DynamoDB proof](#wp-013-provisioning-concurrency-acceptance). |
| WP-012 | **Complete and accepted by the owner.** See the [deployment and functional acceptance record](#wp-012-final-acceptance). |
| WP-013 and Milestone 2 | **WP-013 accepted with exceptions. Milestone 2 complete with the recorded exceptions.** See the [final human acceptance](#wp-013-final-human-acceptance). |
| WP-014 | **Complete and accepted by the owner.** See the [Library persistence acceptance record](#wp-014-final-human-acceptance). |
| WP-015 | **Complete and accepted by the owner.** See the [Library domain checkpoint](#wp-015-library-domain-checkpoint). |
| WP-016 | **Complete and accepted by the owner.** See the [consolidated OpenAPI checkpoint](#wp-016-migration-and-consolidated-contract-checkpoint). |
| WP-017 | **Complete and accepted by the owner.** See the [real-DynamoDB acceptance record](#wp-017-final-human-acceptance). |
| WP-018 | **Complete and accepted by the owner.** See the [combined real-DynamoDB acceptance record](#wp-018-final-human-acceptance). |
| WP-019 | **Complete and accepted by the owner.** See the [real-DynamoDB acceptance record](#wp-019-final-human-acceptance). |
| WP-020 | **Complete and accepted by the owner.** API and edge stacks reached `UPDATE_COMPLETE`, CloudFront `E12TCUGJF32BOD` is `Deployed`, authenticated `LibraryRuntimeRole` DynamoDB access, `LibraryCursorSecret` retrieval, cross-instance cursor-key continuity, CRUD/move/idempotency/conflict/isolation checks, and exact-key synthetic cleanup passed. See the [WP-020 deployment and live verification checkpoint](#wp-020-deployment-and-live-verification-checkpoint). |
| WP-021 | **Complete and accepted by the owner.** Bookshelf CRUD and bounded atomic structural delete (`0–96` Books in place, `409 STRUCTURAL_OPERATION_UNAVAILABLE` at `97+`) were implemented across Slices 1–3 (`56fe8e56`, `bb91df1c`, `63e8a988`), deployed to dev API and Edge (`UPDATE_COMPLETE`, CloudFront `E12TCUGJF32BOD` `Deployed`), and verified live (`23/23` checks, `0` WARN/ERROR log streams, `213` synthetic rows deleted, `0` remaining). See the [WP-021 Bookshelf CRUD and bounded structural delete checkpoint](#wp-021-bookshelf-crud-and-bounded-structural-delete-checkpoint). |
| WP-022 | **Complete and accepted by the owner.** Real-DynamoDB concurrency qualification passed `33/33` scenario executions (`--seed wp022-20261228-r3 --repeats 3`) across direct DynamoDB and deployed dev API/Edge (`583` RCU / `1,013` WCU direct SDK, `117` HTTP requests, `0` `429`, `0` WARN/ERROR log streams, `0` Lambda errors/throttles, `414` synthetic rows deleted, `0` remaining, `$0.00/month` fixed recurring delta). See the [WP-022 real-DynamoDB concurrency qualification checkpoint](#wp-022-real-dynamodb-concurrency-qualification-checkpoint). |
| Current AWS authority | Both caller windows are CLOSED. West v14, WestEdge v15, and East v6 are the steady-state defaults. |

## Active package

| Field | Current state |
|---|---|
| Active package | None active — [WP-022 — Real-DynamoDB concurrency qualification](V4_IMPLEMENTATION_PLAN.md#wp-022--real-dynamodb-concurrency-qualification) is complete and accepted by the owner; next planned package is [WP-023 — V4 frontend shell and authenticated bootstrap](V4_IMPLEMENTATION_PLAN.md#wp-023--v4-frontend-shell-and-authenticated-bootstrap) (not started). See the [WP-022 real-DynamoDB concurrency qualification checkpoint](#wp-022-real-dynamodb-concurrency-qualification-checkpoint). |
| Repository baseline | WP-022 Slice 1 qualification harness committed at `47c8636`; contract-reservation allowlist fix committed at `1d086d5`. WP-021 local Slices 1–3 (`56fe8e56`, `bb91df1c`, `63e8a988`), WP-020 local baseline (`4b97e11`), authority redesign (`69aeac8`), Library infrastructure (`661dbea`), Library domain rules (`2df70cf`), and WP-012 identity integration (`72eb1f4`) remain preserved. |
| Development AWS | Library persistence stack `CREATE_COMPLETE`; API (`shelfstate-v4-dev-library-api`, WP-021), Cognito, and edge (`shelfstate-v4-dev-edge-delivery`, WP-021, CloudFront `E12TCUGJF32BOD` `Deployed`) stacks `UPDATE_COMPLETE`. `AuthBoundary` is v5; `ShelfStateV4DevLibraryBoundary` is attached to `shelfstate-v4-dev-library-api`; `LibraryCursorSecret` (`...-uJxBN0`) is retained. |

## WP-022 real-DynamoDB concurrency qualification checkpoint

WP-022 qualified the complete synchronous Library path against actual DynamoDB semantics and the deployed dev API/Edge
on 2026-12-28 with zero stack deployments, zero IAM/caller-window mutations, and `$0.00/month` fixed recurring cost
delta, and is accepted by the owner:

- **Slice 1 — Local Qualification Harness & Offline Verification (`47c8636c1e5ee049c2e3a5cd134c75a2315e02fc`):**
  - Added [qualify-library-concurrency.mjs](../v4/scripts/qualify-library-concurrency.mjs) implementing all 11 WP-022
    scenarios (`S01`–`S11`) across direct repository (`DynamoDBDocumentClient` with `ReturnConsumedCapacity: "TOTAL"`,
    `finalizeRequest` dispatch-overlap middleware, and 2-party write barriers) and deployed HTTP/Edge client
    (`>= 1250 ms` sequential spacing, `>= 2500 ms` pre-race pause, max-2 concurrent burst cap, `429` failure guard,
    `API-008`/`API-009` error-envelope sanitization checks), supporting `--repeats`, deterministic `--seed`,
    fault injection (lost-response suppression and partial staging), final-state invariant auditing, CloudWatch
    WARN/ERROR + DynamoDB/Lambda metrics audit, and resumable conditional exact-key cleanup (`--cleanup-development`).
  - Added credential-free [library-concurrency-qualification.case.mjs](../v4/checks/library-concurrency-qualification.case.mjs)
    wired into `test:persistence` / `verify` in [package.json](../v4/package.json). Passed full `corepack npm run verify`
    under Node.js 24.13.0 / npm 11.6.2 and independent remediation closure (`APPROVE`, `0` remaining findings; `9/9`
    harness tests, `111/111` `test:persistence`, `9/9` `test`, `21/21` `test:contract`).
- **Slice 2 — Live Real-DynamoDB & Deployed Dev API Qualification (`us-west-2`, account `710058944513`):**
  - Executed `--execute-development` against `shelfstate-v4-dev-library` and `https://dev.shelfstate.codecorax.com`
    (plus direct API `k5w1uhxlp4`) with `--seed wp022-20261228-r3 --repeats 3` (`17:34:02Z`–`17:37:42Z`, `3m 48s`).
  - **Result:** `PASS` — **`33/33` scenario executions passed** (`3/3` repeats × `11/11` scenarios: parallel write/read
    matrix, stale generation + current entity revision `409 STALE_GENERATION`, current generation + stale entity revision
    `409 STALE_ENTITY_REVISION`, lost-response recovery & expired-claim replacement, lease expiry/takeover & live fence
    `409 LIBRARY_BUSY`, stale worker activation & competing activation delivery recovery, partial staging rejection,
    HTTP & repo shelf-name collision races, structural delete vs. Book update race & 97-Book `409
    STRUCTURAL_OPERATION_UNAVAILABLE` with zero partial writes, Edge/Direct cross-owner `404` & `400 INVALID_CURSOR`
    probes, and coherent pagination / whole-snapshot recovery during mid-read activation). Every competing race proved
    real DynamoDB request overlap (`overlap: true`, `distinctIds: true`), and all `6/6` synthetic owner invariant
    audits passed.
  - **Measured capacity & latency:** Direct SDK recorded `1,334` operations, **`583` RCU** (`Query` `183`, `GetItem`
    `400`), **`1,013` WCU** (`PutItem` `349`, `TransactWriteItems` `220` across `69` transactions with `18` cancellations
    — `13` `ConditionalCheckFailed` and `14` `TransactionConflict` item codes — `UpdateItem` `30`, `DeleteItem` `414`);
    deployed HTTP/Edge recorded **`117` requests** (`min 92.11 ms`, **`avg 273.31 ms`**, **`p95 491.57 ms`**,
    `max 1711.81 ms`, **`0` `429 RATE_LIMITED`**).
  - **CloudWatch & exact-key cleanup:** `/aws/lambda/shelfstate-v4-dev-library-api` recorded **`0` WARN/ERROR events**
    and **`0` log streams** (`logStreams: []`); `AWS/Lambda` recorded **`0` errors**, **`0` throttles**, and
    `ConcurrentExecutions` max `2`; `AWS/DynamoDB` window totals recorded `758` RCU, `1,061` WCU, and `12`
    `TransactionConflict`. Conditional exact-key cleanup deleted **`414` synthetic rows** (`402` library, `6`
    session-auth, `6` identity-account), and strongly consistent readbacks verified **`0` remaining rows** across all
    three tables. Private out-of-repo NDJSON journal SHA-256:
    `1e93854c76775ed06269137c3d93ed574178422a9c5a5d8739bb7945d5ad3ba9`.

## WP-021 Bookshelf CRUD and bounded structural delete checkpoint

WP-021 was implemented across three independently reviewed local slices and accepted by the owner after dev deployment
and live verification on 2026-12-28:

- **Local Slices 1–3:**
  - Slice 1 (`56fe8e56e9270bbe8f70a75e435d52b73c1663c2`): Bookshelf get, list, create, and rename commands,
    `bookshelfNameKey` NFC/case-folded uniqueness, 200-shelf limit, default-shelf protection, optimistic preconditions,
    non-disclosing `RESOURCE_NOT_FOUND`, and idempotent create replay/conflict/failure handling.
  - Slice 2 (`bb91df1c706248821c622e082c0efb130cf21235`): Bounded structural delete/reassign (`delete-bookshelf.mjs`)
    with server-selected default shelf destination, `BOOKSHELF_DELETE_OPERATION` / `BOOKSHELF_DELETED` idempotency
    receipts, atomic `0–96` Book reassignment (`<= 99` DynamoDB transaction items with `#isDefault = :isDefault` guard),
    and `409 STRUCTURAL_OPERATION_UNAVAILABLE` with zero partial writes at `97+` Books.
  - Slice 3 (`63e8a9889778b63ab135e32f54da96ca3776171d`): HTTP handler and contract wiring for all five Bookshelf routes
    (`GET`/`POST /api/v1/bookshelves`, `GET`/`PATCH /api/v1/bookshelves/{bookshelfId}`,
    `POST /api/v1/bookshelves/{bookshelfId}/delete`), Lambda packaging manifest, `wp021-bookshelves` synthesis phase
    (preserving `wp020-library`), two uncached CloudFront behaviors (`/api/v1/bookshelves`, `/api/v1/bookshelves/*`), and
    `"isDefault"` added to `LibraryRuntimeRole` transactional `dynamodb:DeleteItem` attributes (`492/492` `infra:test`).
- **Slice 4b Dev Deployment (`us-west-2`, account `710058944513`):**
  - Published and readback-verified `wp021/533fc13e3550574ef7349e38d91c72547327e9c250fa9e15ae5ee177fc49fefc.zip`
    (`3,510,688` bytes, S3 `VersionId: RaqHhd4BVJLZ0FlJ1jfcyZiSm9N18CMA`) in `cdk-hnb659fds-assets-710058944513-us-west-2`.
  - Executed API change set `fb44dda2-c249-43a1-9936-961d02852627` on `shelfstate-v4-dev-library-api` (template SHA-256
    `085ef9a9bce803944954406359d349fd0b91749da7088441a3acbe7ab65cf42b`, `UPDATE_COMPLETE`, `37` events) using targeted
    temporary West policy `v25` (`5,038` bytes, no blanket `NotAction` KMS deny, all 15 prior routes and 3 integrations
    explicitly protected). Verified `LibraryFunction` `CodeSha256`, `12` invoke permissions, five new Bookshelf routes
    (`cm7l9ln`, `jtiweuk`, `zthut48`, `3h7oiyr`, `ploxrk6`), and live `"isDefault"` `DeleteItem` grant; retired and
    deleted `v25` back to steady `West v14`.
  - Executed Edge change set `991db086-761d-49bd-b13a-b8fa9b7fd647` on `shelfstate-v4-dev-edge-delivery` (template
    SHA-256 `1612240233ad133822435638379f81c8d992d054cb763ab23bca6268ebd0692c`, `UPDATE_COMPLETE`, `5` events) under
    steady `West v14` + `WestEdge v15`. Verified CloudFront `E12TCUGJF32BOD` `Deployed` with only `/api/v1/bookshelves`
    and `/api/v1/bookshelves/*` added. Confirmed steady authority (`West v14`, `WestEdge v15`, `East v6`, `westVersions`
    `["v11","v12","v13","v14"]`, both `CDKToolkit` caller windows `CLOSED`).
- **Live Verification & Cleanup (`https://dev.shelfstate.codecorax.com`):**
  - Passed `23/23` observations across two isolated synthetic owners: unauthenticated `401`, pre-init `409`/`404`,
    Origin & CSRF `403` on all three mutations, CRUD/rename/idempotency/Unicode-case conflict/default-protection/paging
    & cross-owner cursor/resource isolation, real-DynamoDB concurrent case-collision race (`1` winner `201`, `1` loser
    `409 BOOKSHELF_NAME_CONFLICT`), and `0`/`1`/`96`/`97`-Book structural delete/reassign boundaries (`1`-Book live
    `"isDefault"` `DeleteItem` proof, `96`-Book atomic 99-item `TransactWriteItems` in `689 ms`, `97`-Book `409
    STRUCTURAL_OPERATION_UNAVAILABLE` with zero partial writes verified by strong readback).
  - `/aws/lambda/shelfstate-v4-dev-library-api` recorded `0` WARN/ERROR log streams. Conditional exact-key cleanup
    deleted `213` synthetic rows (`209` library, `2` session-auth, `2` identity-account), and strongly consistent
    readbacks verified `0` remaining rows across all three tables. No new recurring AWS cost was introduced.

## WP-020 Book update and move checkpoint

The local command for `PATCH /api/v1/books/{bookId}` validates the optimistic tokens and supplied fields before storage
access. It reads the Book and destination shelf by exact key in the authenticated owner's active generation, with strong
CONTROL reads around that preparation. It preserves the Book ID and all omitted attributes, including supported legacy
page counts. A move changes the canonical `bookshelfId`. Missing, foreign, and inactive Books or destinations produce the
same `RESOURCE_NOT_FOUND` result.

`commitOrdinaryWrite` applies the generation, library revision, entity revision, and writer-fence conditions in the
Book transaction. The library revision condition protects the destination check through commit. Success advances both
revisions once and returns the committed Book result. A rejected transaction gets a scoped readback to classify the
conflict without retrying the mutation. PATCH follows the OpenAPI optimistic-precondition contract.

The owner accepted Slice 1 at `ff727bc`. All 37 selected local checks passed, including six PATCH checks. Independent
review found no blocking defects.

## WP-020 Book creation checkpoint

The local command for `POST /api/v1/books` validates and fingerprints the normalized Book and expected generation under
the authenticated principal. A matching replay or pending claim is resolved before checking current Library state. A new
create reads the destination and counts active Books under matching strong CONTROL reads. The same captured generation
and revision protect destination validity and the collection limit through commit. Missing and foreign destinations
return the same `RESOURCE_NOT_FOUND` result.

The command issues a UUID v4 and starts `entityRevision` at zero. The existing ordinary-write transaction conditionally
inserts the Book, advances `libraryRevision` once, and settles the exact claim. The receipt stores the Book ID, creation
timestamp, generation and committed revision. Matching retries reconstruct the original result from that receipt and
normalized input, even after a later edit. The receipt contains no Book content. Definite transaction rejections can
settle a failed receipt. Unconfirmed outcomes use the existing strong readback and pending-claim behavior.

The owner accepted Slice 2 at `0310419`. All 64 selected local domain, persistence, idempotency, package-boundary and
OpenAPI checks passed, including ten Book creation checks. Independent review found no blocking defects.

## WP-020 Book deletion checkpoint

The local command for `DELETE /api/v1/books/{bookId}` validates the Book ID and both optimistic preconditions before
storage access. It reads the Book by exact key in the authenticated owner's active generation between strong CONTROL
reads. Absent, foreign, inactive and already-deleted Books receive the same `RESOURCE_NOT_FOUND` result.

The ordinary-write transaction conditionally removes the Book and advances the library revision once. The transaction
checks the active generation, observed library revision, Book entity revision and writer-fence availability. A
rejected transaction leaves state unchanged and uses scoped readback to classify contention. Success is ready for
the bodyless HTTP 204 contract. DELETE uses the generation and entity revision query preconditions.

The owner accepted Slice 3 at `caf5080`. All 41 selected local persistence, domain, OpenAPI and package-boundary
checks passed, including five Book deletion checks. Independent review found no blocking defects.

## WP-020 Library HTTP integration checkpoint

The owner accepted the local implementation at `4b97e1106b3e7c88ced93deffcab5fd8c2ff0edd`.

The dedicated Library API Lambda implements Library initialization and paged reads, along with Book list, item read,
create, update/move and delete. It reuses the WP-012 opaque session check and grants a server principal from the same
active, version-matched session that passed CSRF validation. Mutations require the exact application Origin. Book
creation revalidates authorization before replay. A matching pending claim returns `409 LIBRARY_BUSY` with
`Retry-After: 1`. The OpenAPI contract instructs clients to retry with the same key and semantic inputs.

The development `wp020-library` synthesis phase preserves the existing Auth, Cognito, table, WAF and static origin
resources. It adds a version-pinned Library Lambda, log group, role, permissions boundary, cursor secret, one API
integration, seven exact routes and their invoke permissions. The edge adds three uncached Library path behaviors.
The Library role reads only the required session and account families and uses its own Library access policy. The
WP-014 policy remains unattached. Runtime Library writes cover initialization, Book mutations and idempotency, with
transaction-only CONTROL updates and deletes. Standalone writer-fence changes and generation activation remain outside
this runtime's scope. Item-family and per-owner enforcement use the repository's server-derived keys.

The retained Secrets Manager secret stores the shared cursor key. The environment contains its ARN. The runtime reads
`AWSCURRENT` once per initialized execution environment with its pinned Secrets Manager client. The same key supports
cursor continuation across instances. [Secrets Manager GetSecretValue](https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_GetSecretValue.html)

All 179 selected HTTP, persistence, auth, contract, packaging and infrastructure checks passed. Independent review
found no blocking defects. The null event-body handling and stronger assembly guard were verified with 11 targeted
checks and credential-free CDK synthesis.

Before separately authorized deployment, package the Library Lambda with
`node v4/scripts/package-library-lambda.mjs <new-output.zip>`, publish and verify its content-addressed S3 version,
and bind that version and the deployed Auth asset. Review the API and edge change sets and exact execution authority,
including secret creation and the dedicated runtime boundary. Effective runtime IAM and cold-start key retrieval
still require development verification. One bounded development exercise can cover the mandatory direct API and
DynamoDB checks, including representative request and capacity observations and exact-key fixture cleanup.

## WP-020 deployment authority checkpoint

The existing exact-stack UPDATE helper accepts the deployed west Library API and edge stack ARNs for WP-020. The
request constructor checks the recorded WP-012 template baseline and the reviewed WP-020 template. The API request
binds the verified Library ZIP and its S3 version. The final inline template digest names the change set. The established
west CDKToolkit OPEN/CLOSE procedure still owns the caller's inline policy. The east caller remains CLOSED.

West v14 and WestEdge v15 cover the existing edge update. The API preparation candidate uses a temporary read-only
West version for the scoped validation reads if preflight finds those reads missing. Restore v14 before the edge
window. A separate API execution candidate covers the exact named additions and pre-ID creation and rollback in the
existing development API. Verify all existing route and integration IDs against the protected list before using that
candidate. Its rollback permission excludes those IDs. The retained secret has no deletion or value-read grant.
WestEdge v15 and East v6 retain their existing defaults. The Library application's permissions stay in its own role.
[CloudFormation validation](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/validate-stack-deployments.html)

The temporary API execution candidate also permits configuration updates and their rollback on the exact development
Auth and Health Lambdas. WestEdge v15 supplies Lambda-only `iam:PassRole` for their existing runtime roles. The temporary
policy keeps every other action on those roles denied. This authority checkpoint preserves the accepted API and edge
change sets. Keep the API execution bound to the accepted change-set ARN and compare both functions' roles, log groups,
code digests, and unrelated configuration before and after execution. For Library artifact version
`W1JlZKX2t0KykSgPqpUxloN59zIF2nS4`, the canonical temporary API execution policy SHA-256 is
`a5245082a14cc17bf0a62a310564e8b5f99d1630b03a9f3ad668fd1a5a70ffbc`.

Five authority checks and two selected WP-012 regressions passed. The retained ZIP and reviewed templates passed
offline request construction and the west Toolkit policy-only OPEN/CLOSE projection. Independent review found no
blocking repository defects. Preflight must still verify effective permissions and exact current resource identities.
Artifact publication, up to four Toolkit-only preparation transitions, and two unexecuted application change sets
require explicit authority. API and edge execution and live Library runtime IAM and cursor-key verification remain
separate decisions.

## WP-020 deployment and live verification checkpoint

Two earlier API deployment attempts rolled back cleanly to `UPDATE_ROLLBACK_COMPLETE` because the initial temporary
West execution policy (`v20`, SHA-256 `a5245082...`) used a blanket `NotAction` deny that blocked AWS-managed KMS
operations required during CloudFormation creation (`kms:GenerateDataKey` on `alias/aws/secretsmanager` in Attempt 1,
and `kms:Decrypt` on `alias/aws/s3` for the staging ZIP in Attempt 2 under `6c3ec45` / `13c77cd2...`). The authority
redesign committed at `69aeac8d26673885307f0f392f1537d26d2be038` replaced the blanket `NotAction` deny in
`wp020ApiWestPolicy("execute", ...)` with targeted `WestEdge v15` service denies (`6,068/6,144` bytes, SHA-256
`cc2910fdde8873b840204ed0898b98e24c708a775cc621b0f28aa392bc0bc7cf`), passing `152/152` authority checks, `491/491`
`infra:test` checks (Node.js 24.13.0 / npm 11.6.2), and independent review. The unused Attempt 2 retained secret
(`shelfstate-v4-dev-library-cursor-X95Zj8`) was force-deleted (`--force-delete-without-recovery`) and verified
`ResourceNotFoundException` before Attempt 3.

On 2026-12-22, Attempt 3 executed API change set `01debb64-9313-479a-8ce4-3dd99649591e` on
`shelfstate-v4-dev-library-api` (template SHA-256 `922982087c920815e8408969ec38ea3e6c7c3cbe8254b43e1629480b902457be`,
Library ZIP SHA-256 `e736d6d434146555320188c8a663a8a61fab2b0705337059bff2b5d84f80bab2`, S3 version
`W1JlZKX2t0KykSgPqpUxloN59zIF2nS4`) using temporary West `v22` (`cc2910fd...`). The stack reached `UPDATE_COMPLETE`,
creating all 20 planned additions: `LibraryFunction` (`shelfstate-v4-dev-library-api`, `Active`/`Successful`,
`ReservedConcurrentExecutions: 2`), `LibraryRuntimeRole` with `ShelfStateV4DevLibraryBoundary`, retained
`LibraryCursorSecret` (`arn:aws:secretsmanager:us-west-2:710058944513:secret:shelfstate-v4-dev-library-cursor-uJxBN0`,
`AWSCURRENT`, default AWS-managed encryption), `LibraryLogGroup` (`/aws/lambda/shelfstate-v4-dev-library-api`, 7-day
retention, `WARN` log level), `LibraryIntegration` (`eez1aj1`), seven Library routes (`vb371xm`, `1ofubcs`, `n7k8gkc`,
`un0mclg`, `8gn8csh`, `sqqv4zq`, `3wqqw9b`), and seven invoke permissions. Existing `shelfstate-v4-dev-auth` and
`shelfstate-v4-dev-health` functions, eight routes, two integrations (`ilww7o2`, `1v366jh`), and `$default` stage were
verified unchanged. Direct API smoke passed, `v22` was retired, and steady `West v14` was restored.

On 2026-12-22, retained edge change set `4f2d8825-789f-4033-9926-11aef0318422` (template SHA-256
`51fd57420dd13a1f1e665863824fe835b7d367139cf87400126fc6cfb2afd7ef`) was validated and executed on
`shelfstate-v4-dev-edge-delivery` using steady `West v14` + `WestEdge v15` and bounded west `CDKToolkit` OPEN
(`3a5c6275-9278-433b-ab2f-ee0ddfb94291`) and CLOSE (`144a77d6-c343-4d7d-a380-31f1ca847f77`) transitions. The stack
reached `UPDATE_COMPLETE`, CloudFront `E12TCUGJF32BOD` reached `Deployed` with only the three approved uncached
`CacheBehaviors` (`/api/v1/library`, `/api/v1/books`, `/api/v1/books/*`) added and unrelated configuration preserved,
and edge smoke on `https://dev.shelfstate.codecorax.com` passed (`/api/v1/health` `200`, `/api/v1/auth/session` `401`,
`/api/v1/library` `401`, `/api/v1/books` `401`, all `Cache-Control: no-store` with CloudFront `Via`).

The consolidated live WP-020 integration exercise ran against `https://dev.shelfstate.codecorax.com` and the direct API
using isolated synthetic owners (`USER#` fixtures seeded in `identity-account` and `session-auth`, plus one synthetic
non-default shelf for the move check). The initial run (`wp020-live-run2`) verified unauthenticated `401`, pre-init
`409 LIBRARY_NOT_INITIALIZED`, Origin/CSRF `403`, and idempotent `PUT /api/v1/library` `204` before stopping on a
driver response-shape assertion (`{ kind, resource }` wrapper on `GET /api/v1/library`); all 10 synthetic rows were
cleaned up and verified absent. The targeted follow-up (`wp020-live-run3`) **PASSED** all 30 checks:

- **Effective `LibraryRuntimeRole` DynamoDB access:** Confirmed authenticated reads/writes across
  `shelfstate-v4-dev-session-auth`, `shelfstate-v4-dev-identity-account`, and `shelfstate-v4-dev-library` (pre-init
  `409`, atomic `PUT /api/v1/library` `204` + idempotent repeat `204`, `GET /api/v1/library` `200` at revision `0`).
- **Book CRUD, move, idempotency, conflicts, and isolation:** Confirmed `POST /api/v1/books` (`201`, server UUID,
  `Location`, `libraryRevision` `0 -> 1`), matching `Idempotency-Key` replay (`201`, identical ID, no revision
  advance), mismatched-payload replay (`409 IDEMPOTENCY_CONFLICT`), second Book creation (`libraryRevision: 2`),
  `GET /api/v1/books/{bookId}` (`200` owner / `404 RESOURCE_NOT_FOUND` cross-owner), `PATCH /api/v1/books/{bookId}`
  update + canonical `bookshelfId` move (`200`, `entityRevision 0 -> 1`, `libraryRevision 2 -> 3`, no `bookIds`),
  foreign-shelf move rejection (`404`), stale `entityRevision` (`409 STALE_ENTITY_REVISION`), stale `generationId`
  (`409 STALE_GENERATION`), and `DELETE /api/v1/books/{bookId}` (stale revision `409`, valid `204` advancing
  `libraryRevision -> 4`, repeat/subsequent `GET` `404`).
- **`LibraryCursorSecret` retrieval and cross-instance cursor-key continuity:** `GET /api/v1/books?limit=1` (`200`,
  request `e639b348-de81-4caf-823f-fd0c538f45a1`) minted an encrypted `v1.` `nextCursor`. Concurrent `limit=1`
  continuation pairs (`510f53bf-...` at `1076 ms` cold start and `5621402e-...` at `307 ms` warm) both returned `200`
  with page 2. CloudTrail recorded two distinct `GetSecretValue` (`AWSCURRENT`) calls on `...-uJxBN0` from separate
  `shelfstate-v4-dev-library-api` execution instances (`ae927904-dbc6-4756-986f-a36bbd7da000` at `21:18:49Z` and
  `768a7f6b-8443-4eb9-be17-401ec08df38f` at `21:22:21Z`), and CloudWatch `AWS/Lambda` `ConcurrentExecutions` peaked at
  `2.0` during `21:22Z`. Cross-owner cursor reuse returned `400 INVALID_CURSOR`, post-mutation cursor reuse returned
  `409 STALE_LIBRARY_REVISION`, and `/aws/lambda/shelfstate-v4-dev-library-api` (`WARN` level) recorded `0` warning or
  error log streams.
- **Exact-key cleanup & authority closeout:** Exact-key conditional cleanup deleted all 14 synthetic rows (`10` Library,
  `2` Session, `2` Account), and strongly consistent readbacks verified `0` remaining synthetic items across all three
  tables. Both west and east caller windows are verified `CLOSED`; steady defaults remain `West v14` (`dfb03947...`),
  `WestEdge v15` (`04047f69...`), and `East v6` (`58ecb589...`). No CMK or speculative infrastructure was introduced
  (`LibraryCursorSecret` uses default AWS-managed encryption, ~`$0.40/month` secret storage plus usage-driven
  API/Lambda/DynamoDB within the approved Personal model).

## WP-019 atomic library initialization checkpoint

`initializeLibrary` starts with a strong read of the authenticated owner's CONTROL row and returns an existing library
directly. First initialization uses three conditional puts in one transaction to create CONTROL at library revision zero,
the first generation's metadata, and the server-created default bookshelf. The acknowledged transaction or a valid
strong readback confirms success for the bodyless PUT contract, which returns HTTP 204 when the handler is integrated.

A cancellation solely on CONTROL can converge on the persisted winner. An uncertain write response requires confirmation
of the generation issued by that attempt. A missing row after an in-flight conflict or uncertain response gets one further
strong read after 50 ms. Unconfirmed outcomes and unrelated persistence errors propagate to the caller.

The owner accepted Slice 1 at `d4d92a3`. All 68 focused local checks passed, including nine initializer checks and
three OpenAPI regressions. Independent review found no blocking defects.

## WP-019 coherent library reads checkpoint

Library, Book, and Bookshelf pages use strong queries scoped to the authenticated owner and captured active generation.
The repository compares strong CONTROL reads around each page and around the complete buffered snapshot used for whole
reads. A fresh read can discard its first attempt and restart once. A continuation stays bound to its original snapshot
and rejects generation or revision drift before returning data. Whole reads publish the buffered items only after the
final check. The repository omits generation metadata from the resource payload and returns the captured generation and
library revision with each result.

The cursor uses authenticated encryption and binds the owner, table, collection endpoint, effective page size, generation,
revision, and continuation position. Invalid and out-of-scope cursors produce the same `INVALID_CURSOR` error before a
CONTROL read. The verified cursor can then surface the approved stale-generation or stale-revision conflict. Missing
libraries and unsupported CONTROL contract versions return the corresponding initialization or update-required conflict.
Reads use only `GetItem` and `Query`.

The owner accepted Slice 2 at `4873485`. All 57 focused persistence, domain, package-boundary, and OpenAPI checks passed.
Independent review found no blocking defects.

## WP-019 final human acceptance

The owner accepted WP-019 at `4873485` after all 12 verification requirements passed against the development Library
table. The initializer requests had distinct DynamoDB request IDs and overlapped for 69.30 ms. One committed CONTROL,
the initial generation metadata, and one default shelf. DynamoDB canceled the other with
`[TransactionConflict, None, None]`. Both callers returned the same persisted library after the driver suppressed the
acknowledged winner's response. Both losing candidate keys were absent, and repeat initialization issued no write.

Two ordinary writes invalidated both permitted fresh-read attempts. The reader rejected the read after one restart.
During the whole-snapshot check, activation committed after the second source Query page. The reader discarded the
source pages and recovered the target snapshot at revision 3. Its result matched the two assembled target
pages. Stale revision and generation cursors were rejected before Query. The uninitialized and unsupported CONTROL
cases returned their expected errors, and cross-owner cursor rejection issued no database request.

One conditional cleanup transaction deleted seven synthetic rows. A strongly consistent transactional read verified all
ten journaled keys absent. The winning initialization consumed six write capacity units. Each of the five Queries in
the interleaved whole-snapshot read consumed one capacity unit on the synthetic fixture.

Private evidence is in `wp019-real-dynamodb-20261218185214685.operation.ndjson` under the task's local evidence
directory. SHA-256 `ae940f7fad0ad1c57f99076ed1872ed61eb005be5564e46ea842a0b80e0f0f4c`.

The exercise used the approved maintenance identity. Application integration still requires effective Library runtime
IAM verification and stable 32-byte cursor-key provisioning shared across runtime instances.

## WP-018 writer-fence lifecycle checkpoint

Slice 1 uses conditional `UpdateItem` on the authenticated owner's CONTROL row. Acquisition checks the strongly observed
generation and library revision and requires an absent or expired fence. Each acquisition issues a fresh server-generated
attempt ID and a 60-second lease. Renewal requires the matching source, operation, attempt and observed live expiry. It
sets a deadline 60 seconds from the sampled time and rejects changes that would shorten the lease. Release requires the
current attempt and can clear its own expired fence before takeover. All three transitions write only `activeOperation`.
The existing staging transaction checks the same source, operation and live attempt before creating metadata.

Expiry comparisons use server UTC sampled before request dispatch. A renewal or staging request dispatched before expiry
can commit after the wall-clock deadline if takeover has yet to commit. Once a successor acquires the fence, the attempt
condition rejects subsequent writes by the superseded holder. TTL does not participate in these decisions.

The owner accepted Slice 1 at `e86efd6`. All 31 local Library persistence, persistence-contract and package-boundary
checks passed. Independent review found no blocking defects.

## WP-018 ordinary-write fencing checkpoint

Slice 2 adds a persistence primitive for a single validated Book or Bookshelf put. One transaction requires the
authenticated owner's expected active generation and library revision and an absent or expired writer fence. The
conditional CONTROL update advances `libraryRevision` once and removes any expired fence. The entity put requires
an absent row for creation or the expected entity revision for replacement. Expiry uses server UTC sampled before
dispatch, with equality treated as expired.

Creation requires a WP-017 claim. When the command uses a claim, the same transaction settles it with the entity put
and CONTROL update. A matching replay or recovery after a lost response returns the stored receipt. The trusted command
caller supplies both the row and the request identity from the same validated command.

The owner accepted Slice 2 at `15b2a60`. All 56 local persistence, idempotency and package-boundary checks passed,
plus the focused staging-policy regression. Independent review found no blocking defects.

## WP-018 generation activation checkpoint

The staging workflow records readiness after it has written and validated the full generation. The repository records
readiness on the owner's generation metadata only under the matching live CONTROL fence. Activation then checks that
same ready generation, operation and attempt and the expected active generation and library revision. One transaction
switches `activeGeneration`, increments `libraryRevision`, releases the fence and records an activation receipt on the
target generation. Prior-generation data stays in place for rollback and later retention handling.

A strongly consistent read can recover the receipt after a duplicate delivery or lost response. Recovery matches the
owner, target generation, operation, attempt and source expectations and performs no further transition. Command
initiation retains the WP-017 idempotency contract. Expiry uses server UTC sampled before dispatch. A request dispatched
while the fence is live can commit after the wall-clock deadline if a takeover or other conflicting write has yet to commit.

The owner accepted Slice 3 at `9f7809d`. All 62 local Library persistence, idempotency, persistence-contract and
package-boundary checks passed. Independent review found no blocking defects. The workflow remains responsible for
validating and finishing staging before recording readiness.

## WP-018 final human acceptance

The owner accepted WP-018 at `9f7809d` based on the combined direct repository exercises against the development Library
table. All three competing pairs had distinct DynamoDB request IDs and exactly one service-level winner. Client request
intervals overlapped by 69.14 ms for an ordinary write versus fence acquisition, 56.16 ms for two fence acquisitions,
and 72.43 ms for two activation deliveries. DynamoDB conditionally rejected each loser. Neither exercise returned a
`TransactionConflict`.

The original run remains **PARTIAL**. It verified both ordinary-write gate orderings, renewal and exact-boundary
takeover with a fresh attempt, incomplete and interrupted staging, stale-attempt rejection, and owner isolation at the
DynamoDB boundary. After the expected cross-owner activation cancellation, the driver's write-success assertion
incorrectly rejected the successful recovery `GetItem`. The driver stopped before successful activation and replay.
Conditional cleanup deleted nine synthetic rows and strong reads verified all 13 planned keys absent.

The driver correction passed six focused local checks. The targeted follow-up **PASSED**. One activation transaction
switched the active generation, advanced `libraryRevision` once, released the fence, and stored the receipt. Both
deliveries recovered the same receipt after the driver suppressed the acknowledged winner's response. Stale-generation
and stale-entity-revision writes failed their respective conditions and rolled back. A subsequent transaction committed
the entity update, revision advance and idempotency settlement together. A matching replay returned the receipt through
a strong read and issued no second write. Conditional cleanup deleted eight rows and verified all eight keys absent.
The successful ordinary-write and activation transactions consumed four write capacity units each. The transaction with
idempotency settlement consumed six. These are observations from the synthetic exercise.

Both private journals are preserved under the task's local evidence directory.

- `wp018-real-dynamodb-20261216224828989.operation.ndjson`, SHA-256
  `b0663697f44aca4b3721076c03ae55b9a26f146723435ab504add87d2870b75d`.
- `wp018-targeted-followup-20261216225322074.operation.ndjson`, SHA-256
  `f0da166c6be446369f5c3cf795c2a247fa1062d32e26e46e430052b59259f88a`.

The exercises used the approved maintenance identity. Application integration still requires effective permissions under
the deployed Library runtime role, including scoped `UpdateItem` for CONTROL and generation metadata and the applicable
transactional actions. The current Library runtime policy remains unattached.

## WP-017 request identity checkpoint

The protocol validates the WP-016 idempotency key alphabet and its 1–128 character bound. It scopes the hashed key
by server-authenticated owner and operation type. Fingerprint version 1 uses SHA-256 over canonical semantic JSON.
It includes the operation, exact target ID, normalized content and optimistic preconditions. Object keys are sorted,
array order is retained, and the input is bounded to 32 KiB, eight levels of nesting and 1,024 values. Command
validation and authorization run before request identification. Each replay uses the current authenticated principal.

| Observed record | Protocol decision |
|---|---|
| Absent | A new conditional claim may begin. |
| Live, different fingerprint | `IDEMPOTENCY_CONFLICT`, regardless of progress. |
| Live, matching claim in progress | In progress with one-second retry guidance. |
| Live, matching terminal record | Return the original safe result metadata or bounded terminal error code. |
| Expired | Return the expired claim reference for conditional replacement. Replay protection ends at the server deadline, independent of cleanup. |

Version 1 records carry a server claim ID, creation and expiry times, fingerprint version and digest, state,
and a terminal timestamp and result when settled. The working replay window is 24 hours from the claim.
Clients should retry only within that window. A late retry can be treated as new work even when cleanup already
removed the expired row. The derived cleanup timestamp does not authorize replay or execution. Result metadata contains resource or operation
references, a no-content marker, or a predefined error code. A resource reference must reproduce the committed result
through a stable receipt or reconstruction from the matching validated input and committed metadata. Use a terminal
error only when the failure is definitive. Superseded claims cannot settle.

The owner accepted this slice at `f8429fe`. All 30 focused protocol and Library regression checks passed.
Independent review found no blocking defects and clarified the guarantee for retries after expiry.

## WP-017 conditional settlement checkpoint

The [Library repository](../v4/backend/persistence/library-repository.mjs) strongly reads the exact idempotency item
for a live authenticated request. `PutItem` claims an absent row or conditionally replaces the observed expired claim.
Successful settlement uses one `TransactWriteItems` request to conditionally settle the live claim and insert one
owner-scoped synthetic proof row. The proof row has a server-generated ID and carries no request content. A definitive
failure can conditionally settle to an approved error code. The settlement condition compares the claim identity,
fingerprint, version, pending state and deadline. The application samples UTC before submitting a write. The conditional
claim comparison protects against an intervening replacement, and TTL remains cleanup metadata.

An uncertain write gets one exact-key strong read to recover a proven claim or terminal result. A later same-key retry
can recover the original result if the first read back was unavailable. Failed transaction conditions leave both writes
unapplied. In-memory checks cover first and replacement claim races, lost responses, rollback and owner isolation.
All 36 focused and persistence checks and 49 OAuth regression checks passed. Independent review found no blocking
defects. These tests exercise the application and the in-memory port.

## WP-017 final human acceptance

The owner accepted `0ed3e83` after the bounded real-DynamoDB exercise against the development Library table.
Two conditional `PutItem` requests had distinct DynamoDB request IDs and were both outstanding for 50.2 ms.
One acquired the claim and the other returned `ConditionalCheckFailedException`. This establishes a single winner
under overlapping requests. DynamoDB reported no `TransactionConflict`.

One transaction committed the synthetic proof row and completed claim together. After a simulated lost response,
a strongly consistent read recovered the original result. A matching replay issued no mutation, and different input
returned `IDEMPOTENCY_CONFLICT`. The superseded claim's settlement returned cancellation reasons
`[ConditionalCheckFailed, None]`. Its proof row stayed absent and the replacement claim stayed pending.
The second synthetic owner could neither replay nor settle the first owner's claim. Conditional cleanup deleted
three synthetic rows, and strongly consistent reads verified all four journaled keys absent.

Private evidence is in
`%LOCALAPPDATA%\ShelfState\wp017\idempotency-5d3a7c12-8bef-419b-94cc-b2390bec9d92\operation.ndjson`,
SHA-256 `02b5d2d308a41b7fc6edebf6cf24901f46871025e76c304c2a2d477cecb18866`.

The exercise used the approved maintenance identity. Application integration still needs to verify effective
permissions under the deployed Library runtime role when its policy is attached. It also needs to define and
verify the HTTP in-progress response and retry guidance when handlers adopt the protocol.

## WP-016 core Library contract checkpoint

The [OpenAPI 3.1 entry point](../v4/contracts/api.openapi.json) documents public health and reuses the unchanged
[deployed authentication fragment](../v4/contracts/oauth.openapi.json). The core Library route contracts are
locally verified. Their handlers belong to later work packages.

| Surface | Contract |
|---|---|
| Current library | `GET /api/v1/library` returns bounded pages from one coherent generation and library revision. Clients buffer pages until the terminal page. `PUT /api/v1/library` is the explicit, CSRF-protected, idempotent empty-library initializer for WP-019. |
| Book and Bookshelf resources | Collections support `GET` and `POST`. Items support `GET` and `PATCH`. Book movement updates canonical `bookshelfId` by `PATCH`. Book deletion uses `DELETE` with generation and revision query preconditions. |
| Structural delete | `POST /api/v1/bookshelves/{bookshelfId}/delete` requires idempotency and both optimistic preconditions. The server reassigns all affected Books to the explicit default. An in-place operation is atomic. Oversized work returns `409 STRUCTURAL_OPERATION_UNAVAILABLE` until WP-031 can return `202` for an owned operation. |
| Request boundary | Library ownership comes from the active session. Unsafe requests require the session-bound CSRF header and exact Origin. Creates and structural delete require an `Idempotency-Key`. Foreign and absent resources share one `404`. Error bodies contain stable codes and safe messages, with an optional request correlation ID and bounded field issues. |

The library response page size defaults to 25 and is capped at 50. Cursors bind to owner, active generation,
library revision and query. A continuation conflict requires discarding the partial snapshot and starting again.
The [WP-015 working limits](#wp-015-library-domain-checkpoint) still govern fields and command size.

The owner accepted this slice at `ae807dc`. The v1.0.0 OpenAPI entry point at that commit has SHA-256
`27291be3c24db5c9b172c137340791fb82a679ef7cc5c2c75a19a2f39d91fc27`.
Eight local contract checks and the deployed-auth OpenAPI regression passed. OpenAPI 3.1 validation passed on
both documents. Draft 2020-12 validation accepted 23 examples and rejected 12 invalid payloads. Independent
review findings were corrected by binding idempotency replay to all semantic inputs and capping the
synchronous delete response at 96 reassignments. Matching authorized replays return the original result
even after the target has been deleted.

## WP-016 transfer and operation contract checkpoint

| Surface | Contract |
|---|---|
| Import upload authorization | `POST /api/v1/imports/uploads` returns a staged upload ID and a create-only PUT grant for the exact JSON length and SHA-256. Grant retries retain the original deadline. The staged object stays in place until outstanding PUT grants expire. |
| Import and export initiation | `POST /api/v1/imports` binds an owned upload and the expected Library generation and revision to a confirmed replace or an explicit merge strategy. The backend validates before staging. `POST /api/v1/exports` schedules a complete logical export and checks snapshot coherence before publishing. Both return the owned `202` operation receipt and require idempotency. |
| Export download authorization | `POST /api/v1/exports/{operationId}/download` issues a short-lived GET grant only for an available, successful owned export. Grant and direct download responses use `no-store`. The status resource carries only the same-origin authorization route. |
| Operation status | `GET /api/v1/operations/{operationId}` reports `QUEUED`, `RUNNING`, `SUCCEEDED`, or `FAILED` with a bounded result or sanitized failure where applicable. Pollers back off while pending. Expired, absent, and foreign resources share one `404`. No operation list is needed for this flow. |

Transfer grants last at most five minutes and use a working file ceiling of 128 MiB. The short grant deadline
and roughly 24-hour artifact retention are separate. WP-028 verifies the actual transfer controls, and WP-040
calibrates the working bounds against the largest supported Library.

The owner accepted this slice at `2088bec`. The v1.1.0 OpenAPI entry point at that commit has SHA-256
`eb3c134809ce568ba1d8d861a7684fe637134c0daa030483e878c1152660e405`.
All five focused checks passed. OpenAPI 3.1 validation passed, and Draft 2020-12 validation accepted 14 new
examples and rejected 22 invalid payloads. All 14 accepted path items and 60 accepted components match
`ae807dc`. The independent review resolved the outstanding-grant cleanup guard, direct download caching,
validation before import staging, and the final export snapshot check.

## WP-016 account and administration contract checkpoint

| Surface | Contract |
|---|---|
| Account self-service | `GET /api/v1/account` returns the active owner's minimal metadata and account revision. Existing auth routes handle session self-service, and the owner-scoped export route handles Library portability. |
| Deletion and recovery | `POST /api/v1/account/deletion` requires explicit confirmation, the current account revision and fresh authentication. It invalidates existing sessions and returns the pending request and server deadline after entering the approximately seven-day grace period. Recovery uses the approved Cognito callback and existing cookie transport. The recovery-only session permits only the pending-request read and confirmed `POST /api/v1/account/deletion/cancel`. Cancellation checks the bound request through commit. The owner signs in again afterward. |
| Invitation and account administration | Current ADMIN may create, list and revoke verified-email invitations and read bounded account metadata. Paged reads use administrator-bound cursors. Enable and disable are conditional on the target's revision and state. Disablement revokes access immediately. Enablement restores eligibility without reviving prior sessions. |
| Registration and roles | Current ADMIN may read or conditionally change the server registration mode between `INVITE_ONLY` and `CLOSED`. The service also enforces it at first-account provisioning. ADMIN bootstrap and role changes follow the [controlled privileged procedure](V4_ARCHITECTURE.md#103-admin-authorization). Public signup remains unavailable. |

Every account and administrative mutation requires the corresponding session, exact Origin, session-bound CSRF,
fresh proof within five minutes, and an idempotency key. The replay path checks current authorization before
returning a result. Deletion replays preserve newer session cookies. Cognito tokens stay server-side, and the
recovery session identifier uses the existing HttpOnly cookie. Administrative metadata excludes login attributes,
session state and Library content. The working invitation lifetime is one minute to seven days.

The owner accepted this slice at `70e6073`. The v1.2.0 OpenAPI entry point at that commit has SHA-256
`b32f6d9f461d1de5121456289c5f88c0bc58b1a00b53bc01211a03f539b6d135`.
All six focused checks passed. OpenAPI 3.1 validation passed, and Draft 2020-12 validation accepted 20 new
examples and rejected 30 invalid payloads. All 19 accepted path items and 77 accepted components match
`2088bec`. Independent review tightened transaction-bound recovery freshness, authorization before replay,
cookie preservation on replay, and registration enforcement at the provisioning commit.

## WP-016 migration and consolidated contract checkpoint

The owner gave final human acceptance to `001190c` on 2026-12-15, including the
[authoritative OpenAPI contract](../v4/contracts/api.openapi.json), the 21 consolidated checks, the
deployed-authentication regression, and the completed independent review corrections recorded below.

`GET /api/v1/library/compatibility` reports the active owner's generation, revision and schema version. The
compatibility decision distinguishes a usable Library, an approved transition that is required, and update-required
conflicts for unsupported clients or schemas. `POST /api/v1/migrations` requires the active owner session, exact
Origin, session-bound CSRF, an idempotency key, and matching source schema, generation and revision expectations.
The server registry supplies the approved transition. The command returns the existing owned `202` operation
receipt. `GET /api/v1/operations/{operationId}` adds a `MIGRATION` result with source and target versions and
the Library metadata at activation. Operation expiry and owner lookup retain the same non-disclosing `404`.

Until activation, reads use the currently active generation. The operation validates the complete replacement
and checks source and writer-fence authority before atomically switching the schema and generation, advancing
the revision and releasing the fence. Conflicts at acceptance create no operation. A conflict or failure after
acceptance reports a sanitized terminal status and publishes no staged data. WP-032 owns the version registry,
approved transitions and migration implementation.

The v1.3.0 OpenAPI entry point has SHA-256 `17065d2bb4fb806696026f8c6b8f96251f248674bf99b938f6b0d90efe371d98`.
OpenAPI 3.1 validation passed. Draft 2020-12 validated six new contract examples and five synthetic readiness and
operation payloads, and rejected 26 invalid payloads. All 21 consolidated contract checks and the deployed-auth
OpenAPI regression passed. The inventory covers 41 operations across 32 path items, including every required
family in [the implementation plan](V4_IMPLEMENTATION_PLAN.md#f1-minimum-apiv1-contract-inventory).
All 30 accepted path items and 98 components match `70e6073`. The shared operation schema adds only the
`MIGRATION` kind and lifecycle cases. Deployed authentication remains unchanged. The consolidated run also
corrected an older assertion that applied the base Library error shape to composed response schemas.

Independent review clarified migration readiness, pre-acceptance conflicts versus terminal failures, and atomic
fence release.

## WP-015 Library domain checkpoint

The owner gave final human acceptance to `2df70cf` on 2026-12-14. The owner accepted all 30 focused checks,
including the 128 seeded property cases and the independently reviewed correction to Unicode case equivalence.
The bounds below are working limits. WP-040 owns production-scale calibration, and WP-021 checks whether
each complete in-place shelf deletion fits the transaction limits.

| Rule | Repository implementation |
|---|---|
| Book fields | Nonblank title and author. Integer pages from 1 to 100,000 for new input and integer progress from 0 through pages. One of the five reading statuses. Optional ISBN and category text, plain-text notes, classification, and calendar-valid dates. Omitted optional text defaults to empty and omitted dates default to null. |
| Identity and authority | Server-generated UUID v4, timestamps, and entity revisions. Flat command allowlists exclude ownership, role, stored generation/revision, default flag, and reverse membership. Every command checks the expected active generation. Existing-entity commands also check the expected entity revision. |
| Shelf names and default | Trim display names. Compare NFC-normalized names using locale-independent lowercase and Unicode simple case equivalence. Require exactly one explicit default. Ordinary commands cannot rename or delete it. A historical display name can be preserved. |
| Relationships | A Book has one `bookshelfId` that resolves within the authoritative owner snapshot. Moving a Book preserves its identifier. A pure shelf-deletion plan accounts for all affected Books and directs them to the default shelf. |
| Compatibility | The separate legacy Book normalizer preserves valid IDs and bounded fractional page counts, converts valid instants to UTC, and applies the documented legacy date and schema-1 classification rules. Existing fractional values survive edits to other fields. Version-specific shelf and membership conversion belongs to import. |
| Working limits | 16 KiB per command, 512 bytes each for title and author, 8 KiB for notes, 64 bytes for ISBN, and 128 bytes each for category and shelf name. A snapshot allows 2,000 Books and 200 Bookshelves. A delete affecting over 96 Books produces a generation-fallback plan. Production bounds and storage-fit checks remain in their planned work packages. |

The default shelf checks follow frozen V3.9 `src/app/script.js` (`renameBookshelf` and `animateBookshelfDelete`). The compatibility tests use the [V3 export field matrix](V3_EXPORT_COMPATIBILITY.md).

All 30 focused checks passed with `node --test v4/checks/library-domain.case.mjs v4/checks/library-persistence.case.mjs v4/checks/package-boundary.case.mjs`.
The domain suite includes 128 reproducible generated cases using seed `0x015cafe`. Independent review found a Unicode case collision gap covered by the corrected name key and a focused regression test.

## WP-014 final human acceptance

The owner gave final acceptance on 2026-12-14. The development stack reached `CREATE_COMPLETE`
with termination protection enabled. The deployed `shelfstate-v4-dev-library` table uses string
`pk` and `sk`, Standard On-Demand capacity, 35-day PITR, AWS-owned encryption, deletion protection,
and retention on deletion or replacement. Indexes and Streams are absent. Six existing development
stacks were unchanged and both caller windows were verified closed.

The live repository exercise passed strong reads, CONTROL retrieval and fencing, conditional
staging, real cursor pagination, and owner isolation. DynamoDB rejected duplicate, stale-revision,
and other-owner staging. The cleanup harness initially stopped before deletion because its
comparison depended on attribute order. This was a nonblocking tooling issue. Cleanup-only
recovery conditionally deleted six rows and strongly verified all eight planned keys absent.

Representative fixture sizes were 191–461 bytes as UTF-8 JSON. DynamoDB reported one capacity
unit per sampled strong point read or query page, four units for successful staging, ten for
the seed transaction, and twelve for cleanup. The exercise used the approved maintenance role.
The Library policy has zero attachments. Verify its effective permissions when the application
runtime is connected.

Private evidence under `%LOCALAPPDATA%\ShelfState\wp014`

- `library-deploy-20261214T003215Z-74c9907b\closeout.private.json`, SHA-256
  `228e4aacac406e2e498c88b97dd31d6b6527b3e1b8f2b4b7976c5d791bf7f663`.
- `repository-verification-20261214T004136Z-0f222a7d\operation.ndjson`, SHA-256
  `62ada58c2df8be8435d79cf7c05281867d859658140610dff1698ec5d1a4e852`.

## WP-012 final acceptance

The owner gave final acceptance on 2026-12-12. All six capabilities passed through the development
HTTPS edge. Login returned a server-derived principal and issued a host-only Secure, HttpOnly,
SameSite=Lax opaque session cookie. Cognito credentials stayed server-side. The CSRF checks rejected
missing and invalid values and an incorrect Origin. Real Cognito refresh persisted the replacement
token while preserving both session deadlines. Managed Login provided fresh `auth_time`, and
reauthentication rotated the session and CSRF values for a five-minute freshness window. Current-session
logout left the independent session valid. Global logout invalidated both prior sessions and a subsequent
Cognito sign-in established a session on the new account version. Exact-key fixture cleanup was verified.

Private evidence under `%LOCALAPPDATA%\ShelfState\wp012`

- `execute-20261212T223715Z-5567fc41\edge-resume-closeout.private.json` records deployment, smoke checks,
  and WestEdge v15 closeout. Both caller windows are closed. AuthBoundary v4 and WestEdge v13 remain
  available for rollback.
- `live-session-20261213T005037Z-70e290e4\acceptance.private.json` records login, CSRF, and refresh PASS.
- `live-session-continuation-20261213T005704Z-cfcfe3ad\acceptance.private.json` records reauthentication,
  current-session logout, and global logout PASS.

## WP-013 final human acceptance

On 2026-12-13 the owner accepted WP-013 with two evidence exceptions and marked Milestone 2 complete.
The implemented security requirements remain in force. The real-DynamoDB provisioning proof closed
the deferred WP-011 single-winner requirement.

| Requirement | Accepted evidence |
|---|---|
| Invited sign-in and opaque sessions | Reuse WP-009 Managed Login, WP-010 bound callback, WP-011 invited provisioning and expired-invitation rejection, and WP-012 session, CSRF, token isolation, refresh, reauthentication, and logout results. |
| Callback and replay | **PASS.** The intercepted callback left the transaction PENDING. Delivery consumed it, and replay returned HTTP 400 with the USED row unchanged. |
| Direct API and account-state negatives | **PASS.** Direct authorization, CSRF and Origin denial, and disabled-account denial through both origins passed. Exact-key cleanup passed. |
| Provisioning concurrency | **PASS, accepted.** The [live DynamoDB proof](#wp-013-provisioning-concurrency-acceptance) closed the deferred WP-011 requirement. |
| Uninvited-identity rejection | **PARTIAL, accepted exception.** The live attempt returned HTTP 400 and created no session or identity mapping. CloudTrail recorded a token request. Successful token validation and execution of the missing-invitation branch were not conclusively observed. The missing-invitation branch passed local tests. |
| Development cost attribution | **PARTIAL, accepted exception.** The December 1–13 query returned no matching tagged costs and all days were provisional. Actual attributable development spend is unverified. The development WAF estimate and Personal cost model remain projections. |
| Release and audit evidence | Focused auth OpenAPI conformance and all 197 root `npm test` checks passed, including V3 publish and deployment isolation. CloudTrail corroborated synthetic Cognito user creation and deletion. The scoped CloudWatch query returned no events. |

The private WP-010 browser acceptance record is under
`%LOCALAPPDATA%\ShelfState\wp010\oauth-acceptance-20261129T155640Z-cef1b28a\wp010-live-browser-acceptance-final.private.json`
with SHA-256 `ac7460658654066df5a59e1a6d9e3a1c1c52d915b342d43dcc40044e0bc41b5b`.

The [verification procedure](V4_WP013_IDENTITY_VERIFICATION.md) records the completed exercise.
The sanitized private evidence is under
`%LOCALAPPDATA%\ShelfState\wp013\identity-verification-20261213T193539Z-1f1b68ac`
in `operation.ndjson`, `cloudtrail-2.private.json`, and `logs-and-cost.private.json`.
The operation journal has SHA-256 `f566a72b45b53328dd8775e4cbbd96d3cfa3a5727df524280e42d9d09f52c974`.

### WP-013 provisioning concurrency acceptance

The owner accepted the live run at runner revision `11c48e2`. Both requests were outstanding for
77.2 ms and DynamoDB returned distinct request IDs. One transaction succeeded and the other failed the
conditions on both IdentityMap and Invitation. A transactional snapshot found one Account, its one
mapping, one consumed invitation, and no losing account. Conditional cleanup deleted the three owned
rows, and a final transactional snapshot found all four fixture keys absent. DynamoDB returned no
`TransactionConflict` code. The evidence establishes single-winner correctness under overlapping
requests. It provides no measurement of overlapping internal DynamoDB transaction execution.

Private evidence is in
`%LOCALAPPDATA%\ShelfState\wp013\provisioning-race-20261213T011338Z-b1af5c8b.private.ndjson`
with SHA-256 `b0d0b73dfd8d26d420191eb088694612bcd3950f3553bdc3c3fb9bd2b887b732`.

### WP-011 acceptance decision

On 2026-12-11, the owner accepted WP-011 for continued development. The DynamoDB
transaction guarantees, automated concurrency tests, and successful live
provisioning support proceeding with dependent work.

- **Scenario A remains PARTIAL.** Two independently bound callbacks converged on one immutable
  account, one identity mapping, and one invitation consumption. Browser requests overlapped.
  Backend overlap and DynamoDB write contention were not demonstrated.
- **Scenario B is PASS.** The expired invitation was rejected, its state remained unchanged,
  and no account or identity mapping was created. Cleanup was verified for both scenarios.
- **The evidence deferral is closed.** The separate [WP-013 live DynamoDB proof](#wp-013-provisioning-concurrency-acceptance)
  supplies the single-winner concurrency evidence. The original browser scenario retains its historical PARTIAL result.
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
