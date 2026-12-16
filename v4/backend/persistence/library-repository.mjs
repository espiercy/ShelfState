import { randomUUID } from "node:crypto";
import { isAuthenticatedPrincipal } from "../auth/application-session.mjs";
import {
  createIdempotencyClaim, idempotencyRequestKey, inspectIdempotency, settleIdempotencyClaim,
} from "../domain/idempotency.mjs";
import {
  assertLibraryRevision, createStagedGeneration, LIBRARY_CONTRACT_VERSION, LIBRARY_CONTROL_KEY, LIBRARY_ITEM_TYPES,
  libraryBookKey, libraryBookshelfKey, libraryGenerationKey, libraryGenerationPrefix, libraryIdempotencyProofKey,
  libraryPartitionKey, parseLibraryControl, parseLibraryGenerationItem, parseLibraryOperationFence, validateLibraryGenerationId,
} from "../../contracts/library-persistence.mjs";
import { PersistenceConflictError } from "./identity-account-repository.mjs";

const PAGE_SIZE = 100;
const WRITER_FENCE_LEASE_MS = 60_000;
const LIVE_FENCE_CONDITION = "#fence.#expiry > :now";
export const SYNTHETIC_IDEMPOTENCY_OPERATION = "idempotency.proof";

function putIfAbsent(tableName, item) {
  return {
    TableName: tableName, Item: item,
    ConditionExpression: "attribute_not_exists(#pk)",
    ExpressionAttributeNames: { "#pk": "pk" },
  };
}

function putIdempotencyClaim(tableName, candidate, expired) {
  const put = putIfAbsent(tableName, candidate);
  if (!expired) return put;
  return {
    ...put,
    ConditionExpression: `${put.ConditionExpression} OR (#type = :type AND #version = :version`
      + " AND #claim = :priorClaim AND #expires = :priorExpiry AND #expires <= :now)",
    ExpressionAttributeNames: {
      ...put.ExpressionAttributeNames, "#type": "itemType", "#version": "contractVersion", "#claim": "claimId", "#expires": "expiresAt",
    },
    ExpressionAttributeValues: {
      ":type": expired.itemType, ":version": expired.contractVersion, ":priorClaim": expired.claimId,
      ":priorExpiry": expired.expiresAt, ":now": candidate.createdAt,
    },
  };
}

function putIdempotencySettlement(tableName, terminal) {
  return {
    TableName: tableName, Item: terminal,
    ConditionExpression: "#type = :type AND #version = :version AND #fingerprintVersion = :fingerprintVersion"
      + " AND #fingerprint = :fingerprint AND #claim = :claim AND #state = :pending"
      + " AND #created = :created AND #expires = :expires AND #expires > :now",
    ExpressionAttributeNames: {
      "#type": "itemType", "#version": "contractVersion", "#fingerprintVersion": "fingerprintVersion", "#fingerprint": "fingerprint",
      "#claim": "claimId", "#state": "state", "#created": "createdAt", "#expires": "expiresAt",
    },
    ExpressionAttributeValues: {
      ":type": terminal.itemType, ":version": terminal.contractVersion, ":fingerprintVersion": terminal.fingerprintVersion,
      ":fingerprint": terminal.fingerprint, ":claim": terminal.claimId, ":pending": "IN_PROGRESS",
      ":created": terminal.createdAt, ":expires": terminal.expiresAt, ":now": terminal.settledAt,
    },
  };
}

function isTransactionContention(error) {
  return error?.name === "TransactionCanceledException" && (!error.CancellationReasons?.length
    || error.CancellationReasons.every(({ Code }) => ["None", "ConditionalCheckFailed", "TransactionConflict"].includes(Code)));
}

function ownerPartition(principal) {
  if (!isAuthenticatedPrincipal(principal)) throw new TypeError("An authenticated server principal is required.");
  return libraryPartitionKey(principal.userId);
}

function controlCondition(tableName, pk, { sourceGeneration, sourceLibraryRevision }) {
  return {
    TableName: tableName, Key: { pk, sk: LIBRARY_CONTROL_KEY },
    ConditionExpression: "#type = :control AND #version = :version AND #generation = :generation AND #revision = :revision",
    ExpressionAttributeNames: {
      "#type": "itemType", "#version": "contractVersion", "#generation": "activeGeneration", "#revision": "libraryRevision",
      "#fence": "activeOperation",
    },
    ExpressionAttributeValues: {
      ":control": LIBRARY_ITEM_TYPES.CONTROL, ":version": LIBRARY_CONTRACT_VERSION, ":generation": sourceGeneration,
      ":revision": sourceLibraryRevision,
    },
  };
}

function ownedFenceCondition(tableName, pk, fence) {
  const control = controlCondition(tableName, pk, fence);
  return {
    ...control,
    ConditionExpression: control.ConditionExpression + " AND #fence.#source = :generation AND #fence.#sourceRevision = :revision"
      + " AND #fence.#operation = :operation AND #fence.#attempt = :attempt",
    ExpressionAttributeNames: {
      ...control.ExpressionAttributeNames, "#source": "sourceGeneration", "#sourceRevision": "sourceLibraryRevision",
      "#operation": "operationId", "#attempt": "attemptId",
    },
    ExpressionAttributeValues: {
      ...control.ExpressionAttributeValues, ":operation": fence.operationId, ":attempt": fence.attemptId,
    },
  };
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

  async function updateWriterFence(input) {
    try {
      await execute("UpdateItem", input);
    } catch (error) {
      if (error?.name === "ConditionalCheckFailedException") {
        throw new PersistenceConflictError("Library writer fence could not be changed.");
      }
      throw error;
    }
  }

  async function readIdempotency(request) {
    const { pk, sk } = idempotencyRequestKey(request);
    const item = await getStrong(pk, sk);
    const at = now().toISOString();
    return { item, at, decision: inspectIdempotency(request, item, at) };
  }

  async function readAfterWriteFailure(request, error) {
    try {
      return await readIdempotency(request);
    } catch {
      throw error;
    }
  }

  async function settleIdempotency(request, claimId, kind, buildResult) {
    const { item, at, decision } = await readIdempotency(request);
    if (decision.outcome === "REPLAY" && item.claimId === claimId && decision.result.kind === kind) return decision.result;
    if (decision.outcome !== "IN_PROGRESS" || item.claimId !== claimId) {
      throw new PersistenceConflictError("Idempotency claim is no longer eligible for settlement.");
    }

    const { result, mutation } = buildResult(item.pk, at);
    const terminal = settleIdempotencyClaim(request, item, claimId, result, at);
    const put = putIdempotencySettlement(tableName, terminal);
    try {
      if (mutation) {
        await execute("TransactWriteItems", {
          ClientRequestToken: randomUUID(), TransactItems: [{ Put: put }, { Put: putIfAbsent(tableName, mutation) }],
        });
      } else {
        await execute("PutItem", put);
      }
      return terminal.result;
    } catch (error) {
      const observed = await readAfterWriteFailure(request, error);
      if (observed.decision.outcome === "REPLAY" && observed.item.claimId === claimId && observed.decision.result.kind === kind) {
        return observed.decision.result;
      }
      if (error?.name === "ConditionalCheckFailedException" || isTransactionContention(error)) {
        throw new PersistenceConflictError("Idempotency settlement could not be committed.");
      }
      throw error;
    }
  }

  return Object.freeze({
    async getIdempotency(request) {
      return (await readIdempotency(request)).decision;
    },

    async claimIdempotency(request) {
      const { item, at, decision } = await readIdempotency(request);
      if (decision.outcome !== "START" && decision.outcome !== "EXPIRED") return decision;

      const claim = createIdempotencyClaim(request, at);
      const claimed = Object.freeze({ outcome: "CLAIMED", claimId: claim.claimId });
      try {
        await execute("PutItem", putIdempotencyClaim(tableName, claim, item));
        return claimed;
      } catch (error) {
        const observed = await readAfterWriteFailure(request, error);
        if (observed.decision.outcome === "IN_PROGRESS" && observed.item.claimId === claim.claimId) return claimed;
        if (error?.name !== "ConditionalCheckFailedException") throw error;
        if (observed.decision.outcome === "START" || observed.decision.outcome === "EXPIRED") {
          throw new PersistenceConflictError("Idempotency claim changed. Retry the request.");
        }
        return observed.decision;
      }
    },

    failIdempotency(request, claimId, code) {
      return settleIdempotency(request, claimId, "ERROR", () => ({ result: { kind: "ERROR", code } }));
    },

    async commitSyntheticIdempotencyMutation(request, claimId) {
      const { sk } = idempotencyRequestKey(request);
      if (!sk.startsWith(`IDEMPOTENCY#${SYNTHETIC_IDEMPOTENCY_OPERATION}#`)) {
        throw new TypeError("A synthetic idempotency operation is required.");
      }
      return settleIdempotency(request, claimId, "RESOURCE", (pk, at) => {
        const id = randomUUID();
        return {
          result: { kind: "RESOURCE", statusCode: 201, resourceId: id },
          mutation: {
            pk, sk: libraryIdempotencyProofKey(id), itemType: LIBRARY_ITEM_TYPES.IDEMPOTENCY_PROOF,
            contractVersion: LIBRARY_CONTRACT_VERSION, id, createdAt: at,
          },
        };
      });
    },

    async getControl(principal) {
      const pk = ownerPartition(principal);
      const item = await getStrong(pk, LIBRARY_CONTROL_KEY);
      return item === undefined ? undefined : parseLibraryControl(item, pk);
    },

    async acquireWriterFence(principal, { sourceGeneration, sourceLibraryRevision, operationId }) {
      const pk = ownerPartition(principal);
      const clock = now();
      const fence = parseLibraryOperationFence({
        operationId, attemptId: randomUUID(), sourceGeneration, sourceLibraryRevision,
        expiresAt: new Date(clock.getTime() + WRITER_FENCE_LEASE_MS).toISOString(),
      });
      const control = controlCondition(tableName, pk, fence);
      await updateWriterFence({
        ...control,
        ConditionExpression: control.ConditionExpression + " AND (attribute_not_exists(#fence) OR #fence.#expiry <= :now)",
        UpdateExpression: "SET #fence = :fence",
        ExpressionAttributeNames: { ...control.ExpressionAttributeNames, "#expiry": "expiresAt" },
        ExpressionAttributeValues: { ...control.ExpressionAttributeValues, ":now": clock.toISOString(), ":fence": fence },
      });
      return fence;
    },

    async renewWriterFence(principal, observedFence) {
      const pk = ownerPartition(principal);
      const fence = parseLibraryOperationFence(observedFence);
      const clock = now();
      const renewed = parseLibraryOperationFence({ ...fence,
        expiresAt: new Date(clock.getTime() + WRITER_FENCE_LEASE_MS).toISOString(),
      });
      const condition = ownedFenceCondition(tableName, pk, fence);
      await updateWriterFence({
        ...condition,
        ConditionExpression: condition.ConditionExpression + ` AND ${LIVE_FENCE_CONDITION}`
          + " AND #fence.#expiry = :observedExpiry AND #fence.#expiry <= :nextExpiry",
        UpdateExpression: "SET #fence.#expiry = :nextExpiry",
        ExpressionAttributeNames: { ...condition.ExpressionAttributeNames, "#expiry": "expiresAt" },
        ExpressionAttributeValues: {
          ...condition.ExpressionAttributeValues,
          ":now": clock.toISOString(), ":observedExpiry": fence.expiresAt, ":nextExpiry": renewed.expiresAt,
        },
      });
      return renewed;
    },

    async releaseWriterFence(principal, observedFence) {
      const pk = ownerPartition(principal);
      const condition = ownedFenceCondition(tableName, pk, parseLibraryOperationFence(observedFence));
      await updateWriterFence({
        ...condition,
        UpdateExpression: "REMOVE #fence",
      });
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
      validateLibraryGenerationId(sourceGeneration);
      if (sourceGeneration === generationId) throw new TypeError("A staged generation needs a distinct ID.");

      const clock = now().toISOString();
      const item = createStagedGeneration({ pk, generationId, operationId, attemptId, createdAt: clock });
      const condition = ownedFenceCondition(tableName, pk, { sourceGeneration, sourceLibraryRevision, operationId, attemptId });
      try {
        await execute("TransactWriteItems", {
          ClientRequestToken: randomUUID(),
          TransactItems: [
            { ConditionCheck: {
              ...condition,
              ConditionExpression: condition.ConditionExpression + ` AND ${LIVE_FENCE_CONDITION}`,
              ExpressionAttributeNames: { ...condition.ExpressionAttributeNames, "#expiry": "expiresAt" },
              ExpressionAttributeValues: { ...condition.ExpressionAttributeValues, ":now": clock },
            } },
            { Put: {
              TableName: tableName, Item: item, ConditionExpression: "attribute_not_exists(#pk)",
              ExpressionAttributeNames: { "#pk": "pk" },
            } },
          ],
        });
      } catch (error) {
        if (isTransactionContention(error)) {
          throw new PersistenceConflictError("Staged library generation could not be created.");
        }
        throw error;
      }
      return item;
    },
  });
}
