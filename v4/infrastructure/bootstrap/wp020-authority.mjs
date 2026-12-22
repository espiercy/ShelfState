import assert from "node:assert/strict";
import { digest, hash, hashObject, parseEvidenceJson } from "../../scripts/release/schema.mjs";
import { callerWindowCapForUpdate, target, WP020_UPDATE_STACKS } from "./initialization.mjs";
import { ACCOUNT_PROVISIONING_PHASE, AUTH_ACCOUNT, AUTH_API_ID, AUTH_LOG_ARN, AUTH_REGION, AUTH_WEST_STEADY } from "./oauth-api-model.mjs";
import { wp012ExecutionPolicies } from "./wp012-integration.mjs";
import {
  libraryCode, LIBRARY_CURSOR_SECRET, LIBRARY_LOG_NAME, LIBRARY_RUNTIME_BOUNDARY, LIBRARY_RUNTIME_NAME,
} from "./wp020-library.mjs";

export const WP020_ARCHIVE_SHA256 = "e736d6d434146555320188c8a663a8a61fab2b0705337059bff2b5d84f80bab2";
const previewVersion = "OfflinePreview";
const approvedTemplates = {
  api: "7d2d7dda2f4173ecfec3947014c2a5ec73dd686d27a6ae8f12a3da921cf3efea",
  edge: "51fd57420dd13a1f1e665863824fe835b7d367139cf87400126fc6cfb2afd7ef",
};
const baselineTemplates = {
  api: "20240d729b29bbc45b0b2babcdf3f9a0e3aff59e8060e2310aa47608e361dc39",
  edge: "7e60e34a5491bab39156a8f679f677a819df20e0159e3816c43fb3aa7ff33e62",
};

function reviewedVersion(versionId) {
  const code = libraryCode({ sha256: WP020_ARCHIVE_SHA256, versionId });
  assert.notEqual(versionId, previewVersion, "A verified published Library version is required");
  return code;
}

// Inputs must come from authenticated readback. This constructor binds the
// two recorded templates and permits only the one version substitution.
export function wp020UpdateRequest(component, templateBytes, { liveTemplate, archiveBytes, versionId }) {
  assert.ok(Object.hasOwn(WP020_UPDATE_STACKS, component), "Unknown WP-020 component");
  assert.ok(templateBytes.byteLength <= 51200, "Use the inline reviewed template");
  assert.equal(hashObject(liveTemplate), baselineTemplates[component], "WP-012 deployed baseline differs");
  const candidate = parseEvidenceJson(templateBytes);
  if (component === "api") {
    assert.equal(hash(archiveBytes), WP020_ARCHIVE_SHA256, "Published Library ZIP differs from the reviewed bytes");
    assert.deepEqual(candidate.Resources.LibraryFunction.Properties.Code, reviewedVersion(versionId));
    candidate.Resources.LibraryFunction.Properties.Code.S3ObjectVersion = previewVersion;
  }
  assert.equal(hashObject(candidate), approvedTemplates[component], "WP-020 template differs from the reviewed candidate");
  return {
    StackName: WP020_UPDATE_STACKS[component],
    ChangeSetName: `wp020-${component}-${hash(templateBytes)}`,
    ChangeSetType: "UPDATE",
    RoleARN: target(AUTH_ACCOUNT, ACCOUNT_PROVISIONING_PHASE).executionRole,
    TemplateBody: Buffer.from(templateBytes).toString("utf8"),
    Parameters: [{ ParameterKey: "BootstrapVersion", UsePreviousValue: true }],
    ...(component === "api" && { Capabilities: ["CAPABILITY_NAMED_IAM"] }),
    IncludeNestedStacks: false,
    ImportExistingResources: false,
    RollbackConfiguration: { MonitoringTimeInMinutes: 0, RollbackTriggers: [] },
  };
}

export function wp020CallerWindow(component, templateSha256, regionalRole, state, changeSetId) {
  assert.ok(Object.hasOwn(WP020_UPDATE_STACKS, component), "Unknown WP-020 component");
  digest(templateSha256);
  return callerWindowCapForUpdate(AUTH_ACCOUNT, WP020_UPDATE_STACKS[component], regionalRole,
    `wp020-${component}-${templateSha256}`, state, changeSetId);
}

const sessionRoutes = {
  CurrentSession: "zganm38", Logout: "zbax92s", GlobalLogout: "e7glvwe", SessionRefresh: "7ckpv78", Reauthenticate: "qr0f08u",
};

// The edge update already fits these exact installed policy versions.
export function wp020SteadyPolicies() {
  const policies = wp012ExecutionPolicies(sessionRoutes);
  assert.deepEqual(policies.map(hashObject),
    [AUTH_WEST_STEADY[0], "04047f6940d4dbfaebbc93f52b2ab341755624b860274756bcda059beede0884"]);
  return policies;
}

const api = `arn:aws:apigateway:${AUTH_REGION}::/apis/${AUTH_API_ID}`;
const collections = [`${api}/integrations`, `${api}/routes`];
const children = collections.map(path => path + "/*");
const protectedChildren = [
  ...["ilww7o2", "1v366jh"].map(id => `${api}/integrations/${id}`),
  ...["9cegm9d", "roczgge", "rvhl2xm", ...Object.values(sessionRoutes)].map(id => `${api}/routes/${id}`),
];
const logGroup = `arn:aws:logs:${AUTH_REGION}:${AUTH_ACCOUNT}:log-group:${LIBRARY_LOG_NAME}`;
const logs = [logGroup, logGroup + ":*"];
const lambda = `arn:aws:lambda:${AUTH_REGION}:${AUTH_ACCOUNT}:function:${LIBRARY_RUNTIME_NAME}`;
const role = `arn:aws:iam::${AUTH_ACCOUNT}:role/${LIBRARY_RUNTIME_NAME}`;
const existingRuntimeNames = ["shelfstate-v4-dev-auth", "shelfstate-v4-dev-health"];
const existingFunctions = existingRuntimeNames.map(name => `arn:aws:lambda:${AUTH_REGION}:${AUTH_ACCOUNT}:function:${name}`);
const existingRoles = existingRuntimeNames.map(name => `arn:aws:iam::${AUTH_ACCOUNT}:role/${name}`);
const boundary = `arn:aws:iam::${AUTH_ACCOUNT}:policy/${LIBRARY_RUNTIME_BOUNDARY}`;
const secret = `arn:aws:secretsmanager:${AUTH_REGION}:${AUTH_ACCOUNT}:secret:${LIBRARY_CURSOR_SECRET}-??????`;
const viaSecretsManager = `secretsmanager.${AUTH_REGION}.amazonaws.com`;
const secretKms = ["kms:GenerateDataKey", "kms:Decrypt"];
const bootstrap = `arn:aws:ssm:${AUTH_REGION}:${AUTH_ACCOUNT}:parameter/cdk-bootstrap/hnb659fds/version`;
const westRegion = { "aws:RequestedRegion": AUTH_REGION };
const tags = { "aws:RequestTag/Project": "ShelfState", "aws:RequestTag/Environment": "dev", "aws:RequestTag/ManagedBy": "AWS-CDK" };

const actions = (service, names) => names.map(name => `${service}:${name}`);
const allow = (Action, Resource, StringEquals) => ({
  Effect: "Allow", Action, Resource, ...(StringEquals && { Condition: { StringEquals } }),
});
const denyOtherResources = (Action, NotResource) => ({ Effect: "Deny", Action, NotResource });

// One temporary replacement for West v14. Explicit scope limits apply also
// to the installed WestEdge v15 grants while this policy is the default.
export function wp020ApiWestPolicy(state, versionId) {
  assert.ok(["prepare", "execute"].includes(state), "Unknown WP-020 API authority state");
  const execute = state === "execute";
  const code = reviewedVersion(versionId);
  const objectArn = `arn:aws:s3:::${code.S3Bucket}/${code.S3Key}`;
  const logWrites = actions("logs", ["CreateLogGroup", "PutRetentionPolicy", "TagResource", "DeleteLogGroup"]);
  const bootstrapRead = allow("ssm:GetParameters", bootstrap);
  const assetRead = allow("s3:GetObject", objectArn);
  const apiRead = allow("apigateway:GET", execute ? [api, ...collections.map(path => path + "*")] : [api, ...collections, ...children]);
  const libraryLogs = allow(["logs:ListTagsForResource", "logs:GetDataProtectionPolicy", ...(execute ? logWrites : [])], logs);
  const libraryRole = allow(actions("iam", ["GetRole", "GetRolePolicy", "ListRolePolicies", "ListAttachedRolePolicies",
    ...(execute ? ["PutRolePolicy", "DeleteRolePolicy", "TagRole", "DeleteRole"] : [])]), role);
  const secretMetadata = allow(["secretsmanager:DescribeSecret", ...(execute ? ["secretsmanager:TagResource"] : [])], secret);
  const grants = [
    bootstrapRead,
    assetRead,
    allow("s3:GetObjectVersion", objectArn, { "s3:VersionId": versionId }),
    apiRead,
    allow([...actions("logs", ["DescribeLogGroups", "DescribeResourcePolicies", "DescribeIndexPolicies"]),
      // GenerateSecretString uses a regional action without a resource ARN.
      ...(execute ? ["secretsmanager:GetRandomPassword"] : [])], "*", westRegion),
    libraryLogs,
    libraryRole,
    allow(actions("iam", ["GetPolicy", "GetPolicyVersion", "ListEntitiesForPolicy", "ListPolicyVersions",
      ...(execute ? ["CreatePolicy", "DeletePolicy"] : [])]), boundary),
    allow(actions("lambda", ["GetFunction", "GetFunctionConfiguration", "GetFunctionCodeSigningConfig", "GetFunctionRecursionConfig",
      "GetRuntimeManagementConfig", "GetFunctionScalingConfig", "GetPolicy", "ListTags",
      ...(execute ? ["PutFunctionConcurrency", "DeleteFunctionConcurrency", "TagResource", "DeleteFunction", "RemovePermission"] : [])]), lambda),
    secretMetadata,
    ...(execute ? [
      allow("apigateway:POST", collections),
      allow("apigateway:DELETE", children),
      allow("iam:CreateRole", role, { ...tags, "iam:PermissionsBoundary": boundary }),
      allow("iam:PassRole", role, { "iam:PassedToService": "lambda.amazonaws.com" }),
      allow("lambda:CreateFunction", lambda, tags),
      allow("lambda:AddPermission", lambda, { "lambda:Principal": "apigateway.amazonaws.com" }),
      allow("secretsmanager:CreateSecret", secret, { ...tags, "secretsmanager:Name": LIBRARY_CURSOR_SECRET }),
    ] : []),
  ];
  // Fit the execution document within IAM's size limit by grouping disjoint
  // service namespaces. Keep the existing Lambda lifecycle grants separate.
  const grouped = [bootstrapRead, assetRead, apiRead, libraryLogs, libraryRole, secretMetadata];
  const executionGrants = execute ? [
    allow([...grouped.flatMap(statement => statement.Action), "lambda:UpdateFunctionConfiguration"],
      [...grouped.flatMap(statement => statement.Resource), ...existingFunctions]),
    ...grants.filter(statement => !grouped.includes(statement)),
  ] : grants;
  const scopedServices = ["apigateway:*", "iam:*", "lambda:*", "s3:*", "ssm:*", "logs:*", "secretsmanager:*", ...(execute ? secretKms : [])];
  const policy = { Version: "2012-10-17", Statement: [
    ...executionGrants,
    { Effect: "Deny", NotAction: scopedServices, Resource: "*" },
    // AWS's managed aws/secretsmanager key needs no identity grant. Avoid
    // blocking only CreateSecret's regional Secrets Manager KMS calls.
    ...(execute ? [{ Effect: "Deny", Action: secretKms, Resource: "*", Condition: { StringNotEquals: { "kms:ViaService": viaSecretsManager } } }] : []),
    // WestEdge's intersecting grants are the existing IAM families, Auth
    // log group, and exact API child IDs. Reject their mutation here.
    denyOtherResources("iam:*", [role, boundary, ...(execute ? existingRoles : [])]),
    // WestEdge already limits PassRole on these two roles to Lambda. Keep all
    // other IAM actions on those roles denied during execution and rollback.
    ...(execute ? [{ Effect: "Deny", NotAction: "iam:PassRole", Resource: existingRoles }] : []),
    { Effect: "Deny", Action: "logs:*", Resource: execute ? AUTH_LOG_ARN + "*" : [AUTH_LOG_ARN, AUTH_LOG_ARN + ":*"] },
    { Effect: "Deny", Action: "apigateway:DELETE", Resource: execute ? protectedChildren : "*" },
  ] };
  assert.ok(JSON.stringify(policy).length <= 6144, "WP-020 West policy exceeds the IAM managed-policy limit");
  return policy;
}
