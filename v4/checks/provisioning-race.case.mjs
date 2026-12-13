import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as afterTurn } from "node:timers/promises";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { accountKey } from "../contracts/identity-session.mjs";
import { AUTH_IDENTITY_TABLE } from "../infrastructure/bootstrap/oauth-api-model.mjs";
import { cleanProvisioningFixture, createProvisioningPort, makeRacePlan, proveProvisioningRace } from "../scripts/prove-provisioning-race.mjs";
import { createMemoryPort } from "./support/persistence-memory.mjs";

function fixturePort({ serial = false, reason = "ConditionalCheckFailed" } = {}) {
  const memory = createMemoryPort();
  const key = pk => `${AUTH_IDENTITY_TABLE}\u0000${pk}`;
  const operations = [];
  let writes = 0;
  return {
    items: memory.items,
    operations,
    async execute(operation, input, dispatched) {
      operations.push(operation);
      if (operation === "TransactGetItems") {
        return { Responses: input.TransactItems.map(({ Get }) => {
          assert.equal(Get.TableName, AUTH_IDENTITY_TABLE);
          return { Item: structuredClone(memory.items.get(key(Get.Key.pk))) };
        }) };
      }
      if (operation === "TransactWriteItems" && input.TransactItems[0].Delete) {
        for (const { Delete } of input.TransactItems) {
          assert.equal(Delete.TableName, AUTH_IDENTITY_TABLE);
          const row = memory.items.get(key(Delete.Key.pk));
          assert.ok(row);
          for (const [index, field] of Object.values(Delete.ExpressionAttributeNames).entries()) {
            assert.equal(row[field], Delete.ExpressionAttributeValues[`:v${index}`]);
          }
          assert.match(Delete.ConditionExpression, /#f0 = :v0/);
        }
        for (const { Delete } of input.TransactItems) memory.items.delete(key(Delete.Key.pk));
        return {};
      }
      if (operation !== "TransactWriteItems") return memory.execute(operation, input);
      const requestId = `fixture-request-${++writes}`;
      if (serial && writes === 2) await afterTurn();
      dispatched();
      await afterTurn();
      try {
        await memory.execute(operation, input);
        return { $metadata: { requestId } };
      } catch (error) {
        error.$metadata = { requestId };
        error.CancellationReasons = [{ Code: "None" }, { Code: reason }, { Code: "None" }];
        throw error;
      }
    },
  };
}

test("WP-013 SDK commands report each competing dispatch exactly once", async () => {
  const dispatched = new Map();
  const requests = new Map();
  const reasons = [{ Code: "None" }, { Code: "TransactionConflict" }, { Code: "None" }];
  const port = createProvisioningPort(new DynamoDBClient({
    region: "us-west-2",
    endpoint: "http://127.0.0.1:1",
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    maxAttempts: 1,
    requestHandler: { async handle(request) {
      const { ClientRequestToken: token } = JSON.parse(new TextDecoder().decode(request.body));
      assert.ok(!requests.has(token), "Each command must send one request.");
      requests.set(token, performance.now());
      await afterTurn();
      const rejected = token === "second";
      const body = rejected ? { __type: "TransactionCanceledException", CancellationReasons: reasons } : {};
      return { response: { statusCode: rejected ? 400 : 200,
        headers: { "x-amzn-requestid": `local-${token}` }, body: Buffer.from(JSON.stringify(body)) } };
    } },
  }));
  try {
    const [first, second] = await Promise.allSettled(["first", "second"].map(token =>
      port.execute("TransactWriteItems", { ClientRequestToken: token, TransactItems: [] }, () => {
        assert.ok(!dispatched.has(token), "Each command must record only its own dispatch once.");
        dispatched.set(token, performance.now());
      })));
    assert.equal(first.status, "fulfilled");
    assert.equal(first.value.$metadata.requestId, "local-first");
    assert.equal(second.status, "rejected");
    assert.equal(second.reason.name, "TransactionCanceledException");
    assert.equal(second.reason.$metadata.requestId, "local-second");
    assert.deepEqual(second.reason.CancellationReasons, reasons);
    assert.deepEqual([...requests.keys()].sort(), ["first", "second"]);
    assert.deepEqual([...dispatched.keys()].sort(), ["first", "second"]);
    for (const [token, sentAt] of requests) assert.ok(dispatched.get(token) <= sentAt);
  } finally {
    port.close();
  }
});

test("WP-013 race proof distinguishes a failed condition from DynamoDB's transaction-conflict code", async () => {
  for (const reason of ["ConditionalCheckFailed", "TransactionConflict"]) {
    const port = fixturePort({ reason });
    const journal = [];
    const result = await proveProvisioningRace(port.execute, makeRacePlan(), row => journal.push(row));
    assert.deepEqual(result, { result: "PASS", overlap: true, serviceConflict: reason === "TransactionConflict",
      competingWriteRejected: true, bothRequestsIdentified: true, accounts: 1, mappings: 1,
      consumedInvitations: 1, losingAccountAbsent: true });
    assert.deepEqual(port.operations, ["TransactGetItems", "PutItem", "TransactWriteItems", "TransactWriteItems",
      "TransactGetItems", "TransactGetItems", "TransactWriteItems", "TransactGetItems"]);
    assert.equal(port.items.size, 0);
    assert.deepEqual(journal.at(-1), { event: "cleanup", deleted: 3, keysVerifiedAbsent: 4, verified: true });
  }
});

test("WP-013 reports partial when the two requests did not overlap", async () => {
  const port = fixturePort({ serial: true });
  const result = await proveProvisioningRace(port.execute, makeRacePlan(), () => {});
  assert.equal(result.result, "PARTIAL");
  assert.equal(result.overlap, false);
  assert.equal(port.items.size, 0);
});

test("WP-013 refuses to seed or clean over a non-fixture record", async () => {
  const memory = fixturePort();
  const plan = makeRacePlan();
  const existing = { pk: accountKey(plan.userIds[0]), itemType: "Account", status: "DISABLED" };
  memory.items.set(`${AUTH_IDENTITY_TABLE}\u0000${existing.pk}`, existing);
  await assert.rejects(proveProvisioningRace(memory.execute, plan, () => assert.fail("no write intent")), /already in use/);
  await assert.rejects(cleanProvisioningFixture(memory.execute, plan), /Cleanup was refused/);
  assert.deepEqual(memory.operations, ["TransactGetItems", "TransactGetItems"]);
  assert.equal(memory.items.size, 1);
});

test("WP-013 cleans an owned invitation if the seed committed but its response was lost", async () => {
  const port = fixturePort();
  const journal = [];
  await assert.rejects(proveProvisioningRace(async (operation, input, dispatched) => {
    const result = await port.execute(operation, input, dispatched);
    if (operation === "PutItem") throw new Error("seed response lost");
    return result;
  }, makeRacePlan(), row => journal.push(row)), /seed response lost/);
  assert.equal(port.items.size, 0);
  assert.deepEqual(journal.at(-1), { event: "cleanup", deleted: 1, keysVerifiedAbsent: 4, verified: true });
});
