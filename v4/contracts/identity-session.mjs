import { createHash, randomBytes } from "node:crypto";

export const PERSISTENCE_CONTRACT_VERSION = 1;

export const ITEM_TYPES = Object.freeze({
  ACCOUNT: "Account",
  AUTH_TRANSACTION: "AuthTransaction",
  IDENTITY_MAP: "IdentityMap",
  INVITATION: "Invitation",
  SESSION: "Session",
});

const ISSUER_BOUND_IDENTITY_VERSION = 2;
const COGNITO_ISSUER = /^https:\/\/cognito-idp\.[a-z0-9-]+\.amazonaws\.com\/[a-z0-9-]+_[A-Za-z0-9]+$/;
const EMAIL = /^[a-z0-9!#$%&'*+\/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+\/=?^_`{|}~-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

export const ACCOUNT_STATUSES = Object.freeze([
  "ACTIVE",
  "DISABLED",
  "PENDING_DELETION",
]);

export const ACCOUNT_ROLES = Object.freeze(["USER", "ADMIN"]);

const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;
export const SESSION_IDLE_MILLISECONDS = 7 * DAY_MILLISECONDS;
export const SESSION_ABSOLUTE_MILLISECONDS = 30 * DAY_MILLISECONDS;
export const FRESH_AUTH_MILLISECONDS = 5 * 60 * 1000;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const HEX_SHA256_PATTERN = /^[a-f0-9]{64}$/;
const USER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function fail(message) {
  throw new TypeError(message);
}

function assertExactKeys(value, required, optional = []) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("Persistence item must be a plain object.");
  }
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!Object.hasOwn(value, key)) fail(`Missing required persistence field: ${key}.`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`Unexpected persistence field: ${key}.`);
  }
}

function assertString(value, label, minimum = 1, maximum = 512) {
  if (
    typeof value !== "string" ||
    value.length < minimum ||
    value.length > maximum
  ) {
    fail(`${label} must be a string between ${minimum} and ${maximum} characters.`);
  }
  return value;
}

function assertIsoTimestamp(value, label) {
  assertString(value, label, 24, 24);
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    fail(`${label} must be a canonical UTC timestamp with millisecond precision.`);
  }
  return value;
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(`${label} must be a non-negative safe integer.`);
  }
  return value;
}

function assertDigest(value, label) {
  if (typeof value !== "string" || !HEX_SHA256_PATTERN.test(value)) {
    fail(`${label} must be a lowercase SHA-256 digest.`);
  }
  return value;
}

function assertUserId(value) {
  if (typeof value !== "string" || !USER_ID_PATTERN.test(value)) {
    fail("userId must be a lowercase UUID v4 value.");
  }
  return value;
}

function assertContractHeader(item, itemType, keyPrefix, version = PERSISTENCE_CONTRACT_VERSION) {
  if (item.contractVersion !== version) {
    fail(`Unsupported persistence contract version: ${item.contractVersion}.`);
  }
  if (item.itemType !== itemType) fail(`Expected ${itemType} item.`);
  assertString(item.pk, "pk", keyPrefix.length + 64, keyPrefix.length + 64);
  if (!item.pk.startsWith(keyPrefix)) fail(`${itemType} pk has the wrong family prefix.`);
  assertDigest(item.pk.slice(keyPrefix.length), `${itemType} key digest`);
}

function frozenCopy(item) {
  return Object.freeze({ ...item });
}

export function generateOpaqueIdentifier(byteLength = 32) {
  if (!Number.isSafeInteger(byteLength) || byteLength < 32 || byteLength > 64) {
    fail("Opaque identifiers require between 32 and 64 random bytes.");
  }
  return randomBytes(byteLength).toString("base64url");
}

export function hashOpaqueIdentifier(value) {
  assertString(value, "Opaque identifier", 43, 128);
  if (!BASE64URL_PATTERN.test(value)) fail("Opaque identifier must be base64url text.");
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function hashIdentitySubject(subject) {
  assertString(subject, "Identity subject", 1, 256);
  return createHash("sha256").update(subject, "utf8").digest("hex");
}

export function identityMapKey(subject) {
  return `IDENTITY#${hashIdentitySubject(subject)}`;
}

export function accountKey(userId) {
  assertUserId(userId);
  const digest = createHash("sha256").update(userId, "utf8").digest("hex");
  return `ACCOUNT#${digest}`;
}

export function sessionKey(sessionIdentifier) {
  return `SESSION#${hashOpaqueIdentifier(sessionIdentifier)}`;
}

export function authTransactionKey(state) {
  return `AUTH_TRANSACTION#${hashOpaqueIdentifier(state)}`;
}

export function createIdentityMap({ createdAt, issuer, subject, userId }) {
  return parseIdentityMap({
    contractVersion: issuer === undefined ? PERSISTENCE_CONTRACT_VERSION : ISSUER_BOUND_IDENTITY_VERSION,
    createdAt,
    itemType: ITEM_TYPES.IDENTITY_MAP,
    pk: identityMapKey(subject),
    subjectHash: hashIdentitySubject(subject),
    userId,
    ...(issuer !== undefined && { issuer, status: "ACTIVE" }),
  });
}

export function parseIdentityMap(item) {
  const commonFields = ["contractVersion", "createdAt", "itemType", "pk", "subjectHash"];
  if (item?.contractVersion === ISSUER_BOUND_IDENTITY_VERSION) {
    const retired = item.status === "RETIRED";
    assertExactKeys(item, [...commonFields, "issuer", "status", retired ? "retiredAt" : "userId"]);
    assertContractHeader(item, ITEM_TYPES.IDENTITY_MAP, "IDENTITY#", ISSUER_BOUND_IDENTITY_VERSION);
    if (!COGNITO_ISSUER.test(assertString(item.issuer, "issuer", 1, 256))) fail("Expected a Cognito issuer.");
    if (retired) {
      if (assertIsoTimestamp(item.retiredAt, "retiredAt") < item.createdAt) fail("Identity retirement precedes creation.");
    } else if (item.status !== "ACTIVE") {
      fail("IdentityMap status is not supported.");
    }
  } else {
    assertExactKeys(item, [...commonFields, "userId"]);
    assertContractHeader(item, ITEM_TYPES.IDENTITY_MAP, "IDENTITY#");
  }
  assertIsoTimestamp(item.createdAt, "createdAt");
  assertDigest(item.subjectHash, "subjectHash");
  if (item.pk !== `IDENTITY#${item.subjectHash}`) fail("IdentityMap key does not match subjectHash.");
  if (item.status !== "RETIRED") assertUserId(item.userId);
  return frozenCopy(item);
}

export function normalizeInvitationEmail(email) {
  const normalized = assertString(email, "email", 1, 254).trim();
  if (!EMAIL.test(normalized)) fail("Email does not match the invitation address format.");
  return normalized.toLowerCase();
}

export function invitationKey(email) {
  const emailHash = createHash("sha256").update(normalizeInvitationEmail(email), "utf8").digest("hex");
  return `INVITATION#${emailHash}`;
}

export function createInvitation({ email, invitationId, createdAt, expiresAt }) {
  const pk = invitationKey(email);
  return parseInvitation({
    pk, emailHash: pk.slice("INVITATION#".length), invitationId, createdAt, expiresAt,
    contractVersion: PERSISTENCE_CONTRACT_VERSION, itemType: ITEM_TYPES.INVITATION, status: "PENDING",
  });
}

export function parseInvitation(item) {
  const commonFields = ["contractVersion", "itemType", "pk", "emailHash", "invitationId", "createdAt", "expiresAt", "status"];
  if (item?.status === "CONSUMED") {
    assertExactKeys(item, [...commonFields, "consumedAt", "consumedBy"]);
    assertIsoTimestamp(item.consumedAt, "consumedAt");
    assertUserId(item.consumedBy);
    if (item.consumedAt < item.createdAt || item.consumedAt >= item.expiresAt) fail("Invitation consumption is outside its lifetime.");
  } else if (item?.status === "REVOKED") {
    assertExactKeys(item, [...commonFields, "revokedAt"]);
    if (assertIsoTimestamp(item.revokedAt, "revokedAt") < item.createdAt) fail("Invitation revocation precedes creation.");
  } else {
    assertExactKeys(item, commonFields);
    if (item.status !== "PENDING") fail("Invitation status is not supported.");
  }
  assertContractHeader(item, ITEM_TYPES.INVITATION, "INVITATION#");
  assertUserId(item.invitationId);
  assertDigest(item.emailHash, "emailHash");
  if (item.pk !== `INVITATION#${item.emailHash}`) fail("Invitation key does not match emailHash.");
  if (assertIsoTimestamp(item.expiresAt, "expiresAt") <= assertIsoTimestamp(item.createdAt, "createdAt")) {
    fail("Invitation expiry must follow creation.");
  }
  return frozenCopy(item);
}

export function createAccount({ createdAt, role = "USER", status = "ACTIVE", userId }) {
  return parseAccount({
    contractVersion: PERSISTENCE_CONTRACT_VERSION,
    createdAt,
    itemType: ITEM_TYPES.ACCOUNT,
    pk: accountKey(userId),
    role,
    sessionVersion: 0,
    status,
    updatedAt: createdAt,
    userId,
  });
}

export function parseAccount(item) {
  assertExactKeys(item, [
    "contractVersion",
    "createdAt",
    "itemType",
    "pk",
    "role",
    "sessionVersion",
    "status",
    "updatedAt",
    "userId",
  ]);
  assertContractHeader(item, ITEM_TYPES.ACCOUNT, "ACCOUNT#");
  assertIsoTimestamp(item.createdAt, "createdAt");
  assertIsoTimestamp(item.updatedAt, "updatedAt");
  if (new Date(item.updatedAt).getTime() < new Date(item.createdAt).getTime()) {
    fail("updatedAt cannot be before account creation.");
  }
  assertUserId(item.userId);
  if (item.pk !== accountKey(item.userId)) fail("Account key does not match userId.");
  if (!ACCOUNT_ROLES.includes(item.role)) fail("Account role is not supported.");
  if (!ACCOUNT_STATUSES.includes(item.status)) fail("Account status is not supported.");
  assertNonNegativeInteger(item.sessionVersion, "sessionVersion");
  return frozenCopy(item);
}

export function createSession({
  absoluteExpiresAt,
  authenticatedAt,
  cognitoSubject,
  createdAt,
  csrfToken,
  idleExpiresAt,
  serverTokenBundle,
  sessionIdentifier,
  sessionVersion,
  userId,
}) {
  const absoluteMillis = new Date(assertIsoTimestamp(absoluteExpiresAt, "absoluteExpiresAt")).getTime();
  const authenticatedMillis = new Date(assertIsoTimestamp(authenticatedAt, "authenticatedAt")).getTime();
  const idleMillis = new Date(assertIsoTimestamp(idleExpiresAt, "idleExpiresAt")).getTime();
  const createdMillis = new Date(assertIsoTimestamp(createdAt, "createdAt")).getTime();
  if (authenticatedMillis > createdMillis) fail("authenticatedAt cannot be after session creation.");
  if (idleMillis <= createdMillis || absoluteMillis <= createdMillis || idleMillis > absoluteMillis) {
    fail("Session expiry timestamps must be after creation and idle expiry cannot exceed absolute expiry.");
  }
  if (idleMillis - createdMillis > SESSION_IDLE_MILLISECONDS) {
    fail("Session idle expiry cannot exceed seven days from creation.");
  }
  if (absoluteMillis - createdMillis > SESSION_ABSOLUTE_MILLISECONDS) {
    fail("Session absolute expiry cannot exceed thirty days from creation.");
  }
  const sessionIdHash = hashOpaqueIdentifier(sessionIdentifier);
  return parseSession({
    absoluteExpiresAt,
    authenticatedAt,
    cleanupAfterEpochSeconds: Math.ceil(absoluteMillis / 1000),
    contractVersion: PERSISTENCE_CONTRACT_VERSION,
    cognitoSubjectHash: hashIdentitySubject(cognitoSubject),
    createdAt,
    csrfTokenHash: hashOpaqueIdentifier(csrfToken),
    idleExpiresAt,
    itemType: ITEM_TYPES.SESSION,
    pk: `SESSION#${sessionIdHash}`,
    serverTokenBundle: assertString(serverTokenBundle, "serverTokenBundle", 1, 16384),
    sessionIdHash,
    sessionVersion,
    userId,
  });
}

export function parseSession(item) {
  assertExactKeys(item, [
    "absoluteExpiresAt",
    "authenticatedAt",
    "cleanupAfterEpochSeconds",
    "contractVersion",
    "cognitoSubjectHash",
    "createdAt",
    "csrfTokenHash",
    "idleExpiresAt",
    "itemType",
    "pk",
    "serverTokenBundle",
    "sessionIdHash",
    "sessionVersion",
    "userId",
  ], ["lastActivityAt", "tokenRefresh", "freshAuthenticatedAt", "freshAuthExpiresAt"]);
  assertContractHeader(item, ITEM_TYPES.SESSION, "SESSION#");
  const created = new Date(assertIsoTimestamp(item.createdAt, "createdAt")).getTime();
  const authenticated = new Date(assertIsoTimestamp(item.authenticatedAt, "authenticatedAt")).getTime();
  const idle = new Date(assertIsoTimestamp(item.idleExpiresAt, "idleExpiresAt")).getTime();
  const absolute = new Date(assertIsoTimestamp(item.absoluteExpiresAt, "absoluteExpiresAt")).getTime();
  const { lastActivityAt = item.createdAt } = item;
  const activity = Date.parse(assertIsoTimestamp(lastActivityAt, "lastActivityAt"));
  if (authenticated > created) fail("Session authenticatedAt cannot be after creation.");
  if (activity < created || idle <= activity || absolute <= created || idle > absolute) fail("Session expiry ordering is invalid.");
  if (idle - activity > SESSION_IDLE_MILLISECONDS) fail("Session idle expiry exceeds seven days from activity.");
  if (absolute - created > SESSION_ABSOLUTE_MILLISECONDS) fail("Session absolute expiry exceeds thirty days.");
  if (Object.hasOwn(item, "freshAuthenticatedAt") || Object.hasOwn(item, "freshAuthExpiresAt")) {
    const freshAt = Date.parse(assertIsoTimestamp(item.freshAuthenticatedAt, "freshAuthenticatedAt"));
    const freshUntil = Date.parse(assertIsoTimestamp(item.freshAuthExpiresAt, "freshAuthExpiresAt"));
    if (freshAt < created || freshUntil <= freshAt || freshUntil - freshAt > FRESH_AUTH_MILLISECONDS
      || freshUntil > idle || freshUntil > absolute) fail("Session fresh authentication expiry is invalid.");
  }
  assertDigest(item.cognitoSubjectHash, "cognitoSubjectHash");
  assertDigest(item.csrfTokenHash, "csrfTokenHash");
  assertDigest(item.sessionIdHash, "sessionIdHash");
  if (item.pk !== `SESSION#${item.sessionIdHash}`) fail("Session key does not match sessionIdHash.");
  assertUserId(item.userId);
  assertString(item.serverTokenBundle, "serverTokenBundle", 1, 16384);
  if (Object.hasOwn(item, "tokenRefresh") && (typeof item.tokenRefresh !== "string"
    || !/^(?:PENDING|COMPLETE)#[a-f0-9]{64}$/.test(item.tokenRefresh))) fail("Invalid session token refresh state.");
  assertNonNegativeInteger(item.sessionVersion, "sessionVersion");
  assertNonNegativeInteger(item.cleanupAfterEpochSeconds, "cleanupAfterEpochSeconds");
  if (item.cleanupAfterEpochSeconds !== Math.ceil(absolute / 1000)) {
    fail("Session cleanupAfterEpochSeconds must match absolute expiry.");
  }
  return frozenCopy(item);
}

export function isSessionValid(session, now = new Date()) {
  const item = parseSession(session);
  const nowMillis = now instanceof Date ? now.getTime() : Number.NaN;
  if (!Number.isFinite(nowMillis)) fail("now must be a valid Date.");
  return Date.parse(item.createdAt) <= nowMillis && nowMillis < Date.parse(item.idleExpiresAt)
    && nowMillis < Date.parse(item.absoluteExpiresAt);
}

export function isSessionFresh(session, now = new Date()) {
  return isSessionValid(session, now) && Date.parse(session.freshAuthenticatedAt) <= now.getTime()
    && now.getTime() < Date.parse(session.freshAuthExpiresAt);
}

export function createAuthTransaction({
  allowedReturnPaths,
  browserBinding,
  createdAt,
  expiresAt,
  nonce,
  pkceVerifier,
  returnPath,
  reauthSessionHash,
  state,
}) {
  assertString(pkceVerifier, "PKCE verifier", 43, 128);
  if (!BASE64URL_PATTERN.test(pkceVerifier)) fail("PKCE verifier must be base64url text.");
  assertString(returnPath, "returnPath", 1, 256);
  if (!returnPath.startsWith("/") || returnPath.startsWith("//") || returnPath.includes("://")) {
    fail("returnPath must be an application-relative path.");
  }
  if (
    !Array.isArray(allowedReturnPaths) ||
    allowedReturnPaths.length === 0 ||
    allowedReturnPaths.some((value) => typeof value !== "string") ||
    !allowedReturnPaths.includes(returnPath)
  ) {
    fail("returnPath must match an explicit allowlist entry.");
  }
  const createdMillis = new Date(assertIsoTimestamp(createdAt, "createdAt")).getTime();
  const expiresMillis = new Date(assertIsoTimestamp(expiresAt, "expiresAt")).getTime();
  if (expiresMillis <= createdMillis || expiresMillis - createdMillis > 10 * 60 * 1000) {
    fail("Auth transaction expiry must be after creation and no more than ten minutes later.");
  }
  const stateHash = hashOpaqueIdentifier(state);
  return parseAuthTransaction({
    browserBindingHash: hashOpaqueIdentifier(browserBinding),
    cleanupAfterEpochSeconds: Math.ceil(expiresMillis / 1000),
    contractVersion: PERSISTENCE_CONTRACT_VERSION,
    createdAt,
    expiresAt,
    itemType: ITEM_TYPES.AUTH_TRANSACTION,
    nonceHash: hashOpaqueIdentifier(nonce),
    pk: `AUTH_TRANSACTION#${stateHash}`,
    pkceVerifier,
    returnPath,
    ...(reauthSessionHash !== undefined && { reauthSessionHash }),
    stateHash,
    status: "PENDING",
  });
}

export function parseAuthTransaction(item) {
  assertExactKeys(
    item,
    [
      "browserBindingHash",
      "cleanupAfterEpochSeconds",
      "contractVersion",
      "createdAt",
      "expiresAt",
      "itemType",
      "nonceHash",
      "pk",
      "returnPath",
      "stateHash",
      "status",
    ],
    ["pkceVerifier", "usedAt", "reauthSessionHash"],
  );
  assertContractHeader(item, ITEM_TYPES.AUTH_TRANSACTION, "AUTH_TRANSACTION#");
  const created = new Date(assertIsoTimestamp(item.createdAt, "createdAt")).getTime();
  const expires = new Date(assertIsoTimestamp(item.expiresAt, "expiresAt")).getTime();
  if (expires <= created || expires - created > 10 * 60 * 1000) fail("Auth transaction expiry ordering is invalid.");
  for (const field of ["browserBindingHash", "nonceHash", "stateHash"]) assertDigest(item[field], field);
  if (Object.hasOwn(item, "reauthSessionHash")) assertDigest(item.reauthSessionHash, "reauthSessionHash");
  if (item.pk !== `AUTH_TRANSACTION#${item.stateHash}`) fail("Auth transaction key does not match stateHash.");
  // Older USED records still carry a verifier. New consumption removes it.
  if (item.status === "PENDING" || Object.hasOwn(item, "pkceVerifier")) {
    assertString(item.pkceVerifier, "pkceVerifier", 43, 128);
    if (!BASE64URL_PATTERN.test(item.pkceVerifier)) fail("pkceVerifier must be base64url text.");
  }
  assertString(item.returnPath, "returnPath", 1, 256);
  if (!item.returnPath.startsWith("/") || item.returnPath.startsWith("//") || item.returnPath.includes("://")) {
    fail("returnPath must be an application-relative path.");
  }
  if (!['PENDING', 'USED'].includes(item.status)) fail("Auth transaction status is not supported.");
  if (item.status === "USED") {
    assertIsoTimestamp(item.usedAt, "usedAt");
    const used = new Date(item.usedAt).getTime();
    if (used < created || used >= expires) fail("Auth transaction usedAt is outside its valid lifetime.");
  } else if (Object.hasOwn(item, "usedAt")) {
    fail("Pending auth transactions cannot have usedAt.");
  }
  assertNonNegativeInteger(item.cleanupAfterEpochSeconds, "cleanupAfterEpochSeconds");
  if (item.cleanupAfterEpochSeconds !== Math.ceil(expires / 1000)) {
    fail("Auth transaction cleanupAfterEpochSeconds must match expiry.");
  }
  return frozenCopy(item);
}

export function isAuthTransactionValid(transaction, now = new Date()) {
  const item = parseAuthTransaction(transaction);
  const nowMillis = now instanceof Date ? now.getTime() : Number.NaN;
  if (!Number.isFinite(nowMillis)) fail("now must be a valid Date.");
  return item.status === "PENDING"
    && nowMillis >= new Date(item.createdAt).getTime()
    && nowMillis < new Date(item.expiresAt).getTime();
}
