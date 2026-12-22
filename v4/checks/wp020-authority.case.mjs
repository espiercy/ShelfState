import assert from "node:assert/strict";
import test, { before } from "node:test";
import { App } from "aws-cdk-lib";
import { callerWindowCapForUpdate, target, WP020_UPDATE_STACKS } from "../infrastructure/bootstrap/initialization.mjs";
import { ACCOUNT_PROVISIONING_PHASE, AUTH_ACCOUNT, AUTH_API_ID, AUTH_ASSET_BUCKET, AUTH_REGION, SESSION_INTEGRATION_PHASE } from "../infrastructure/bootstrap/oauth-api-model.mjs";
import {
  WP020_ARCHIVE_SHA256, wp020ApiWestPolicy, wp020CallerWindow, wp020SteadyPolicies, wp020UpdateRequest,
} from "../infrastructure/bootstrap/wp020-authority.mjs";
import { WP020_LIBRARY_PHASE } from "../infrastructure/bootstrap/wp020-library.mjs";
import { resolveEnvironmentConfig } from "../infrastructure/lib/environment.mjs";
import { createEnvironmentTopology } from "../infrastructure/lib/topology.mjs";
import { canonical, hash } from "../scripts/release/schema.mjs";
import { decision } from "./support/bootstrap-policy-evaluator.mjs";

const config = resolveEnvironmentConfig("dev", { SHELFSTATE_DEV_AWS_ACCOUNT_ID: AUTH_ACCOUNT });
const version = "SampleVerifiedVersion/Test+";
const auth = { sha256: "25fcf799a8d4060bb84c169e937aadf2dffc10d10b219f91153d408936090170", versionId: "hdRmFH821K8NrQ1io_KmPFicP.5f6wYh" };
const dev = "shelfstate-v4-dev-library-api";
const role = `arn:aws:iam::${AUTH_ACCOUNT}:role/${dev}`;
const boundary = `arn:aws:iam::${AUTH_ACCOUNT}:policy/ShelfStateV4DevLibraryBoundary`;
const fn = `arn:aws:lambda:${AUTH_REGION}:${AUTH_ACCOUNT}:function:${dev}`;
const log = `arn:aws:logs:${AUTH_REGION}:${AUTH_ACCOUNT}:log-group:/aws/lambda/${dev}`;
const secretName = "shelfstate-v4-dev-library-cursor";
const secret = `arn:aws:secretsmanager:${AUTH_REGION}:${AUTH_ACCOUNT}:secret:${secretName}-Ab012Z`;
const westKmsKey = `arn:aws:kms:${AUTH_REGION}:${AUTH_ACCOUNT}:key/11111111-2222-3333-4444-555555555555`;
const viaSecretsManager = `secretsmanager.${AUTH_REGION}.amazonaws.com`;
const secretKmsContext = { "kms:ViaService": viaSecretsManager };
const object = `arn:aws:s3:::${AUTH_ASSET_BUCKET}/wp020/${WP020_ARCHIVE_SHA256}.zip`;
const api = `arn:aws:apigateway:${AUTH_REGION}::/apis/${AUTH_API_ID}`;
const toolkit = `arn:aws:cloudformation:${AUTH_REGION}:${AUTH_ACCOUNT}:stack/CDKToolkit/toolkit-id`;
const execRole = target(AUTH_ACCOUNT, ACCOUNT_PROVISIONING_PHASE).executionRole;
const tags = { "aws:RequestTag/Project": "ShelfState", "aws:RequestTag/Environment": "dev", "aws:RequestTag/ManagedBy": "AWS-CDK" };
const westRegion = { "aws:RequestedRegion": AUTH_REGION };
const digest = "d".repeat(64);
const bytes = template => Buffer.from(canonical(template));
const policies = (...docs) => ({ Version: "2012-10-17", Statement: docs.flatMap(doc => doc.Statement) });
let baseline;
let templates;

before(() => {
  const synth = (initializationPhase, initializationBindings) => {
    const app = new App({ analyticsReporting: false });
    createEnvironmentTopology(app, config, { initializationPhase, initializationBindings });
    const { stacks } = app.synth();
    return Object.fromEntries(Object.entries({ api: "library-api", edge: "edge-delivery" }).map(([key, capability]) => [
      key, stacks.find(stack => stack.template.Metadata.ShelfState.Capability === capability).template,
    ]));
  };
  baseline = synth(SESSION_INTEGRATION_PHASE, auth);
  templates = synth(WP020_LIBRARY_PHASE, { auth, library: { sha256: WP020_ARCHIVE_SHA256, versionId: "OfflinePreview" } });
});

test("WP-020 pins the reviewed edge request and refuses template, baseline and artifact substitution", () => {
  const edgeBytes = bytes(templates.edge);
  const request = wp020UpdateRequest("edge", edgeBytes, { liveTemplate: baseline.edge });
  assert.equal(request.StackName, WP020_UPDATE_STACKS.edge);
  assert.equal(request.ChangeSetName, `wp020-edge-${hash(edgeBytes)}`);
  assert.equal(request.RoleARN, execRole);
  assert.equal(request.ChangeSetType, "UPDATE");
  assert.equal(request.TemplateBody, edgeBytes.toString("utf8"));
  assert.deepEqual(request.Parameters, [{ ParameterKey: "BootstrapVersion", UsePreviousValue: true }]);
  assert.equal(request.Capabilities, undefined);
  assert.equal(request.IncludeNestedStacks, false);
  assert.equal(request.ImportExistingResources, false);
  const changed = structuredClone(templates.edge);
  changed.Resources.Distribution.Properties.DistributionConfig.Enabled = false;
  assert.throws(() => wp020UpdateRequest("edge", bytes(changed), { liveTemplate: baseline.edge }), /reviewed candidate/);
  assert.throws(() => wp020UpdateRequest("edge", edgeBytes, { liveTemplate: templates.edge }), /baseline differs/);
  assert.throws(() => wp020UpdateRequest("api", bytes(templates.api), {
    liveTemplate: baseline.api, archiveBytes: Buffer.from("different ZIP"), versionId: version,
  }), /ZIP differs/);
  assert.throws(() => wp020UpdateRequest("cognito", edgeBytes, { liveTemplate: baseline.edge }), /Unknown/);
  assert.throws(() => wp020ApiWestPolicy("prepare", "OfflinePreview"), /published Library version/);
});

test("WP-020 prepare window admits one exact west request and preserves CLOSED east", () => {
  for (const component of ["api", "edge"]) {
    const stack = WP020_UPDATE_STACKS[component];
    const prepare = wp020CallerWindow(component, digest, AUTH_REGION, "prepare");
    const name = `wp020-${component}-${digest}`;
    const context = { "cloudformation:ChangeSetName": name, "cloudformation:RoleArn": execRole };
    const create = (resource, flags = {}) => decision(prepare, "cloudformation:CreateChangeSet", resource, { ...context, ...flags });
    assert.equal(create(stack), "allow");
    assert.notEqual(create(stack, { "cloudformation:ChangeSetName": name + "x" }), "allow");
    assert.notEqual(create(stack, { "cloudformation:RoleArn": role }), "allow");
    for (const flags of [{ "cloudformation:TemplateUrl": "https://example.invalid/template" },
      { "cloudformation:StackPolicyUrl": "https://example.invalid/policy" }, { "cloudformation:DisableValidation": "true" },
      { "cloudformation:ImportResourceTypes": ["AWS::Lambda::Function"] }]) assert.notEqual(create(stack, flags), "allow");
    const other = WP020_UPDATE_STACKS[component === "api" ? "edge" : "api"];
    assert.equal(create(other), "explicitDeny");
    assert.equal(create(toolkit), "explicitDeny");
    assert.equal(create(stack.replace("-dev-", "-prod-")), "explicitDeny");
    assert.equal(create(stack.replace("us-west-2", "us-east-1")), "explicitDeny");
    assert.equal(decision(prepare, "iam:PassRole", execRole, { "iam:PassedToService": "cloudformation.amazonaws.com" }), "allow");
    assert.equal(decision(prepare, "iam:PassRole", role), "explicitDeny");
    for (const op of ["ExecuteChangeSet", "UpdateStack", "DeleteStack", "DeleteChangeSet"]) {
      assert.equal(decision(prepare, `cloudformation:${op}`, stack, context), "explicitDeny");
    }
    for (const [region, state] of [["us-east-1", "prepare"], [AUTH_REGION, "closed"]]) {
      const closed = wp020CallerWindow(component, digest, region, state);
      assert.equal(decision(closed, "cloudformation:CreateChangeSet", stack, context), "explicitDeny");
      assert.equal(decision(closed, "iam:PassRole", execRole), "explicitDeny");
    }
    assert.throws(() => callerWindowCapForUpdate(AUTH_ACCOUNT, stack + "-different", AUTH_REGION, name, "prepare"), /exact deployed/);
    assert.throws(() => callerWindowCapForUpdate("000000000000", stack, AUTH_REGION, name, "prepare"));
    assert.throws(() => callerWindowCapForUpdate(AUTH_ACCOUNT, other, AUTH_REGION, name, "prepare"), /exact deployed/);
    const immutableId = `arn:aws:cloudformation:${AUTH_REGION}:${AUTH_ACCOUNT}:changeSet/${name}/01234567-89ab-cdef-0123-abcdef012345`;
    const futureExecute = wp020CallerWindow(component, digest, AUTH_REGION, "execute", immutableId);
    assert.equal(decision(futureExecute, "cloudformation:ExecuteChangeSet", stack, context), "allow");
    assert.equal(decision(futureExecute, "cloudformation:CreateChangeSet", stack, context), "explicitDeny");
    assert.throws(() => wp020CallerWindow(component, digest, AUTH_REGION, "execute", other));
  }
});

test("the pinned v14 and v15 pair supports edge modification, while API additions need distinct authority", () => {
  const steady = policies(...wp020SteadyPolicies());
  const distribution = `arn:aws:cloudfront::${AUTH_ACCOUNT}:distribution/E12TCUGJF32BOD`;
  for (const action of ["cloudfront:GetDistribution", "cloudfront:GetDistributionConfig", "cloudfront:UpdateDistribution"]) {
    assert.equal(decision(steady, action, distribution), "allow");
    assert.notEqual(decision(steady, action, distribution + "2"), "allow");
  }
  for (const [action, resource] of [["lambda:CreateFunction", fn], ["iam:CreateRole", role], ["iam:CreatePolicy", boundary],
    ["secretsmanager:CreateSecret", secret], ["apigateway:POST", api + "/integrations"], ["apigateway:POST", api + "/routes"]]) {
    assert.notEqual(decision(steady, action, resource, tags), "allow");
  }
});

test("the temporary west preparation policy enables validation reads without resource creation", () => {
  const prepare = wp020ApiWestPolicy("prepare", version);
  const [, westEdge] = wp020SteadyPolicies();
  const effective = policies(prepare, westEdge);
  for (const [action, resource, context] of [
    ["lambda:GetFunction", fn], ["iam:GetRole", role], ["iam:GetPolicy", boundary], ["secretsmanager:DescribeSecret", secret],
    ["logs:DescribeLogGroups", "*", westRegion], ["apigateway:GET", api + "/routes"],
    ["s3:GetObjectVersion", object, { "s3:VersionId": version }],
  ]) assert.equal(decision(effective, action, resource, context), "allow", action);
  for (const [action, resource, context] of [
    ["lambda:CreateFunction", fn, tags], ["iam:CreateRole", role, { ...tags, "iam:PermissionsBoundary": boundary }],
    ["secretsmanager:CreateSecret", secret, { ...tags, "secretsmanager:Name": secretName }],
    ["secretsmanager:GetRandomPassword", "*", westRegion], ["logs:PutRetentionPolicy", log],
    ["iam:PutRolePolicy", role], ["apigateway:POST", api + "/integrations"], ["apigateway:DELETE", api + "/routes/zganm38"],
    ["s3:GetObjectVersion", object, { "s3:VersionId": "wrong" }],
    ["s3:PutObject", object], ["secretsmanager:GetSecretValue", secret],
    ["cloudfront:UpdateDistribution", `arn:aws:cloudfront::${AUTH_ACCOUNT}:distribution/E12TCUGJF32BOD`],
  ]) assert.notEqual(decision(effective, action, resource, context), "allow", action);
  for (const action of ["kms:GenerateDataKey", "kms:Decrypt"]) {
    assert.equal(decision(effective, action, westKmsKey, secretKmsContext), "explicitDeny", action);
  }
});

test("WP-020 permits only configuration updates and Lambda role passing for the existing Auth and Health functions", () => {
  const [, westEdge] = wp020SteadyPolicies();
  const effective = policies(wp020ApiWestPolicy("execute", version), westEdge);
  const prepare = policies(wp020ApiWestPolicy("prepare", version), westEdge);
  const lambdaService = { "iam:PassedToService": "lambda.amazonaws.com" };

  for (const suffix of ["auth", "health"]) {
    const existingFn = `arn:aws:lambda:${AUTH_REGION}:${AUTH_ACCOUNT}:function:shelfstate-v4-dev-${suffix}`;
    const existingRole = `arn:aws:iam::${AUTH_ACCOUNT}:role/shelfstate-v4-dev-${suffix}`;
    assert.equal(decision(effective, "lambda:UpdateFunctionConfiguration", existingFn), "allow");
    assert.equal(decision(effective, "iam:PassRole", existingRole, lambdaService), "allow");
    for (const context of [{}, { "iam:PassedToService": "ec2.amazonaws.com" }]) {
      assert.notEqual(decision(effective, "iam:PassRole", existingRole, context), "allow");
    }
    for (const action of ["UpdateFunctionCode", "CreateFunction", "DeleteFunction", "PutFunctionConcurrency",
      "DeleteFunctionConcurrency", "AddPermission", "RemovePermission"]) {
      assert.notEqual(decision(effective, `lambda:${action}`, existingFn,
        { ...tags, "lambda:Principal": "apigateway.amazonaws.com" }), "allow", action);
    }
    for (const action of ["PutRolePolicy", "DeleteRolePolicy", "DeleteRole", "UpdateAssumeRolePolicy", "TagRole",
      "AttachRolePolicy", "DetachRolePolicy", "PutRolePermissionsBoundary", "DeleteRolePermissionsBoundary"]) {
      assert.equal(decision(effective, `iam:${action}`, existingRole,
        { "iam:PolicyARN": `arn:aws:iam::${AUTH_ACCOUNT}:policy/shelfstate-v4-dev-auth-transaction-persistence` }), "explicitDeny", action);
    }
    for (const unrelated of [existingFn + "-other", existingFn.replace("-dev-", "-prod-"), existingFn.replace(AUTH_REGION, "us-east-1")]) {
      assert.notEqual(decision(effective, "lambda:UpdateFunctionConfiguration", unrelated), "allow");
    }
    for (const unrelated of [existingRole + "-other", existingRole.replace("-dev-", "-prod-")]) {
      assert.equal(decision(effective, "iam:PassRole", unrelated, lambdaService), "explicitDeny");
    }
    assert.notEqual(decision(prepare, "lambda:UpdateFunctionConfiguration", existingFn), "allow");
    assert.equal(decision(prepare, "iam:PassRole", existingRole, lambdaService), "explicitDeny");
  }
});

test("the separate API execution candidate covers named resources and leaves data, existing resources and other stacks protected", () => {
  const candidate = wp020ApiWestPolicy("execute", version);
  const [, westEdge] = wp020SteadyPolicies();
  const effective = policies(candidate, westEdge);
  assert.ok(JSON.stringify(candidate).length <= 6144);
  const allowed = [
    ["lambda:CreateFunction", fn, tags], ["lambda:PutFunctionConcurrency", fn],
    ["lambda:AddPermission", fn, { "lambda:Principal": "apigateway.amazonaws.com" }],
    ["lambda:RemovePermission", fn], ["lambda:DeleteFunction", fn],
    ["iam:CreateRole", role, { ...tags, "iam:PermissionsBoundary": boundary }],
    ["iam:CreatePolicy", boundary], ["iam:DeletePolicy", boundary],
    ["iam:PutRolePolicy", role], ["iam:DeleteRole", role],
    ["iam:PassRole", role, { "iam:PassedToService": "lambda.amazonaws.com" }],
    ["logs:CreateLogGroup", log], ["logs:PutRetentionPolicy", log],
    ["apigateway:POST", api + "/integrations"], ["apigateway:POST", api + "/routes"],
    ["apigateway:DELETE", api + "/routes/synthetic"], ["apigateway:DELETE", api + "/integrations/synthetic"],
    ["secretsmanager:CreateSecret", secret, { ...tags, "secretsmanager:Name": secretName }],
    ["secretsmanager:TagResource", secret], ["secretsmanager:GetRandomPassword", "*", westRegion],
  ];
  for (const args of allowed) assert.equal(decision(effective, ...args), "allow", args[0]);
  // Execution grants no identity-based KMS allow and imposes no explicit KMS
  // deny, allowing AWS-managed key policies (secretsmanager, s3, lambda) to work
  // while keeping every out-of-scope WestEdge v15 service explicitly denied.
  for (const [action, context] of [
    ["kms:GenerateDataKey", { "kms:ViaService": viaSecretsManager }],
    ["kms:Decrypt", { "kms:ViaService": viaSecretsManager }],
    ["kms:Decrypt", { "kms:ViaService": `s3.${AUTH_REGION}.amazonaws.com` }],
    ["kms:Decrypt", { "kms:ViaService": `lambda.${AUTH_REGION}.amazonaws.com` }],
    ["kms:Decrypt", { "kms:EncryptionContext:aws:lambda:FunctionArn": fn }],
  ]) {
    assert.equal(decision(effective, action, westKmsKey, context), "implicitDeny", action);
  }
  const westEdgeServices = new Set(westEdge.Statement.flatMap(s => Array.isArray(s.Action) ? s.Action : [s.Action]).map(a => a.split(":")[0]));
  assert.deepEqual([...westEdgeServices].sort(), ["apigateway", "cloudfront", "cognito-idp", "dynamodb", "iam", "logs", "wafv2"]);
  const wp009Tags = {
    ...westRegion,
    "aws:ResourceTag/Environment": "dev", "aws:ResourceTag/ManagedBy": "AWS-CDK",
    "aws:ResourceTag/Project": "ShelfState", "aws:ResourceTag/WorkPackage": "WP-009",
    "aws:TagKeys": ["Project"],
  };
  const explicitWestEdgeDenied = [
    ["cloudfront:UpdateDistribution", `arn:aws:cloudfront::${AUTH_ACCOUNT}:distribution/E12TCUGJF32BOD`],
    ["cloudfront:UpdateOriginAccessControl", `arn:aws:cloudfront::${AUTH_ACCOUNT}:origin-access-control/EN5JXKYHO4DZP`],
    ["cloudfront:UpdateResponseHeadersPolicy", `arn:aws:cloudfront::${AUTH_ACCOUNT}:response-headers-policy/0137bf2a-82ae-4d9e-9ff3-a1715aebd4c8`],
    ["wafv2:GetWebACL", `arn:aws:wafv2:us-east-1:${AUTH_ACCOUNT}:global/webacl/shelfstate-v4-dev-edge/459bf955-cb3a-491f-97e8-9584c6d1a9ac`],
    ["dynamodb:UpdateTimeToLive", `arn:aws:dynamodb:${AUTH_REGION}:${AUTH_ACCOUNT}:table/shelfstate-v4-dev-session-auth`],
    ["cognito-idp:TagResource", `arn:aws:cognito-idp:${AUTH_REGION}:${AUTH_ACCOUNT}:userpool/us-west-2_CE9uHxYds`, wp009Tags],
    ["cognito-idp:UntagResource", `arn:aws:cognito-idp:${AUTH_REGION}:${AUTH_ACCOUNT}:userpool/us-west-2_CE9uHxYds`, wp009Tags],
    ["iam:CreatePolicyVersion", `arn:aws:iam::${AUTH_ACCOUNT}:policy/shelfstate-v4-dev-auth-transaction-persistence`],
    ["logs:DeleteLogGroup", log.replace("library-api", "auth")],
    ["logs:PutRetentionPolicy", log.replace("library-api", "auth") + ":*"],
  ];
  for (const args of explicitWestEdgeDenied) assert.equal(decision(effective, ...args), "explicitDeny", args[0] + " " + args[1]);
  const denied = [
    ["lambda:AddPermission", fn, { "lambda:Principal": "*" }],
    ["lambda:CreateFunction", fn.replace("-dev-", "-prod-"), tags],
    ["lambda:CreateFunction", fn.replace("us-west-2", "us-east-1"), tags],
    ["iam:CreateRole", role, { ...tags, "iam:PermissionsBoundary": "unrelated" }],
    ["iam:DeleteRolePermissionsBoundary", role], ["iam:AttachRolePolicy", role], ["iam:CreatePolicyVersion", boundary],
    ["iam:PutRolePolicy", role.replace("library-api", "auth")], ["iam:CreatePolicy", boundary + "Other"],
    ["logs:DeleteLogGroup", log.replace("library-api", "auth")],
    ["iam:PassRole", role, { "iam:PassedToService": "apigateway.amazonaws.com" }],
    ["apigateway:POST", api.replace(AUTH_API_ID, "other") + "/routes"], ["apigateway:POST", api + "/stages"],
    ["apigateway:DELETE", api], ["apigateway:PATCH", api + "/routes/synthetic"],
    ...["9cegm9d", "roczgge", "rvhl2xm", "zganm38", "zbax92s", "e7glvwe", "7ckpv78", "qr0f08u"]
      .map(id => ["apigateway:DELETE", api + "/routes/" + id]),
    ...["ilww7o2", "1v366jh"].map(id => ["apigateway:DELETE", api + "/integrations/" + id]),
    ["secretsmanager:GetSecretValue", secret], ["secretsmanager:DeleteSecret", secret], ["secretsmanager:UpdateSecret", secret],
    ["secretsmanager:CreateSecret", secret, { ...tags, "secretsmanager:Name": "other" }],
    ["secretsmanager:GetRandomPassword", "*", { "aws:RequestedRegion": "us-east-1" }],
    ["cloudformation:ExecuteChangeSet", WP020_UPDATE_STACKS.api], ["cloudformation:UpdateStack", toolkit],
    ["dynamodb:PutItem", `arn:aws:dynamodb:${AUTH_REGION}:${AUTH_ACCOUNT}:table/shelfstate-v4-dev-library`],
    ["dynamodb:UpdateTimeToLive", `arn:aws:dynamodb:${AUTH_REGION}:${AUTH_ACCOUNT}:table/shelfstate-v4-dev-session-auth`],
  ];
  for (const args of denied) assert.notEqual(decision(effective, ...args), "allow", args[0] + " " + args[1]);
});
