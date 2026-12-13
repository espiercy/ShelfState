import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, fsyncSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, TransactGetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { createIdentityAccountRepository } from "../backend/persistence/identity-account-repository.mjs";
import { createAccount, createIdentityMap, createInvitation } from "../contracts/identity-session.mjs";
import { AUTH_ACCOUNT, AUTH_ENV, AUTH_IDENTITY_TABLE, AUTH_REGION } from "../infrastructure/bootstrap/oauth-api-model.mjs";

const table = AUTH_IDENTITY_TABLE;
const issuer = `https://cognito-idp.${AUTH_REGION}.amazonaws.com/${AUTH_ENV.SHELFSTATE_COGNITO_USER_POOL_ID}`;
const target = { account: AUTH_ACCOUNT, region: AUTH_REGION, table };
const profile = "shelfstate-wp006b-maintenance-readback";
const role = "AWSReservedSSO_AccountMaintenanceAdmin_1178646f7cac3937";
const schema = "shelfstate.wp013-provisioning-race/v1";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function makeRacePlan() {
  return { invitationId: randomUUID(), createdAt: new Date().toISOString(), userIds: [randomUUID(), randomUUID()] };
}

function fixture({ invitationId, createdAt, userIds }) {
  assert.ok(Array.isArray(userIds) && userIds.length === 2, "Exactly two candidate accounts are required.");
  assert.ok([invitationId, ...userIds].every(id => typeof id === "string" && uuid.test(id)), "Expected synthetic fixture UUIDs.");
  assert.equal(new Set([invitationId, ...userIds]).size, 3, "Fixture identifiers must be distinct.");
  const invitation = createInvitation({
    invitationId, createdAt, email: `wp013-${invitationId}@example.invalid`,
    expiresAt: new Date(Date.parse(createdAt) + 15 * 60_000).toISOString(),
  });
  const candidates = userIds.map(userId => ({
    account: createAccount({ userId, createdAt }),
    identityMap: createIdentityMap({ userId, createdAt, issuer, subject: `wp013:${invitationId}` }),
    invitation,
  }));
  return { invitation, candidates, keys: [invitation.pk, candidates[0].identityMap.pk, ...candidates.map(x => x.account.pk)] };
}

async function snapshot(execute, keys) {
  const { Responses } = await execute("TransactGetItems", {
    TransactItems: keys.map(pk => ({ Get: { TableName: table, Key: { pk } } })),
  });
  assert.equal(Responses?.length, keys.length, "DynamoDB did not return a complete fixture snapshot.");
  return Responses.map(({ Item }, index) => {
    assert.ok(Item === undefined || Item.pk === keys[index], "DynamoDB returned the wrong fixture key.");
    return Item;
  });
}

function consumed({ account, invitation }) {
  return { ...invitation, status: "CONSUMED", consumedAt: account.createdAt, consumedBy: account.userId };
}

function conditionalDelete(row) {
  const fields = Object.entries(row);
  return { Delete: {
    TableName: table, Key: { pk: row.pk },
    ConditionExpression: fields.map((_, i) => `#f${i} = :v${i}`).join(" AND "),
    ExpressionAttributeNames: Object.fromEntries(fields.map(([key], i) => [`#f${i}`, key])),
    ExpressionAttributeValues: Object.fromEntries(fields.map(([, value], i) => [`:v${i}`, value])),
  } };
}

export async function cleanProvisioningFixture(execute, plan) {
  const { candidates, invitation, keys } = fixture(plan);
  const before = await snapshot(execute, keys);
  const ownership = [
    [invitation, ...candidates.map(consumed)], candidates.map(x => x.identityMap),
    ...candidates.map(x => [x.account]),
  ];
  before.forEach((row, i) => assert.ok(row === undefined || ownership[i].some(item => isDeepStrictEqual(row, item)),
    "Unexpected record at a fixture key. Cleanup was refused."));
  const present = before.filter(Boolean);
  if (present.length) {
    await execute("TransactWriteItems", { ClientRequestToken: randomUUID(), TransactItems: present.map(conditionalDelete) });
  }
  const after = await snapshot(execute, keys);
  assert.ok(after.every(row => row === undefined), "Fixture cleanup could not be verified.");
  return { deleted: present.length, keysVerifiedAbsent: keys.length };
}

export async function proveProvisioningRace(execute, plan, record) {
  const { invitation, candidates, keys } = fixture(plan);
  assert.ok((await snapshot(execute, keys)).every(row => row === undefined), "A planned fixture key is already in use.");
  record({ event: "keys-verified-unused", plan, ownerPid: process.pid });
  let seedAcknowledged = false;
  try {
    await execute("PutItem", {
      TableName: table, Item: invitation,
      ConditionExpression: "attribute_not_exists(#pk)", ExpressionAttributeNames: { "#pk": "pk" },
    });
    seedAcknowledged = true;
    const observed = candidates.map(() => ({}));
    const outcomes = await Promise.allSettled(candidates.map(async (candidate, i) => {
      const observation = observed[i];
      const repository = createIdentityAccountRepository({ tableName: table, async execute(operation, input) {
        try {
          const response = await execute(operation, input, () => { observation.dispatched = performance.now(); });
          observation.requestId = response.$metadata?.requestId;
          return response;
        } catch (error) {
          observation.requestId = error.$metadata?.requestId;
          observation.error = error.name;
          observation.reasons = error.CancellationReasons?.map(reason => reason.Code) ?? [];
          throw error;
        } finally {
          observation.settled = performance.now();
        }
      } });
      await repository.provisionInvitedAccount(candidate);
    }));
    const overlap = observed.every(x => Number.isFinite(x.dispatched))
      && Math.max(...observed.map(x => x.dispatched)) < Math.min(...observed.map(x => x.settled));
    const winners = outcomes.flatMap((outcome, i) => outcome.status === "fulfilled" ? [i] : []);
    record({ event: "transaction-outcomes", overlap, attempts: observed, statuses: outcomes.map(x => x.status) });
    assert.equal(winners.length, 1, "Exactly one provisioning transaction must commit.");
    const [winner] = winners;
    const loser = observed[1 - winner];
    assert.equal(loser.error, "TransactionCanceledException", "The losing request must be canceled by DynamoDB.");
    const expected = [consumed(candidates[winner]), candidates[winner].identityMap,
      ...candidates.map((c, i) => i === winner ? c.account : undefined)];
    assert.deepEqual(await snapshot(execute, keys), expected, "Expected one Account, one IdentityMap, and one consumed Invitation.");
    assert.ok(loser.reasons.length === 0 || (loser.reasons.length === 3 && loser.reasons[0] === "None"
      && loser.reasons.every(code => ["None", "ConditionalCheckFailed", "TransactionConflict"].includes(code))),
    "Unexpected cancellation reason or a conflict on the losing candidate's private account key.");
    const sharedReasons = loser.reasons.slice(1);
    const serviceConflict = sharedReasons.includes("TransactionConflict");
    const competingWriteRejected = serviceConflict || sharedReasons.includes("ConditionalCheckFailed");
    const bothRequestsIdentified = observed.every(x => typeof x.requestId === "string" && x.requestId)
      && observed[0].requestId !== observed[1].requestId;
    const result = { result: overlap && competingWriteRejected && bothRequestsIdentified ? "PASS" : "PARTIAL",
      overlap, serviceConflict, competingWriteRejected, bothRequestsIdentified, accounts: 1, mappings: 1,
      consumedInvitations: 1, losingAccountAbsent: true };
    record({ event: "provisioning-proof", ...result });
    return result;
  } finally {
    try {
      const cleanup = await cleanProvisioningFixture(execute, plan);
      // A timed-out Put could arrive after a clean read. Preserve the journal for a later cleanup-only check.
      const seedMayStillBeInFlight = !seedAcknowledged && cleanup.deleted === 0;
      record({ event: "cleanup", ...cleanup, verified: !seedMayStillBeInFlight });
    } catch (error) {
      record({ event: "cleanup", verified: false });
      throw error;
    }
  }
}

export function createProvisioningPort(client) {
  const database = DynamoDBDocumentClient.from(client);
  const commands = { PutItem: PutCommand, TransactGetItems: TransactGetCommand, TransactWriteItems: TransactWriteCommand };
  return {
    execute(operation, input, dispatched) {
      const command = new commands[operation](input);
      // The document SDK merges this command stack again during low-level resolution.
      if (dispatched) command.middlewareStack.add(next => args => {
        dispatched();
        return next(args);
      }, { step: "finalizeRequest", priority: "low", name: "markProvisioningRequestDispatch", override: true });
      return database.send(command, { abortSignal: AbortSignal.timeout(10_000) });
    },
    close: () => client.destroy(),
  };
}

function developmentPort() {
  const awsEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^AWS_/i.test(name)));
  function aws(args, env) {
    return JSON.parse(execFileSync("aws", [...args, "--no-cli-pager"], {
      env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 12_000, windowsHide: true,
    }));
  }
  const { AccessKeyId: accessKeyId, SecretAccessKey: secretAccessKey, SessionToken: sessionToken, Expiration: expiration } =
    aws(["configure", "export-credentials", "--profile", profile, "--format", "process"], awsEnv);
  assert.ok(sessionToken && Date.parse(expiration) > Date.now() + 120_000, "Fresh approved SSO credentials are required.");
  const actor = aws(["sts", "get-caller-identity", "--region", AUTH_REGION, "--output", "json"], {
    ...awsEnv, AWS_CONFIG_FILE: process.platform === "win32" ? "NUL" : "/dev/null", AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: "true",
    AWS_ACCESS_KEY_ID: accessKeyId, AWS_SECRET_ACCESS_KEY: secretAccessKey, AWS_SESSION_TOKEN: sessionToken,
  });
  assert.equal(actor.Account, AUTH_ACCOUNT, "Unexpected AWS account.");
  assert.ok(actor.Arn?.startsWith(`arn:aws:sts::${AUTH_ACCOUNT}:assumed-role/${role}/`), "Unexpected AWS maintenance identity.");
  return createProvisioningPort(new DynamoDBClient({
    region: AUTH_REGION, endpoint: `https://dynamodb.${AUTH_REGION}.amazonaws.com`, maxAttempts: 1,
    credentials: { accessKeyId, secretAccessKey, sessionToken },
  }));
}

async function main([mode, evidence, ...extra]) {
  assert.ok(["--execute-development", "--cleanup-development"].includes(mode) && evidence && isAbsolute(evidence)
    && !extra.length, "Supply an explicit development mode and one absolute private evidence path.");
  const root = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
  const directory = realpathSync(dirname(evidence));
  const fromRepo = relative(root, directory);
  assert.ok(isAbsolute(fromRepo) || fromRepo === ".." || fromRepo.startsWith(`..${sep}`), "Keep fixture evidence outside the repository.");
  const path = resolve(directory, relative(dirname(evidence), evidence));
  let first;
  if (mode === "--cleanup-development") {
    assert.equal(realpathSync(path), path, "Recovery must use the exact original evidence file.");
    const [header, intent] = readFileSync(path, "utf8").split("\n").slice(0, 2).map(line => JSON.parse(line));
    assert.equal(header.schema, schema, "Unexpected fixture evidence schema.");
    assert.deepEqual(header.target, target, "Unexpected fixture evidence target.");
    assert.equal(intent.event, "keys-verified-unused", "Original fixture ownership check is missing.");
    assert.ok(Number.isSafeInteger(intent.ownerPid) && intent.ownerPid > 1, "Original fixture process is unidentified.");
    assert.throws(() => process.kill(intent.ownerPid, 0), { code: "ESRCH" }, "Original fixture process may still be active.");
    first = intent;
  }
  const port = developmentPort();
  const handle = openSync(path, first ? "a" : "ax", 0o600);
  const record = value => {
    appendFileSync(handle, `${JSON.stringify(value)}\n`);
    fsyncSync(handle);
  };
  try {
    if (first) {
      const result = await cleanProvisioningFixture(port.execute, first.plan);
      record({ event: "cleanup-recovery", ...result, verified: true });
      console.log(JSON.stringify({ result: "CLEANUP_VERIFIED", ...result }));
      return;
    }
    record({ schema, target });
    const result = await proveProvisioningRace(port.execute, makeRacePlan(), record);
    console.log(JSON.stringify(result));
    if (result.result !== "PASS") process.exitCode = 2;
  } finally {
    closeSync(handle);
    port.close();
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(error => {
    const type = /^[A-Za-z]+(?:Error|Exception)$/.test(error.name) ? error.name : "UnexpectedError";
    const detail = error instanceof assert.AssertionError ? error.message.split("\n", 1)[0] : undefined;
    console.error(JSON.stringify({ result: "STOPPED", type, detail }));
    process.exitCode = 1;
  });
}
