import { randomUUID } from "node:crypto";
import {
  accountKey,
  identityMapKey,
  invitationKey,
  parseAccount,
  parseIdentityMap,
  parseInvitation,
} from "../../contracts/identity-session.mjs";

export class PersistenceConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = "PersistenceConflictError";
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

function putIfAbsent(tableName, item) {
  return {
    ConditionExpression: "attribute_not_exists(#pk)",
    ExpressionAttributeNames: { "#pk": "pk" },
    Item: item,
    TableName: tableName,
  };
}

async function createOnce(execute, tableName, item) {
  try {
    await execute("PutItem", putIfAbsent(tableName, item));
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
  if (result?.Item === undefined) return undefined;
  const item = parser(result.Item);
  if (item.pk !== pk) throw new TypeError("Persistence lookup returned a different key.");
  return item;
}

export function createIdentityAccountRepository({ execute, tableName }) {
  assertPort(execute);
  assertTableName(tableName);

  return Object.freeze({
    async createAccount(item) {
      return createOnce(execute, tableName, parseAccount(item));
    },

    async createIdentityMap(item) {
      return createOnce(execute, tableName, parseIdentityMap(item));
    },

    async getAccount(userId) {
      return getStrong(execute, tableName, accountKey(userId), parseAccount);
    },

    async getIdentityMap(subject) {
      return getStrong(execute, tableName, identityMapKey(subject), parseIdentityMap);
    },

    async getInvitation(email) {
      return getStrong(execute, tableName, invitationKey(email), parseInvitation);
    },

    async provisionInvitedAccount({ account, identityMap, invitation }) {
      const created = parseAccount(account);
      const mapped = parseIdentityMap(identityMap);
      const invite = parseInvitation(invitation);
      const now = created.createdAt;
      if (created.role !== "USER" || created.status !== "ACTIVE" || created.sessionVersion !== 0
        || mapped.status !== "ACTIVE" || mapped.userId !== created.userId || mapped.createdAt !== now
        || invite.status !== "PENDING" || invite.createdAt > now || now >= invite.expiresAt) {
        throw new TypeError("Invalid invited account transaction.");
      }
      try {
        await execute("TransactWriteItems", {
          ClientRequestToken: randomUUID(),
          TransactItems: [
            { Put: putIfAbsent(tableName, created) },
            { Put: putIfAbsent(tableName, mapped) },
            { Update: {
              TableName: tableName,
              Key: { pk: invite.pk },
              ConditionExpression: "#type = :type AND #version = :version AND #id = :id AND #email = :email"
                + " AND #status = :pending AND #created = :issued AND #expiry = :expiry AND #created <= :now AND #expiry > :now",
              UpdateExpression: "SET #status = :consumed, #consumedAt = :now, #consumedBy = :user",
              ExpressionAttributeNames: {
                "#type": "itemType", "#version": "contractVersion", "#id": "invitationId", "#email": "emailHash",
                "#status": "status", "#created": "createdAt", "#expiry": "expiresAt",
                "#consumedAt": "consumedAt", "#consumedBy": "consumedBy",
              },
              ExpressionAttributeValues: {
                ":type": invite.itemType, ":version": invite.contractVersion, ":id": invite.invitationId,
                ":email": invite.emailHash, ":pending": "PENDING", ":issued": invite.createdAt, ":expiry": invite.expiresAt,
                ":now": now, ":consumed": "CONSUMED", ":user": created.userId,
              },
            } },
          ],
        });
      } catch (error) {
        if (error?.name === "TransactionCanceledException"
          && (!error.CancellationReasons?.length || error.CancellationReasons.every(
            ({ Code }) => Code === "None" || Code === "ConditionalCheckFailed" || Code === "TransactionConflict",
          ))) {
          throw new PersistenceConflictError("Invited account transaction unavailable.");
        }
        throw error;
      }
    },
  });
}
