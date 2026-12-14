import { randomUUID } from "node:crypto";
import { isAuthenticatedPrincipal } from "../auth/application-session.mjs";
import {
  assertLibraryRevision, createStagedGeneration, LIBRARY_CONTRACT_VERSION, LIBRARY_CONTROL_KEY, LIBRARY_ITEM_TYPES,
  libraryBookKey, libraryBookshelfKey, libraryGenerationKey, libraryGenerationPrefix,
  libraryPartitionKey, parseLibraryControl, parseLibraryGenerationItem,
} from "../../contracts/library-persistence.mjs";
import { PersistenceConflictError } from "./identity-account-repository.mjs";

const PAGE_SIZE = 100;

function ownerPartition(principal) {
  if (!isAuthenticatedPrincipal(principal)) throw new TypeError("An authenticated server principal is required.");
  return libraryPartitionKey(principal.userId);
}

export function createLibraryRepository({ execute, tableName, now = () => new Date() }) {
  if (typeof execute !== "function" || typeof tableName !== "string" || !/^[A-Za-z0-9_.-]{3,255}$/.test(tableName)) {
    throw new TypeError("Library persistence requires an explicit table name and execute operation port.");
  }

  async function getStrong(pk, sk) {
    const { Item: item } = await execute("GetItem", { TableName: tableName, ConsistentRead: true, Key: { pk, sk } });
    if (item !== undefined && (item.pk !== pk || item.sk !== sk)) {
      throw new TypeError("Library lookup returned a different key.");
    }
    return item;
  }

  async function getGenerationItem(principal, generationId, sk) {
    const pk = ownerPartition(principal);
    const item = await getStrong(pk, sk);
    return item === undefined ? undefined : parseLibraryGenerationItem(item, pk, generationId);
  }

  return Object.freeze({
    async getControl(principal) {
      const pk = ownerPartition(principal);
      const item = await getStrong(pk, LIBRARY_CONTROL_KEY);
      return item === undefined ? undefined : parseLibraryControl(item, pk);
    },

    getGeneration(principal, generationId) {
      return getGenerationItem(principal, generationId, libraryGenerationKey(generationId));
    },

    getBook(principal, generationId, bookId) {
      return getGenerationItem(principal, generationId, libraryBookKey(generationId, bookId));
    },

    getBookshelf(principal, generationId, bookshelfId) {
      return getGenerationItem(principal, generationId, libraryBookshelfKey(generationId, bookshelfId));
    },

    // The caller captures the generation from server state. A coherent whole-library read must recheck CONTROL.
    async *readGenerationPages(principal, generationId) {
      const prefix = libraryGenerationPrefix(generationId);
      let cursor;
      do {
        const pk = ownerPartition(principal);
        const { Items: items = [], LastEvaluatedKey: next } = await execute("Query", {
          TableName: tableName, ConsistentRead: true, Limit: PAGE_SIZE,
          KeyConditionExpression: "#pk = :pk AND begins_with(#sk, :prefix)",
          ExpressionAttributeNames: { "#pk": "pk", "#sk": "sk" },
          ExpressionAttributeValues: { ":pk": pk, ":prefix": prefix },
          ...(cursor && { ExclusiveStartKey: cursor }),
        });
        const done = next === undefined || (next && Object.getPrototypeOf(next) === Object.prototype && Object.keys(next).length === 0);
        if (!done && (next?.pk !== pk || typeof next.sk !== "string" || !next.sk.startsWith(prefix)
          || (cursor && next.sk <= cursor.sk))) {
          throw new TypeError("Library pagination returned an invalid continuation key.");
        }
        const page = items.map(item => parseLibraryGenerationItem(item, pk, generationId));
        cursor = done ? undefined : { pk, sk: next.sk };
        yield page;
      } while (cursor);
    },

    async stageGeneration(principal, { generationId, sourceGeneration, sourceLibraryRevision, operationId, attemptId }) {
      const pk = ownerPartition(principal);
      assertLibraryRevision(sourceLibraryRevision);
      libraryGenerationKey(sourceGeneration);
      if (sourceGeneration === generationId) throw new TypeError("A staged generation needs a distinct ID.");

      const clock = now().toISOString();
      const item = createStagedGeneration({ pk, generationId, operationId, attemptId, createdAt: clock });
      try {
        await execute("TransactWriteItems", {
          ClientRequestToken: randomUUID(),
          TransactItems: [
            { ConditionCheck: {
              TableName: tableName, Key: { pk, sk: LIBRARY_CONTROL_KEY },
              ConditionExpression: "#type = :control AND #version = :version AND #generation = :generation AND #revision = :revision"
                + " AND #fence.#source = :generation AND #fence.#sourceRevision = :revision"
                + " AND #fence.#operation = :operation AND #fence.#attempt = :attempt AND #fence.#expiry > :now",
              ExpressionAttributeNames: {
                "#type": "itemType", "#version": "contractVersion", "#generation": "activeGeneration", "#revision": "libraryRevision",
                "#fence": "activeOperation", "#source": "sourceGeneration", "#sourceRevision": "sourceLibraryRevision",
                "#operation": "operationId", "#attempt": "attemptId", "#expiry": "expiresAt",
              },
              ExpressionAttributeValues: {
                ":control": LIBRARY_ITEM_TYPES.CONTROL, ":version": LIBRARY_CONTRACT_VERSION, ":generation": sourceGeneration,
                ":revision": sourceLibraryRevision, ":operation": operationId, ":attempt": attemptId, ":now": clock,
              },
            } },
            { Put: {
              TableName: tableName, Item: item, ConditionExpression: "attribute_not_exists(#pk)",
              ExpressionAttributeNames: { "#pk": "pk" },
            } },
          ],
        });
      } catch (error) {
        if (error?.name === "TransactionCanceledException" && (!error.CancellationReasons?.length
          || error.CancellationReasons.every(({ Code }) => ["None", "ConditionalCheckFailed", "TransactionConflict"].includes(Code)))) {
          throw new PersistenceConflictError("Staged library generation could not be created.");
        }
        throw error;
      }
      return item;
    },
  });
}
