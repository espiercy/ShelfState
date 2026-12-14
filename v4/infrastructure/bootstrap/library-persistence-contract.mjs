import assert from "node:assert/strict";
import { LIBRARY_OWNER_KEY_PREFIX } from "../../contracts/library-persistence.mjs";
import { requiredTags, resourceName } from "../lib/naming.mjs";
import { AUTH_ACCOUNT, AUTH_REGION } from "./oauth-api-model.mjs";

export const LIBRARY_PERSISTENCE_PHASE = "library-persistence";

export function assertLibraryPersistenceDevelopment(config) {
  assert.equal(config.environmentName, "dev", "WP-014 Library persistence is development-only");
  assert.equal(config.accountId, AUTH_ACCOUNT, "WP-014 requires the explicit accepted development account");
  assert.equal(config.primaryRegion, AUTH_REGION);
  assert.equal(config.namePrefix, "shelfstate-v4-dev");
}

export function libraryRepositoryPolicy(tableArn) {
  const leadingKeys = "dynamodb:LeadingKeys";
  const attributes = "dynamodb:Attributes";
  const enclosing = "dynamodb:EnclosingOperation";
  const ownerKeys = { [leadingKeys]: `${LIBRARY_OWNER_KEY_PREFIX}*` };
  const scope = {
    "ForAllValues:StringLike": ownerKeys,
    "ForAnyValue:StringLike": ownerKeys,
    Null: { [leadingKeys]: "false" },
  };
  const noReturnedItem = { "dynamodb:ReturnValues": "NONE" };
  const allow = (Action, Condition) => ({ Effect: "Allow", Action, Resource: tableArn, Condition });
  return { Version: "2012-10-17", Statement: [
    allow(["dynamodb:GetItem", "dynamodb:Query"], {
      ...scope, StringNotEquals: { [enclosing]: "TransactGetItems" },
    }),
    // ConditionCheckItem is only available inside TransactWriteItems.
    allow("dynamodb:ConditionCheckItem", { ...scope, StringEqualsIfExists: noReturnedItem }),
    allow("dynamodb:PutItem", {
      ...scope,
      StringEquals: { [enclosing]: "TransactWriteItems" },
      StringEqualsIfExists: noReturnedItem,
      "ForAllValues:StringEquals": { [attributes]: [
        "pk", "sk", "itemType", "contractVersion", "generationId", "operationId", "attemptId", "createdAt",
      ] },
      Null: { ...scope.Null, [attributes]: "false" },
    }),
  ] };
}

function resourceMetadata(resource, logicalId, metadata = {}) {
  return Object.hasOwn(resource?.Metadata ?? {}, "aws:cdk:path")
    ? { "aws:cdk:path": `ShelfStateV4DevLibraryPersistence/${logicalId}`, ...metadata }
    : metadata;
}

export function assertLibraryPersistenceTemplate(template, config) {
  assertLibraryPersistenceDevelopment(config);
  const { LibraryTable, LibraryRepositoryPolicy } = template.Resources ?? {};
  const policyMetadata = resourceMetadata(LibraryRepositoryPolicy, "LibraryRepositoryPolicy");
  assert.deepEqual(template.Resources, {
    LibraryTable: {
      Type: "AWS::DynamoDB::Table",
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
      Metadata: resourceMetadata(LibraryTable, "LibraryTable", { ShelfStateStatefulPolicy: "retained" }),
      Properties: {
        TableName: resourceName(config, "library", 255),
        TableClass: "STANDARD",
        BillingMode: "PAY_PER_REQUEST",
        AttributeDefinitions: [{ AttributeName: "pk", AttributeType: "S" }, { AttributeName: "sk", AttributeType: "S" }],
        KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }, { AttributeName: "sk", KeyType: "RANGE" }],
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true, RecoveryPeriodInDays: 35 },
        DeletionProtectionEnabled: true,
        Tags: Object.entries(requiredTags(config)).map(([Key, Value]) => ({ Key, Value })),
      },
    },
    LibraryRepositoryPolicy: {
      Type: "AWS::IAM::ManagedPolicy",
      ...(Object.keys(policyMetadata).length > 0 && { Metadata: policyMetadata }),
      Properties: {
        ManagedPolicyName: resourceName(config, "library-persistence", 128),
        Description: "ShelfState V4 dev library repository access, unattached until the Library runtime is deployed.",
        PolicyDocument: libraryRepositoryPolicy({ "Fn::GetAtt": ["LibraryTable", "Arn"] }),
      },
    },
  });
  assert.equal(template.Outputs, undefined, "Library persistence must not export cross-stack bindings");
}
