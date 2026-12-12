import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  authTransactionKey,
  generateOpaqueIdentifier,
  hashOpaqueIdentifier,
  isAuthTransactionValid,
  isSessionFresh,
  isSessionValid,
  parseAuthTransaction,
  parseSession,
  SESSION_IDLE_MILLISECONDS,
  sessionKey,
} from "../../contracts/identity-session.mjs";
import { PersistenceConflictError } from "./identity-account-repository.mjs";

export class ExpiredRecordError extends Error {
  constructor(message) {
    super(message);
    this.name = "ExpiredRecordError";
  }
}

function assertPort(execute) {
  if (typeof execute !== "function") {
    throw new TypeError("Persistence repository requires an execute operation port.");
  }
}

function assertTableName(tableName) {
  if (typeof tableName !== "string" || !/^[A-Za-z0-9_.-]{3,255}$/.test(tableName)) {
    throw new TypeError("Persistence repository requires an explicit DynamoDB table name.");
  }
}

function assertNow(now) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new TypeError("now must be a valid Date.");
  }
}

async function createOnce(execute, tableName, item) {
  try {
    await execute("PutItem", {
      ConditionExpression: "attribute_not_exists(#pk)",
      ExpressionAttributeNames: { "#pk": "pk" },
      Item: item,
      TableName: tableName,
    });
  } catch (error) {
    if (error?.name === "ConditionalCheckFailedException") {
      throw new PersistenceConflictError("Persistence record already exists.");
    }
    throw error;
  }
  return item;
}

async function getStrong(execute, tableName, pk, parser) {
  const result = await execute("GetItem", {
    ConsistentRead: true,
    Key: { pk },
    TableName: tableName,
  });
  return result?.Item === undefined ? undefined : parser(result.Item);
}

async function replaceSession(execute, tableName, session, changes, now) {
  const item = parseSession({ ...session, ...changes });
  try {
    await execute("PutItem", {
      TableName: tableName,
      Item: item,
      ConditionExpression: "#user = :user AND #version = :version AND #created = :created"
        + " AND #absolute = :absolute AND #idle = :oldIdle AND #idle > :now"
        + (session.tokenRefresh ? " AND #refresh = :refresh" : " AND attribute_not_exists(#refresh)"),
      ExpressionAttributeNames: {
        "#user": "userId", "#version": "sessionVersion", "#created": "createdAt",
        "#absolute": "absoluteExpiresAt", "#idle": "idleExpiresAt", "#refresh": "tokenRefresh",
      },
      ExpressionAttributeValues: {
        ":user": session.userId, ":version": session.sessionVersion, ":created": session.createdAt,
        ":absolute": session.absoluteExpiresAt, ":oldIdle": session.idleExpiresAt, ":now": now.toISOString(),
        ...(session.tokenRefresh && { ":refresh": session.tokenRefresh }),
      },
    });
    return item;
  } catch (error) {
    if (error?.name === "ConditionalCheckFailedException") return undefined;
    throw error;
  }
}

async function readSameSession(execute, tableName, session, now) {
  const current = await getStrong(execute, tableName, session.pk, parseSession);
  if (current?.pk !== session.pk || current.userId !== session.userId
    || current.sessionVersion !== session.sessionVersion || current.createdAt !== session.createdAt
    || current.absoluteExpiresAt !== session.absoluteExpiresAt || !isSessionValid(current, now)) return undefined;
  return current;
}

export function createSessionAuthRepository({ execute, tableName }) {
  assertPort(execute);
  assertTableName(tableName);

  return Object.freeze({
    async consumeAuthTransaction({ browserBinding, now, state }) {
      assertNow(now);
      const pk = authTransactionKey(state);
      const existing = await getStrong(
        execute,
        tableName,
        pk,
        parseAuthTransaction,
      );
      if (!existing || existing.pk !== pk || !isAuthTransactionValid(existing, now)) {
        throw new ExpiredRecordError("Auth transaction is absent, expired, or already used.");
      }
      const bindingHash = hashOpaqueIdentifier(browserBinding);
      if (!timingSafeEqual(Buffer.from(existing.browserBindingHash, "hex"), Buffer.from(bindingHash, "hex"))) {
        throw new PersistenceConflictError("Auth transaction browser binding does not match.");
      }

      const usedAt = now.toISOString();
      try {
        const result = await execute("UpdateItem", {
          ConditionExpression: "#status = :pending AND #expiresAt > :now AND #createdAt <= :now AND #binding = :binding",
          ExpressionAttributeNames: {
            "#binding": "browserBindingHash",
            "#createdAt": "createdAt",
            "#expiresAt": "expiresAt",
            "#pkceVerifier": "pkceVerifier",
            "#status": "status",
            "#usedAt": "usedAt",
          },
          ExpressionAttributeValues: {
            ":binding": bindingHash,
            ":now": usedAt,
            ":pending": "PENDING",
            ":used": "USED",
            ":usedAt": usedAt,
          },
          Key: { pk },
          ReturnValues: "ALL_OLD",
          TableName: tableName,
          UpdateExpression: "SET #status = :used, #usedAt = :usedAt REMOVE #pkceVerifier",
        });
        // Only the successful conditional writer receives the pre-update verifier.
        const claimed = parseAuthTransaction(result.Attributes);
        if (claimed.pk !== pk || !isAuthTransactionValid(claimed, now)
          || !timingSafeEqual(Buffer.from(claimed.browserBindingHash, "hex"), Buffer.from(bindingHash, "hex"))) {
          throw new PersistenceConflictError("Auth transaction claim did not match.");
        }
        return parseAuthTransaction({ ...claimed, status: "USED", usedAt });
      } catch (error) {
        if (error?.name === "ConditionalCheckFailedException") {
          throw new PersistenceConflictError("Auth transaction was expired or consumed concurrently.");
        }
        throw error;
      }
    },

    async createAuthTransaction(item) {
      return createOnce(execute, tableName, parseAuthTransaction(item));
    },

    async createSession(item) {
      return createOnce(execute, tableName, parseSession(item));
    },

    async rotateSession({ session, replacement, now }) {
      const rotated = parseSession(replacement);
      if (!isSessionValid(session, now) || !isSessionFresh(rotated, now) || rotated.pk === session.pk
        || rotated.userId !== session.userId || rotated.sessionVersion !== session.sessionVersion
        || rotated.createdAt !== session.createdAt || rotated.cognitoSubjectHash !== session.cognitoSubjectHash
        || rotated.absoluteExpiresAt !== session.absoluteExpiresAt || rotated.idleExpiresAt !== session.idleExpiresAt) return false;

      try {
        await execute("TransactWriteItems", {
          ClientRequestToken: randomUUID(),
          TransactItems: [
            { Delete: {
              TableName: tableName,
              Key: { pk: session.pk },
              ConditionExpression: "#user = :user AND #version = :version AND #created = :created"
                + " AND #csrf = :csrf AND #subject = :subject AND #absolute = :absolute AND #idle >= :idle",
              ExpressionAttributeNames: {
                "#user": "userId", "#version": "sessionVersion", "#created": "createdAt", "#csrf": "csrfTokenHash",
                "#subject": "cognitoSubjectHash", "#absolute": "absoluteExpiresAt", "#idle": "idleExpiresAt",
              },
              ExpressionAttributeValues: {
                ":user": session.userId, ":version": session.sessionVersion, ":created": session.createdAt,
                ":csrf": session.csrfTokenHash, ":subject": session.cognitoSubjectHash,
                ":absolute": session.absoluteExpiresAt, ":idle": session.idleExpiresAt,
              },
            } },
            { Put: {
              TableName: tableName,
              Item: rotated,
              ConditionExpression: "attribute_not_exists(#pk)",
              ExpressionAttributeNames: { "#pk": "pk" },
            } },
          ],
        });
        return true;
      } catch (error) {
        if (error?.name === "TransactionCanceledException" && (!error.CancellationReasons?.length
          || error.CancellationReasons.every(({ Code }) => ["None", "ConditionalCheckFailed", "TransactionConflict"].includes(Code)))) {
          return false;
        }
        throw error;
      }
    },

    async deleteSession({ session, now }) {
      if (!isSessionValid(session, now)) return false;
      try {
        await execute("DeleteItem", {
          TableName: tableName,
          Key: { pk: session.pk },
          ConditionExpression: "#user = :user AND #version = :version AND #created = :created"
            + " AND #csrf = :csrf AND #idle > :now AND #absolute > :now",
          ExpressionAttributeNames: {
            "#user": "userId", "#version": "sessionVersion", "#created": "createdAt",
            "#csrf": "csrfTokenHash", "#idle": "idleExpiresAt", "#absolute": "absoluteExpiresAt",
          },
          ExpressionAttributeValues: {
            ":user": session.userId, ":version": session.sessionVersion, ":created": session.createdAt,
            ":csrf": session.csrfTokenHash, ":now": now.toISOString(),
          },
        });
        return true;
      } catch (error) {
        if (error?.name === "ConditionalCheckFailedException") return false;
        throw error;
      }
    },

    async getValidAuthTransaction({ now, state }) {
      assertNow(now);
      const item = await getStrong(
        execute,
        tableName,
        authTransactionKey(state),
        parseAuthTransaction,
      );
      return item && isAuthTransactionValid(item, now) ? item : undefined;
    },

    async getValidSession({ now, sessionIdentifier }) {
      assertNow(now);
      const pk = sessionKey(sessionIdentifier);
      const item = await getStrong(execute, tableName, pk, parseSession);
      return item?.pk === pk && isSessionValid(item, now) ? item : undefined;
    },

    async claimTokenRefresh({ session, now }) {
      if (!isSessionValid(session, now) || session.tokenRefresh?.startsWith("PENDING#")) return undefined;
      // An abandoned claim is never reused: Cognito might already have rotated its refresh token.
      const tokenRefresh = "PENDING#" + hashOpaqueIdentifier(generateOpaqueIdentifier());
      return replaceSession(execute, tableName, session, { tokenRefresh }, now);
    },

    async completeTokenRefresh({ session, serverTokenBundle, now }) {
      if (!isSessionValid(session, now) || !session.tokenRefresh?.startsWith("PENDING#")) return false;
      const changes = { serverTokenBundle, tokenRefresh: "COMPLETE#" + session.tokenRefresh.slice("PENDING#".length) };
      if (await replaceSession(execute, tableName, session, changes, now)) return true;
      const current = await readSameSession(execute, tableName, session, now);
      return current?.tokenRefresh === session.tokenRefresh
        && Boolean(await replaceSession(execute, tableName, current, changes, now));
    },

    async recordSessionActivity({ session, now }) {
      if (!isSessionValid(session, now)) return false;
      const activity = now.toISOString();
      const nextIdle = new Date(Math.min(now.getTime() + SESSION_IDLE_MILLISECONDS, Date.parse(session.absoluteExpiresAt))).toISOString();
      let current = session;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (nextIdle <= current.idleExpiresAt) return true;
        if (await replaceSession(execute, tableName, current, { idleExpiresAt: nextIdle, lastActivityAt: activity }, now)) return true;
        // Reread on an activity or credential write. Never recreate a revoked session.
        current = await readSameSession(execute, tableName, session, now);
        if (!current) return false;
      }
      return current.idleExpiresAt >= nextIdle;
    },
  });
}
