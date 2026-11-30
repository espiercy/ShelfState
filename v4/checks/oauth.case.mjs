import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { handler as lambdaHandler } from "../backend/auth/handler.mjs";
import { createCognitoOAuth } from "../backend/auth/cognito-oauth.mjs";
import { createOAuthHandlers } from "../backend/auth/oauth-handlers.mjs";
import { createSessionAuthRepository } from "../backend/persistence/session-auth-repository.mjs";
import { DEV_COGNITO_LOGIN } from "../contracts/cognito-login.mjs";
import { generateOpaqueIdentifier, hashOpaqueIdentifier, parseAuthTransaction } from "../contracts/identity-session.mjs";
import { AUTH_BINDING_COOKIE, CALLBACK_PATH, LOGIN_PATH } from "../contracts/oauth.mjs";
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

function createFixture() {
  const memory = createMemoryPort();
  const state = {
    now: CLOCK,
    grant: undefined,
    signingKey: keyA.privateKey,
    kid: "key-a",
    jwks: [publicA],
    claims: {},
    calls: [],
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

  const handler = createOAuthHandlers({
    authTransactions: createSessionAuthRepository({
      async execute(operation, input) {
        if (operation === "UpdateItem") state.now += state.claimDelay ?? 0;
        return memory.execute(operation, input);
      },
      tableName: "auth-table",
    }),
    provider: createCognitoOAuth({ ...CONFIG, request, now: () => new Date(state.now) }),
    now: () => new Date(state.now),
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

  return { ...handler, state, memory, start, request };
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

test("a validated callback hands off only identity and the HTTP response exposes only the fixed return redirect", async () => {
  const f = createFixture();
  const first = await f.start();
  assert.deepEqual(await f.complete(first.callback()), {
    externalIdentity: { issuer: ISSUER, subject: SUBJECT, email: EMAIL, emailVerified: true },
    returnPath: "/",
  });
  assertFailure(await f.handler(first.callback()));

  const second = await f.start();
  const result = await f.handler(second.callback());
  assert.equal(result.statusCode, 303);
  assert.deepEqual(result.headers, { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", Location: "/" });
  assert.equal(result.body, "");
  assert.match(result.cookies[0], /Max-Age=0; Secure; HttpOnly; SameSite=Lax$/);
  for (const value of [CODE, f.state.lastToken, SUBJECT, EMAIL, "synthetic-access", "synthetic-refresh"]) {
    assert.ok(!JSON.stringify(result).includes(value));
  }
  for (const item of f.memory.items.values()) {
    assert.equal(item.status, "USED");
    assert.equal(Object.hasOwn(parseAuthTransaction(item), "pkceVerifier"), false);
  }
  const writes = f.memory.calls.filter(({ operation }) => operation === "UpdateItem");
  assert.ok(writes.every(({ input }) => input.ReturnValues === "ALL_OLD"
    && input.ConditionExpression.includes("#binding = :binding")
    && input.UpdateExpression.includes("REMOVE #pkceVerifier")));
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
    authTransactions: {
      async createAuthTransaction(item) { throw new Error(item.pkceVerifier); },
      async consumeAuthTransaction(input) { throw new Error(input.browserBinding); },
    },
  });
  assertFailure(await unavailable.handler(event(LOGIN_PATH)), 503);
  assertFailure(await unavailable.handler(flow.callback()));
  assert.equal(log.mock.callCount() + warn.mock.callCount() + error.mock.callCount(), 0);
});

test("the AWS Lambda entry point uses only the existing transaction table and the two approved GET routes", async (t) => {
  const f = createFixture();
  const fixedNow = Math.floor(Date.now() / 1000);
  f.state.claims = { iat: fixedNow, exp: fixedNow + 300 };
  const commands = { GetCommand: "GetItem", PutCommand: "PutItem", UpdateCommand: "UpdateItem" };
  t.mock.method(DynamoDBDocumentClient.prototype, "send", (command) =>
    f.memory.execute(commands[command.constructor.name], command.input));
  t.mock.method(globalThis, "fetch", f.request);
  const env = {
    SHELFSTATE_COGNITO_USER_POOL_ID: CONFIG.userPoolId,
    SHELFSTATE_COGNITO_CLIENT_ID: CONFIG.clientId,
    SHELFSTATE_COGNITO_MANAGED_LOGIN_PREFIX: CONFIG.managedLoginPrefix,
    SHELFSTATE_SESSION_AUTH_TABLE: "shelfstate-v4-dev-session-auth",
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
    const start = await lambdaHandler(event(LOGIN_PATH));
    assert.equal(start.statusCode, 303);
    const url = new URL(start.headers.Location);
    f.state.grant = { challenge: url.searchParams.get("code_challenge"), nonce: url.searchParams.get("nonce") };
    const query = new URLSearchParams({ code: CODE, state: url.searchParams.get("state") }).toString();
    const finished = await lambdaHandler(event(CALLBACK_PATH, query, [start.cookies[0].split(";")[0]]));
    assert.equal(finished.statusCode, 303);
    assert.ok(f.memory.calls.every(({ input }) => input.TableName === env.SHELFSTATE_SESSION_AUTH_TABLE));
    assert.deepEqual(f.memory.calls.map(({ operation }) => operation), ["PutItem", "GetItem", "UpdateItem"]);
    assert.ok(f.memory.calls.every(({ input }) => (input.Key?.pk ?? input.Item.pk).startsWith("AUTH_TRANSACTION#")));
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("the OpenAPI fragment describes only the two provider-facing routes and exposes no identity schema", async () => {
  const raw = await readFile(new URL("../contracts/oauth.openapi.json", import.meta.url), "utf8");
  const spec = JSON.parse(raw);
  assert.deepEqual(Object.keys(spec.paths), [LOGIN_PATH, CALLBACK_PATH]);
  assert.equal(spec.paths[LOGIN_PATH].get.parameters[0].schema.enum[0], "/");
  assert.ok(!/id_token|access_token|refresh_token|externalIdentity|pkceVerifier/.test(raw));
});
