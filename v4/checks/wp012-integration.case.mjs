import assert from "node:assert/strict";
import test, { before } from "node:test";
import { App } from "aws-cdk-lib";
import { createEnvironmentTopology } from "../infrastructure/lib/topology.mjs";
import { resolveEnvironmentConfig } from "../infrastructure/lib/environment.mjs";
import { validateWp012Assembly } from "../infrastructure/lib/template-guards.mjs";
import {
  AUTH_ACCOUNT, AUTH_API_ID, AUTH_IDENTITY_TABLE, AUTH_REGION, AUTH_SESSION_ROUTES, AUTH_TABLE, AUTH_WEST_STEADY,
  oauthAccountProvisioningPolicy, oauthRuntimeBoundary, oauthSessionPolicy, oauthSessionRuntimeBoundary,
  oauthTransactionPolicy, SESSION_INTEGRATION_PHASE,
} from "../infrastructure/bootstrap/oauth-api-model.mjs";
import {
  assertWp012Template, WP012_COMPONENTS, WP012_POST_PATHS, WP012_PREVIEW_VERSION,
  wp012CallerWindow, wp012ExecutionPolicies, wp012UpdateRequest,
} from "../infrastructure/bootstrap/wp012-integration.mjs";
import { hash, hashObject } from "../scripts/release/schema.mjs";
import { decision } from "./support/bootstrap-policy-evaluator.mjs";

const config = resolveEnvironmentConfig("dev", { SHELFSTATE_DEV_AWS_ACCOUNT_ID: AUTH_ACCOUNT });
const zipBytes = Buffer.from("synthetic pinned WP-012 ZIP bytes");
const asset = { sha256: hash(zipBytes), versionId: "SyntheticVersion/+" };
const arn = table => `arn:aws:dynamodb:${AUTH_REGION}:${AUTH_ACCOUNT}:table/${table}`;
const sessionTable = arn(AUTH_TABLE);
const identityTable = arn(AUTH_IDENTITY_TABLE);
const keys = (...values) => ({ "dynamodb:LeadingKeys": values });
const transaction = { "dynamodb:EnclosingOperation": "TransactWriteItems" };
const accountUpdate = { ...keys("ACCOUNT#synthetic"), "dynamodb:Attributes": ["pk", "itemType", "userId", "status", "sessionVersion"] };
const api = `arn:aws:apigateway:${AUTH_REGION}::/apis/${AUTH_API_ID}`;
const policies = documents => ({ Version: "2012-10-17", Statement: documents.flatMap(document => document.Statement) });
let templates;

before(() => {
  const app = new App({ analyticsReporting: false });
  createEnvironmentTopology(app, config, { initializationPhase: SESSION_INTEGRATION_PHASE, initializationBindings: asset });
  const assembly = app.synth();
  validateWp012Assembly(assembly, config, asset);
  templates = Object.fromEntries(Object.entries(WP012_COMPONENTS).map(([name, { capability }]) => [
    name, assembly.stacks.find(stack => stack.template.Metadata.ShelfState.Capability === capability).template,
  ]));
});

test("WP-012 synthesis projects to the three accepted development stack templates", () => {
  for (const name of Object.keys(WP012_COMPONENTS)) {
    const template = templates[name];
    const before = assertWp012Template(name, template, config, asset);
    assert.equal(hashObject(before), WP012_COMPONENTS[name].priorTemplate);
    const modified = Object.entries(before.Resources).filter(([id, value]) => hashObject(value) !== hashObject(template.Resources[id]));
    assert.deepEqual(modified.map(([id]) => id).sort(), {
      api: ["AuthFunction", "AuthRole"], cognito: ["AppClient"], edge: ["Distribution"],
    }[name]);
    const additions = Object.keys(template.Resources).filter(id => !(id in before.Resources));
    assert.equal(additions.length, name === "api" ? 10 : 0);
  }
  const apiResources = templates.api.Resources;
  for (const [kind, routeKey] of Object.entries(AUTH_SESSION_ROUTES)) {
    const permission = `Auth${kind}InvokePermission`;
    assert.equal(apiResources[`Auth${kind}Route`].Properties.RouteKey, routeKey);
    assert.deepEqual(apiResources[`Auth${kind}Route`].DependsOn, [permission]);
    assert.equal(apiResources[permission].Properties.SourceArn["Fn::Join"][1].at(-1), `/$default/${routeKey.replace(" ", "")}`);
  }
  const edge = templates.edge.Resources.Distribution.Properties.DistributionConfig;
  assert.deepEqual(edge.DefaultCacheBehavior.AllowedMethods, ["GET", "HEAD"]);
  assert.deepEqual(edge.CacheBehaviors.filter(row => row.AllowedMethods.includes("POST")).map(row => row.PathPattern), WP012_POST_PATHS);
  const client = templates.cognito.Resources.AppClient.Properties;
  assert.deepEqual(client.ExplicitAuthFlows, []);
  assert.deepEqual(client.RefreshTokenRotation, { Feature: "ENABLED", RetryGracePeriodSeconds: 0 });
});

test("WP-012 inspection rejects production, broad routes, privilege drift and a different app client", () => {
  const prod = resolveEnvironmentConfig("prod", { SHELFSTATE_PROD_AWS_ACCOUNT_ID: AUTH_ACCOUNT });
  assert.throws(() => createEnvironmentTopology(new App(), prod, { initializationPhase: SESSION_INTEGRATION_PHASE, initializationBindings: asset }), /development-only/);
  const alternateAccount = resolveEnvironmentConfig("dev", { SHELFSTATE_DEV_AWS_ACCOUNT_ID: "123456789012" });
  assert.throws(() => createEnvironmentTopology(new App(), alternateAccount, { initializationPhase: SESSION_INTEGRATION_PHASE, initializationBindings: asset }));
  for (const [name, change] of [
    ["api", t => { t.Resources.AuthLogoutInvokePermission.Properties.SourceArn = "*"; }],
    ["api", t => { t.Resources.AuthRole.Properties.Policies.at(-1).PolicyDocument.Statement[0].Resource = "*"; }],
    ["api", t => { t.Resources.DefaultStage.Properties.DefaultRouteSettings.DetailedMetricsEnabled = true; }],
    ["edge", t => { t.Resources.Distribution.Properties.DistributionConfig.CacheBehaviors[0].PathPattern = "/api/*"; }],
    ["edge", t => { t.Resources.Distribution.Properties.DistributionConfig.WebACLId = ""; }],
    ["cognito", t => { delete t.Resources.AppClient.Properties.ExplicitAuthFlows; }],
    ["cognito", t => { t.Resources.AppClient.Properties.GenerateSecret = true; }],
  ]) {
    const changed = structuredClone(templates[name]);
    change(changed);
    assert.throws(() => assertWp012Template(name, changed, config, asset));
  }
});

test("WP-012 identity and boundary decisions preserve provisioning and admit only the needed session and account operations", () => {
  const identity = policies([oauthTransactionPolicy(), oauthAccountProvisioningPolicy(), oauthSessionPolicy()]);
  const boundary = oauthSessionRuntimeBoundary();
  assert.ok(JSON.stringify(boundary).length <= 6144);
  assert.deepEqual(boundary.Statement.filter(s => s.Action === "kms:Decrypt"), oauthRuntimeBoundary().Statement.filter(s => s.Action === "kms:Decrypt"));
  const allowed = [
    ["GetItem", sessionTable, keys("AUTH_TRANSACTION#state")], ["UpdateItem", sessionTable, keys("AUTH_TRANSACTION#state")],
    ["PutItem", sessionTable, keys("AUTH_TRANSACTION#state")], ["GetItem", sessionTable, keys("SESSION#old")],
    ["PutItem", sessionTable, keys("SESSION#new")], ["DeleteItem", sessionTable, keys("SESSION#old")],
    ["PutItem", sessionTable, { ...keys("SESSION#old", "SESSION#new"), ...transaction }],
    ["DeleteItem", sessionTable, { ...keys("SESSION#old", "SESSION#new"), ...transaction }],
    ["GetItem", identityTable, keys("IDENTITY#subject")], ["GetItem", identityTable, keys("ACCOUNT#synthetic")],
    ["PutItem", identityTable, { ...keys("ACCOUNT#synthetic", "IDENTITY#subject"), ...transaction }],
    ["UpdateItem", identityTable, { ...keys("INVITATION#invite"), ...transaction }], ["UpdateItem", identityTable, accountUpdate],
  ];
  for (const [action, table, context] of allowed) {
    assert.equal(decision(identity, `dynamodb:${action}`, table, context), "allow", action);
    assert.equal(decision(boundary, `dynamodb:${action}`, table, context), "allow", action);
  }
  const denied = [
    ["UpdateItem", sessionTable, keys("SESSION#old")], ["DeleteItem", sessionTable, keys("AUTH_TRANSACTION#state")],
    ["DeleteItem", identityTable, keys("SESSION#old")], ["PutItem", sessionTable, keys("SESSION#old", "ACCOUNT#bad")],
    ["PutItem", arn("unrelated"), keys("SESSION#old")],
    ["UpdateItem", identityTable, keys("ACCOUNT#synthetic")], ["UpdateItem", identityTable, { ...accountUpdate, ...transaction }],
    ["UpdateItem", identityTable, { ...accountUpdate, "dynamodb:Attributes": ["sessionVersion", "role"] }],
    ["UpdateItem", identityTable, { ...accountUpdate, "dynamodb:ReturnValues": "ALL_OLD" }],
    ["UpdateItem", identityTable, { ...accountUpdate, ...keys("ACCOUNT#synthetic", "INVITATION#invite") }],
    ["UpdateItem", identityTable, keys("INVITATION#invite")], ["PutItem", identityTable, keys("ACCOUNT#synthetic")],
    ["Scan", sessionTable, keys("SESSION#old")], ["BatchWriteItem", sessionTable, keys("SESSION#old")],
  ];
  for (const [action, table, context] of denied) {
    assert.equal(decision(identity, `dynamodb:${action}`, table, context), "implicitDeny", action);
    assert.equal(decision(boundary, `dynamodb:${action}`, table, context), "explicitDeny", action);
  }
  // The accepted AuthTransaction identity policy relies on its boundary to
  // deny the vacuous ForAllValues match when leading keys are missing.
  assert.equal(decision(boundary, "dynamodb:PutItem", sessionTable, {}), "explicitDeny");
});

test("WP-012 UPDATE requests and caller windows pin each existing stack, template and change-set identity", () => {
  for (const [name, target] of Object.entries(WP012_COMPONENTS)) {
    const template = templates[name];
    const templateBytes = Buffer.from(JSON.stringify(template));
    const templateSha = hash(templateBytes);
    const liveTemplate = assertWp012Template(name, template, config, asset);
    const request = wp012UpdateRequest(name, templateBytes, config, { liveTemplate, asset, assetBytes: zipBytes });
    assert.equal(request.StackName, target.stackArn);
    assert.equal(request.ChangeSetName, `wp012-${name}-${templateSha}`);
    assert.equal(request.ChangeSetType, "UPDATE");
    assert.equal(request.ImportExistingResources, false);
    assert.deepEqual(request.Capabilities, name === "api" ? ["CAPABILITY_NAMED_IAM"] : undefined);
    const changedLive = { ...liveTemplate, Description: "drift" };
    assert.throws(() => wp012UpdateRequest(name, templateBytes, config, { liveTemplate: changedLive, asset, assetBytes: zipBytes }));
    if (name === "api") {
      assert.throws(() => wp012UpdateRequest(name, templateBytes, config, { liveTemplate, asset, assetBytes: Buffer.from("different") }));
      const preview = { ...asset, versionId: WP012_PREVIEW_VERSION };
      const altered = structuredClone(template);
      altered.Resources.AuthFunction.Properties.Code.S3ObjectVersion = preview.versionId;
      assert.throws(() => wp012UpdateRequest(name, Buffer.from(JSON.stringify(altered)), config, { liveTemplate, asset: preview, assetBytes: zipBytes }));
    }
    const prepare = wp012CallerWindow(name, templateSha, "us-west-2", "prepare");
    const changeSetId = `arn:aws:cloudformation:us-west-2:${AUTH_ACCOUNT}:changeSet/${request.ChangeSetName}/11111111-1111-4111-8111-111111111111`;
    const execute = wp012CallerWindow(name, templateSha, "us-west-2", "execute", changeSetId);
    const context = { "cloudformation:ChangeSetName": request.ChangeSetName, "cloudformation:RoleArn": request.RoleARN };
    assert.equal(decision(prepare, "cloudformation:CreateChangeSet", target.stackArn, context), "allow");
    assert.equal(decision(prepare, "cloudformation:ExecuteChangeSet", target.stackArn, context), "explicitDeny");
    assert.equal(decision(execute, "cloudformation:ExecuteChangeSet", target.stackArn, context), "allow");
    assert.equal(decision(execute, "cloudformation:CreateChangeSet", target.stackArn, context), "explicitDeny");
    assert.equal(decision(execute, "cloudformation:ExecuteChangeSet", target.stackArn.replace(/.$/, "x"), context), "explicitDeny");
    assert.equal(decision(wp012CallerWindow(name, templateSha, "us-east-1", "prepare"), "cloudformation:CreateChangeSet", target.stackArn, context), "explicitDeny");
    assert.throws(() => wp012CallerWindow(name, templateSha, "us-west-2", "execute", changeSetId.replace(request.ChangeSetName, "other")));
  }
});

test("WP-012 temporary route authority protects existing routes and contracts to the five physical IDs", () => {
  const initial = wp012ExecutionPolicies();
  assert.equal(hashObject(initial[0]), AUTH_WEST_STEADY[0]);
  assert.equal(hashObject({ ...initial[1], Statement: initial[1].Statement.slice(0, -3) }), AUTH_WEST_STEADY[1]);
  const temporary = policies(initial);
  assert.equal(decision(temporary, "apigateway:POST", `${api}/routes`), "allow");
  assert.equal(decision(temporary, "apigateway:DELETE", `${api}/routes/newroute`), "allow");
  for (const id of ["9cegm9d", "rvhl2xm", "roczgge"]) assert.equal(decision(temporary, "apigateway:DELETE", `${api}/routes/${id}`), "explicitDeny");
  assert.equal(decision(temporary, "apigateway:POST", `${api}/integrations`), "implicitDeny");
  assert.equal(decision(temporary, "apigateway:POST", `${api.replace(AUTH_API_ID, "otherapi")}/routes`), "implicitDeny");
  assert.equal(decision(temporary, "apigateway:PATCH", `${api}/routes/newroute`), "implicitDeny");
  const routes = Object.fromEntries(Object.keys(AUTH_SESSION_ROUTES).map((kind, index) => [kind, `id${index}`.padEnd(32, "x")]));
  const steady = policies(wp012ExecutionPolicies(routes));
  assert.equal(decision(steady, "apigateway:POST", `${api}/routes`), "implicitDeny");
  assert.equal(decision(steady, "apigateway:DELETE", `${api}/routes/unknown`), "implicitDeny");
  for (const id of Object.values(routes)) assert.equal(decision(steady, "apigateway:GET", `${api}/routes/${id}`), "allow");
  assert.throws(() => wp012ExecutionPolicies({ ...routes, Logout: "roczgge" }));
});
