import assert from "node:assert/strict";
import test, { before } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { createEnvironmentTopology } from "../infrastructure/lib/topology.mjs";
import { resolveEnvironmentConfig } from "../infrastructure/lib/environment.mjs";
import { validateLocalApiAssembly } from "../infrastructure/lib/template-guards.mjs";
import { callerWindowCap, executionPolicies, target } from "../infrastructure/bootstrap/initialization.mjs";
import {
  ACCOUNT_PROVISIONING_DEPENDENCY_REVIEW_SCHEMA, ACCOUNT_PROVISIONING_PREPARE_SCHEMA, ACCOUNT_PROVISIONING_REVIEW_SCHEMA, DEPLOYED_OAUTH_ASSET,
  AUTH_TYPES, OAUTH_API_PREPARATION_SCHEMA, OAUTH_API_REVIEW_SCHEMA, assertOAuthApiTemplate,
  assertAccountProvisioningResourceIdentities, assertAccountProvisioningUpdate,
  validateAccountProvisioningDependencyReview, validateAccountProvisioningPreparation, validateAccountProvisioningReview,
  validateOAuthApiClosure, validateOAuthApiPreparation, validateOAuthApiReview,
} from "../infrastructure/bootstrap/oauth-api-contract.mjs";
import {
  ACCOUNT_PROVISIONING_PHASE, AUTH_IDENTITY_TABLE, AUTH_PROVISIONING_ENV, AUTH_PROVISIONING_POLICY_NAME,
  AUTH_TABLE, AUTH_WEST_STEADY, oauthAccountProvisioningPolicy, oauthLogWrites,
  AUTH_ACCOUNT, AUTH_API_ID, AUTH_BOUNDARY_ARN, AUTH_DATA_POLICY_ARN, AUTH_ENV, AUTH_FUNCTION_ARN,
  AUTH_LOG_ARN, AUTH_LOG_NAME, AUTH_NAME, AUTH_REGION, AUTH_ROLE_ARN, AUTH_STACK_ARN, AUTH_WEST_BASELINE,
  oauthCode, oauthRuntimeBoundary, oauthTransactionPolicy,
} from "../infrastructure/bootstrap/oauth-api-model.mjs";
import { hash, hashObject } from "../scripts/release/schema.mjs";
import { packageAuthLambda } from "../scripts/package-auth-lambda.mjs";
import { credentialFreeEnvironment } from "../scripts/release/offline-environment.mjs";
import { decision } from "./support/bootstrap-policy-evaluator.mjs";

const phase = "oauth-api";
const deployment = target(AUTH_ACCOUNT, phase);
const configuration = resolveEnvironmentConfig("dev", { SHELFSTATE_DEV_AWS_ACCOUNT_ID: AUTH_ACCOUNT });
const assetBytes = Buffer.from("synthetic pinned ZIP");
const asset = { sha256: hash(assetBytes), versionId: "ExampleVersion/+" };
const baselineBindings = {
  apiId: AUTH_API_ID, integrationId: "ilww7o2", routeId: "9cegm9d",
  distributionId: "E12TCUGJF32BOD", oacId: "EN5JXKYHO4DZP",
  responseHeadersPolicyId: "0137bf2a-82ae-4d9e-9ff3-a1715aebd4c8",
  webAclArn: `arn:aws:wafv2:us-east-1:${AUTH_ACCOUNT}:global/webacl/shelfstate-v4-dev-edge/459bf955-cb3a-491f-97e8-9584c6d1a9ac`,
  userPoolArn: `arn:aws:cognito-idp:${AUTH_REGION}:${AUTH_ACCOUNT}:userpool/${AUTH_ENV.SHELFSTATE_COGNITO_USER_POOL_ID}`,
};
const sampleAuthIds = { authIntegrationId: "a123456", authLoginRouteId: "b123456", authCallbackRouteId: "c123456" };
const templateWith = (selectedPhase, capability, bindings) => {
  const app = new App({ analyticsReporting: false });
  const { stacks } = createEnvironmentTopology(app, configuration, {
    initializationPhase: selectedPhase, ...(bindings ? { initializationBindings: bindings } : {}),
  });
  const assembly = app.synth();
  if ([phase, ACCOUNT_PROVISIONING_PHASE].includes(selectedPhase)) validateLocalApiAssembly(assembly, configuration, selectedPhase, bindings);
  return Template.fromStack(stacks.get(capability)).toJSON();
};
let template, existingTemplate;
before(() => {
  existingTemplate = templateWith("api-children", "library-api");
  template = templateWith(phase, "library-api", asset);
});

test("WP-010 adds only the guarded auth resources to the original development API template", () => {
  assert.deepEqual(assertOAuthApiTemplate(template, asset), existingTemplate);
  const { Resources: r } = template;
  assert.equal(r.AuthFunction.Properties.Runtime, "nodejs24.x");
  assert.equal(r.AuthFunction.Properties.Handler, "backend/auth/handler.handler");
  assert.deepEqual(r.AuthFunction.Properties.Environment.Variables, AUTH_ENV);
  assert.deepEqual(r.AuthRole.Properties.ManagedPolicyArns, [AUTH_DATA_POLICY_ARN]);
  assert.deepEqual(r.DefaultStage.Properties.DefaultRouteSettings, { ThrottlingBurstLimit: 5, ThrottlingRateLimit: 1 });
  assert.equal(r.DefaultStage.Properties.AccessLogSettings, undefined);
  assert.deepEqual(Object.keys(AUTH_TYPES).sort(),
    Object.keys(r).filter(key => !Object.hasOwn(existingTemplate.Resources, key)).sort());
  for (const mutate of [
    t => { t.Resources.Api.Properties.DisableExecuteApiEndpoint = true; },
    t => { t.Resources.HealthFunction.Properties.Timeout = 15; },
    t => { t.Resources.AuthRole.Properties.ManagedPolicyArns.push("arn:aws:iam::aws:policy/AdministratorAccess"); },
    t => { t.Resources.AuthFunction.Properties.Environment.Variables.SHELFSTATE_SESSION_AUTH_TABLE = "other"; },
    t => { t.Resources.AuthFunction.Properties.LoggingConfig.ApplicationLogLevel = "INFO"; },
    t => { t.Resources.DefaultStage.Properties.AccessLogSettings = {}; },
    t => { t.Resources.AuthLoginRoute.Properties.RouteKey = "ANY /{proxy+}"; },
    t => { t.Resources.AuthCallbackInvokePermission.Properties.SourceArn = "*"; },
    t => { t.Resources.AuthFunction.Properties.Code.S3ObjectVersion = "other"; },
    t => { t.Resources.Extra = { Type: "AWS::Lambda::Function" }; },
  ]) {
    const candidate = structuredClone(template);
    mutate(candidate);
    assert.throws(() => assertOAuthApiTemplate(candidate, asset));
  }
});

test("WP-010 reuses the protected CloudFront API behavior without edge logging or production coupling", () => {
  const edge = templateWith("edge-routing", "edge-delivery", {
    certificateArn: `arn:aws:acm:us-east-1:${AUTH_ACCOUNT}:certificate/11111111-2222-3333-4444-555555555555`,
    apiId: AUTH_API_ID, webAclArn: baselineBindings.webAclArn,
  });
  const distribution = edge.Resources.Distribution.Properties.DistributionConfig;
  assert.equal(distribution.WebACLId, baselineBindings.webAclArn);
  assert.equal(distribution.Logging, undefined);
  const [api] = distribution.CacheBehaviors;
  assert.equal(api.PathPattern, "/api/*");
  assert.equal(api.OriginRequestPolicyId, "b689b0a8-53d0-40ab-baf2-68738e2966ac");
  assert.equal(api.CachePolicyId, "4135ea2d-6df8-44a3-9df3-4b5a84be39ad");
  const waf = templateWith("edge-waf", "edge-waf").Resources.WebAcl.Properties;
  assert.equal(waf.Rules[0].Statement.RateBasedStatement.Limit, 120);
  assert.equal(waf.VisibilityConfig.SampledRequestsEnabled, false);
  assert.equal(waf.Rules[0].VisibilityConfig.SampledRequestsEnabled, false);
  const prod = resolveEnvironmentConfig("prod", { SHELFSTATE_PROD_AWS_ACCOUNT_ID: AUTH_ACCOUNT });
  assert.throws(() => createEnvironmentTopology(new App(), prod, { initializationPhase: phase, initializationBindings: asset }), /dev-only/);
});

test("CloudFormation authority preserves each installed partition and narrows from provisional API children to exact IDs", () => {
  const baseline = executionPolicies(AUTH_ACCOUNT, "cognito-login", "steady", baselineBindings);
  assert.deepEqual(baseline.map(hashObject), AUTH_WEST_BASELINE);
  const initial = executionPolicies(AUTH_ACCOUNT, phase, "initialization", baselineBindings);
  const steady = executionPolicies(AUTH_ACCOUNT, phase, "steady", { ...baselineBindings, ...sampleAuthIds });
  for (const policies of [initial, steady]) {
    assert.equal(policies.length, 2);
    for (const [index, policy] of policies.entries()) {
      assert.deepEqual(policy.Statement.slice(0, baseline[index].Statement.length), baseline[index].Statement);
      assert.ok(JSON.stringify(policy).length <= 6144);
    }
  }
  executionPolicies(AUTH_ACCOUNT, phase, "steady", { ...baselineBindings,
    authIntegrationId: "a".repeat(32), authLoginRouteId: "b".repeat(32), authCallbackRouteId: "c".repeat(32) });
  assert.throws(() => executionPolicies(AUTH_ACCOUNT, phase, "steady", { ...baselineBindings, ...sampleAuthIds, authLoginRouteId: "9cegm9d" }));
  assert.throws(() => executionPolicies(AUTH_ACCOUNT, phase, "initialization", { ...baselineBindings, routeId: "different" }), /baseline mismatch/);
  const api = `arn:aws:apigateway:${AUTH_REGION}::/apis/${AUTH_API_ID}`;
  const policy = mode => ({ Version: "2012-10-17", Statement: (mode === "initial" ? initial : steady).flatMap(p => p.Statement) });
  const cases = [
    ["apigateway:POST", `${api}/routes`, {}, "allow", "implicitDeny"],
    ["apigateway:DELETE", `${api}/integrations/future01`, {}, "allow", "implicitDeny"],
    ["apigateway:PATCH", `${api}/routes/b123456`, {}, "implicitDeny", "allow"],
    ["apigateway:PATCH", `${api}/routes/unapproved`, {}, "implicitDeny", "implicitDeny"],
    ["apigateway:POST", `${api}/stages`, {}, "implicitDeny", "implicitDeny"],
    ["apigateway:GET", "arn:aws:apigateway:us-west-2::/apis/unrelated/routes/123", {}, "implicitDeny", "implicitDeny"],
    ["lambda:AddPermission", AUTH_FUNCTION_ARN, { "lambda:Principal": "apigateway.amazonaws.com" }, "allow", "allow"],
    ["lambda:AddPermission", AUTH_FUNCTION_ARN, { "lambda:Principal": "*" }, "implicitDeny", "implicitDeny"],
    ["lambda:CreateFunctionUrlConfig", AUTH_FUNCTION_ARN, {}, "implicitDeny", "implicitDeny"],
    ["iam:AttachRolePolicy", AUTH_ROLE_ARN, { "iam:PolicyARN": AUTH_DATA_POLICY_ARN }, "allow", "allow"],
    ["iam:AttachRolePolicy", AUTH_ROLE_ARN, { "iam:PolicyARN": AUTH_DATA_POLICY_ARN.replace("auth-transaction", "session") }, "implicitDeny", "implicitDeny"],
    ["iam:PassRole", AUTH_ROLE_ARN, { "iam:PassedToService": "lambda.amazonaws.com" }, "allow", "allow"],
    ["iam:PassRole", AUTH_ROLE_ARN, { "iam:PassedToService": "ec2.amazonaws.com" }, "implicitDeny", "implicitDeny"],
    ["iam:PutRolePermissionsBoundary", AUTH_ROLE_ARN, {}, "explicitDeny", "explicitDeny"],
    ["iam:UpdateAssumeRolePolicy", AUTH_ROLE_ARN, {}, "implicitDeny", "implicitDeny"],
    ["iam:CreatePolicyVersion", AUTH_BOUNDARY_ARN, {}, "implicitDeny", "implicitDeny"],
    ["logs:CreateLogGroup", AUTH_LOG_ARN, {}, "allow", "implicitDeny"],
  ];
  for (const [action, resource, context, expectedInitial, expectedSteady] of cases) {
    assert.equal(decision(policy("initial"), action, resource, context), expectedInitial, action);
    assert.equal(decision(policy("steady"), action, resource, context), expectedSteady, action);
  }
  const tags = { "aws:RequestTag/Environment": "dev", "aws:RequestTag/Project": "ShelfState", "aws:RequestTag/ManagedBy": "AWS-CDK" };
  assert.equal(decision(policy("initial"), "iam:CreateRole", AUTH_ROLE_ARN, tags), "implicitDeny");
  const boundTags = { ...tags, "iam:PermissionsBoundary": AUTH_BOUNDARY_ARN };
  assert.equal(decision(policy("initial"), "iam:CreateRole", AUTH_ROLE_ARN, boundTags), "allow");
  assert.equal(decision(policy("steady"), "iam:CreateRole", AUTH_ROLE_ARN, boundTags), "implicitDeny");
});

test("runtime boundary explicitly blocks missing or mixed transaction keys, other data and logging destinations", () => {
  const boundary = oauthRuntimeBoundary({ identityAccount: false });
  const resource = `arn:aws:dynamodb:${AUTH_REGION}:${AUTH_ACCOUNT}:table/${AUTH_ENV.SHELFSTATE_SESSION_AUTH_TABLE}`;
  const transactionOnly = { "dynamodb:LeadingKeys": ["AUTH_TRANSACTION#opaque"] };
  for (const operation of ["GetItem", "PutItem", "UpdateItem"]) {
    const action = `dynamodb:${operation}`;
    assert.equal(decision(boundary, action, resource, transactionOnly), "allow");
    assert.equal(decision(boundary, action, resource), "explicitDeny");
    assert.equal(decision(boundary, action, resource, { "dynamodb:LeadingKeys": ["AUTH_TRANSACTION#opaque", "SESSION#opaque"] }), "explicitDeny");
    assert.equal(decision(boundary, action, resource.replace("session-auth", "identity-account"), transactionOnly), "explicitDeny");
  }
  for (const operation of ["DeleteItem", "Scan", "Query", "UpdateTable"]) {
    assert.equal(decision(boundary, `dynamodb:${operation}`, resource, transactionOnly), "explicitDeny");
  }
  assert.equal(decision(boundary, "logs:PutLogEvents", `${AUTH_LOG_ARN}:log-stream:owned`), "allow");
  assert.equal(decision(boundary, "logs:PutLogEvents", `${AUTH_LOG_ARN}-wrong:log-stream:owned`), "explicitDeny");
  assert.equal(decision(boundary, "cognito-idp:AdminCreateUser", "*"), "explicitDeny");
});

test("runtime boundary permits startup decryption for the exact managed key and function context", () => {
  const boundary = oauthRuntimeBoundary({ identityAccount: false });
  const key = "arn:aws:kms:us-west-2:710058944513:key/733c67fd-8f34-489d-8927-909986e76955";
  const contextKey = "kms:EncryptionContext:aws:lambda:FunctionArn";
  const context = { [contextKey]: AUTH_FUNCTION_ARN };

  assert.equal(decision(boundary, "kms:Decrypt", key, context), "allow");
  assert.equal(decision(boundary, "kms:Decrypt", key, {}), "explicitDeny");
  assert.equal(decision(boundary, "kms:Decrypt", key, { "kms:ViaService": "lambda.us-west-2.amazonaws.com" }), "explicitDeny");
  assert.equal(decision(boundary, "kms:Decrypt", key, { [contextKey]: `${AUTH_FUNCTION_ARN}-other` }), "explicitDeny");
  assert.equal(decision(boundary, "kms:Decrypt", key.replace(/[^/]+$/, "other"), context), "explicitDeny");
  assert.equal(decision(boundary, "kms:Decrypt", key.replace(AUTH_ACCOUNT, "123456789012"), context), "explicitDeny");
  for (const action of ["Encrypt", "GenerateDataKey", "CreateGrant", "ReEncryptFrom", "DescribeKey"]) {
    assert.equal(decision(boundary, `kms:${action}`, key, context), "explicitDeny");
  }
});

test("runtime boundary permits table decryption only through DynamoDB for the exact table and account", () => {
  const boundary = oauthRuntimeBoundary({ identityAccount: false });
  const dynamoKey = "arn:aws:kms:us-west-2:710058944513:key/bb9ab842-cdc6-41d7-97e0-cd108b8d14fd";
  const lambdaKey = "arn:aws:kms:us-west-2:710058944513:key/733c67fd-8f34-489d-8927-909986e76955";
  const viaService = "kms:ViaService";
  const tableName = "kms:EncryptionContext:aws:dynamodb:tableName";
  const subscriberId = "kms:EncryptionContext:aws:dynamodb:subscriberId";
  const context = {
    [viaService]: "dynamodb.us-west-2.amazonaws.com",
    [tableName]: "shelfstate-v4-dev-session-auth",
    [subscriberId]: "710058944513",
  };
  assert.equal(decision(boundary, "kms:Decrypt", dynamoKey, context), "allow");
  for (const [name, wrongValue] of [
    [viaService, "dynamodb.us-east-1.amazonaws.com"],
    [tableName, "shelfstate-v4-dev-identity-account"],
    [subscriberId, "123456789012"],
  ]) {
    const incomplete = { ...context };
    delete incomplete[name];
    assert.equal(decision(boundary, "kms:Decrypt", dynamoKey, incomplete), "explicitDeny", name);
    assert.equal(decision(boundary, "kms:Decrypt", dynamoKey, { ...context, [name]: wrongValue }), "explicitDeny", name);
  }
  assert.equal(decision(boundary, "kms:Decrypt", lambdaKey, context), "explicitDeny");
  assert.equal(decision(boundary, "kms:Decrypt", dynamoKey, {
    "kms:EncryptionContext:aws:lambda:FunctionArn": AUTH_FUNCTION_ARN,
  }), "explicitDeny");
  assert.equal(decision(boundary, "kms:Decrypt", dynamoKey.replace(/[^/]+$/, "other"), context), "explicitDeny");
  for (const action of ["Encrypt", "GenerateDataKey", "CreateGrant", "ReEncryptFrom", "DescribeKey"]) {
    assert.equal(decision(boundary, `kms:${action}`, dynamoKey, context), "explicitDeny");
  }
});

test("the KMS correction preserves every other statement in the accepted runtime boundary", () => {
  const prior = oauthRuntimeBoundary({ identityAccount: false });
  prior.Statement = prior.Statement.filter(statement => statement.Action !== "kms:Decrypt");
  const ceiling = prior.Statement.find(statement => statement.NotAction);
  ceiling.NotAction = ceiling.NotAction.filter(action => action !== "kms:Decrypt");
  assert.equal(hashObject(prior), "b9c3dac3442cda2fcb1ffae95a94f20c42b600d01dc6a77469888fba4eca5669");
});

test("WP-011 complete runtime permissions admit the three DynamoDB transaction member contexts", () => {
  const table = name => `arn:aws:dynamodb:${AUTH_REGION}:${AUTH_ACCOUNT}:table/${name}`;
  const identityAccount = table(AUTH_IDENTITY_TABLE);
  const sessionAuth = table(AUTH_TABLE);
  const leading = "dynamodb:LeadingKeys";
  const enclosing = "dynamodb:EnclosingOperation";
  const context = (...keys) => ({ [leading]: keys });
  const transaction = (...keys) => ({ ...context(...keys), [enclosing]: "TransactWriteItems" });
  const boundary = oauthRuntimeBoundary();
  const grant = { Version: "2012-10-17", Statement: [
    ...oauthTransactionPolicy().Statement, ...oauthLogWrites().Statement, ...oauthAccountProvisioningPolicy().Statement,
  ] };
  const expect = (operation, resource, conditions, allowed) => {
    const action = "dynamodb:" + operation;
    assert.equal(decision(boundary, action, resource, conditions), allowed ? "allow" : "explicitDeny", action);
    assert.equal(decision(grant, action, resource, conditions) === "allow", allowed, action);
  };
  for (const key of ["IDENTITY#synthetic", "ACCOUNT#synthetic", "INVITATION#synthetic"]) {
    expect("GetItem", identityAccount, context(key), true);
    expect("PutItem", identityAccount, transaction(key), !key.startsWith("INVITATION#"));
    expect("UpdateItem", identityAccount, transaction(key), key.startsWith("INVITATION#"));
    expect("PutItem", identityAccount, context(key), false);
    expect("UpdateItem", identityAccount, context(key), false);
  }
  for (const operation of ["GetItem", "PutItem", "UpdateItem"]) {
    expect(operation, sessionAuth, context("AUTH_TRANSACTION#synthetic"), true);
    expect(operation, sessionAuth, transaction("ACCOUNT#synthetic"), false);
    expect(operation, identityAccount, transaction("AUTH_TRANSACTION#synthetic"), false);
    expect(operation, identityAccount, transaction("ACCOUNT#synthetic", "SESSION#synthetic"), false);
    expect(operation, identityAccount, transaction(""), false);
    expect(operation, identityAccount, { [enclosing]: "TransactWriteItems" }, false);
    expect(operation, table("unrelated"), transaction("ACCOUNT#synthetic"), false);
  }
  expect("PutItem", identityAccount, { ...context("ACCOUNT#synthetic"), [enclosing]: "ExecuteTransaction" }, false);
  expect("UpdateItem", identityAccount, { ...context("INVITATION#synthetic"), [enclosing]: "BatchWriteItem" }, false);
  expect("PutItem", identityAccount, transaction("ACCOUNT#synthetic", "IDENTITY#synthetic"), true);
  expect("PutItem", identityAccount, transaction("ACCOUNT#synthetic", "INVITATION#synthetic"), false);
  expect("UpdateItem", identityAccount, transaction("INVITATION#synthetic", "IDENTITY#synthetic"), false);
  for (const operation of ["Scan", "Query", "DeleteItem", "UpdateTable", "ConditionCheckItem", "PartiQLInsert"]) {
    expect(operation, identityAccount, transaction("ACCOUNT#synthetic"), false);
  }
  for (const action of ["logs:CreateLogStream", "logs:PutLogEvents"]) {
    assert.equal(decision(boundary, action, AUTH_LOG_ARN + ":log-stream:owned"), "allow");
    assert.equal(decision(grant, action, AUTH_LOG_ARN + ":log-stream:owned"), "allow");
    assert.equal(decision(boundary, action, AUTH_LOG_ARN + "-other:log-stream:owned"), "explicitDeny");
  }
  assert.equal(decision(boundary, "cognito-idp:AdminCreateUser", "*"), "explicitDeny");
  assert.ok(JSON.stringify(boundary).length <= 6144);
  assert.ok(JSON.stringify(oauthAccountProvisioningPolicy()).length + JSON.stringify(oauthLogWrites()).length <= 10240);
});

test("WP-011 allows only both approved DynamoDB table contexts and preserves Lambda startup", () => {
  const boundary = oauthRuntimeBoundary();
  const prior = oauthRuntimeBoundary({ identityAccount: false });
  assert.equal(hashObject(prior), "1d10d47637a99057bbc99d6e68af335278a4bf8eb4eb0a09cc66558700375f5a");
  const arn = id => `arn:aws:kms:${AUTH_REGION}:${AUTH_ACCOUNT}:key/${id}`;
  const environmentKey = arn("733c67fd-8f34-489d-8927-909986e76955");
  const dynamoKey = arn("bb9ab842-cdc6-41d7-97e0-cd108b8d14fd");
  const lambdaContext = { "kms:EncryptionContext:aws:lambda:FunctionArn": AUTH_FUNCTION_ARN };
  const via = "kms:ViaService";
  const subscriber = "kms:EncryptionContext:aws:dynamodb:subscriberId";
  const table = "kms:EncryptionContext:aws:dynamodb:tableName";
  assert.equal(decision(boundary, "kms:Decrypt", environmentKey, lambdaContext), "allow");
  assert.equal(decision(boundary, "kms:Decrypt", environmentKey, {}), "explicitDeny");
  for (const tableName of [AUTH_TABLE, AUTH_IDENTITY_TABLE]) {
    const scope = { [via]: "dynamodb.us-west-2.amazonaws.com", [subscriber]: AUTH_ACCOUNT, [table]: tableName };
    assert.equal(decision(boundary, "kms:Decrypt", dynamoKey, scope), "allow");
    assert.equal(decision(boundary, "kms:Decrypt", environmentKey, scope), "explicitDeny");
    assert.equal(decision(boundary, "kms:Decrypt", dynamoKey.replace(/[^/]+$/, "unrelated"), scope), "explicitDeny");
    for (const [key, wrong] of [[via, "dynamodb.us-east-1.amazonaws.com"], [subscriber, "123456789012"], [table, "unrelated"]]) {
      const { [key]: removed, ...incomplete } = scope;
      assert.equal(decision(boundary, "kms:Decrypt", dynamoKey, incomplete), "explicitDeny");
      assert.equal(decision(boundary, "kms:Decrypt", dynamoKey, { ...scope, [key]: wrong }), "explicitDeny");
    }
    for (const action of ["Encrypt", "GenerateDataKey", "CreateGrant", "ReEncryptFrom", "DescribeKey"]) {
      assert.equal(decision(boundary, "kms:" + action, dynamoKey, scope), "explicitDeny");
    }
  }
  assert.equal(decision(boundary, "kms:Decrypt", dynamoKey, lambdaContext), "explicitDeny");
});

function evidence() {
  const templateBytes = Buffer.from(JSON.stringify(template));
  const bootstrapParameter = { ParameterKey: "BootstrapVersion", ParameterValue: "/cdk-bootstrap/hnb659fds/version", ResolvedValue: "32" };
  const rollbackConfiguration = { MonitoringTimeInMinutes: 0, RollbackTriggers: [] };
  const preflight = {
    account: AUTH_ACCOUNT, region: AUTH_REGION, stackArn: AUTH_STACK_ARN, status: "UPDATE_COMPLETE",
    executionRole: deployment.executionRole, liveTemplate: structuredClone(existingTemplate),
    physicalResources: {
      Api: AUTH_API_ID, DefaultStage: "$default", HealthFunction: "shelfstate-v4-dev-health",
      HealthLogGroup: "/aws/lambda/shelfstate-v4-dev-health", HealthRole: "shelfstate-v4-dev-health",
      Integration: "ilww7o2", Route: "9cegm9d", InvokePermission: "shelfstate-v4-dev-library-api-InvokePermission-SDIq2eb8Mt95",
    },
    routes: { "GET /api/v1/health": "9cegm9d" }, integrations: ["ilww7o2"],
    stage: { name: "$default", autoDeploy: true, defaultThrottle: { rate: 1, burst: 5 }, routeOverrides: {}, accessLogging: false },
    namedAuthResourcesAbsent: true, approvedEdgeConfigurationVerified: true, executionRoleIsolationVerified: true,
    callerWindowsClosed: true, executionPolicyDigests: AUTH_WEST_BASELINE,
    runtime: { environment: AUTH_ENV, transactionPolicyArn: AUTH_DATA_POLICY_ARN, transactionPolicy: oauthTransactionPolicy(),
      boundaryArn: AUTH_BOUNDARY_ARN, boundary: oauthRuntimeBoundary({ identityAccount: false }) },
    asset: { ...oauthCode(asset), sha256: asset.sha256 }, bootstrapParameter, rollbackConfiguration, noCompetingStackChanges: true,
  };
  const preparation = { schema: OAUTH_API_PREPARATION_SCHEMA, templateSha256: hash(templateBytes), asset,
    preflightSha256: hashObject(preflight) };
  const bundle = { templateBytes, assetBytes, preflight };
  const request = validateOAuthApiPreparation(preparation, hashObject(preparation), bundle);
  const changeSet = {
    id: `arn:aws:cloudformation:${AUTH_REGION}:${AUTH_ACCOUNT}:changeSet/${request.ChangeSetName}/55555555-4444-3333-2222-111111111111`,
    recordedRequest: request, stackArn: AUTH_STACK_ARN, name: request.ChangeSetName, status: "CREATE_COMPLETE", executionStatus: "AVAILABLE",
    stackStatus: "UPDATE_COMPLETE", allPagesRead: true, storedTemplate: structuredClone(template), bootstrapParameter,
    capabilities: request.Capabilities, rollbackConfiguration,
    changes: Object.entries(AUTH_TYPES).map(([logicalId, type]) => ({ logicalId, type, action: "Add" })),
    prepareAuthorityClosed: true,
  };
  const review = { schema: OAUTH_API_REVIEW_SCHEMA, preparationSha256: hashObject(preparation), changeSetSha256: hashObject(changeSet) };
  return { preparation, bundle, request, changeSet, review };
}

test("review pins the existing stack, immutable asset, exact additions and AWS change-set ID with separate caller windows", () => {
  const { preparation, bundle, request, changeSet, review } = evidence();
  assert.equal(request.ChangeSetType, "UPDATE");
  assert.equal(request.StackName, AUTH_STACK_ARN);
  assert.deepEqual(request.Capabilities, ["CAPABILITY_NAMED_IAM"]);
  assert.equal(request.ResourceTypes, undefined);
  assert.deepEqual(validateOAuthApiReview(review, hashObject(review), preparation, bundle, changeSet).executionRequest,
    { StackName: AUTH_STACK_ARN, ChangeSetName: changeSet.id, DisableRollback: false });
  const name = changeSet.name;
  const context = { "cloudformation:ChangeSetName": name, "cloudformation:RoleArn": deployment.executionRole };
  for (const state of ["prepare", "execute", "closed"]) {
    const cap = callerWindowCap(AUTH_ACCOUNT, phase, AUTH_REGION, name, state, { stackArn: AUTH_STACK_ARN, changeSetId: changeSet.id });
    assert.equal(decision(cap, "cloudformation:CreateChangeSet", AUTH_STACK_ARN, context), state === "prepare" ? "allow" : "explicitDeny");
    assert.equal(decision(cap, "cloudformation:ExecuteChangeSet", AUTH_STACK_ARN, context), state === "execute" ? "allow" : "explicitDeny");
    assert.equal(decision(cap, "cloudformation:CreateChangeSet", AUTH_STACK_ARN, { ...context, "cloudformation:TemplateUrl": "https://wrong" }),
      state === "prepare" ? "implicitDeny" : "explicitDeny");
    assert.equal(decision(cap, "cloudformation:UpdateStack", AUTH_STACK_ARN, context), "explicitDeny");
    assert.equal(decision(cap, "cloudformation:DeleteChangeSet", AUTH_STACK_ARN, context), "explicitDeny");
  }
  assert.throws(() => callerWindowCap(AUTH_ACCOUNT, phase, AUTH_REGION, name, "execute", { stackArn: AUTH_STACK_ARN, changeSetId: name }));
  for (const mutate of [
    c => { c.changes[0].action = "Modify"; },
    c => { c.changes[0] = { logicalId: "Route", type: "AWS::ApiGatewayV2::Route", action: "Add" }; },
    c => { c.changes[0] = c.changes[1]; },
    c => { c.prepareAuthorityClosed = false; },
    c => { c.allPagesRead = false; },
    c => { c.recordedRequest.ResourceTypes = ["AWS::Lambda::Function"]; },
    c => { c.bootstrapParameter.ResolvedValue = "33"; },
    c => { c.storedTemplate.Resources.DefaultStage.Properties.DefaultRouteSettings.ThrottlingRateLimit = 10; },
  ]) {
    const candidate = structuredClone(changeSet);
    mutate(candidate);
    const reapproved = { ...review, changeSetSha256: hashObject(candidate) };
    assert.throws(() => validateOAuthApiReview(reapproved, hashObject(reapproved), preparation, bundle, candidate));
  }
});

test("authenticated preflight rejects drift even with a new evidence pin", () => {
  const { preparation, bundle } = evidence();
  for (const mutate of [
    p => { p.physicalResources.Api = "other"; },
    p => { p.liveTemplate.Resources.HealthFunction.Properties.MemorySize = 512; },
    p => { p.stage.accessLogging = true; },
    p => { p.routes["GET /api/v1/auth/login"] = "other"; },
    p => { p.namedAuthResourcesAbsent = false; },
    p => { p.executionRoleIsolationVerified = false; },
    p => { p.approvedEdgeConfigurationVerified = false; },
    p => { p.callerWindowsClosed = false; },
    p => { p.asset.S3ObjectVersion = "other"; },
    p => { p.runtime.transactionPolicy.Statement[0].Action.push("dynamodb:Scan"); },
  ]) {
    const preflight = structuredClone(bundle.preflight);
    mutate(preflight);
    const reapproved = { ...preparation, preflightSha256: hashObject(preflight) };
    assert.throws(() => validateOAuthApiPreparation(reapproved, hashObject(reapproved), { ...bundle, preflight }));
  }
});

test("closeout accepts only the complete update and the installed policies bound to its actual child IDs", () => {
  const { bundle } = evidence();
  const postUpdate = {
    stackArn: AUTH_STACK_ARN, executionRole: deployment.executionRole, status: "UPDATE_COMPLETE",
    physicalResources: { ...bundle.preflight.physicalResources,
      AuthFunction: AUTH_NAME, AuthRole: AUTH_NAME, AuthLogGroup: AUTH_LOG_NAME,
      AuthIntegration: sampleAuthIds.authIntegrationId, AuthLoginRoute: sampleAuthIds.authLoginRouteId,
      AuthCallbackRoute: sampleAuthIds.authCallbackRouteId,
      AuthLoginInvokePermission: "AuthLoginInvokePermission-example", AuthCallbackInvokePermission: "AuthCallbackInvokePermission-example",
    },
    executionPolicyDigests: executionPolicies(AUTH_ACCOUNT, phase, "steady", { ...baselineBindings, ...sampleAuthIds }).map(hashObject),
    callerWindowsClosed: true, runtimeConfigurationVerified: true, effectiveIamVerified: true,
  };
  const check = value => validateOAuthApiClosure(value, hashObject(value), baselineBindings);
  assert.equal(check(postUpdate), "LOCAL_EVIDENCE_CONSISTENT_NOT_LIVE_ATTESTATION");
  for (const mutate of [
    e => { e.status = "CREATE_COMPLETE"; },
    e => { e.physicalResources = {}; },
    e => { e.physicalResources.Route = "another"; },
    e => { e.physicalResources.AuthCallbackRoute = "another"; },
    e => { e.callerWindowsClosed = false; },
    e => { e.effectiveIamVerified = false; },
  ]) {
    const candidate = structuredClone(postUpdate);
    mutate(candidate);
    assert.throws(() => check(candidate));
  }
});

function provisioningEvidence() {
  const deployed = templateWith(phase, "library-api", DEPLOYED_OAUTH_ASSET);
  const candidate = templateWith(ACCOUNT_PROVISIONING_PHASE, "library-api", asset);
  const templateBytes = Buffer.from(JSON.stringify(candidate));
  const resourceNames = {
    ...evidence().bundle.preflight.physicalResources,
    AuthFunction: AUTH_NAME, AuthRole: AUTH_NAME, AuthLogGroup: AUTH_LOG_NAME, AuthIntegration: "1v366jh",
    AuthLoginRoute: "roczgge", AuthCallbackRoute: "rvhl2xm",
    AuthLoginInvokePermission: "shelfstate-v4-dev-library-api-AuthLoginInvokePermission-bofOlK9U5w4T",
    AuthCallbackInvokePermission: "shelfstate-v4-dev-library-api-AuthCallbackInvokePermission-PSOZPcOYMEJj",
  };
  const physicalResources = Object.fromEntries(Object.entries(resourceNames).map(([logicalId, id]) =>
    [logicalId, { id, type: deployed.Resources[logicalId].Type }]));
  const bootstrapParameter = { ParameterKey: "BootstrapVersion", ParameterValue: deployed.Parameters.BootstrapVersion.Default, ResolvedValue: "32" };
  const rollbackConfiguration = { MonitoringTimeInMinutes: 0, RollbackTriggers: [] };
  const preflight = {
    account: AUTH_ACCOUNT, region: AUTH_REGION, stackArn: AUTH_STACK_ARN, executionRole: deployment.executionRole, status: "UPDATE_COMPLETE",
    liveTemplate: deployed, physicalResources, bootstrapParameter, callerWindowsClosed: true, executionPolicyDigests: AUTH_WEST_STEADY,
    runtimeBoundary: { arn: AUTH_BOUNDARY_ARN, version: "v3", sha256: hashObject(oauthRuntimeBoundary({ identityAccount: false })) },
    runtimeDependenciesVerified: true, noCompetingStackChanges: true, rollbackConfiguration,
    asset: { ...oauthCode(asset, ACCOUNT_PROVISIONING_PHASE), sha256: asset.sha256 },
  };
  const preparation = { schema: ACCOUNT_PROVISIONING_PREPARE_SCHEMA, templateSha256: hash(templateBytes), asset, preflightSha256: hashObject(preflight) };
  const bundle = { templateBytes, assetBytes, preflight };
  const request = validateAccountProvisioningPreparation(preparation, hashObject(preparation), bundle);
  const changeSet = {
    id: `arn:aws:cloudformation:${AUTH_REGION}:${AUTH_ACCOUNT}:changeSet/${request.ChangeSetName}/55555555-4444-3333-2222-111111111111`,
    recordedRequest: request, stackArn: AUTH_STACK_ARN, name: request.ChangeSetName, status: "CREATE_COMPLETE", executionStatus: "AVAILABLE",
    stackStatus: "UPDATE_COMPLETE", allPagesRead: true, storedTemplate: candidate, bootstrapParameter,
    capabilities: request.Capabilities, rollbackConfiguration, prepareAuthorityClosed: true,
    changes: ["AuthRole", "AuthFunction"].map(logicalId => ({
      logicalId, type: AUTH_TYPES[logicalId], physicalId: AUTH_NAME, action: "Modify", replacement: "False", scope: ["Properties"],
    })),
  };
  const review = { schema: ACCOUNT_PROVISIONING_REVIEW_SCHEMA, preparationSha256: hashObject(preparation), changeSetSha256: hashObject(changeSet) };
  return { preparation, bundle, request, changeSet, review };
}

test("WP-011 changes only existing AuthFunction Code/Environment and AuthRole Policies", () => {
  const { bundle, changeSet } = provisioningEvidence();
  const { liveTemplate } = bundle.preflight;
  const candidate = changeSet.storedTemplate;
  assertAccountProvisioningUpdate(liveTemplate, candidate, asset);
  assert.deepEqual(candidate.Resources.AuthFunction.Properties.Environment.Variables, AUTH_PROVISIONING_ENV);
  assert.equal(candidate.Resources.AuthFunction.Properties.Environment.Variables.SHELFSTATE_IDENTITY_ACCOUNT_TABLE, AUTH_IDENTITY_TABLE);
  assert.deepEqual(candidate.Resources.AuthRole.Properties.Policies, [
    { PolicyName: "AuthLogWrites", PolicyDocument: oauthLogWrites() },
    { PolicyName: AUTH_PROVISIONING_POLICY_NAME, PolicyDocument: oauthAccountProvisioningPolicy() },
  ]);
  const changed = Object.keys(candidate.Resources).filter(id => hashObject(candidate.Resources[id]) !== hashObject(liveTemplate.Resources[id]));
  assert.deepEqual(changed.sort(), ["AuthFunction", "AuthRole"]);
  for (const mutate of [
    t => { t.Resources.AuthFunction.Properties.Timeout = 14; },
    t => { t.Resources.AuthFunction.Properties.Environment.Variables.SHELFSTATE_COGNITO_CLIENT_ID = "wrong"; },
    t => { t.Resources.AuthFunction.Properties.Environment.Variables.SHELFSTATE_IDENTITY_ACCOUNT_TABLE += "-wrong"; },
    t => { delete t.Resources.AuthFunction.Properties.Code.S3ObjectVersion; },
    t => { t.Resources.AuthRole.Properties.ManagedPolicyArns.push(AUTH_BOUNDARY_ARN); },
    t => { t.Resources.AuthRole.Properties.Policies.pop(); },
    t => { t.Resources.AuthRole.Properties.Policies[1].PolicyDocument.Statement[0].Resource = "*"; },
    t => { t.Resources.HealthFunction.Properties.MemorySize = 512; },
    t => { delete t.Resources.AuthCallbackRoute; },
    t => { t.Resources.Unapproved = { Type: "AWS::DynamoDB::Table" }; },
    t => { t.Metadata.ShelfState.WorkPackage = "different"; },
  ]) {
    const modified = structuredClone(candidate);
    mutate(modified);
    assert.throws(() => assertAccountProvisioningUpdate(liveTemplate, modified, asset));
  }
});

test("WP-011 requires an exact versioned asset, accepted live stack and two nonreplacing modifications", () => {
  const { preparation, bundle, request, changeSet, review } = provisioningEvidence();
  assert.equal(request.ChangeSetName, "wp011-" + preparation.templateSha256);
  assert.deepEqual(validateAccountProvisioningReview(review, hashObject(review), preparation, bundle, changeSet).executionRequest,
    { StackName: AUTH_STACK_ARN, ChangeSetName: changeSet.id, DisableRollback: false });
  for (const mutate of [
    c => { c.changes[0].replacement = "Conditional"; },
    c => { c.changes[0].physicalId = "another-role"; },
    c => { c.changes[0].action = "Add"; },
    c => { c.changes[0].scope = ["Properties", "Tags"]; },
    c => { c.changes.push({ ...c.changes[0] }); },
    c => { c.changes.shift(); },
    c => { c.prepareAuthorityClosed = false; },
    c => { c.recordedRequest.TemplateURL = "https://unapproved.invalid/"; },
  ]) {
    const changed = structuredClone(changeSet);
    mutate(changed);
    const pin = { ...review, changeSetSha256: hashObject(changed) };
    assert.throws(() => validateAccountProvisioningReview(pin, hashObject(pin), preparation, bundle, changed));
  }
  for (const mutate of [
    p => { p.runtimeBoundary.version = "v4"; },
    p => { p.noCompetingStackChanges = false; },
    p => { p.asset.S3ObjectVersion = "null"; },
    p => { p.executionPolicyDigests = AUTH_WEST_BASELINE; },
    p => { p.physicalResources.AuthLoginRoute.id = "different"; },
  ]) {
    const changed = structuredClone(bundle.preflight);
    mutate(changed);
    const pin = { ...preparation, preflightSha256: hashObject(changed) };
    assert.throws(() => validateAccountProvisioningPreparation(pin, hashObject(pin), { ...bundle, preflight: changed }));
  }
  assertAccountProvisioningResourceIdentities(bundle.preflight.physicalResources);
  assert.throws(() => validateAccountProvisioningPreparation(preparation, hashObject(preparation), { ...bundle, assetBytes: Buffer.from("wrong ZIP") }));
});

function dependencyReviewEvidence() {
  const base = provisioningEvidence();
  const physicalResources = structuredClone(base.bundle.preflight.physicalResources);
  function detail(name, cause, recreation = "Never") {
    return {
      Target: { Attribute: "Properties", Name: name, RequiresRecreation: recreation },
      ...(cause ? { Evaluation: "Dynamic", ChangeSource: "ResourceAttribute", CausingEntity: cause }
        : { Evaluation: "Static", ChangeSource: "DirectModification" }),
    };
  }
  function modify(logicalId, details, replacement = "False") {
    return {
      action: "Modify", replacement, logicalId, type: physicalResources[logicalId].type,
      physicalId: physicalResources[logicalId].id, scope: ["Properties"], details,
    };
  }
  const changeSet = { ...base.changeSet, physicalResources, changes: [
    modify("AuthCallbackInvokePermission", [detail("FunctionName", "AuthFunction.Arn", "Always")], "Conditional"),
    modify("AuthFunction", [detail("Code"), detail("Role", "AuthRole.Arn"), detail("Environment")]),
    modify("AuthIntegration", [detail("IntegrationUri", "AuthFunction.Arn")]),
    modify("AuthLoginInvokePermission", [detail("FunctionName", "AuthFunction.Arn", "Always")], "Conditional"),
    modify("AuthRole", [detail("Policies")]),
  ] };
  return { ...base, changeSet, review: {
    ...base.review, schema: ACCOUNT_PROVISIONING_DEPENDENCY_REVIEW_SCHEMA, changeSetSha256: hashObject(changeSet),
  } };
}

test("WP-011 dependency review identifies only the two conditional permissions and requires a separate authorization pin", () => {
  const { preparation, bundle, changeSet, review } = dependencyReviewEvidence();
  const inspect = authorization => validateAccountProvisioningDependencyReview(review, hashObject(review), preparation, bundle, changeSet, authorization);
  const result = inspect();
  assert.equal(result.status, "CONDITIONAL_PERMISSION_REPLACEMENT_AUTHORIZATION_REQUIRED");
  assert.equal(result.executionRequest, undefined);
  assert.deepEqual(result.requiredAuthorization, {
    changeSetId: changeSet.id, changeSetSha256: hashObject(changeSet), conditionalPermissionReplacements: [
      { logicalId: "AuthCallbackInvokePermission", physicalId: changeSet.physicalResources.AuthCallbackInvokePermission.id },
      { logicalId: "AuthLoginInvokePermission", physicalId: changeSet.physicalResources.AuthLoginInvokePermission.id },
    ],
  });
  const approval = result.requiredAuthorization;
  const authorization = { approval, trustedApprovalSha256: hashObject(approval) };
  assert.deepEqual(inspect(authorization).executionRequest, {
    StackName: AUTH_STACK_ARN, ChangeSetName: changeSet.id, DisableRollback: false,
  });
  assert.throws(() => inspect({ ...authorization, trustedApprovalSha256: hashObject(review) }), /authorization pin mismatch/);
  for (const amend of [
    a => { a.changeSetId += "-other"; },
    a => { a.changeSetSha256 = hashObject(review); },
    a => { a.conditionalPermissionReplacements[0].physicalId = "different-statement"; },
    a => { a.conditionalPermissionReplacements.pop(); },
  ]) {
    const changed = structuredClone(approval);
    amend(changed);
    assert.throws(() => inspect({ approval: changed, trustedApprovalSha256: hashObject(changed) }), /scope differs/);
  }
  const legacy = { ...review, schema: ACCOUNT_PROVISIONING_REVIEW_SCHEMA };
  assert.throws(() => validateAccountProvisioningReview(legacy, hashObject(legacy), preparation, bundle, changeSet));
});

test("WP-011 dependency review rejects definite replacements, direct changes to dependents and substitutions", () => {
  const { preparation, bundle, changeSet, review } = dependencyReviewEvidence();
  for (const mutate of [
    c => { c.changes[0].replacement = "True"; },
    c => { c.changes[0].replacement = "False"; },
    c => { c.changes[0].details[0].Evaluation = "Static"; },
    c => { c.changes[0].details[0].ChangeSource = "DirectModification"; delete c.changes[0].details[0].CausingEntity; },
    c => { c.changes[0].details[0].CausingEntity = "HealthFunction.Arn"; },
    c => { c.changes[0].details[0].Target.RequiresRecreation = "Never"; },
    c => { c.changes[0].physicalId = "other-permission"; },
    c => { c.changes[1].details.pop(); },
    c => { c.changes[2].details.push(structuredClone(c.changes[4].details[0])); },
    c => { c.changes[2].scope = ["Tags"]; },
    c => { c.changes.push({ ...c.changes[2], logicalId: "HealthFunction" }); },
    c => { c.changes[2].action = "Add"; },
    c => { c.changes[2].action = "Remove"; },
    c => { delete c.changes[2].details; },
    c => { c.physicalResources.HealthFunction.id = "other-health"; },
    c => { delete c.physicalResources.AuthLoginRoute; },
    c => { c.storedTemplate.Resources.AuthIntegration.Properties.IntegrationUri = AUTH_FUNCTION_ARN; },
    c => { c.storedTemplate.Resources.AuthLoginInvokePermission.Properties.SourceAccount = "111111111111"; },
    c => { c.recordedRequest.RoleARN = AUTH_ROLE_ARN; },
    c => { c.rollbackConfiguration.MonitoringTimeInMinutes = 5; },
  ]) {
    const changed = structuredClone(changeSet);
    mutate(changed);
    const pin = { ...review, changeSetSha256: hashObject(changed) };
    assert.throws(() => validateAccountProvisioningDependencyReview(pin, hashObject(pin), preparation, bundle, changed));
  }
});

test("WP-011 steady policies cover the exact auth update with distinct closed, prepare and execute windows", () => {
  const bindings = { ...baselineBindings, authIntegrationId: "1v366jh", authLoginRouteId: "roczgge", authCallbackRouteId: "rvhl2xm" };
  const policies = executionPolicies(AUTH_ACCOUNT, ACCOUNT_PROVISIONING_PHASE, "steady", bindings);
  assert.deepEqual(policies.map(hashObject), AUTH_WEST_STEADY);
  assert.ok(policies.every(policy => JSON.stringify(policy).length <= 6144));
  assert.throws(() => executionPolicies(AUTH_ACCOUNT, ACCOUNT_PROVISIONING_PHASE, "initialization", bindings));
  assert.throws(() => executionPolicies(AUTH_ACCOUNT, ACCOUNT_PROVISIONING_PHASE, "steady", { ...bindings, authCallbackRouteId: "wrong" }));
  const composed = { Version: "2012-10-17", Statement: policies.flatMap(policy => policy.Statement) };
  for (const [action, resource] of [
    ["lambda:UpdateFunctionCode", AUTH_FUNCTION_ARN], ["lambda:UpdateFunctionConfiguration", AUTH_FUNCTION_ARN],
    ["iam:PutRolePolicy", AUTH_ROLE_ARN], ["iam:DeleteRolePolicy", AUTH_ROLE_ARN], ["iam:GetRolePolicy", AUTH_ROLE_ARN],
    ["s3:GetObjectVersion", `arn:aws:s3:::${oauthCode(asset, ACCOUNT_PROVISIONING_PHASE).S3Bucket}/${oauthCode(asset, ACCOUNT_PROVISIONING_PHASE).S3Key}`],
  ]) {
    assert.equal(decision(composed, action, resource), "allow", action);
    assert.notEqual(decision(composed, action, resource.replace("v4-dev", "v4-prod").replace(AUTH_ACCOUNT, "111111111111")), "allow");
  }
  const { request, changeSet } = provisioningEvidence();
  const context = { "cloudformation:ChangeSetName": request.ChangeSetName, "cloudformation:RoleArn": deployment.executionRole };
  const bound = { stackArn: AUTH_STACK_ARN, changeSetId: changeSet.id };
  const prepare = callerWindowCap(AUTH_ACCOUNT, ACCOUNT_PROVISIONING_PHASE, AUTH_REGION, request.ChangeSetName, "prepare");
  const execute = callerWindowCap(AUTH_ACCOUNT, ACCOUNT_PROVISIONING_PHASE, AUTH_REGION, request.ChangeSetName, "execute", bound);
  assert.equal(decision(prepare, "cloudformation:CreateChangeSet", AUTH_STACK_ARN, context), "allow");
  assert.equal(decision(prepare, "cloudformation:ExecuteChangeSet", AUTH_STACK_ARN, context), "explicitDeny");
  assert.equal(decision(execute, "cloudformation:ExecuteChangeSet", AUTH_STACK_ARN, context), "allow");
  assert.equal(decision(execute, "cloudformation:CreateChangeSet", AUTH_STACK_ARN, context), "explicitDeny");
  assert.equal(decision(prepare, "cloudformation:CreateChangeSet", AUTH_STACK_ARN + "-other", context), "explicitDeny");
  assert.equal(decision(execute, "cloudformation:ExecuteChangeSet", AUTH_STACK_ARN, {}), "explicitDeny");
  assert.throws(() => callerWindowCap(AUTH_ACCOUNT, ACCOUNT_PROVISIONING_PHASE, AUTH_REGION, request.ChangeSetName, "execute", { ...bound, changeSetId: request.ChangeSetName }));
  const closed = "ec287041571613f9a632961fdafb2998eeb11241786bf6fde58399f31a432c11";
  assert.equal(hashObject(callerWindowCap(AUTH_ACCOUNT, ACCOUNT_PROVISIONING_PHASE, AUTH_REGION, request.ChangeSetName, "closed")), closed);
  assert.equal(hashObject(callerWindowCap(AUTH_ACCOUNT, ACCOUNT_PROVISIONING_PHASE, "us-east-1", request.ChangeSetName, "prepare")), closed);
});

test("the auth archive loads the existing handler from its own pinned dependency closure", () => {
  const tempRoot = resolve(tmpdir());
  const root = mkdtempSync(join(tempRoot, "shelfstate-wp010-test-"));
  try {
    const filename = join(root, "auth.zip");
    const result = packageAuthLambda(filename);
    assert.equal(result.sha256, hash(readFileSync(filename)));
    const extracted = join(root, "extract");
    mkdirSync(extracted);
    const [program, args] = process.platform === "win32" ? ["tar.exe", ["-xf", filename]] : ["unzip", ["-q", filename]];
    execFileSync(program, args, { cwd: extracted });
    const output = execFileSync(process.execPath, ["--input-type=module", "-e",
      "import { handler } from './backend/auth/handler.mjs'; process.stdout.write(typeof handler);"],
    { cwd: extracted, env: credentialFreeEnvironment(), encoding: "utf8" });
    assert.equal(output, "function");
    assert.equal(existsSync(join(extracted, "node_modules", "aws-cdk-lib")), false);
    assert.equal(existsSync(join(extracted, "frontend")), false);
  } finally {
    assert.equal(dirname(root), tempRoot);
    rmSync(root, { recursive: true, force: true });
  }
});
