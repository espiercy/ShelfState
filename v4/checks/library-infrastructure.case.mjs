import assert from "node:assert/strict";
import test, { before } from "node:test";
import { App } from "aws-cdk-lib";
import { createApplicationSessions } from "../backend/auth/application-session.mjs";
import { createLibraryRepository } from "../backend/persistence/library-repository.mjs";
import { createAccount, createSession, generateOpaqueIdentifier } from "../contracts/identity-session.mjs";
import { assertLibraryPersistenceTemplate } from "../infrastructure/bootstrap/library-persistence-contract.mjs";
import { resolveEnvironmentConfig } from "../infrastructure/lib/environment.mjs";
import { validateLibraryPersistenceAssembly } from "../infrastructure/lib/template-guards.mjs";
import { createEnvironmentTopology } from "../infrastructure/lib/topology.mjs";
import { decision } from "./support/bootstrap-policy-evaluator.mjs";

const account = "710058944513";
const config = resolveEnvironmentConfig("dev", { SHELFSTATE_DEV_AWS_ACCOUNT_ID: account });
const implementationPhase = "library-persistence";
const tableName = "shelfstate-v4-dev-library";
const tableArn = `arn:aws:dynamodb:us-west-2:${account}:table/${tableName}`;
const leadingKeys = "dynamodb:LeadingKeys";
const enclosing = "dynamodb:EnclosingOperation";
const attributes = "dynamodb:Attributes";
const ownerId = "00000000-0000-4000-8000-000000000001";
const key = { [leadingKeys]: [`USER#${ownerId}`] };
const transaction = { ...key, [enclosing]: "TransactWriteItems" };
let assembly, template, policy;

before(() => {
  const app = new App({ analyticsReporting: false });
  createEnvironmentTopology(app, config, { implementationPhase });
  assembly = app.synth();
  [template] = assembly.stacks.map(stack => stack.template);
  policy = structuredClone(template.Resources.LibraryRepositoryPolicy.Properties.PolicyDocument);
  for (const statement of policy.Statement) {
    assert.deepEqual(statement.Resource, { "Fn::GetAtt": ["LibraryTable", "Arn"] });
    statement.Resource = tableArn;
  }
});

test("WP-014 synthesizes one protected development stack with only the Library table and unattached policy", () => {
  validateLibraryPersistenceAssembly(assembly, config);
  assert.deepEqual(assembly.stacks.map(stack => stack.stackName), ["shelfstate-v4-dev-library-persistence"]);
  assert.deepEqual(Object.keys(template.Resources).sort(), ["LibraryRepositoryPolicy", "LibraryTable"]);
  const table = template.Resources.LibraryTable;
  assert.equal(table.DeletionPolicy, "Retain");
  assert.equal(table.UpdateReplacePolicy, "Retain");
  assert.deepEqual(table.Properties, {
    TableName: tableName,
    AttributeDefinitions: [{ AttributeName: "pk", AttributeType: "S" }, { AttributeName: "sk", AttributeType: "S" }],
    KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }, { AttributeName: "sk", KeyType: "RANGE" }],
    TableClass: "STANDARD", BillingMode: "PAY_PER_REQUEST", DeletionProtectionEnabled: true,
    PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true, RecoveryPeriodInDays: 35 },
    Tags: [{ Key: "Environment", Value: "dev" }, { Key: "ManagedBy", Value: "AWS-CDK" }, { Key: "Project", Value: "ShelfState" }],
  }); // DynamoDB's AWS-owned key is selected by the absent SSESpecification.
  assert.equal(template.Resources.LibraryRepositoryPolicy.Properties.ManagedPolicyName, "shelfstate-v4-dev-library-persistence");
});

test("the Library persistence phase requires the exact dev target and cannot activate existing infrastructure phases", () => {
  for (const [target, error] of [
    [resolveEnvironmentConfig("prod", { SHELFSTATE_PROD_AWS_ACCOUNT_ID: account }), /development-only/],
    [resolveEnvironmentConfig("dev"), /explicit accepted development account/],
    [resolveEnvironmentConfig("dev", { SHELFSTATE_DEV_AWS_ACCOUNT_ID: "123456789012" }), /accepted development account/],
    [{ ...config, primaryRegion: "us-east-1" }, /us-west-2/],
  ]) {
    assert.throws(() => createEnvironmentTopology(new App(), target, { implementationPhase }), error);
  }
  assert.throws(() => createEnvironmentTopology(new App(), config, {
    implementationPhase, initializationPhase: "wp012-integration",
  }), /cannot be combined/);
  assert.throws(() => createEnvironmentTopology(new App(), config, { implementationPhase, initializationBindings: {} }), /external bindings/);
});

test("the template guard rejects broadened policy, attached roles, and table configuration drift", () => {
  for (const change of [
    value => { value.Resources.LibraryRepositoryPolicy.Properties.Roles = ["shelfstate-v4-dev-auth"]; },
    value => { value.Resources.LibraryRepositoryPolicy.Properties.PolicyDocument.Statement[0].Action.push("dynamodb:Scan"); },
    value => { value.Resources.LibraryTable.Properties.GlobalSecondaryIndexes = []; },
    value => { value.Resources.LibraryTable.Properties.StreamSpecification = { StreamViewType: "NEW_IMAGE" }; },
    value => { value.Resources.LibraryTable.Properties.SSESpecification = { SSEEnabled: true, SSEType: "KMS" }; },
    value => { delete value.Resources.LibraryTable.UpdateReplacePolicy; },
  ]) {
    const changed = structuredClone(template);
    change(changed);
    assert.throws(() => assertLibraryPersistenceTemplate(changed, config));
  }
});

test("the policy admits the actual strongly consistent reads and guarded staging request from the repository", async () => {
  const now = () => new Date("2026-12-13T18:00:00.000Z");
  const createdAt = now().toISOString();
  const expiry = "2026-12-13T19:00:00.000Z";
  const accountRow = createAccount({ userId: ownerId, createdAt });
  const sessionIdentifier = generateOpaqueIdentifier();
  const session = createSession({
    userId: ownerId, cognitoSubject: "fixture", sessionIdentifier, csrfToken: generateOpaqueIdentifier(),
    sessionVersion: 0, createdAt, authenticatedAt: createdAt, idleExpiresAt: expiry, absoluteExpiresAt: expiry, serverTokenBundle: "{}",
  });
  const auth = createApplicationSessions({
    accounts: { getAccount: async () => accountRow }, sessions: { getValidSession: async () => session }, now,
  });
  const requests = [];
  const repository = createLibraryRepository({ tableName, now, execute: async (operation, input) => {
    requests.push({ operation, input });
    return {};
  } });
  const source = "00000000-0000-4000-8000-000000000002";
  await auth.withAuthenticatedPrincipal(sessionIdentifier, async principal => {
    await repository.getControl(principal);
    for await (const page of repository.readGenerationPages(principal, source)) assert.deepEqual(page, []);
    await repository.stageGeneration(principal, { sourceGeneration: source, sourceLibraryRevision: 4,
      generationId: "00000000-0000-4000-8000-000000000003", operationId: "00000000-0000-4000-8000-000000000004",
      attemptId: "00000000-0000-4000-8000-000000000005" });
  });
  assert.deepEqual(requests.map(({ operation }) => operation), ["GetItem", "Query", "TransactWriteItems"]);
  for (const [index, { operation, input }] of requests.slice(0, 2).entries()) {
    assert.equal(input.ConsistentRead, true);
    const pk = index === 0 ? input.Key.pk : input.ExpressionAttributeValues[":pk"];
    assert.equal(decision(policy, `dynamodb:${operation}`, tableArn, { [leadingKeys]: [pk] }), "allow");
  }
  const [{ ConditionCheck: check }, { Put: put }] = requests[2].input.TransactItems;
  assert.equal(decision(policy, "dynamodb:ConditionCheckItem", tableArn, {
    [leadingKeys]: [check.Key.pk], [enclosing]: "TransactWriteItems",
  }), "allow");
  assert.equal(decision(policy, "dynamodb:PutItem", tableArn, {
    [leadingKeys]: [put.Item.pk], [enclosing]: "TransactWriteItems", [attributes]: Object.keys(put.Item),
  }), "allow");
});

test("runtime policy rejects direct writes, extra attributes, unscoped keys, and unrelated resources or actions", () => {
  assert.deepEqual(policy.Statement.flatMap(statement => statement.Action).sort(),
    ["dynamodb:ConditionCheckItem", "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:Query"]);
  const staged = { ...transaction, [attributes]: ["pk", "sk", "itemType", "contractVersion", "generationId", "operationId", "attemptId", "createdAt"] };
  for (const [action, resource, context] of [
    ["GetItem", tableArn, {}], ["Query", tableArn, { [leadingKeys]: [] }],
    ["Query", tableArn, { [leadingKeys]: [`USER#${ownerId}`, "ACCOUNT#other"] }],
    ["GetItem", tableArn, { ...key, [enclosing]: "TransactGetItems" }],
    ["PutItem", tableArn, { ...key, [attributes]: staged[attributes] }],
    ["PutItem", tableArn, { ...staged, [enclosing]: "TransactGetItems" }],
    ["PutItem", tableArn, transaction],
    ["PutItem", tableArn, { ...staged, [attributes]: [...staged[attributes], "title"] }],
    ["PutItem", tableArn, { ...staged, "dynamodb:ReturnValues": "ALL_OLD" }],
    ["ConditionCheckItem", tableArn, { ...transaction, "dynamodb:ReturnValues": "ALL_OLD" }],
    ["Query", `${tableArn}/index/other`, key],
    ...["identity-account", "session-auth"].map(name => ["GetItem", tableArn.replace(/library$/, name), key]),
    ["Query", tableArn.replace("-dev-", "-prod-"), key],
    ...["BatchGetItem", "BatchWriteItem", "Scan", "DeleteItem", "UpdateItem", "PartiQLInsert", "DeleteTable", "UpdateTable", "DescribeTable"]
      .map(action => [action, tableArn, staged]),
  ]) {
    assert.equal(decision(policy, `dynamodb:${action}`, resource, context), "implicitDeny", `${action} ${resource}`);
  }
  assert.equal(decision(policy, "kms:Decrypt", "*", key), "implicitDeny");
});
