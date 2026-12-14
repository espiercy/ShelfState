import { RemovalPolicy } from "aws-cdk-lib";
import { CfnTable } from "aws-cdk-lib/aws-dynamodb";
import { CfnManagedPolicy } from "aws-cdk-lib/aws-iam";
import { assertLibraryPersistenceDevelopment, libraryRepositoryPolicy } from "../bootstrap/library-persistence-contract.mjs";
import { resourceName } from "./naming.mjs";

export function addLibraryPersistence(stack, config) {
  assertLibraryPersistenceDevelopment(config);
  const table = new CfnTable(stack, "LibraryTable", {
    tableName: resourceName(config, "library", 255),
    tableClass: "STANDARD",
    billingMode: "PAY_PER_REQUEST",
    attributeDefinitions: [{ attributeName: "pk", attributeType: "S" }, { attributeName: "sk", attributeType: "S" }],
    keySchema: [{ attributeName: "pk", keyType: "HASH" }, { attributeName: "sk", keyType: "RANGE" }],
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true, recoveryPeriodInDays: 35 },
    deletionProtectionEnabled: true,
    // DynamoDB uses its AWS-owned encryption key when SSESpecification is omitted.
  });
  table.overrideLogicalId("LibraryTable");
  table.applyRemovalPolicy(RemovalPolicy.RETAIN);
  table.addMetadata("ShelfStateStatefulPolicy", "retained");

  const policy = new CfnManagedPolicy(stack, "LibraryRepositoryPolicy", {
    managedPolicyName: resourceName(config, "library-persistence", 128),
    description: "ShelfState V4 dev library repository access, unattached until the Library runtime is deployed.",
    policyDocument: libraryRepositoryPolicy(table.attrArn),
  });
  policy.overrideLogicalId("LibraryRepositoryPolicy");
}
