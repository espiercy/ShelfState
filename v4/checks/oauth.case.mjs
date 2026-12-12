import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createAccountProvisioner } from "../backend/auth/account-provisioning.mjs";
import { createApplicationSessions } from "../backend/auth/application-session.mjs";
import { handler as lambdaHandler } from "../backend/auth/handler.mjs";
import { createCognitoOAuth } from "../backend/auth/cognito-oauth.mjs";
import { createOAuthHandlers } from "../backend/auth/oauth-handlers.mjs";
import { createIdentityAccountRepository, PersistenceConflictError } from "../backend/persistence/identity-account-repository.mjs";
import { createSessionAuthRepository } from "../backend/persistence/session-auth-repository.mjs";
import { DEV_COGNITO_LOGIN } from "../contracts/cognito-login.mjs";
import {
  accountKey, authTransactionKey, createAccount, createIdentityMap, createInvitation, FRESH_AUTH_MILLISECONDS,
  generateOpaqueIdentifier, hashIdentitySubject, hashOpaqueIdentifier, invitationKey, normalizeInvitationEmail,
  parseAuthTransaction, parseInvitation, sessionKey,
} from "../contracts/identity-session.mjs";
import {
  APPLICATION_ORIGIN, AUTH_BINDING_COOKIE, CALLBACK_PATH, CSRF_COOKIE, CSRF_HEADER,
  CURRENT_SESSION_PATH, GLOBAL_LOGOUT_PATH, LOGIN_PATH, LOGOUT_PATH, REAUTHENTICATE_PATH, SESSION_COOKIE, SESSION_REFRESH_PATH,
} from "../contracts/oauth.mjs";
import { createMemoryPort } from "./support/persistence-memory.mjs";

const CONFIG = {
  userPoolId: "us-west-2_TestPool",
  clientId: "syntheticclient",
  managedLoginPrefix: "shelfstate-v4-dev-auth-000000000001",
};
const DOMAIN = "https://" + CONFIG.managedLoginPrefix + ".auth.us-west-2.amazoncognito.com";
const ISSUER = "https://cognito-idp.us-west-2.amazonaws.com/" + CONFIG.userPoolId;
const JWKS_URL = ISSUER + "/.well-known/jwks.json";
const CLOCK = Date.parse("2026-11-28T20:00:00.000Z");
const NOW_SECONDS = CLOCK / 1000;
const CODE = "synthetic-valid-code";
const SUBJECT = "synthetic-cognito-subject";
const EMAIL = "synthetic@example.invalid";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const INVITATION_ID = "22222222-2222-4222-8222-222222222222";
const ACCOUNT = Object.freeze({ userId: USER_ID, role: "USER", status: "ACTIVE", sessionVersion: 0 });
const IDENTITY_TABLE = "shelfstate-v4-dev-identity-account";
const DAY = 24 * 60 * 60 * 1000;
const timestamp = offset => new Date(CLOCK + offset).toISOString();

const keyA = await generateKeyPair("RS256", { extractable: true });
const keyB = await generateKeyPair("RS256", { extractable: true });
const publicA = { ...await exportJWK(keyA.publicKey), kid: "key-a", alg: "RS256", use: "sig" };
const publicB = { ...await exportJWK(keyB.publicKey), kid: "key-b", alg: "RS256", use: "sig" };

function event(path, query = "", cookies = []) {
  return {
    version: "2.0",
    rawPath: path,
    rawQueryString: query,
    cookies,
    requestContext: { http: { method: "GET" } },
  };
}

function challenge(verifier) {
  return createHash("sha256").update(verifier).digest("base64url");
}

function assertFailure(reply, statusCode = 400) {
  assert.deepEqual(reply, {
    statusCode,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json",
      "Referrer-Policy": "no-referrer",
    },
    cookies: [AUTH_BINDING_COOKIE + "=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax"],
    body: '{"code":"AUTH_FLOW_FAILED","message":"Unable to complete sign-in."}',
    isBase64Encoded: false,
  });
}

function createFixture({ resolveAccount = async () => ACCOUNT, memory = createMemoryPort(), accounts } = {}) {
  const state = {
    now: CLOCK,
    grant: undefined,
    signingKey: keyA.privateKey,
    kid: "key-a",
    jwks: [publicA],
    claims: {},
    calls: [],
    refreshTokensUsed: [],
    account: ACCOUNT,
  };

  async function request(url, options) {
    const target = String(url);
    if (target === JWKS_URL) {
      assert.equal(options.redirect, "manual");
      state.now += state.jwksDelay ?? 0;
      state.calls.push("jwks");
      return Response.json({ keys: state.jwks });
    }

    assert.equal(target, DOMAIN + "/oauth2/token");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers["Content-Type"], "application/x-www-form-urlencoded");
    assert.ok(options.signal instanceof AbortSignal);
    const body = options.body;
    if (body.get("grant_type") === "refresh_token") {
      assert.deepEqual([...body.keys()].sort(), ["client_id", "grant_type", "refresh_token"]);
      assert.equal(body.get("client_id"), CONFIG.clientId);
      const refreshToken = body.get("refresh_token");
      state.refreshTokensUsed.push(refreshToken);
      const override = await state.refreshResponse?.(refreshToken);
      if (override) return override;

      const issuedAt = Math.floor(state.now / 1000);
      const sign = claims => new SignJWT({ iss: ISSUER, sub: SUBJECT, iat: issuedAt, exp: issuedAt + 3600, ...claims })
        .setProtectedHeader({ alg: "RS256", kid: state.kid }).sign(state.signingKey);
      state.refreshIdToken = await sign({ aud: CONFIG.clientId, token_use: "id", ...state.refreshIdClaims });
      state.refreshAccessToken = await sign({ client_id: CONFIG.clientId, token_use: "access", ...state.refreshAccessClaims });
      return Response.json({
        id_token: state.refreshIdToken, access_token: state.refreshAccessToken, refresh_token: state.replacementRefreshToken,
      });
    }
    assert.deepEqual([...body.keys()].sort(), ["client_id", "code", "code_verifier", "grant_type", "redirect_uri"]);
    assert.equal(body.get("client_id"), CONFIG.clientId);
    assert.equal(body.get("grant_type"), "authorization_code");
    assert.equal(body.get("redirect_uri"), DEV_COGNITO_LOGIN.callbackUrl);
    state.calls.push("token");
    if (state.providerFailure) throw new Error("sensitive provider error " + body.toString());
    if (state.oversize) return Response.json({ id_token: "e".repeat(33000) });
    if (body.get("code") !== CODE || challenge(body.get("code_verifier")) !== state.grant?.challenge) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    const token = await new SignJWT({
      iss: ISSUER,
      aud: CONFIG.clientId,
      iat: NOW_SECONDS,
      exp: NOW_SECONDS + 600,
      sub: SUBJECT,
      email: EMAIL,
      email_verified: true,
      nonce: state.grant.nonce,
      token_use: "id",
      "cognito:groups": ["synthetic-admin-group"],
      ...state.claims,
    }).setProtectedHeader({ alg: "RS256", kid: state.kid }).sign(state.signingKey);
    state.lastToken = token;
    return Response.json({ id_token: token, access_token: "synthetic-access", refresh_token: "synthetic-refresh" });
  }

  const now = () => new Date(state.now);
  const authTransactions = createSessionAuthRepository({
    async execute(operation, input) {
      const key = input.Key?.pk ?? input.Item?.pk ?? input.TransactItems?.[0]?.Delete?.Key?.pk;
      if (key?.startsWith("SESSION#")) {
        if (state.sessionFailure === operation) throw new Error("sensitive session storage error " + state.lastToken);
        await state.beforeSessionOperation?.(operation, input);
      }
      if (operation === "UpdateItem") state.now += state.claimDelay ?? 0;
      return memory.execute(operation, input);
    },
    tableName: "auth-table",
  });
  const provider = createCognitoOAuth({ ...CONFIG, request, now });
  const applicationSessions = createApplicationSessions({
    sessions: authTransactions,
    provider,
    accounts: accounts ?? {
      async getAccount(userId) {
        assert.equal(userId, USER_ID);
        state.now += state.accountReadDelay ?? 0;
        return state.account;
      },
    },
    now,
  });
  const handler = createOAuthHandlers({
    authTransactions,
    applicationSessions,
    provider,
    resolveAccount,
    now,
  });

  async function start(query = "") {
    const reply = await handler.handler(event(LOGIN_PATH, query));
    assert.equal(reply.statusCode, 303);
    const url = new URL(reply.headers.Location);
    const cookie = reply.cookies[0].split(";")[0];
    state.grant = { challenge: url.searchParams.get("code_challenge"), nonce: url.searchParams.get("nonce") };
    const queryState = url.searchParams.get("state");
    const callback = (code = CODE, binding = [cookie]) => event(CALLBACK_PATH,
      new URLSearchParams({ code, state: queryState }).toString(), binding);
    return { reply, url, cookie, callback, state: queryState };
  }

  return { ...handler, applicationSessions, state, memory, start, request };
}

test("login creates independent unpredictable state, nonce, verifier, and binding for each attempt", async () => {
  const f = createFixture();
  const generated = new Set();
  for (let index = 0; index < 16; index++) {
    const { reply, url, cookie, state } = await f.start("returnTo=%2F");
    assert.equal(url.origin, DOMAIN);
    assert.equal(url.pathname, "/oauth2/authorize");
    assert.equal(url.searchParams.get("redirect_uri"), DEV_COGNITO_LOGIN.callbackUrl);
    assert.equal(url.searchParams.get("scope"), "openid email");
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");

    const write = f.memory.calls.at(-1);
    const item = write.input.Item;
    const binding = cookie.slice(AUTH_BINDING_COOKIE.length + 1);
    const nonce = url.searchParams.get("nonce");
    for (const value of [state, nonce, binding, item.pkceVerifier]) {
      assert.match(value, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(Buffer.from(value, "base64url").length, 32);
      generated.add(value);
    }
    assert.equal(write.input.ConditionExpression, "attribute_not_exists(#pk)");
    assert.equal(item.pk, "AUTH_TRANSACTION#" + hashOpaqueIdentifier(state));
    assert.equal(item.nonceHash, hashOpaqueIdentifier(nonce));
    assert.equal(item.browserBindingHash, hashOpaqueIdentifier(binding));
    assert.equal(url.searchParams.get("code_challenge"), challenge(item.pkceVerifier));
    assert.equal(item.expiresAt, new Date(CLOCK + 600000).toISOString());
    assert.equal(item.cleanupAfterEpochSeconds, NOW_SECONDS + 600);
    assert.equal(item.status, "PENDING");
    assert.equal(item.returnPath, "/");
    assert.equal(reply.headers["Cache-Control"], "no-store");
    assert.equal(reply.headers["Referrer-Policy"], "no-referrer");
    assert.equal(reply.body, "");
    assert.equal(reply.cookies[0], cookie + "; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Lax");
    assert.ok(!JSON.stringify(reply).includes(item.pkceVerifier));
    for (const raw of [state, nonce, binding]) assert.ok(!JSON.stringify(item).includes(raw));
  }
  assert.equal(generated.size, 64);
});

test("return paths are exact allowlist matches and no rejected initiation writes state", async () => {
  const f = createFixture();
  for (const query of [
    "returnTo=https%3A%2F%2Fexample.invalid%2F", "returnTo=%2F%2Fexample.invalid",
    "returnTo=%2F%5Cexample.invalid", "returnTo=%2F%3Fnext%3Dhttps://example.invalid",
    "returnTo=%252F", "returnTo=%2F%2E%2E", "returnTo=%2Flibrary", "returnTo=",
    "returnTo=/%0A", "returnTo=/&returnTo=/",
  ]) {
    assertFailure(await f.handler(event(LOGIN_PATH, query)));
  }
  assert.equal(f.memory.calls.length, 0);
});

test("a validated callback hands off identity internally and returns the fixed redirect with its application cookies", async () => {
  const f = createFixture();
  const first = await f.start();
  assert.deepEqual(await f.complete(first.callback()), {
    externalIdentity: { issuer: ISSUER, subject: SUBJECT, email: EMAIL, emailVerified: true },
    account: ACCOUNT,
    returnPath: "/",
  });
  assertFailure(await f.handler(first.callback()));

  const second = await f.start();
  const result = await f.handler(second.callback());
  assert.equal(result.statusCode, 303);
  assert.deepEqual(result.headers, { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", Location: "/" });
  assert.equal(result.body, "");
  assert.match(result.cookies[0], /Max-Age=0; Secure; HttpOnly; SameSite=Lax$/);
  assert.match(result.cookies[1], /^__Host-shelfstate-v4-session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=2592000; Secure; HttpOnly; SameSite=Lax$/);
  assert.match(result.cookies[2], /^__Host-shelfstate-v4-csrf=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=2592000; Secure; SameSite=Lax$/);
  for (const value of [CODE, f.state.lastToken, SUBJECT, EMAIL, USER_ID, "synthetic-access", "synthetic-refresh"]) {
    assert.ok(!JSON.stringify(result).includes(value));
  }
  for (const item of f.memory.items.values()) {
    if (item.itemType !== "AuthTransaction") continue;
    assert.equal(item.status, "USED");
    assert.equal(Object.hasOwn(parseAuthTransaction(item), "pkceVerifier"), false);
  }
  const writes = f.memory.calls.filter(({ operation }) => operation === "UpdateItem");
  assert.ok(writes.every(({ input }) => input.ReturnValues === "ALL_OLD"
    && input.ConditionExpression.includes("#binding = :binding")
    && input.UpdateExpression.includes("REMOVE #pkceVerifier")));
});

async function signInSession(fixture, previousCookie) {
  const flow = await fixture.start();
  const reply = await fixture.handler(flow.callback(CODE, [flow.cookie, ...(previousCookie ? [previousCookie] : [])]));
  assert.equal(reply.statusCode, 303);
  assert.equal(reply.cookies.length, 3);
  const cookie = reply.cookies[1].split(";")[0];
  const csrfCookie = reply.cookies[2].split(";")[0];
  const csrfToken = csrfCookie.slice(CSRF_COOKIE.length + 1);
  const identifier = cookie.slice(SESSION_COOKIE.length + 1);
  const pk = sessionKey(identifier);
  const item = fixture.memory.items.get("auth-table\u0000" + pk);
  assert.ok(item);
  return { cookie, csrfCookie, csrfToken, identifier, pk, item };
}

function logoutEvent(cookie, csrfToken, origin = APPLICATION_ORIGIN) {
  return {
    ...event(LOGOUT_PATH, "", [cookie]),
    requestContext: { http: { method: "POST" } },
    headers: { origin, [CSRF_HEADER]: csrfToken },
  };
}

function globalLogoutEvent({ cookie, csrfToken }) {
  return { ...logoutEvent(cookie, csrfToken), rawPath: GLOBAL_LOGOUT_PATH };
}

function refreshEvent({ cookie, csrfToken }) {
  return { ...logoutEvent(cookie, csrfToken), rawPath: SESSION_REFRESH_PATH };
}

function reauthenticateEvent({ cookie, csrfToken }) {
  return { ...logoutEvent(cookie, csrfToken), rawPath: REAUTHENTICATE_PATH };
}

async function createGlobalLogoutFixture({ beforeAccountWrite, sessionVersion = 0 } = {}) {
  const memory = createMemoryPort();
  const accounts = createIdentityAccountRepository({
    tableName: IDENTITY_TABLE,
    async execute(operation, input) {
      if (operation === "UpdateItem") await beforeAccountWrite?.();
      return memory.execute(operation, input);
    },
  });
  await accounts.createAccount({ ...createAccount({ createdAt: timestamp(0), userId: USER_ID }), sessionVersion });
  const fixture = createFixture({ memory, accounts, resolveAccount: () => accounts.getAccount(USER_ID) });
  return { ...fixture, accounts };
}

async function createReauthenticationFixture() {
  const f = await createGlobalLogoutFixture();
  await f.accounts.createIdentityMap(createIdentityMap({ createdAt: timestamp(0), issuer: ISSUER, subject: SUBJECT, userId: USER_ID }));
  return f;
}

async function startReauthentication(f, login) {
  const reply = await f.handler(reauthenticateEvent(login));
  assert.equal(reply.statusCode, 200);
  const url = new URL(JSON.parse(reply.body).authorizationUrl);
  f.state.grant = { challenge: url.searchParams.get("code_challenge"), nonce: url.searchParams.get("nonce") };
  const state = url.searchParams.get("state");
  const browserBinding = reply.cookies[0].split(";")[0];
  const callback = event(CALLBACK_PATH, new URLSearchParams({ code: CODE, state }).toString(), [browserBinding, login.cookie]);
  return { reply, url, state, callback };
}

function setFreshProviderProof(f, overrides = {}) {
  f.state.now += 2000;
  const issued = Math.floor(f.state.now / 1000);
  f.state.claims = { iat: issued, exp: issued + 600, auth_time: issued, ...overrides };
}

test("WP-012 creates a fresh hashed session and exposes only the current account principal", async () => {
  const f = createFixture();
  const first = await signInSession(f);
  const second = await signInSession(f, first.cookie);
  assert.notEqual(first.identifier, second.identifier);
  assert.notEqual(first.csrfToken, second.csrfToken);
  const { cookie, csrfToken, identifier, item } = second;
  assert.equal(item.sessionIdHash, hashOpaqueIdentifier(identifier));
  assert.equal(item.cognitoSubjectHash, hashIdentitySubject(SUBJECT));
  assert.equal(item.sessionVersion, ACCOUNT.sessionVersion);
  assert.equal(item.idleExpiresAt, timestamp(7 * DAY));
  assert.equal(item.absoluteExpiresAt, timestamp(30 * DAY));
  assert.equal(item.cleanupAfterEpochSeconds, (CLOCK + 30 * DAY) / 1000);
  assert.ok(!JSON.stringify(item).includes(identifier));
  assert.equal(item.csrfTokenHash, hashOpaqueIdentifier(csrfToken));
  assert.ok(!JSON.stringify(item).includes(csrfToken));
  assert.deepEqual(JSON.parse(item.serverTokenBundle), {
    id_token: f.state.lastToken, access_token: "synthetic-access", refresh_token: "synthetic-refresh",
  });

  f.state.account = { ...ACCOUNT, role: "ADMIN" };
  const reply = await f.handler({
    ...event(CURRENT_SESSION_PATH, "role=USER&userId=untrusted", [cookie]),
    headers: { "sec-fetch-site": "same-origin" },
  });
  assert.equal(reply.statusCode, 200);
  assert.equal(reply.headers["Cache-Control"], "no-store");
  assert.equal(reply.headers["Content-Type"], "application/json");
  assert.equal(reply.cookies, undefined);
  assert.deepEqual(JSON.parse(reply.body), { userId: USER_ID, role: "ADMIN" });
});

test("WP-012 CSRF stays bound across sign-ins and logout revokes only the current session", async () => {
  const f = createFixture();
  const first = await signInSession(f);
  const replacement = await signInSession(f, first.cookie);
  const stale = await f.handler(logoutEvent(replacement.cookie, first.csrfToken));
  assert.equal(stale.statusCode, 403);
  assert.equal(stale.cookies, undefined);
  assert.equal(f.memory.calls.filter(({ operation }) => operation === "DeleteItem").length, 0);

  const request = logoutEvent(replacement.cookie, replacement.csrfToken);
  const reply = await f.handler(request);
  assert.equal(reply.statusCode, 204);
  assert.equal(reply.headers["Cache-Control"], "no-store");
  assert.equal(reply.body, "");
  assert.deepEqual(reply.cookies, [
    SESSION_COOKIE + "=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax",
    CSRF_COOKIE + "=; Path=/; Max-Age=0; Secure; SameSite=Lax",
  ]);
  const stored = await f.memory.execute("GetItem", { TableName: "auth-table", Key: { pk: replacement.pk } });
  assert.equal(stored.Item, undefined);
  assert.equal((await f.handler(event(CURRENT_SESSION_PATH, "", [replacement.cookie]))).statusCode, 401);
  assert.equal((await f.handler(request)).statusCode, 401);
  assert.equal((await f.handler(event(CURRENT_SESSION_PATH, "", [first.cookie]))).statusCode, 200);
  const deletes = f.memory.calls.filter(({ operation }) => operation === "DeleteItem");
  assert.deepEqual(deletes.map(({ input }) => input.Key), [{ pk: replacement.pk }]);
  assert.equal(deletes[0].input.ExpressionAttributeValues[":csrf"], hashOpaqueIdentifier(replacement.csrfToken));
  assert.ok(!JSON.stringify(deletes).includes(replacement.csrfToken));
});

test("WP-012 logout requires POST, the exact Origin and a valid CSRF header", async () => {
  const f = createFixture();
  const { cookie, csrfCookie, csrfToken } = await signInSession(f);
  const request = logoutEvent(cookie, csrfToken);
  for (const method of ["GET", "HEAD", "DELETE", "OPTIONS"]) {
    assert.equal((await f.handler({ ...request, requestContext: { http: { method } } })).statusCode, 404);
  }

  const { origin, ...withoutOrigin } = request.headers;
  const invalidOrigins = ["null", "http://dev.shelfstate.codecorax.com", origin + "/", "https://codecorax.com",
    origin + ".example.invalid", origin + "," + origin];
  for (const headers of [withoutOrigin, ...invalidOrigins.map(origin => ({ ...request.headers, origin }))]) {
    assert.equal((await f.handler({ ...request, headers })).statusCode, 403);
  }
  const invalidTokens = ["bad", generateOpaqueIdentifier(), csrfToken + "," + csrfToken];
  for (const headers of [{ origin }, ...invalidTokens.map(token => ({ origin, [CSRF_HEADER]: token }))]) {
    const reply = await f.handler({ ...request, headers, cookies: [cookie, csrfCookie] });
    assert.equal(reply.statusCode, 403);
    assert.equal(reply.headers["Cache-Control"], "no-store");
    assert.deepEqual(JSON.parse(reply.body), { code: "REQUEST_FORBIDDEN", message: "Request forbidden." });
    assert.equal(reply.cookies, undefined);
  }
  assert.ok(!f.memory.calls.some(({ operation }) => operation === "DeleteItem"));
  assert.equal((await f.handler(event(CURRENT_SESSION_PATH, "", [cookie]))).statusCode, 200);
});

test("WP-012 logout denies missing, expired, revoked and account-ineligible sessions", async () => {
  const f = createFixture();
  const { cookie, csrfToken, pk } = await signInSession(f);
  const request = logoutEvent(cookie, csrfToken);
  assert.equal((await f.handler({ ...request, cookies: [] })).statusCode, 401);
  assert.equal((await f.handler({ ...request, cookies: [cookie, cookie] })).statusCode, 401);
  for (const account of [undefined, { ...ACCOUNT, status: "DISABLED" }, { ...ACCOUNT, sessionVersion: 1 }]) {
    f.state.account = account;
    assert.equal((await f.handler(request)).statusCode, 401);
  }
  f.state.account = ACCOUNT;
  f.state.now = CLOCK + 7 * DAY;
  assert.equal((await f.handler(request)).statusCode, 401);
  assert.ok(!f.memory.calls.some(({ operation }) => operation === "DeleteItem"));
  f.state.now = CLOCK + DAY;
  await f.memory.execute("DeleteItem", { TableName: "auth-table", Key: { pk } });
  const revoked = await f.handler(request);
  assert.equal(revoked.statusCode, 401);
  assert.equal(revoked.cookies, undefined);
});

test("WP-012 concurrent logout allows only one successful revocation", async () => {
  const f = createFixture();
  const { cookie, csrfToken } = await signInSession(f);
  const request = logoutEvent(cookie, csrfToken);
  const replies = await Promise.all([f.handler(request), f.handler(request)]);
  assert.deepEqual(replies.map(({ statusCode }) => statusCode).sort(), [204, 401]);
  assert.equal(replies.find(({ statusCode }) => statusCode === 401).cookies, undefined);
});

test("WP-012 logout storage errors preserve cookies and withhold secrets from responses and logs", async t => {
  const f = createFixture();
  const { cookie, csrfToken, identifier } = await signInSession(f);
  const log = t.mock.method(console, "log", () => {});
  const warn = t.mock.method(console, "warn", () => {});
  const error = t.mock.method(console, "error", () => {});
  f.state.beforeSessionOperation = operation => {
    if (operation === "DeleteItem") throw new Error([csrfToken, identifier, f.state.lastToken].join(" "));
  };
  const result = await f.handler(logoutEvent(cookie, csrfToken));
  assert.equal(result.statusCode, 503);
  assert.equal(result.cookies, undefined);
  assert.deepEqual(JSON.parse(result.body), { code: "SESSION_UNAVAILABLE", message: "Session unavailable." });
  assert.equal(log.mock.callCount() + warn.mock.callCount() + error.mock.callCount(), 0);
  assert.equal((await f.handler(event(CURRENT_SESSION_PATH, "", [cookie]))).statusCode, 200);
});

test("WP-012 global logout advances only the authenticated account version and invalidates retained sessions", async () => {
  const f = await createGlobalLogoutFixture({ sessionVersion: 4 });
  const otherUserId = "33333333-3333-4333-8333-333333333333";
  const other = await f.accounts.createAccount({ ...createAccount({ createdAt: timestamp(0), userId: otherUserId }), sessionVersion: 9 });
  const first = await signInSession(f);
  const second = await signInSession(f);
  const originalAccount = await f.accounts.getAccount(USER_ID);
  const request = {
    ...globalLogoutEvent(first),
    rawQueryString: new URLSearchParams({ userId: otherUserId, role: "ADMIN", sessionVersion: "9" }).toString(),
    body: JSON.stringify({ userId: otherUserId, role: "ADMIN", sessionVersion: 9 }),
  };

  const reply = await f.handler(request);
  assert.equal(reply.statusCode, 204);
  assert.equal(reply.headers["Cache-Control"], "no-store");
  assert.equal(reply.body, "");
  assert.deepEqual(reply.cookies, [
    SESSION_COOKIE + "=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax",
    CSRF_COOKIE + "=; Path=/; Max-Age=0; Secure; SameSite=Lax",
  ]);
  assert.deepEqual(await f.accounts.getAccount(USER_ID), { ...originalAccount, sessionVersion: 5 });
  assert.deepEqual(await f.accounts.getAccount(otherUserId), other);
  for (const session of [first, second]) {
    assert.ok(f.memory.items.has("auth-table\u0000" + session.pk));
    assert.equal((await f.handler(event(CURRENT_SESSION_PATH, "", [session.cookie]))).statusCode, 401);
  }
  assert.equal((await f.handler(globalLogoutEvent(second))).statusCode, 401);
  const writes = f.memory.calls.filter(({ operation, input }) => operation === "UpdateItem" && input.TableName === IDENTITY_TABLE);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].input.Key, { pk: accountKey(USER_ID) });
  assert.equal(writes[0].input.ConditionExpression, "#type = :account AND #user = :user AND #status = :active AND #version = :expected");
  assert.equal(writes[0].input.UpdateExpression, "SET #version = #version + :one");
  assert.equal(writes[0].input.ExpressionAttributeValues[":expected"], 4);
  assert.ok(!f.memory.calls.some(({ operation }) => operation === "DeleteItem"));
});

test("WP-012 global logout shares POST, exact Origin, session and CSRF enforcement", async () => {
  const f = await createGlobalLogoutFixture();
  const active = await signInSession(f);
  const request = globalLogoutEvent(active);
  assert.equal((await f.handler({ ...request, requestContext: { http: { method: "GET" } } })).statusCode, 404);
  assert.equal((await f.handler({ ...request, cookies: [] })).statusCode, 401);
  for (const headers of [{ [CSRF_HEADER]: active.csrfToken }, { ...request.headers, origin: "https://codecorax.com" },
    { origin: APPLICATION_ORIGIN }, { ...request.headers, [CSRF_HEADER]: generateOpaqueIdentifier() }]) {
    const reply = await f.handler({ ...request, headers });
    assert.equal(reply.statusCode, 403);
    assert.equal(reply.cookies, undefined);
  }

  const key = IDENTITY_TABLE + "\u0000" + accountKey(USER_ID);
  const account = f.memory.items.get(key);
  for (const status of ["DISABLED", "PENDING_DELETION"]) {
    f.memory.items.set(key, { ...account, status });
    assert.equal((await f.handler(request)).statusCode, 401);
  }
  f.memory.items.set(key, account);
  f.state.now = CLOCK + 7 * DAY;
  assert.equal((await f.handler(request)).statusCode, 401);
  assert.equal((await f.accounts.getAccount(USER_ID)).sessionVersion, 0);
  assert.ok(!f.memory.calls.some(({ operation, input }) => operation === "UpdateItem" && input.TableName === IDENTITY_TABLE));
});

test("WP-012 a sign-in writing during global logout cannot authorize with the old account version", async () => {
  const f = await createGlobalLogoutFixture();
  const first = await signInSession(f);
  const issueReached = Promise.withResolvers();
  const finishIssue = Promise.withResolvers();
  f.state.beforeSessionOperation = async operation => {
    if (operation !== "PutItem") return;
    f.state.beforeSessionOperation = undefined;
    issueReached.resolve();
    await finishIssue.promise;
  };
  const racingSignIn = signInSession(f);
  await issueReached.promise;
  try {
    assert.equal((await f.handler(globalLogoutEvent(first))).statusCode, 204);
  } finally {
    finishIssue.resolve();
  }

  const stale = await racingSignIn;
  assert.equal(stale.item.sessionVersion, 0);
  assert.equal((await f.handler(event(CURRENT_SESSION_PATH, "", [stale.cookie]))).statusCode, 401);
  const fresh = await signInSession(f);
  assert.equal(fresh.item.sessionVersion, 1);
  const current = await f.handler(event(CURRENT_SESSION_PATH, "", [fresh.cookie]));
  assert.equal(current.statusCode, 200);
  assert.deepEqual(JSON.parse(current.body), { userId: USER_ID, role: "USER" });
});

test("WP-012 concurrent global logout requests advance a given version once", async () => {
  const bothWritesReached = Promise.withResolvers();
  let writesReached = 0;
  const f = await createGlobalLogoutFixture({
    async beforeAccountWrite() {
      writesReached++;
      if (writesReached === 2) bothWritesReached.resolve();
      await bothWritesReached.promise;
    },
  });
  const first = await signInSession(f);
  const second = await signInSession(f);
  const replies = await Promise.all([f.handler(globalLogoutEvent(first)), f.handler(globalLogoutEvent(second))]);
  assert.deepEqual(replies.map(({ statusCode }) => statusCode).sort(), [204, 401]);
  assert.equal(replies.find(({ statusCode }) => statusCode === 401).cookies, undefined);
  assert.equal((await f.accounts.getAccount(USER_ID)).sessionVersion, 1);
});

test("WP-012 global logout fails closed when the account version cannot be incremented safely", async () => {
  const f = await createGlobalLogoutFixture({ sessionVersion: Number.MAX_SAFE_INTEGER });
  const session = await signInSession(f);
  const reply = await f.handler(globalLogoutEvent(session));
  assert.equal(reply.statusCode, 503);
  assert.equal(reply.cookies, undefined);
  assert.equal((await f.accounts.getAccount(USER_ID)).sessionVersion, Number.MAX_SAFE_INTEGER);
  assert.ok(!f.memory.calls.some(({ operation, input }) => operation === "UpdateItem" && input.TableName === IDENTITY_TABLE));
});

test("WP-012 refresh keeps or replaces the server-held refresh token and preserves the session limits", async () => {
  const f = createFixture();
  const login = await signInSession(f);
  const key = "auth-table\u0000" + login.pk;
  const refresh = refreshEvent(login);
  f.state.now += 610_000;
  const first = await f.handler({ ...refresh, body: '{"refresh_token":"client-provided"}' });
  assert.equal(first.statusCode, 204);
  assert.equal(first.body, "");
  assert.equal(first.cookies, undefined);
  assert.equal(first.headers["Cache-Control"], "no-store");
  const firstSaved = f.memory.items.get(key);
  assert.deepEqual(JSON.parse(firstSaved.serverTokenBundle), {
    id_token: f.state.refreshIdToken, access_token: f.state.refreshAccessToken, refresh_token: "synthetic-refresh",
  });

  f.state.replacementRefreshToken = "synthetic-rotated-refresh";
  assert.equal((await f.handler(refresh)).statusCode, 204);
  const rotated = f.memory.items.get(key);
  assert.equal(JSON.parse(rotated.serverTokenBundle).refresh_token, f.state.replacementRefreshToken);
  f.state.replacementRefreshToken = "synthetic-next-refresh";
  assert.equal((await f.handler(refresh)).statusCode, 204);
  assert.deepEqual(f.state.refreshTokensUsed, ["synthetic-refresh", "synthetic-refresh", "synthetic-rotated-refresh"]);
  const saved = f.memory.items.get(key);
  for (const field of ["createdAt", "authenticatedAt", "absoluteExpiresAt", "idleExpiresAt", "cleanupAfterEpochSeconds",
    "sessionVersion", "sessionIdHash", "cognitoSubjectHash", "csrfTokenHash"]) assert.equal(saved[field], login.item[field]);
  assert.match(saved.tokenRefresh, /^COMPLETE#[a-f0-9]{64}$/);
  assert.deepEqual(JSON.parse((await f.handler(event(CURRENT_SESSION_PATH, "", [login.cookie]))).body),
    { userId: USER_ID, role: "USER" });
});

test("WP-012 refresh rejects unsafe or ineligible requests before contacting Cognito", async () => {
  const f = createFixture();
  const login = await signInSession(f);
  const request = refreshEvent(login);
  assert.equal((await f.handler({ ...request, requestContext: { http: { method: "GET" } } })).statusCode, 404);
  assert.equal((await f.handler({ ...request, headers: { origin: APPLICATION_ORIGIN } })).statusCode, 403);
  assert.equal((await f.handler({ ...request, headers: { ...request.headers, origin: "null" } })).statusCode, 403);
  assert.equal((await f.handler({ ...request, cookies: [] })).statusCode, 401);
  for (const account of [{ ...ACCOUNT, status: "DISABLED" }, { ...ACCOUNT, sessionVersion: 1 }]) {
    f.state.account = account;
    assert.equal((await f.handler(request)).statusCode, 401);
  }
  f.state.account = ACCOUNT;
  f.state.now = CLOCK + 7 * DAY;
  assert.equal((await f.handler(request)).statusCode, 401);
  assert.equal(f.memory.items.get("auth-table\u0000" + login.pk).tokenRefresh, undefined);
  assert.deepEqual(f.state.refreshTokensUsed, []);
});

test("WP-012 a definitively rejected Cognito refresh grant revokes just the affected session", async () => {
  const f = createFixture();
  const failed = await signInSession(f);
  const other = await signInSession(f);
  f.state.refreshResponse = token => Response.json({ error: "invalid_grant", error_description: token }, { status: 400 });
  const reply = await f.handler(refreshEvent(failed));
  assert.equal(reply.statusCode, 401);
  assert.deepEqual(JSON.parse(reply.body), { code: "AUTH_REQUIRED", message: "Authentication required." });
  assert.equal(reply.cookies, undefined);
  assert.ok(!f.memory.items.has("auth-table\u0000" + failed.pk));
  assert.equal((await f.handler(refreshEvent(failed))).statusCode, 401);
  assert.equal((await f.handler(event(CURRENT_SESSION_PATH, "", [other.cookie]))).statusCode, 200);
  assert.deepEqual(f.state.refreshTokensUsed, ["synthetic-refresh"]);
});

test("WP-012 an uncertain refresh is redacted and cannot replay the same grant", async t => {
  const f = createFixture();
  const login = await signInSession(f);
  const log = t.mock.method(console, "log", () => {});
  const warn = t.mock.method(console, "warn", () => {});
  const error = t.mock.method(console, "error", () => {});
  f.state.refreshResponse = token => { throw new Error([token, login.identifier, login.csrfToken, f.state.lastToken].join(" ")); };
  const reply = await f.handler(refreshEvent(login));
  assert.equal(reply.statusCode, 503);
  assert.deepEqual(JSON.parse(reply.body), { code: "SESSION_UNAVAILABLE", message: "Session unavailable." });
  assert.equal(reply.cookies, undefined);
  assert.equal(log.mock.callCount() + warn.mock.callCount() + error.mock.callCount(), 0);
  assert.match(f.memory.items.get("auth-table\u0000" + login.pk).tokenRefresh, /^PENDING#[a-f0-9]{64}$/);
  assert.equal((await f.handler(refreshEvent(login))).statusCode, 409);
  assert.equal((await f.handler(event(CURRENT_SESSION_PATH, "", [login.cookie]))).statusCode, 200);
  assert.deepEqual(f.state.refreshTokensUsed, ["synthetic-refresh"]);
});

test("WP-012 mismatched refreshed Cognito credentials never replace the stored bundle", async () => {
  for (const override of [{ refreshIdClaims: { sub: "wrong-subject" } },
    { refreshAccessClaims: { client_id: "wrong-client" } }, { replacementRefreshToken: "" }]) {
    const f = createFixture();
    const login = await signInSession(f);
    Object.assign(f.state, override);
    assert.equal((await f.handler(refreshEvent(login))).statusCode, 503);
    const stored = f.memory.items.get("auth-table\u0000" + login.pk);
    assert.equal(stored.serverTokenBundle, login.item.serverTokenBundle);
    assert.match(stored.tokenRefresh, /^PENDING#/);
  }
});

test("WP-012 concurrent refresh and idle activity preserve a single replacement token", async () => {
  const f = createFixture();
  const login = await signInSession(f);
  const refresh = refreshEvent(login);
  const upstreamReached = Promise.withResolvers();
  const finishUpstream = Promise.withResolvers();
  f.state.refreshResponse = async () => {
    upstreamReached.resolve();
    await finishUpstream.promise;
  };
  f.state.replacementRefreshToken = "synthetic-rotated-once";
  const first = f.handler(refresh);
  await upstreamReached.promise;
  try {
    assert.equal((await f.handler(refresh)).statusCode, 409);
    f.state.beforeSessionOperation = async (operation, input) => {
      if (operation !== "PutItem" || !input.Item?.tokenRefresh?.startsWith("COMPLETE#")) return;
      f.state.beforeSessionOperation = undefined;
      f.state.now += 1000;
      assert.equal((await f.handler(event(CURRENT_SESSION_PATH, "", [login.cookie]))).statusCode, 200);
    };
  } finally {
    finishUpstream.resolve();
  }
  assert.equal((await first).statusCode, 204);
  const saved = f.memory.items.get("auth-table\u0000" + login.pk);
  assert.equal(saved.lastActivityAt, timestamp(1000));
  assert.equal(JSON.parse(saved.serverTokenBundle).refresh_token, "synthetic-rotated-once");
  assert.deepEqual(f.state.refreshTokensUsed, ["synthetic-refresh"]);
});

test("WP-012 refresh cannot restore a session revoked or expired during the upstream exchange", async () => {
  for (const end of ["logout", "global-logout", "expiry"]) {
    const f = await createGlobalLogoutFixture();
    const login = await signInSession(f);
    const key = "auth-table\u0000" + login.pk;
    f.state.refreshResponse = async () => {
      if (end === "expiry") {
        f.state.now = CLOCK + 7 * DAY;
      } else {
        const request = end === "logout" ? logoutEvent(login.cookie, login.csrfToken) : globalLogoutEvent(login);
        assert.equal((await f.handler(request)).statusCode, 204);
      }
    };
    assert.equal((await f.handler(refreshEvent(login))).statusCode, 401);
    if (end === "logout") assert.ok(!f.memory.items.has(key));
    else assert.equal(f.memory.items.get(key).serverTokenBundle, login.item.serverTokenBundle);
    assert.equal((await f.handler(event(CURRENT_SESSION_PATH, "", [login.cookie]))).statusCode, 401);
  }
});

test("WP-012 logout between the refresh check and write cannot restore authorization", async () => {
  for (const global of [false, true]) {
    const f = await createGlobalLogoutFixture();
    const login = await signInSession(f);
    f.state.beforeSessionOperation = async (operation, input) => {
      if (operation !== "PutItem" || !input.Item?.tokenRefresh?.startsWith("COMPLETE#")) return;
      f.state.beforeSessionOperation = undefined;
      const revoke = global ? globalLogoutEvent(login) : logoutEvent(login.cookie, login.csrfToken);
      assert.equal((await f.handler(revoke)).statusCode, 204);
    };
    assert.equal((await f.handler(refreshEvent(login))).statusCode, 401);
    const stored = f.memory.items.get("auth-table\u0000" + login.pk);
    assert.equal(stored?.sessionVersion, global ? 0 : undefined);
    assert.equal((await f.accounts.getAccount(USER_ID)).sessionVersion, global ? 1 : 0);
    assert.equal((await f.handler(event(CURRENT_SESSION_PATH, "", [login.cookie]))).statusCode, 401);
  }
});

test("WP-012 verified reauthentication rotates only the initiating session and bounds freshness by Cognito auth_time", async () => {
  const f = await createReauthenticationFixture();
  f.state.claims.auth_time = NOW_SECONDS;
  const login = await signInSession(f);
  const unrelated = await signInSession(f);
  const credentials = { sessionIdentifier: login.identifier, csrfToken: login.csrfToken };
  assert.deepEqual(await f.applicationSessions.requireFreshMutation(credentials), { failure: "fresh-auth-required" });
  assert.equal((await f.handler(refreshEvent(login))).statusCode, 204);
  assert.deepEqual(await f.applicationSessions.requireFreshMutation(credentials), { failure: "fresh-auth-required" });

  f.state.now = CLOCK + 90_000;
  const start = await startReauthentication(f, login);
  assert.equal(start.url.origin, DOMAIN);
  assert.equal(start.url.pathname, "/oauth2/authorize");
  assert.equal(start.url.searchParams.get("prompt"), "login");
  assert.equal(start.url.searchParams.get("redirect_uri"), DEV_COGNITO_LOGIN.callbackUrl);
  assert.equal(start.url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(start.reply.headers["Cache-Control"], "no-store");
  const transaction = f.memory.items.get("auth-table\u0000" + authTransactionKey(start.state));
  assert.equal(transaction.reauthSessionHash, login.item.sessionIdHash);
  assert.ok(!JSON.stringify(transaction).includes(login.identifier));

  setFreshProviderProof(f);
  const authTime = f.state.now;
  f.state.now += 1000;
  const rotated = await f.handler(start.callback);
  assert.equal(rotated.statusCode, 303);
  assert.equal(rotated.headers.Location, "/");
  assert.equal(rotated.body, "");
  assert.match(rotated.cookies[0], /^__Host-shelfstate-v4-auth-binding=; Path=\/; Max-Age=0;/);
  assert.match(rotated.cookies[1], /Max-Age=2591907; Secure; HttpOnly; SameSite=Lax$/);
  assert.match(rotated.cookies[2], /Max-Age=2591907; Secure; SameSite=Lax$/);
  const cookie = rotated.cookies[1].split(";")[0];
  const nextIdentifier = cookie.slice(SESSION_COOKIE.length + 1);
  const nextCsrf = rotated.cookies[2].split(";")[0].slice(CSRF_COOKIE.length + 1);
  assert.notEqual(nextIdentifier, login.identifier);
  assert.notEqual(nextCsrf, login.csrfToken);
  assert.ok(!JSON.stringify(rotated).includes(f.state.lastToken));
  const stored = f.memory.items.get("auth-table\u0000" + sessionKey(nextIdentifier));
  assert.equal(stored.freshAuthenticatedAt, new Date(authTime).toISOString());
  const deadline = authTime + FRESH_AUTH_MILLISECONDS;
  assert.equal(stored.freshAuthExpiresAt, new Date(deadline).toISOString());
  for (const field of ["createdAt", "idleExpiresAt", "absoluteExpiresAt", "sessionVersion", "cleanupAfterEpochSeconds"]) {
    assert.equal(stored[field], login.item[field]);
  }
  assert.equal(stored.tokenRefresh, undefined);
  assert.equal(f.memory.items.has("auth-table\u0000" + login.pk), false);
  assert.equal((await f.handler(event(CURRENT_SESSION_PATH, "", [login.cookie]))).statusCode, 401);
  assert.equal((await f.handler(event(CURRENT_SESSION_PATH, "", [unrelated.cookie]))).statusCode, 200);
  assert.deepEqual(await f.applicationSessions.requireFreshMutation({ ...credentials, sessionIdentifier: nextIdentifier }), { failure: "forbidden" });
  const proof = { sessionIdentifier: nextIdentifier, csrfToken: nextCsrf };
  f.state.now = deadline - 1;
  assert.deepEqual(await f.applicationSessions.requireFreshMutation(proof), { principal: { userId: USER_ID, role: "USER", sessionVersion: 0 } });
  f.state.now = deadline;
  assert.deepEqual(await f.applicationSessions.requireFreshMutation(proof), { failure: "fresh-auth-required" });
  assert.equal((await f.handler(event(CURRENT_SESSION_PATH, "", [cookie]))).statusCode, 200);
  const exchanges = f.state.calls.filter(call => call === "token").length;
  assertFailure(await f.handler(start.callback));
  assert.equal(f.state.calls.filter(call => call === "token").length, exchanges);
});

test("WP-012 reauthentication initiation requires the current session, exact Origin and CSRF", async () => {
  const f = await createReauthenticationFixture();
  const login = await signInSession(f);
  const request = reauthenticateEvent(login);
  const writes = f.memory.calls.filter(({ operation }) => operation === "PutItem").length;
  assert.equal((await f.handler({ ...request, cookies: [] })).statusCode, 401);
  assert.equal((await f.handler({ ...request, headers: { origin: APPLICATION_ORIGIN } })).statusCode, 403);
  assert.equal((await f.handler({ ...request, headers: { ...request.headers, origin: "null" } })).statusCode, 403);
  assert.equal((await f.handler({ ...request, requestContext: { http: { method: "GET" } } })).statusCode, 404);
  assert.equal(f.memory.calls.filter(({ operation }) => operation === "PutItem").length, writes);
});

test("WP-012 rejects a mismatched subject and missing, stale, future or already expired Cognito freshness evidence", async () => {
  for (const scenario of ["subject", "missing", "stale", "future", "expired"]) {
    const f = await createReauthenticationFixture();
    const login = await signInSession(f);
    const start = await startReauthentication(f, login);
    const overrides = {
      subject: { sub: "another-cognito-subject" }, missing: { auth_time: undefined },
      stale: { auth_time: NOW_SECONDS }, future: { auth_time: NOW_SECONDS + 3 }, expired: {},
    };
    setFreshProviderProof(f, overrides[scenario]);
    if (scenario === "expired") {
      f.state.now += FRESH_AUTH_MILLISECONDS;
      f.state.claims.iat = Math.floor(f.state.now / 1000);
      f.state.claims.exp = f.state.claims.iat + 600;
    }
    assertFailure(await f.handler(start.callback));
    assert.equal(f.memory.items.get("auth-table\u0000" + login.pk).freshAuthenticatedAt, undefined);
    assert.ok(!f.memory.calls.some(({ operation }) => operation === "TransactWriteItems"));
  }
});

test("WP-012 rejects expired transactions, mismatched session cookies, and revoked sessions before exchanging the code", async () => {
  for (const scenario of ["transaction-expired", "wrong-session", "current-logout", "global-logout"]) {
    const f = await createReauthenticationFixture();
    const login = await signInSession(f);
    const other = await signInSession(f);
    const start = await startReauthentication(f, login);
    const issued = f.state.calls.filter(call => call === "token").length;
    if (scenario === "transaction-expired") f.state.now += 600_000;
    if (scenario === "wrong-session") start.callback.cookies[1] = other.cookie;
    if (scenario === "current-logout" || scenario === "global-logout") {
      const revoke = scenario === "current-logout" ? logoutEvent(login.cookie, login.csrfToken) : globalLogoutEvent(login);
      assert.equal((await f.handler(revoke)).statusCode, 204);
    }
    assertFailure(await f.handler(start.callback));
    assert.equal(f.state.calls.filter(call => call === "token").length, issued);
    assert.ok(!f.memory.calls.some(({ operation }) => operation === "TransactWriteItems"));
  }
});

test("WP-012 concurrent current and global logout prevent reauthentication from issuing usable credentials", async () => {
  for (const global of [false, true]) {
    const f = await createReauthenticationFixture();
    const login = await signInSession(f);
    const start = await startReauthentication(f, login);
    setFreshProviderProof(f);
    f.state.beforeSessionOperation = async operation => {
      if (operation !== "TransactWriteItems") return;
      f.state.beforeSessionOperation = undefined;
      const revoke = global ? globalLogoutEvent(login) : logoutEvent(login.cookie, login.csrfToken);
      assert.equal((await f.handler(revoke)).statusCode, 204);
    };
    assertFailure(await f.handler(start.callback));
    assert.ok(!f.memory.items.has("auth-table\u0000" + login.pk));
    const replacements = [...f.memory.items.values()].filter(item => item.itemType === "Session");
    assert.equal(replacements.length, global ? 1 : 0);
    if (global) {
      assert.equal(replacements[0].sessionVersion, 0);
      assert.equal((await f.accounts.getAccount(USER_ID)).sessionVersion, 1);
    }
  }
});

test("WP-012 does not issue a session after account resolution crosses the OAuth deadline", async () => {
  const f = createFixture({ resolveAccount: async () => {
    f.state.now += 10 * 60 * 1000;
    return ACCOUNT;
  } });
  const flow = await f.start();
  assertFailure(await f.handler(flow.callback()));
  assertFailure(await f.handler(flow.callback()));
  assert.deepEqual(f.state.calls, ["token", "jwks"]);
  assert.ok(![...f.memory.items.values()].some(item => item.itemType === "Session"));
});

test("WP-012 refuses unknown, malformed, ambiguous, expired and revoked sessions", async () => {
  const f = createFixture();
  const { cookie, pk } = await signInSession(f);
  const current = event(CURRENT_SESSION_PATH, "", [cookie]);
  const expectUnauthorized = async request => {
    const reply = await f.handler(request);
    assert.equal(reply.statusCode, 401);
    assert.equal(reply.headers["Cache-Control"], "no-store");
    assert.deepEqual(JSON.parse(reply.body), { code: "AUTH_REQUIRED", message: "Authentication required." });
    assert.equal(reply.cookies, undefined);
  };
  for (const cookies of [[], [SESSION_COOKIE + "=invalid"], [SESSION_COOKIE + "=" + generateOpaqueIdentifier()],
    [cookie, cookie], [cookie + "; " + cookie]]) {
    await expectUnauthorized({ ...current, cookies });
  }
  assert.equal((await f.handler({ ...current, requestContext: { http: { method: "POST" } } })).statusCode, 404);
  for (const site of ["same-site", "cross-site"]) {
    await expectUnauthorized({ ...current, headers: { "sec-fetch-site": site } });
  }
  for (const account of [undefined, { ...ACCOUNT, status: "DISABLED" }, { ...ACCOUNT, status: "PENDING_DELETION" },
    { ...ACCOUNT, sessionVersion: ACCOUNT.sessionVersion + 1 }]) {
    f.state.account = account;
    await expectUnauthorized(current);
  }
  f.state.account = ACCOUNT;
  f.state.now = CLOCK + 7 * DAY - 1;
  f.state.accountReadDelay = 1;
  await expectUnauthorized(current);
  f.state.accountReadDelay = 0;
  await expectUnauthorized(current);
  assert.ok(f.memory.items.has("auth-table\u0000" + pk));

  f.state.now = CLOCK + DAY;
  f.state.beforeSessionOperation = async (operation, input) => {
    if (operation === "PutItem") await f.memory.execute("DeleteItem", {
      TableName: input.TableName, Key: { pk: input.Item.pk },
    });
  };
  await expectUnauthorized(current);
  assert.ok(!f.memory.items.has("auth-table\u0000" + pk));
});

test("WP-012 activity renews idle expiry up to the fixed absolute boundary", async () => {
  const f = createFixture();
  const { cookie, pk } = await signInSession(f);
  const current = event(CURRENT_SESSION_PATH, "", [cookie]);
  for (const day of [6, 12, 18, 24, 29]) {
    f.state.now = CLOCK + day * DAY;
    assert.equal((await f.handler(current)).statusCode, 200);
    const item = f.memory.items.get("auth-table\u0000" + pk);
    assert.equal(item.idleExpiresAt, timestamp(Math.min(day + 7, 30) * DAY));
    assert.equal(item.absoluteExpiresAt, timestamp(30 * DAY));
  }
  f.state.now = CLOCK + 30 * DAY;
  assert.equal((await f.handler(current)).statusCode, 401);
  assert.equal(f.memory.items.get("auth-table\u0000" + pk).cleanupAfterEpochSeconds, (CLOCK + 30 * DAY) / 1000);
});

test("WP-012 concurrent activity keeps the newer idle expiry", async () => {
  const f = createFixture();
  const { cookie, pk } = await signInSession(f);
  const current = event(CURRENT_SESSION_PATH, "", [cookie]);
  const firstUpdate = Promise.withResolvers();
  const resume = Promise.withResolvers();
  f.state.beforeSessionOperation = async operation => {
    if (operation !== "PutItem") return;
    f.state.beforeSessionOperation = undefined;
    firstUpdate.resolve();
    await resume.promise;
  };
  f.state.now = CLOCK + DAY;
  const first = f.handler(current);
  await firstUpdate.promise;
  f.state.now = CLOCK + DAY + 1000;
  const second = await f.handler(current);
  resume.resolve();
  assert.equal((await first).statusCode, 200);
  assert.equal(second.statusCode, 200);
  const item = f.memory.items.get("auth-table\u0000" + pk);
  assert.equal(item.lastActivityAt, timestamp(DAY + 1000));
  assert.equal(item.idleExpiresAt, timestamp(8 * DAY + 1000));
});

test("WP-012 fails closed and keeps session storage errors out of responses and logs", async t => {
  const f = createFixture();
  const log = t.mock.method(console, "log", () => {});
  const warn = t.mock.method(console, "warn", () => {});
  const error = t.mock.method(console, "error", () => {});
  const flow = await f.start();
  f.state.sessionFailure = "PutItem";
  assertFailure(await f.handler(flow.callback()), 503);
  assertFailure(await f.handler(flow.callback()));
  assert.ok(![...f.memory.items.values()].some(item => item.itemType === "Session"));

  f.state.sessionFailure = undefined;
  const { cookie } = await signInSession(f);
  f.state.sessionFailure = "GetItem";
  const reply = await f.handler(event(CURRENT_SESSION_PATH, "", [cookie]));
  assert.equal(reply.statusCode, 503);
  assert.equal(reply.cookies, undefined);
  assert.deepEqual(JSON.parse(reply.body), { code: "SESSION_UNAVAILABLE", message: "Session unavailable." });
  assert.equal(log.mock.callCount() + warn.mock.callCount() + error.mock.callCount(), 0);
});

test("missing, unknown, malformed, and duplicate state and missing, mismatched, or duplicate cookies cannot claim a transaction", async () => {
  const f = createFixture();
  const flow = await f.start();
  const base = flow.callback();
  for (const testEvent of [
    { ...base, rawQueryString: "code=" + CODE },
    { ...base, rawQueryString: "code=" + CODE + "&state=invalid" },
    { ...base, rawQueryString: "code=" + CODE + "&state=" + generateOpaqueIdentifier() },
    { ...base, rawQueryString: base.rawQueryString + "&state=" + flow.state },
    { ...base, rawQueryString: undefined, queryStringParameters: { code: CODE, state: flow.state } },
    { ...base, cookies: [] },
    { ...base, cookies: [AUTH_BINDING_COOKIE + "=" + generateOpaqueIdentifier()] },
    { ...base, cookies: [flow.cookie, flow.cookie] },
    { ...base, cookies: [flow.cookie + "; " + flow.cookie] },
  ]) {
    assertFailure(await f.handler(testEvent));
  }
  assert.equal(f.memory.calls.filter(({ operation }) => operation === "UpdateItem").length, 0);
  assert.deepEqual(f.state.calls, []);
  assert.equal([...f.memory.items.values()][0].status, "PENDING");
});

test("expired transactions fail at the exact application deadline, including when the item is still in DynamoDB", async () => {
  const f = createFixture();
  const flow = await f.start();
  f.state.now += 600000;
  assertFailure(await f.handler(flow.callback()));
  assert.equal([...f.memory.items.values()][0].status, "PENDING");
  assert.deepEqual(f.state.calls, []);
});

test("a claim or key lookup that crosses expiry leaves the transaction used with no identity handoff", async () => {
  for (const stage of ["claim", "jwks"]) {
    const f = createFixture();
    const flow = await f.start();
    f.state.now += 599999;
    f.state.claims = { iat: NOW_SECONDS + 599, exp: NOW_SECONDS + 1200 };
    if (stage === "claim") f.state.claimDelay = 1;
    else f.state.jwksDelay = 1;

    assertFailure(await f.handler(flow.callback()));
    assert.deepEqual(f.state.calls, stage === "claim" ? [] : ["token", "jwks"]);
    const item = [...f.memory.items.values()][0];
    assert.equal(item.status, "USED");
    assert.equal(Object.hasOwn(item, "pkceVerifier"), false);
  }
});

test("a Cognito denial, missing or duplicate code, malformed input, wrong code, and provider failures are terminal", async () => {
  for (const kind of ["denied", "missing", "duplicate", "malformed", "wrong code", "other PKCE attempt", "provider failure", "oversize", "stored return"]) {
    const f = createFixture();
    const flow = await f.start();
    const attempt = flow.callback();
    if (kind === "denied") attempt.rawQueryString = "error=access_denied&error_description=untrusted&state=" + flow.state;
    if (kind === "missing") attempt.rawQueryString = "state=" + flow.state;
    if (kind === "duplicate") attempt.rawQueryString += "&code=" + CODE;
    if (kind === "malformed") attempt.rawQueryString = "code=%GG&state=" + flow.state;
    if (kind === "wrong code") attempt.rawQueryString = "code=substituted-code&state=" + flow.state;
    if (kind === "other PKCE attempt") {
      const other = createFixture();
      const second = await other.start();
      f.state.grant = { nonce: second.url.searchParams.get("nonce"), challenge: second.url.searchParams.get("code_challenge") };
    }
    if (kind === "provider failure") f.state.providerFailure = true;
    if (kind === "oversize") f.state.oversize = true;
    if (kind === "stored return") [...f.memory.items.values()][0].returnPath = "/unapproved";
    assertFailure(await f.handler(attempt));
    const item = [...f.memory.items.values()][0];
    assert.equal(item.status, "USED", kind);
    assert.equal(Object.hasOwn(item, "pkceVerifier"), false, kind);
    assertFailure(await f.handler(flow.callback()));
    const exchanges = f.state.calls.filter((call) => call === "token").length;
    assert.equal(exchanges, ["wrong code", "other PKCE attempt", "provider failure", "oversize"].includes(kind) ? 1 : 0, kind);
  }
});

test("two concurrent bound callbacks can claim the same item but only one can exchange the code", async () => {
  const f = createFixture();
  const flow = await f.start();
  const results = await Promise.all([f.handler(flow.callback()), f.handler(flow.callback())]);
  assert.deepEqual(results.map((result) => result.statusCode).sort(), [303, 400]);
  assertFailure(results.find(({ statusCode }) => statusCode === 400));
  assert.equal(f.state.calls.filter((call) => call === "token").length, 1);
  assert.equal(f.memory.calls.filter(({ operation }) => operation === "UpdateItem").length, 2);
});

test("server-side OIDC validation rejects signature, issuer, client, time, nonce, and token-type failures", async () => {
  const mutations = [
    { iss: ISSUER + "_Wrong" }, { aud: "other-client" }, { aud: [CONFIG.clientId] },
    { exp: NOW_SECONDS }, { exp: undefined }, { exp: NOW_SECONDS + 2.5 },
    { iat: undefined }, { iat: NOW_SECONDS + 6 }, { iat: NOW_SECONDS - 6 },
    { nbf: NOW_SECONDS + 10 }, { nonce: generateOpaqueIdentifier() }, { nonce: undefined },
    { token_use: "access" }, { sub: undefined },
  ];
  for (const claims of mutations) {
    const f = createFixture();
    const flow = await f.start();
    f.state.claims = claims;
    assertFailure(await f.handler(flow.callback()));
    assertFailure(await f.handler(flow.callback()));
  }

  const badSignature = createFixture();
  const flow = await badSignature.start();
  badSignature.state.signingKey = keyB.privateKey;
  assertFailure(await badSignature.handler(flow.callback()));
  assert.deepEqual(badSignature.state.calls, ["token", "jwks"]);
});

test("remote JWKS refreshes for a rotated signing key at the same pinned issuer", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: CLOCK });
  const f = createFixture();
  const first = await f.start();
  const accepted = await f.handler(first.callback());
  assert.equal(accepted.statusCode, 303);

  t.mock.timers.tick(5001);
  f.state.jwks = [publicB];
  f.state.signingKey = keyB.privateKey;
  f.state.kid = "key-b";
  const second = await f.start();
  assert.equal((await f.handler(second.callback())).statusCode, 303);
  assert.deepEqual(f.state.calls, ["token", "jwks", "token", "jwks"]);

  f.state.signingKey = keyA.privateKey;
  f.state.kid = "key-a";
  const old = await f.start();
  assertFailure(await f.handler(old.callback()));
});

test("terminal response handling doesn't log or serialize provider and persistence errors", async (t) => {
  const f = createFixture();
  const log = t.mock.method(console, "log", () => {});
  const warn = t.mock.method(console, "warn", () => {});
  const error = t.mock.method(console, "error", () => {});

  const flow = await f.start();
  f.state.providerFailure = true;
  const failed = await f.handler(flow.callback());
  assertFailure(failed);
  assert.equal(log.mock.callCount() + warn.mock.callCount() + error.mock.callCount(), 0);

  const unavailable = createOAuthHandlers({
    provider: createCognitoOAuth(CONFIG),
    resolveAccount: async () => ACCOUNT,
    authTransactions: {
      async createAuthTransaction(item) { throw new Error(item.pkceVerifier); },
      async consumeAuthTransaction(input) { throw new Error(input.browserBinding); },
    },
  });
  assertFailure(await unavailable.handler(event(LOGIN_PATH)), 503);
  assertFailure(await unavailable.handler(flow.callback()));

  const provisionFailure = createFixture({ resolveAccount: async () => { throw new Error("private provisioning error"); } });
  const inviteLogin = await provisionFailure.start();
  assertFailure(await provisionFailure.handler(inviteLogin.callback()));
  assert.equal([...provisionFailure.memory.items.values()][0].status, "USED");
  assertFailure(await provisionFailure.handler(inviteLogin.callback()));
  assert.deepEqual(provisionFailure.state.calls, ["token", "jwks"]);
  assert.equal(log.mock.callCount() + warn.mock.callCount() + error.mock.callCount(), 0);
});

test("the Lambda routes verified OAuth through provisioning, session authorization, refresh and both protected logouts", async (t) => {
  const f = createFixture();
  const fixedNow = Math.floor(Date.now() / 1000);
  f.state.claims = { iat: fixedNow, exp: fixedNow + 300 };
  const commands = {
    DeleteCommand: "DeleteItem", GetCommand: "GetItem", PutCommand: "PutItem",
    UpdateCommand: "UpdateItem", TransactWriteCommand: "TransactWriteItems",
  };
  t.mock.method(DynamoDBDocumentClient.prototype, "send", (command) =>
    f.memory.execute(commands[command.constructor.name], command.input));
  t.mock.method(globalThis, "fetch", f.request);
  const env = {
    SHELFSTATE_COGNITO_USER_POOL_ID: CONFIG.userPoolId,
    SHELFSTATE_COGNITO_CLIENT_ID: CONFIG.clientId,
    SHELFSTATE_COGNITO_MANAGED_LOGIN_PREFIX: CONFIG.managedLoginPrefix,
    SHELFSTATE_SESSION_AUTH_TABLE: "shelfstate-v4-dev-session-auth",
    SHELFSTATE_IDENTITY_ACCOUNT_TABLE: IDENTITY_TABLE,
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    const smoke = await lambdaHandler({
      version: "2.0",
      rawPath: "/__runtime_smoke__",
      requestContext: { http: { method: "GET" } },
    });
    assert.equal(smoke.statusCode, 404);
    assert.deepEqual(JSON.parse(smoke.body), { code: "NOT_FOUND", message: "Not found." });
    assert.equal(smoke.cookies, undefined);
    assert.equal(smoke.headers.Location, undefined);
    assert.deepEqual(f.memory.calls, []);
    assert.deepEqual(f.state.calls, []);
    assert.equal((await lambdaHandler(event("/api/v1/health"))).statusCode, 404);
    const invitation = createInvitation({
      email: EMAIL, invitationId: INVITATION_ID,
      createdAt: new Date(Date.now() - 10000).toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString(),
    });
    await f.memory.execute("PutItem", { Item: invitation, TableName: IDENTITY_TABLE });
    f.memory.calls.length = 0;
    const start = await lambdaHandler(event(LOGIN_PATH));
    assert.equal(start.statusCode, 303);
    assert.equal(f.memory.calls.length, 1);
    const url = new URL(start.headers.Location);
    f.state.grant = { challenge: url.searchParams.get("code_challenge"), nonce: url.searchParams.get("nonce") };
    const query = new URLSearchParams({ code: CODE, state: url.searchParams.get("state") }).toString();
    const finished = await lambdaHandler(event(CALLBACK_PATH, query, [start.cookies[0].split(";")[0]]));
    assert.equal(finished.statusCode, 303);
    assert.equal(finished.body, "");
    assert.equal(finished.cookies[0], AUTH_BINDING_COOKIE + "=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax");
    assert.deepEqual(f.memory.calls.map(({ operation }) => operation), [
      "PutItem", "GetItem", "UpdateItem", "GetItem", "GetItem", "TransactWriteItems", "GetItem", "GetItem", "PutItem",
    ]);
    assert.ok(f.memory.calls.slice(0, 3).every(({ input }) => input.TableName === env.SHELFSTATE_SESSION_AUTH_TABLE
      && (input.Key?.pk ?? input.Item.pk).startsWith("AUTH_TRANSACTION#")));
    const provision = f.memory.calls[5].input.TransactItems;
    assert.deepEqual(provision.map(part => Object.values(part)[0].TableName), Array(3).fill(IDENTITY_TABLE));
    assert.equal(provision[0].Put.Item.role, "USER");
    assert.equal(provision[1].Put.Item.userId, provision[0].Put.Item.userId);
    assert.equal(provision[2].Update.Key.pk, invitation.pk);
    assert.ok(!JSON.stringify(finished).includes(provision[0].Put.Item.userId));
    const cookie = finished.cookies[1].split(";")[0];
    const current = await lambdaHandler(event(CURRENT_SESSION_PATH, "", [cookie]));
    assert.equal(current.statusCode, 200);
    assert.deepEqual(JSON.parse(current.body), { userId: provision[0].Put.Item.userId, role: "USER" });
    assert.ok(f.memory.calls.filter(({ operation }) => operation === "GetItem").every(({ input }) => input.ConsistentRead));
    const csrfCookie = finished.cookies[2].split(";")[0];
    const csrfToken = csrfCookie.slice(CSRF_COOKIE.length + 1);
    f.state.now = Date.now();
    assert.equal((await lambdaHandler(refreshEvent({ cookie, csrfToken }))).statusCode, 204);
    assert.deepEqual(f.state.refreshTokensUsed, ["synthetic-refresh"]);
    assert.equal((await lambdaHandler(logoutEvent(cookie, csrfToken))).statusCode, 204);
    const revoke = f.memory.calls.at(-1);
    assert.equal(revoke.operation, "DeleteItem");
    assert.equal(revoke.input.TableName, env.SHELFSTATE_SESSION_AUTH_TABLE);
    assert.equal(revoke.input.Key.pk, sessionKey(cookie.slice(SESSION_COOKIE.length + 1)));
    assert.equal((await lambdaHandler(event(CURRENT_SESSION_PATH, "", [cookie]))).statusCode, 401);
    assertFailure(await lambdaHandler(event(CALLBACK_PATH, query, [start.cookies[0].split(";")[0]])));

    const next = await lambdaHandler(event(LOGIN_PATH));
    const nextUrl = new URL(next.headers.Location);
    f.state.grant = { challenge: nextUrl.searchParams.get("code_challenge"), nonce: nextUrl.searchParams.get("nonce") };
    const nextQuery = new URLSearchParams({ code: CODE, state: nextUrl.searchParams.get("state") }).toString();
    const nextLogin = await lambdaHandler(event(CALLBACK_PATH, nextQuery, [next.cookies[0].split(";")[0]]));
    assert.equal(nextLogin.statusCode, 303);
    const nextCookie = nextLogin.cookies[1].split(";")[0];
    const nextToken = nextLogin.cookies[2].split(";")[0].slice(CSRF_COOKIE.length + 1);
    assert.equal((await lambdaHandler(globalLogoutEvent({ cookie: nextCookie, csrfToken: nextToken }))).statusCode, 204);
    const globalRevoke = f.memory.calls.at(-1);
    assert.equal(globalRevoke.operation, "UpdateItem");
    assert.equal(globalRevoke.input.TableName, IDENTITY_TABLE);
    assert.equal(globalRevoke.input.Key.pk, accountKey(provision[0].Put.Item.userId));
    assert.equal((await lambdaHandler(event(CURRENT_SESSION_PATH, "", [nextCookie]))).statusCode, 401);
    assert.equal(f.memory.calls.filter(({ operation }) => operation === "TransactWriteItems").length, 1);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

async function validatedIdentity(claims = {}) {
  const fixture = createFixture();
  fixture.state.claims = claims;
  const flow = await fixture.start();
  return (await fixture.complete(flow.callback())).externalIdentity;
}

function accountFixture() {
  const memory = createMemoryPort();
  const repository = createIdentityAccountRepository({ execute: memory.execute, tableName: IDENTITY_TABLE });
  const resolve = createAccountProvisioner({ repository, issuer: ISSUER, now: () => new Date(CLOCK) });
  const seed = async Item => memory.execute("PutItem", { Item, TableName: IDENTITY_TABLE });
  const count = type => [...memory.items.values()].filter(item => item.itemType === type).length;
  const transactions = () => memory.calls.filter(({ operation }) => operation === "TransactWriteItems");
  return { memory, repository, resolve, seed, count, transactions };
}

function invitation(overrides = {}) {
  return createInvitation({
    email: EMAIL, invitationId: INVITATION_ID, createdAt: timestamp(-60000), expiresAt: timestamp(60000), ...overrides,
  });
}

test("WP-011 verifies the issuing provider and creates one server-owned USER from a normalized invitation", async () => {
  const f = accountFixture();
  const fixtureInvite = invitation({ email: " SYNTHETIC@EXAMPLE.INVALID " });
  await f.seed(fixtureInvite);
  const identity = await validatedIdentity({ email: "Synthetic@EXAMPLE.INVALID", role: "ADMIN", userId: USER_ID });
  await assert.rejects(f.resolve({ ...identity, role: "ADMIN", userId: USER_ID }), /Unable to resolve account/);
  await assert.rejects(createAccountProvisioner({
    repository: f.repository, issuer: ISSUER.replace("TestPool", "OtherPool"),
  })(identity), /Unable to resolve account/);
  const account = await f.resolve(identity);
  assert.notEqual(account.userId, USER_ID);
  assert.match(account.userId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(account, { userId: account.userId, role: "USER", status: "ACTIVE", sessionVersion: 0 });
  assert.equal((await f.repository.getIdentityMap(SUBJECT)).issuer, ISSUER);
  assert.equal((await f.repository.getAccount(account.userId)).createdAt, timestamp(0));
  const used = await f.repository.getInvitation(EMAIL);
  assert.deepEqual(used, {
    ...fixtureInvite, status: "CONSUMED", consumedAt: timestamp(0), consumedBy: account.userId,
  });
  assert.ok(!JSON.stringify([...f.memory.items.values()]).toLowerCase().includes(EMAIL));
  assert.equal(f.transactions().length, 1);
  const [{ Put: user }, { Put: map }, { Update: consume }] = f.transactions()[0].input.TransactItems;
  assert.equal(user.ConditionExpression, "attribute_not_exists(#pk)");
  assert.equal(map.ConditionExpression, "attribute_not_exists(#pk)");
  assert.equal(consume.ConditionExpression, "#type = :type AND #version = :version AND #id = :id AND #email = :email"
    + " AND #status = :pending AND #created = :issued AND #expiry = :expiry AND #created <= :now AND #expiry > :now");
  assert.equal(consume.UpdateExpression, "SET #status = :consumed, #consumedAt = :now, #consumedBy = :user");
  assert.ok(f.memory.calls.filter(x => x.operation === "GetItem").every(({ input }) => input.ConsistentRead === true));
});

test("WP-011 repeated and concurrent provisioning converges on one authoritative mapping", async () => {
  const f = accountFixture();
  await f.seed(invitation());
  const identity = await validatedIdentity();
  const [first, racing] = await Promise.all([f.resolve(identity), f.resolve(identity)]);
  assert.deepEqual(first, racing);
  assert.deepEqual(await f.resolve(identity), first);
  assert.equal(f.transactions().length, 2);
  assert.equal(f.count("Account"), 1);
  assert.equal(f.count("IdentityMap"), 1);
  assert.equal((await f.repository.getInvitation(EMAIL)).consumedBy, first.userId);
  const returning = await validatedIdentity({ email: "changed@example.invalid", email_verified: false, role: "ADMIN" });
  assert.deepEqual(await f.resolve(returning), first);
  assert.equal(f.transactions().length, 2);
});

test("WP-011 a different subject cannot claim a shared invitation or inherit an earlier account", async () => {
  const f = accountFixture();
  await f.seed(invitation());
  const first = await validatedIdentity();
  const second = await validatedIdentity({ sub: "second-cognito-subject" });
  const race = await Promise.allSettled([f.resolve(first), f.resolve(second)]);
  assert.equal(race.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(race.filter(result => result.status === "rejected").length, 1);
  const winnerIndex = race.findIndex(result => result.status === "fulfilled");
  const lost = [first, second][1 - winnerIndex];
  const original = race[winnerIndex].value;
  assert.equal(f.count("Account"), 1);
  assert.equal(await f.repository.getIdentityMap(lost.subject), undefined);
  await assert.rejects(f.resolve(lost), /Unable to resolve account/);

  // A later, separately approved invitation can create a distinct account.
  await f.memory.execute("DeleteItem", { Key: { pk: invitationKey(EMAIL) }, TableName: IDENTITY_TABLE });
  await f.seed(invitation({ invitationId: "33333333-3333-4333-8333-333333333333" }));
  const later = await f.resolve(lost);
  assert.notEqual(later.userId, original.userId);
  assert.equal(f.count("Account"), 2);
});

test("WP-011 missing, expired, revoked, consumed and unverified invitations produce no account writes", async () => {
  const identity = await validatedIdentity();
  const unverified = await validatedIdentity({ email_verified: "true" });
  const invalid = await validatedIdentity({ email: "bad@@example.invalid" });
  assert.equal(normalizeInvitationEmail(" User.Name+Demo@Example.Invalid "), "user.name+demo@example.invalid");
  assert.notEqual(invitationKey("user+demo@example.invalid"), invitationKey("user@example.invalid"));
  assert.notEqual(invitationKey("user.name@example.invalid"), invitationKey("username@example.invalid"));
  const cases = [
    [undefined, identity],
    [invitation({ expiresAt: timestamp(0) }), identity],
    [invitation({ createdAt: timestamp(1) }), identity],
    [{ ...invitation(), status: "REVOKED", revokedAt: timestamp(-1) }, identity],
    [{ ...invitation(), status: "CONSUMED", consumedAt: timestamp(-1), consumedBy: USER_ID }, identity],
    [invitation(), unverified],
    [invitation(), invalid],
  ];
  for (const [invite, candidate] of cases) {
    const f = accountFixture();
    if (invite) await f.seed(invite);
    await assert.rejects(f.resolve(candidate));
    assert.equal(f.transactions().length, 0);
    assert.equal(f.count("IdentityMap") + f.count("Account"), 0);
    if (invite) assert.deepEqual(await f.repository.getInvitation(EMAIL), invite);
  }
});

test("WP-011 rejects disabled, pending-deletion, retired, dangling and issuer-less mappings without re-provisioning", async () => {
  const identity = await validatedIdentity();
  const activeMap = createIdentityMap({ createdAt: timestamp(-10), issuer: ISSUER, subject: SUBJECT, userId: USER_ID });
  const { userId: oldUserId, ...retired } = activeMap;
  const cases = [
    [activeMap, { status: "DISABLED" }],
    [activeMap, { status: "PENDING_DELETION" }],
    [activeMap, undefined],
    [{ ...retired, status: "RETIRED", retiredAt: timestamp(0) }, undefined],
    [createIdentityMap({ createdAt: timestamp(-10), subject: SUBJECT, userId: oldUserId }), {}],
    [{ ...activeMap, issuer: ISSUER.replace("TestPool", "OtherPool") }, {}],
  ];
  for (const [map, fields] of cases) {
    const f = accountFixture();
    await f.seed(invitation());
    await f.seed(map);
    if (fields) await f.seed(createAccount({ createdAt: timestamp(-10), userId: USER_ID, ...fields }));
    f.memory.calls.length = 0;
    await assert.rejects(f.resolve(identity), /Unable to resolve account/);
    assert.ok(!f.memory.calls.some(({ input }) => input.Key?.pk.startsWith("INVITATION#")));
    assert.equal(f.transactions().length, 0);
  }
  const existing = accountFixture();
  await existing.seed(activeMap);
  await existing.seed({ ...createAccount({ createdAt: timestamp(-10), userId: USER_ID, role: "ADMIN" }), sessionVersion: 8 });
  assert.deepEqual(await existing.resolve(identity), { userId: USER_ID, role: "ADMIN", status: "ACTIVE", sessionVersion: 8 });
});

test("WP-011 failed invitation or account conditions roll back all three transaction members", async () => {
  const account = createAccount({ createdAt: timestamp(0), userId: USER_ID });
  const identityMap = createIdentityMap({ createdAt: timestamp(0), issuer: ISSUER, subject: SUBJECT, userId: USER_ID });
  const staleInvitation = invitation();
  const changed = accountFixture();
  await changed.seed(parseInvitation({ ...staleInvitation, status: "REVOKED", revokedAt: timestamp(-1) }));
  await assert.rejects(changed.repository.provisionInvitedAccount({ account, identityMap, invitation: staleInvitation }), PersistenceConflictError);
  assert.equal(await changed.repository.getIdentityMap(SUBJECT), undefined);
  assert.equal(await changed.repository.getAccount(USER_ID), undefined);
  assert.equal((await changed.repository.getInvitation(EMAIL)).status, "REVOKED");

  const collision = accountFixture();
  await collision.seed(staleInvitation);
  await collision.repository.createAccount(account);
  await assert.rejects(collision.repository.provisionInvitedAccount({ account, identityMap, invitation: staleInvitation }), PersistenceConflictError);
  assert.equal(await collision.repository.getIdentityMap(SUBJECT), undefined);
  assert.deepEqual(await collision.repository.getAccount(USER_ID), account);
  assert.deepEqual(await collision.repository.getInvitation(EMAIL), staleInvitation);
});

test("WP-011 recovers the committed account after a transaction conflict and a lost success response", async () => {
  const f = accountFixture();
  await f.seed(invitation());
  const submitted = [];
  const repository = createIdentityAccountRepository({
    tableName: IDENTITY_TABLE,
    async execute(operation, input) {
      if (operation !== "TransactWriteItems") return f.memory.execute(operation, input);
      submitted.push(input);
      if (submitted.length === 1) {
        throw Object.assign(new Error("busy"), {
          name: "TransactionCanceledException", CancellationReasons: [{ Code: "TransactionConflict" }],
        });
      }
      await f.memory.execute(operation, input);
      throw new Error("connection lost after commit");
    },
  });
  const identity = await validatedIdentity();
  const resolve = createAccountProvisioner({ repository, issuer: ISSUER, now: () => new Date(CLOCK) });
  await assert.rejects(resolve(identity), /connection lost after commit/);
  const recovered = await resolve(identity);
  assert.equal(recovered.userId, submitted[0].TransactItems[0].Put.Item.userId);
  assert.equal(recovered.userId, (await repository.getInvitation(EMAIL)).consumedBy);
  assert.equal(submitted.length, 2);
  assert.notEqual(submitted[0].ClientRequestToken, submitted[1].ClientRequestToken);
  assert.equal(f.count("Account"), 1);
  assert.equal(f.count("IdentityMap"), 1);
});

test("the OpenAPI fragment preserves the GET routes and requires cookie, CSRF and Origin for session mutations", async () => {
  const raw = await readFile(new URL("../contracts/oauth.openapi.json", import.meta.url), "utf8");
  const spec = JSON.parse(raw);
  assert.deepEqual(Object.keys(spec.paths), [
    LOGIN_PATH, CALLBACK_PATH, CURRENT_SESSION_PATH, LOGOUT_PATH, GLOBAL_LOGOUT_PATH, SESSION_REFRESH_PATH, REAUTHENTICATE_PATH,
  ]);
  for (const path of [LOGIN_PATH, CALLBACK_PATH, CURRENT_SESSION_PATH]) assert.deepEqual(Object.keys(spec.paths[path]), ["get"]);
  const current = spec.paths[CURRENT_SESSION_PATH].get;
  assert.deepEqual(current.security, [{ applicationSession: [] }]);
  assert.equal(spec.components.securitySchemes.applicationSession.name, SESSION_COOKIE);
  assert.deepEqual(Object.keys(current.responses), ["200", "401", "503"]);
  assert.deepEqual(Object.keys(current.responses["200"].content["application/json"].schema.properties), ["userId", "role"]);
  assert.deepEqual(Object.keys(spec.paths[LOGOUT_PATH]), ["post"]);
  const logout = spec.paths[LOGOUT_PATH].post;
  assert.deepEqual(logout.security, [{ applicationSession: [], sessionCsrf: [] }]);
  assert.equal(spec.components.securitySchemes.sessionCsrf.name.toLowerCase(), CSRF_HEADER);
  assert.equal(logout.parameters[0].name, "Origin");
  assert.equal(logout.parameters[0].required, true);
  assert.equal(logout.parameters[0].schema.const, APPLICATION_ORIGIN);
  assert.deepEqual(Object.keys(logout.responses), ["204", "401", "403", "503"]);
  assert.deepEqual(Object.keys(spec.paths[GLOBAL_LOGOUT_PATH]), ["post"]);
  const globalLogout = spec.paths[GLOBAL_LOGOUT_PATH].post;
  assert.deepEqual(globalLogout.security, logout.security);
  assert.deepEqual(globalLogout.parameters, [{ $ref: "#/paths/~1api~1v1~1auth~1logout/post/parameters/0" }]);
  assert.deepEqual(Object.keys(globalLogout.responses), ["204", "401", "403", "503"]);
  assert.deepEqual(Object.keys(spec.paths[SESSION_REFRESH_PATH]), ["post"]);
  const refresh = spec.paths[SESSION_REFRESH_PATH].post;
  assert.deepEqual(refresh.security, logout.security);
  assert.deepEqual(refresh.parameters, globalLogout.parameters);
  assert.deepEqual(Object.keys(refresh.responses), ["204", "401", "403", "409", "503"]);
  assert.equal(refresh.responses["204"].content, undefined);
  assert.deepEqual(Object.keys(spec.paths[REAUTHENTICATE_PATH]), ["post"]);
  const reauthenticate = spec.paths[REAUTHENTICATE_PATH].post;
  assert.deepEqual(reauthenticate.security, logout.security);
  assert.deepEqual(reauthenticate.parameters, logout.parameters.map((_, index) => ({
    $ref: `#/paths/~1api~1v1~1auth~1logout/post/parameters/${index}`,
  })));
  assert.deepEqual(Object.keys(reauthenticate.responses), ["200", "401", "403", "503"]);
  assert.deepEqual(reauthenticate.responses["200"].content["application/json"].schema.required, ["authorizationUrl"]);
  assert.equal(spec.paths[LOGIN_PATH].get.parameters[0].schema.enum[0], "/");
  assert.ok(!/id_token|access_token|refresh_token|externalIdentity|pkceVerifier/.test(raw));
});
