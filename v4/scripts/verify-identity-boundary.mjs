import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { createCognitoOAuth } from "../backend/auth/cognito-oauth.mjs";
import { createAccount, createAuthTransaction, createSession, generateOpaqueIdentifier, identityMapKey,
  invitationKey, parseAccount, parseAuthTransaction, parseSession } from "../contracts/identity-session.mjs";
import { APPLICATION_ORIGIN, AUTH_BINDING_COOKIE, AUTH_TRANSACTION_SECONDS, CALLBACK_PATH, CSRF_COOKIE,
  CSRF_HEADER, CURRENT_SESSION_PATH, LOGIN_RETURN_PATHS, LOGOUT_PATH, SESSION_COOKIE } from "../contracts/oauth.mjs";
import { AUTH_ACCOUNT, AUTH_API_ID, AUTH_ENV, AUTH_IDENTITY_TABLE, AUTH_REGION, AUTH_TABLE, AUTH_TIMEOUT } from "../infrastructure/bootstrap/oauth-api-model.mjs";

const edge = APPLICATION_ORIGIN;
const direct = `https://${AUTH_API_ID}.execute-api.${AUTH_REGION}.amazonaws.com`;
const config = { userPoolId: AUTH_ENV.SHELFSTATE_COGNITO_USER_POOL_ID,
  clientId: AUTH_ENV.SHELFSTATE_COGNITO_CLIENT_ID, managedLoginPrefix: AUTH_ENV.SHELFSTATE_COGNITO_MANAGED_LOGIN_PREFIX };
const schema = "shelfstate.wp013-identity-boundary/v1";
const repo = fileURLToPath(new URL("../../", import.meta.url));
const sha256 = value => createHash("sha256").update(value).digest("hex");
const signal = abort => abort ? AbortSignal.any([abort, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000);
const absence = (row, message) => assert.equal(row, null, message);
const withoutVerifier = ({ pkceVerifier, ...value }) => value;

// Load only the previously verified launcher, AWS transport and fixture ownership routines.
async function helper(directory, file, digest, end, exports) {
  const bytes = readFileSync(join(directory, file));
  assert.equal(sha256(bytes), digest, `Unexpected existing helper bytes for ${file}.`);
  const source = bytes.toString("utf8");
  const cut = source.indexOf(end);
  assert.ok(cut > 0, "Existing helper entry point missing.");
  const module = source.slice(0, cut).replace(/from '\.\/([^']+)'/g,
    (_, name) => `from ${JSON.stringify(pathToFileURL(join(directory, name)).href)}`);
  return import(`data:text/javascript;base64,${Buffer.from(`${module}\nexport { ${exports} };`).toString("base64")}`);
}

export function planBoundaryFixture(subject, now = Date.now()) {
  const createdAt = new Date(now).toISOString();
  const account = createAccount({ userId: randomUUID(), createdAt });
  const secrets = Object.fromEntries(["state", "nonce", "browserBinding", "pkceVerifier", "sessionIdentifier", "csrfToken"]
    .map(name => [name, generateOpaqueIdentifier()]));
  const transaction = createAuthTransaction({ ...secrets, createdAt, allowedReturnPaths: LOGIN_RETURN_PATHS, returnPath: "/",
    expiresAt: new Date(now + AUTH_TRANSACTION_SECONDS * 1000).toISOString() });
  const sessionExpiresAt = new Date(Date.parse(transaction.expiresAt) + 60_000).toISOString();
  const session = createSession({ ...secrets, cognitoSubject: subject, userId: account.userId, sessionVersion: 0,
    createdAt, authenticatedAt: createdAt, idleExpiresAt: sessionExpiresAt, absoluteExpiresAt: sessionExpiresAt,
    serverTokenBundle: "{}" });
  return { account, transaction, session, secrets };
}

export function verifyBoundCallback(url, expectedState, origin = edge) {
  const callback = new URL(url);
  assert.equal(callback.origin, origin, "Callback origin differs.");
  assert.equal(callback.pathname, CALLBACK_PATH, "Callback path differs.");
  assert.ok(!callback.username && !callback.password && !callback.hash, "Callback URL contains unexpected credentials or a fragment.");
  assert.deepEqual(callback.searchParams.getAll("state"), [expectedState], "Callback state differs.");
  const codes = callback.searchParams.getAll("code");
  assert.ok(codes.length === 1 && /^[\x21-\x7e]{1,2048}$/.test(codes[0])
    && !callback.searchParams.has("error") && !/%(?![a-f\d]{2})/i.test(callback.search),
    "Expected one ordinary Cognito authorization code.");
  return callback.href;
}

async function captureLostCallback(browser, fixture, authorizationUrl, bounded, abort, origin = edge) {
  const { client } = browser;
  const { targetInfos } = await client.send("Target.getTargets");
  const targetId = targetInfos.find(t => t.type === "page" && t.url === "about:blank")?.targetId;
  assert.ok(targetId, "The isolated Chrome tab is missing.");
  const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
  const send = (name, input = {}) => client.send(name, input, sessionId);
  const { frameTree } = await send("Page.getFrameTree");
  const { success } = await send("Network.setCookie", { name: AUTH_BINDING_COOKIE, value: fixture.secrets.browserBinding,
    url: origin + "/", path: "/", sameSite: "Lax", secure: true, httpOnly: true,
    expires: Date.parse(fixture.transaction.expiresAt) / 1000 });
  assert.equal(success, true, "The browser declined the fixture binding cookie.");
  const pending = Promise.withResolvers();
  pending.promise.catch(() => {});
  client.handle("disconnect", () => pending.reject(new Error("Chrome disconnected.")));
  client.handle(sessionId, (method, event) => {
    if (method !== "Fetch.requestPaused") return;
    void (async () => {
      try {
        assert.ok(event.frameId === frameTree.frame.id && event.resourceType === "Document" && event.request.method === "GET");
        const url = verifyBoundCallback(event.request.url, fixture.secrets.state, origin);
        await send("Fetch.failRequest", { requestId: event.requestId, errorReason: "Aborted" });
        pending.resolve(url);
      } catch (error) { pending.reject(error); }
    })();
  });
  await send("Fetch.enable", { patterns: [{ urlPattern: origin + CALLBACK_PATH + "*", resourceType: "Document", requestStage: "Request" }] });
  abort?.throwIfAborted();
  if (origin === edge) console.log("Sign in once in the isolated ShelfState Chrome window using the new Cognito invitation.");
  void send("Page.navigate", { url: authorizationUrl }).catch(pending.reject);
  return bounded(pending.promise, abort, Date.parse(fixture.transaction.expiresAt) - Date.now(), "AUTH_TRANSACTION_EXPIRED");
}

function http(record, abort) {
  let previous = 0;
  return async (url, { method = "GET", headers = {}, label, deadline = Infinity }) => {
    const location = new URL(url);
    assert.ok([edge, direct].includes(location.origin) && [CALLBACK_PATH, CURRENT_SESSION_PATH, LOGOUT_PATH].includes(location.pathname));
    await wait(Math.max(0, previous + 1400 - Date.now()), undefined, { signal: abort });
    assert.ok(Date.now() < deadline, "AuthTransaction expired before callback delivery.");
    if (location.pathname === CALLBACK_PATH) record({ event: "callback-delivery-intent", label });
    const response = await fetch(url, { method, headers, redirect: "manual", signal: signal(abort) });
    previous = Date.now();
    const identifiers = {};
    for (const key of ["x-amz-cf-id", "x-amzn-requestid", "apigw-requestid", "x-amzn-errortype"]) {
      const value = response.headers.get(key);
      if (value && /^[A-Za-z0-9._+:/=-]{1,160}$/.test(value)) identifiers[key] = value;
    }
    record({ event: "http", label, path: location.pathname, edge: location.origin === edge,
      status: response.status, identifiers });
    if (location.origin === edge) assert.ok(identifiers["x-amz-cf-id"], "CloudFront response identifier is missing.");
    return response;
  };
}

async function denied(response, status, code, message) {
  assert.equal(response.status, status, "Unexpected HTTP status in the remaining WP-013 exercise.");
  assert.deepEqual(await response.json(), { code, message }, "Unexpected authorization response.");
  assert.equal(response.headers.get("cache-control"), "no-store", "Authorization response should be uncached.");
  const cookies = response.headers.getSetCookie();
  assert.ok(cookies.every(value => value.startsWith(`${AUTH_BINDING_COOKIE}=;`) && /Max-Age=0(?:;|$)/i.test(value)),
    "The denied request unexpectedly issued a cookie.");
}

function fixtureRows(fixture) {
  return [[AUTH_TABLE, withoutVerifier(fixture.transaction)], [AUTH_IDENTITY_TABLE, fixture.account], [AUTH_TABLE, fixture.session]];
}

export function belongsToBoundaryFixture(row, planned) {
  let parsed;
  if (planned.itemType === "AuthTransaction") parsed = withoutVerifier(parseAuthTransaction(row));
  if (planned.itemType === "Account") parsed = parseAccount(row);
  if (planned.itemType === "Session") parsed = parseSession(row);
  const mutable = { AuthTransaction: ["status", "usedAt"], Account: ["status", "updatedAt"],
    Session: ["idleExpiresAt", "lastActivityAt"] }[planned.itemType];
  if (planned.itemType === "Account" && !["ACTIVE", "DISABLED"].includes(parsed.status)) return false;
  const stable = item => Object.fromEntries(Object.entries(item).filter(([key]) => !mutable.includes(key)));
  assert.deepEqual(stable(parsed), stable(planned), "Unexpected item at a fixture key.");
  return true;
}

async function verifyRoutes(aws, browser, helpers, subject, invite, fixture, record, abort) {
  const get = (table, pk) => aws.get({ TableName: table, Key: { pk }, ConsistentRead: true }, signal(abort));
  const map = identityMapKey(subject);
  const uninvited = async () => {
    absence(await get(AUTH_IDENTITY_TABLE, invite), "An invitation exists for the uninvited identity.");
    absence(await get(AUTH_IDENTITY_TABLE, map), "An identity mapping exists for the uninvited identity.");
  };
  const prepare = ({ TableName, Item }) => ({ TableName, Item, ConditionExpression: "attribute_not_exists(#pk)", ExpressionAttributeNames: { "#pk": "pk" } });
  for (const [table, row] of fixtureRows(fixture)) absence(await get(table, row.pk), "A fixture key is already occupied.");
  await uninvited();
  record({ event: "fixture-keys-unused" });
  await aws.put(prepare({ TableName: AUTH_TABLE, Item: fixture.transaction }), signal(abort));
  const { state, nonce, pkceVerifier, sessionIdentifier, csrfToken } = fixture.secrets;
  const authorize = createCognitoOAuth(config).authorizationUrl({ state, nonce,
    codeChallenge: createHash("sha256").update(pkceVerifier).digest("base64url") });
  const callback = await captureLostCallback(browser, fixture, authorize, helpers.bounded, abort);
  assert.deepEqual(await get(AUTH_TABLE, fixture.transaction.pk), fixture.transaction, "The interrupted callback must stay pending.");
  record({ event: "callback-lost-before-delivery", pendingUnchanged: true });
  const request = http(record, abort);
  const options = { headers: { Cookie: `${AUTH_BINDING_COOKIE}=${fixture.secrets.browserBinding}` },
    deadline: Date.parse(fixture.transaction.expiresAt) };
  await denied(await request(callback, { ...options, label: "uninvited-delivery" }), 400, "AUTH_FLOW_FAILED", "Unable to complete sign-in.");
  await uninvited();
  const used = parseAuthTransaction(await get(AUTH_TABLE, fixture.transaction.pk));
  assert.equal(used.status, "USED", "The delivered callback did not consume its binding.");
  assert.equal(used.pkceVerifier, undefined, "The used transaction retained its verifier.");
  assert.ok(belongsToBoundaryFixture(used, withoutVerifier(fixture.transaction)));
  await denied(await request(callback, { ...options, label: "used-callback-replay" }), 400, "AUTH_FLOW_FAILED", "Unable to complete sign-in.");
  await uninvited();
  assert.deepEqual(await get(AUTH_TABLE, used.pk), used, "Replay changed the used transaction.");
  record({ event: "callback-verified", uninvitedDenied: true, usedAtUnchangedOnReplay: true });

  await aws.transactDelete({ ClientRequestToken: randomUUID(), TransactItems: [
    { Put: prepare({ TableName: AUTH_IDENTITY_TABLE, Item: fixture.account }) },
    { Put: prepare({ TableName: AUTH_TABLE, Item: fixture.session }) },
  ] }, signal(abort));
  const sessionUrl = direct + CURRENT_SESSION_PATH;
  await denied(await request(sessionUrl, { label: "direct-anonymous" }), 401, "AUTH_REQUIRED", "Authentication required.");
  const cookie = { Cookie: `${SESSION_COOKIE}=${sessionIdentifier}; ${CSRF_COOKIE}=${csrfToken}` };
  const active = await request(sessionUrl, { headers: cookie, label: "direct-active-fixture" });
  assert.equal(active.status, 200, "The active fixture could not authenticate at the direct API.");
  assert.deepEqual(await active.json(), { userId: fixture.account.userId, role: "USER" });
  await denied(await request(direct + LOGOUT_PATH, { method: "POST", headers: { ...cookie, Origin: edge },
    label: "direct-missing-csrf" }), 403, "REQUEST_FORBIDDEN", "Request forbidden.");
  await denied(await request(direct + LOGOUT_PATH, { method: "POST", headers: { ...cookie, Origin: "https://example.invalid", [CSRF_HEADER]: csrfToken },
    label: "direct-wrong-origin" }), 403, "REQUEST_FORBIDDEN", "Request forbidden.");
  const disabled = parseAccount({ ...fixture.account, status: "DISABLED", updatedAt: new Date().toISOString() });
  const { Key, ...condition } = helpers.conditionalDelete(AUTH_IDENTITY_TABLE, fixture.account);
  await aws.put({ ...condition, Item: disabled }, signal(abort));
  assert.deepEqual(await get(AUTH_IDENTITY_TABLE, disabled.pk), disabled, "The exact fixture account was not disabled.");
  assert.ok(belongsToBoundaryFixture(await get(AUTH_TABLE, fixture.session.pk), fixture.session));
  for (const [origin, label] of [[edge, "edge"], [direct, "direct"]]) {
    await denied(await request(origin + CURRENT_SESSION_PATH, { headers: cookie, label: `${label}-disabled` }),
      401, "AUTH_REQUIRED", "Authentication required.");
  }
  record({ event: "boundary-verified", directAuthorization: true, disabledAtBothOrigins: true, sessionVersionUnchanged: true });
}

async function cleanup(aws, helpers, journal, email, record) {
  if (!journal.events.some(event => event.event === "cognito-create-intent")) return;
  const unsettledCallback = journal.events.findLast(event => event.event === "callback-delivery-intent"
    && !journal.events.some(response => response.event === "http" && response.label === event.label));
  if (unsettledCallback) {
    // The HTTP client can stop before a dispatched Lambda invocation has settled.
    await wait(Math.max(0, Date.parse(unsettledCallback.at) + (AUTH_TIMEOUT + 15) * 1000 - Date.now()));
  }
  const pool = helpers.scope.pool;
  const lookup = () => aws.getUser({ UserPoolId: pool, Username: email }, signal());
  const get = (table, pk) => aws.get({ TableName: table, Key: { pk }, ConsistentRead: true }, signal());
  const receipt = journal.events.find(event => event.event === "cognito-owned");
  const created = await lookup();
  const current = created ? helpers.userIdentity(created, helpers.contract, invitationKey(email).slice("INVITATION#".length)) : null;
  if (current) helpers.owned(current, receipt);
  const plan = journal.events.find(event => event.event === "fixture-keys");
  const provenUnused = journal.events.some(event => event.event === "fixture-keys-unused");
  const rows = plan && provenUnused ? fixtureRows(plan) : [];
  const ownedRows = [];
  for (const [table, expected] of rows) {
    const value = await get(table, expected.pk);
    if (value) {
      assert.ok(belongsToBoundaryFixture(value, expected), "Cleanup refused a non-fixture row.");
      ownedRows.push({ Delete: helpers.conditionalDelete(table,
        value.itemType === "AuthTransaction" ? withoutVerifier(value) : value) });
    }
  }
  if (ownedRows.length) await aws.transactDelete({ ClientRequestToken: randomUUID(), TransactItems: ownedRows }, signal());
  if (current) await aws.deleteUser({ UserPoolId: pool, Username: current.username }, signal());
  for (const [table, row] of rows) absence(await get(table, row.pk), "A fixture row remains after cleanup.");
  absence(await get(AUTH_IDENTITY_TABLE, invitationKey(email)), "An unexpected invitation exists at cleanup.");
  if (receipt) absence(await get(AUTH_IDENTITY_TABLE, `IDENTITY#${receipt.subjectHash}`), "An unexpected mapping exists at cleanup.");
  absence(await lookup(), "The synthetic Cognito user remains after cleanup.");
  record({ event: "cleanup-verified", ownedRowsDeleted: ownedRows.length, exactRowKeysAbsent: rows.length,
    invitationAbsent: true, identityMapAbsent: Boolean(receipt), cognitoUserAbsent: true });
}

async function main([mode, evidence, helperDirectory, emailFile, ...extra]) {
  assert.ok(["--execute-development", "--cleanup-development"].includes(mode)
    && [evidence, helperDirectory, emailFile].every(path => path && isAbsolute(path)) && !extra.length,
  "Supply the mode, private evidence path, existing helper directory, and approved address file.");
  assert.equal(basename(evidence), "operation.ndjson", "Use operation.ndjson in a dedicated private evidence directory.");
  const location = realpathSync(dirname(evidence));
  const distance = relative(realpathSync(repo), location);
  assert.ok(isAbsolute(distance) || distance === ".." || distance.startsWith(`..${sep}`), "Keep evidence outside the repository.");
  const evidencePath = join(location, "operation.ndjson");
  const recovery = mode === "--cleanup-development";
  if (recovery) assert.equal(realpathSync(evidencePath), evidencePath, "Use the original private journal for cleanup.");
  const [chrome, awsAdapter, cli] = await Promise.all([
    helper(helperDirectory, "chrome-callbacks.mjs", "6f59e23ce701c329dc61776425406f3712cc09e7abc4bf64ffc84ef45891357d", "const OPAQUE =", "launch"),
    helper(helperDirectory, "wp011-aws-adapter.mjs", "2d769172230888dbf92e1d8cf0c10ae05dfadc67b4a1213691390e862f931bef", "// The transport is injected", "contracts, userIdentity, owned, auditActor, conditionalDelete"),
    helper(helperDirectory, "run-live.mjs", "de0d8750503a4c652e581ea584000459bd11f2b1a74cd89b5e764ea1b6f89bb4", "function verifyPreviousRunnerExited", "transport, openJournal"),
  ]);
  const contract = await awsAdapter.contracts(repo);
  const helpers = { ...awsAdapter, contract, bounded: chrome.bounded };
  assert.deepEqual([helpers.scope.account, helpers.scope.region, helpers.scope.pool, helpers.scope.identityTable, helpers.scope.authTable],
    [AUTH_ACCOUNT, AUTH_REGION, config.userPoolId, AUTH_IDENTITY_TABLE, AUTH_TABLE], "Existing fixture scope differs from the accepted development environment.");
  const email = contract.normalizeInvitationEmail(readFileSync(emailFile, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)[0]);
  const emailHash = sha256(email);
  const controller = new AbortController();
  const interrupt = () => controller.abort(new chrome.CallbackStop("RUN_INTERRUPTED"));
  const signals = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
  for (const event of signals) process.on(event, interrupt);
  let aws, browser, journal, recoveryLock, started = false, actorVerified = false;
  const record = value => journal.add({ ...value, at: new Date().toISOString() });
  const abort = controller.signal;
  try {
    if (recovery) {
      const lock = join(location, "cleanup.lock");
      const fd = openSync(lock, "wx", 0o600);
      recoveryLock = lock;
      closeSync(fd);
    }
    journal = cli.openJournal(location, recovery);
    const previous = journal.events[0];
    if (recovery) {
      assert.equal(previous?.schema, schema);
      assert.equal(previous.emailHash, emailHash);
      assert.equal(previous.account, AUTH_ACCOUNT);
      assert.equal(previous.region, AUTH_REGION);
      assert.ok(Number.isSafeInteger(previous.pid) && previous.pid > 1);
      assert.throws(() => process.kill(previous.pid, 0), { code: "ESRCH" }, "Original fixture process may still be active.");
      assert.ok(journal.events.some(event => event.event === "cognito-create-intent"), "The original run recorded no fixture writes.");
      assert.ok(!journal.events.some(event => event.event === "cleanup-verified"), "The original run already verified cleanup.");
    }
    aws = await cli.transport(repo, signal(abort), recovery);
    helpers.auditActor(await aws.identity(signal(abort)));
    actorVerified = true;
    if (recovery) return;
    record({ event: "run-start", schema, pid: process.pid, emailHash, account: AUTH_ACCOUNT, region: AUTH_REGION });
    absence(await aws.getUser({ UserPoolId: config.userPoolId, Username: email }, signal(abort)), "The approved address is already in use.");
    const absentInvite = await aws.get({ TableName: AUTH_IDENTITY_TABLE, Key: { pk: invitationKey(email) }, ConsistentRead: true }, signal(abort));
    absence(absentInvite, "The address already has an application invitation.");
    browser = await chrome.launch(join(process.env.ProgramFiles, "Google", "Chrome", "Application", "chrome.exe"), false);
    abort.throwIfAborted();
    record({ event: "cognito-create-intent" });
    started = true;
    const created = await aws.createUser({ UserPoolId: config.userPoolId, Username: email,
      DesiredDeliveryMediums: ["EMAIL"], ForceAliasCreation: false,
      UserAttributes: [{ Name: "email", Value: email }, { Name: "email_verified", Value: "true" }] }, signal(abort));
    const { username, ...receipt } = helpers.userIdentity(created, contract, emailHash);
    record({ event: "cognito-owned", ...receipt });
    assert.ok(receipt.enabled && receipt.emailVerified && receipt.status === "FORCE_CHANGE_PASSWORD", "Unexpected synthetic user state.");
    const subject = (created.Attributes ?? created.UserAttributes).find(value => value.Name === "sub").Value;
    const fixture = planBoundaryFixture(subject);
    record({ event: "fixture-keys", account: fixture.account, transaction: withoutVerifier(fixture.transaction), session: fixture.session });
    await verifyRoutes(aws, browser, helpers, subject, invitationKey(email), fixture, record, abort);
  } catch (error) {
    if (started) record({ event: "run-stopped", ...safeError(error) });
    throw error;
  } finally {
    try {
      await browser?.cleanup();
    } finally {
      try { if (actorVerified && (started || recovery)) await cleanup(aws, helpers, journal, email, record); }
      finally {
        aws?.close();
        journal?.close();
        if (recoveryLock) unlinkSync(recoveryLock);
        for (const event of signals) process.removeListener(event, interrupt);
      }
    }
  }
}

function safeError(error) {
  const code = typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code) ? error.code : undefined;
  return { type: error.name, code, detail: error instanceof assert.AssertionError ? error.message.split("\n", 1)[0] : undefined };
}

if (import.meta.main) main(process.argv.slice(2)).then(() => {
  console.log(JSON.stringify({ result: process.argv[2] === "--cleanup-development" ? "CLEANUP_VERIFIED" : "LIVE_CHECKS_PASSED" }));
}).catch(error => {
  console.error(JSON.stringify({ result: "STOPPED", ...safeError(error) }));
  process.exitCode = 1;
});
