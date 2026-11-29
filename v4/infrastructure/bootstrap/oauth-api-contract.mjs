import assert from "node:assert/strict";
import { digest, equal, hash, hashObject, object, parseEvidenceJson } from "../../scripts/release/schema.mjs";
import { executionPolicies, target } from "./initialization.mjs";
import { assertLibraryApiTemplate } from "./library-api-contract.mjs";
import { assertCognitoLoginPhysicalArn } from "./cognito-login-contract.mjs";
import {
  AUTH_ACCOUNT, AUTH_API_ID, AUTH_STACK_ARN, AUTH_BOUNDARY_ARN, AUTH_DATA_POLICY_ARN, AUTH_ENV, AUTH_LOG_NAME,
  AUTH_NAME, AUTH_PATHS, AUTH_REGION, AUTH_TIMEOUT, AUTH_WEST_BASELINE, oauthCode, oauthLogWrites,
  oauthRuntimeBoundary, oauthTransactionPolicy,
} from "./oauth-api-model.mjs";

export const AUTH_TYPES = Object.freeze({
  AuthLogGroup: "AWS::Logs::LogGroup",
  AuthRole: "AWS::IAM::Role",
  AuthFunction: "AWS::Lambda::Function",
  AuthIntegration: "AWS::ApiGatewayV2::Integration",
  AuthLoginRoute: "AWS::ApiGatewayV2::Route",
  AuthCallbackRoute: "AWS::ApiGatewayV2::Route",
  AuthLoginInvokePermission: "AWS::Lambda::Permission",
  AuthCallbackInvokePermission: "AWS::Lambda::Permission",
});

const ref = Ref => ({ Ref });
const arn = id => ({ "Fn::GetAtt": [id, "Arn"] });
const tags = ["Environment", "ManagedBy", "Project"].map((Key, index) =>
  ({ Key, Value: ["dev", "AWS-CDK", "ShelfState"][index] }));

export function assertOAuthApiTemplate(template, asset) {
  const baseline = structuredClone(template);
  const properties = {
    AuthLogGroup: { LogGroupName: AUTH_LOG_NAME, RetentionInDays: 7, Tags: tags },
    AuthRole: { RoleName: AUTH_NAME, PermissionsBoundary: AUTH_BOUNDARY_ARN, ManagedPolicyArns: [AUTH_DATA_POLICY_ARN],
      Tags: tags,
      AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [
        { Effect: "Allow", Action: "sts:AssumeRole", Principal: { Service: "lambda.amazonaws.com" } },
      ] },
      Policies: [{ PolicyName: "AuthLogWrites", PolicyDocument: oauthLogWrites() }] },
    AuthFunction: { FunctionName: AUTH_NAME, Handler: "backend/auth/handler.handler", Runtime: "nodejs24.x",
      Architectures: ["arm64"], MemorySize: 256, Timeout: AUTH_TIMEOUT, ReservedConcurrentExecutions: 2,
      Role: arn("AuthRole"), Tags: tags, Code: oauthCode(asset), Environment: { Variables: AUTH_ENV },
      LoggingConfig: { LogGroup: ref("AuthLogGroup"), LogFormat: "JSON", ApplicationLogLevel: "FATAL", SystemLogLevel: "WARN" } },
    AuthIntegration: { ApiId: ref("Api"), IntegrationType: "AWS_PROXY", IntegrationMethod: "POST",
      IntegrationUri: arn("AuthFunction"), PayloadFormatVersion: "2.0", TimeoutInMillis: AUTH_TIMEOUT * 1000 },
  };
  const dependencies = { AuthFunction: ["AuthLogGroup"] };
  for (const [kind, path] of Object.entries(AUTH_PATHS)) {
    const permission = `Auth${kind}InvokePermission`, route = `Auth${kind}Route`;
    dependencies[route] = [permission];
    properties[permission] = { Action: "lambda:InvokeFunction", FunctionName: arn("AuthFunction"),
      Principal: "apigateway.amazonaws.com", SourceAccount: AUTH_ACCOUNT,
      SourceArn: { "Fn::Join": ["", [`arn:aws:execute-api:${AUTH_REGION}:${AUTH_ACCOUNT}:`, ref("Api"), `/$default/GET${path}`]] } };
    properties[route] = { ApiId: ref("Api"), RouteKey: `GET ${path}`, AuthorizationType: "NONE",
      Target: { "Fn::Join": ["/", ["integrations", ref("AuthIntegration")]] } };
  }
  for (const [id, Type] of Object.entries(AUTH_TYPES)) {
    equal(template.Resources[id], { Type, Properties: properties[id],
      ...(dependencies[id] ? { DependsOn: dependencies[id] } : {}) }, `Unexpected ${id} resource`);
    delete baseline.Resources[id];
  }
  assertLibraryApiTemplate(baseline, AUTH_ACCOUNT, "api-children");
  return baseline;
}

const stackTarget = target(AUTH_ACCOUNT, "oauth-api");
const physicalResources = {
  Api: AUTH_API_ID, DefaultStage: "$default",
  HealthFunction: "shelfstate-v4-dev-health", HealthLogGroup: "/aws/lambda/shelfstate-v4-dev-health",
  HealthRole: "shelfstate-v4-dev-health", Integration: "ilww7o2", Route: "9cegm9d",
  InvokePermission: "shelfstate-v4-dev-library-api-InvokePermission-SDIq2eb8Mt95",
};
const terminals = ["CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"];
const rollback = { MonitoringTimeInMinutes: 0, RollbackTriggers: [] };
const prepareSchema = "shelfstate.wp010-oauth-api-prepare/v1";
const reviewSchema = "shelfstate.wp010-oauth-api-review/v1";
export { prepareSchema as OAUTH_API_PREPARATION_SCHEMA, reviewSchema as OAUTH_API_REVIEW_SCHEMA };

// Evidence is a digest-bound projection of separately authenticated AWS
// readback. The validator performs no AWS calls and confers no authority.
export function validateOAuthApiPreparation(approval, trustedApprovalDigest, bundle) {
  digest(trustedApprovalDigest);
  assert.equal(hashObject(approval), trustedApprovalDigest, "WP-010 preparation pin mismatch");
  object(approval, ["schema", "templateSha256", "asset", "preflightSha256"]);
  assert.equal(approval.schema, prepareSchema);
  object(bundle, ["templateBytes", "assetBytes", "preflight"]);
  assert.equal(hash(bundle.templateBytes), approval.templateSha256, "Template byte substitution");
  assert.ok(bundle.templateBytes.byteLength <= 51200, "Use the reviewed inline TemplateBody");
  const code = oauthCode(approval.asset);
  assert.equal(hash(bundle.assetBytes), approval.asset.sha256, "Published ZIP byte substitution");
  const baseline = assertOAuthApiTemplate(parseEvidenceJson(bundle.templateBytes), approval.asset);

  const preflight = bundle.preflight;
  assert.equal(hashObject(preflight), approval.preflightSha256, "Preflight substitution");
  object(preflight, ["account", "region", "stackArn", "status", "executionRole", "liveTemplate",
    "physicalResources", "routes", "integrations", "stage", "namedAuthResourcesAbsent",
    "approvedEdgeConfigurationVerified", "executionRoleIsolationVerified", "callerWindowsClosed",
    "executionPolicyDigests", "runtime", "asset", "bootstrapParameter", "rollbackConfiguration",
    "noCompetingStackChanges"]);
  assert.ok(terminals.includes(preflight.status), "Expected an idle existing stack");
  const { status, liveTemplate, bootstrapParameter, ...bindings } = preflight;
  equal(bindings, {
    account: AUTH_ACCOUNT, region: AUTH_REGION, stackArn: AUTH_STACK_ARN, executionRole: stackTarget.executionRole,
    physicalResources, routes: { "GET /api/v1/health": physicalResources.Route },
    integrations: [physicalResources.Integration],
    stage: { name: "$default", autoDeploy: true, defaultThrottle: { rate: 1, burst: 5 }, routeOverrides: {}, accessLogging: false },
    namedAuthResourcesAbsent: true, approvedEdgeConfigurationVerified: true, executionRoleIsolationVerified: true,
    callerWindowsClosed: true, executionPolicyDigests: AUTH_WEST_BASELINE,
    runtime: { environment: AUTH_ENV, transactionPolicyArn: AUTH_DATA_POLICY_ARN,
      transactionPolicy: oauthTransactionPolicy(), boundaryArn: AUTH_BOUNDARY_ARN, boundary: oauthRuntimeBoundary() },
    asset: { ...code, sha256: approval.asset.sha256 }, rollbackConfiguration: rollback,
    noCompetingStackChanges: true,
  }, "Unexpected authenticated WP-010 preflight");
  equal(liveTemplate, baseline, "Native update would change the accepted API template");
  object(bootstrapParameter, ["ParameterKey", "ParameterValue", "ResolvedValue"], "Stack bootstrap SSM binding");
  assert.equal(bootstrapParameter.ParameterKey, "BootstrapVersion");
  assert.equal(bootstrapParameter.ParameterValue, baseline.Parameters.BootstrapVersion.Default);
  assert.match(bootstrapParameter.ResolvedValue, /^[1-9]\d*$/);
  assert.ok(Number.isSafeInteger(Number(bootstrapParameter.ResolvedValue)) && Number(bootstrapParameter.ResolvedValue) >= 6);
  return {
    StackName: AUTH_STACK_ARN, ChangeSetName: `wp010-${approval.templateSha256}`, ChangeSetType: "UPDATE",
    RoleARN: stackTarget.executionRole, TemplateBody: Buffer.from(bundle.templateBytes).toString("utf8"),
    Parameters: [{ ParameterKey: "BootstrapVersion", UsePreviousValue: true }],
    Capabilities: ["CAPABILITY_NAMED_IAM"], IncludeNestedStacks: false, ImportExistingResources: false,
    RollbackConfiguration: structuredClone(rollback),
  };
}

export function validateOAuthApiReview(approval, trustedApprovalDigest, preparation, bundle, changeSet) {
  digest(trustedApprovalDigest);
  assert.equal(hashObject(approval), trustedApprovalDigest, "WP-010 review pin mismatch");
  object(approval, ["schema", "preparationSha256", "changeSetSha256"]);
  assert.equal(approval.schema, reviewSchema);
  const request = validateOAuthApiPreparation(preparation, approval.preparationSha256, bundle);
  assert.equal(hashObject(changeSet), approval.changeSetSha256, "Change-set review substitution");
  object(changeSet, ["id", "recordedRequest", "stackArn", "name", "status", "executionStatus", "stackStatus",
    "allPagesRead", "storedTemplate", "bootstrapParameter", "capabilities", "rollbackConfiguration",
    "changes", "prepareAuthorityClosed"]);
  assertCognitoLoginPhysicalArn(changeSet.id, `arn:aws:cloudformation:${AUTH_REGION}:${AUTH_ACCOUNT}:changeSet/${request.ChangeSetName}/`);
  equal(changeSet.recordedRequest, request, "Prepared request differs from the reviewed UPDATE projection");
  assert.equal(changeSet.stackArn, AUTH_STACK_ARN);
  assert.equal(changeSet.name, request.ChangeSetName);
  assert.equal(changeSet.status, "CREATE_COMPLETE");
  assert.equal(changeSet.executionStatus, "AVAILABLE");
  assert.equal(changeSet.stackStatus, bundle.preflight.status, "Existing stack must remain idle and unchanged");
  assert.equal(changeSet.allPagesRead, true);
  assert.equal(changeSet.prepareAuthorityClosed, true);
  equal(changeSet.storedTemplate, parseEvidenceJson(bundle.templateBytes), "Stored change-set template differs");
  equal(changeSet.bootstrapParameter, bundle.preflight.bootstrapParameter, "Resolved bootstrap binding changed");
  equal(changeSet.capabilities, request.Capabilities, "Wrong capabilities");
  equal(changeSet.rollbackConfiguration, request.RollbackConfiguration, "Wrong rollback configuration");
  assert.equal(changeSet.changes.length, Object.keys(AUTH_TYPES).length);
  const seen = new Set();
  for (const change of changeSet.changes) {
    object(change, ["logicalId", "type", "action", ...(Object.hasOwn(change, "replacement") ? ["replacement"] : [])]);
    assert.equal(change.action, "Add", "Only additions are allowed");
    assert.ok(Object.hasOwn(AUTH_TYPES, change.logicalId) && !seen.has(change.logicalId), "Unexpected or duplicate addition");
    assert.equal(change.type, AUTH_TYPES[change.logicalId]);
    if (Object.hasOwn(change, "replacement")) assert.equal(change.replacement, "False");
    seen.add(change.logicalId);
  }
  return { status: "LOCAL_REVIEW_VALIDATED_NOT_DEPLOYMENT_AUTHORIZATION",
    executionRequest: { StackName: AUTH_STACK_ARN, ChangeSetName: changeSet.id, DisableRollback: false } };
}

export function validateOAuthApiClosure(evidence, trustedEvidenceDigest, baselineBindings) {
  digest(trustedEvidenceDigest);
  assert.equal(hashObject(evidence), trustedEvidenceDigest, "Closeout evidence substitution");
  object(evidence, ["stackArn", "executionRole", "status", "physicalResources", "executionPolicyDigests",
    "callerWindowsClosed", "runtimeConfigurationVerified", "effectiveIamVerified"]);
  assert.equal(evidence.stackArn, AUTH_STACK_ARN);
  assert.equal(evidence.executionRole, stackTarget.executionRole);
  assert.equal(evidence.status, "UPDATE_COMPLETE");
  for (const key of ["callerWindowsClosed", "runtimeConfigurationVerified", "effectiveIamVerified"]) {
    assert.equal(evidence[key], true, `${key} required at closeout`);
  }
  const resources = evidence.physicalResources;
  object(resources, [...Object.keys(physicalResources), ...Object.keys(AUTH_TYPES)], "Complete stack readback");
  for (const [id, value] of Object.entries(physicalResources)) assert.equal(resources[id], value, `Preserve ${id}`);
  assert.equal(resources.AuthFunction, AUTH_NAME);
  assert.equal(resources.AuthRole, AUTH_NAME);
  assert.equal(resources.AuthLogGroup, AUTH_LOG_NAME);
  const permissions = new Set([resources.InvokePermission]);
  for (const kind of Object.keys(AUTH_PATHS)) {
    const id = resources[`Auth${kind}InvokePermission`];
    assert.match(id, /^[A-Za-z0-9_-]{1,256}$/);
    assert.ok(!permissions.has(id), "Each route has its own Lambda permission");
    permissions.add(id);
  }
  const policies = executionPolicies(AUTH_ACCOUNT, "oauth-api", "steady", { ...baselineBindings,
    authIntegrationId: resources.AuthIntegration, authLoginRouteId: resources.AuthLoginRoute,
    authCallbackRouteId: resources.AuthCallbackRoute,
  });
  equal(evidence.executionPolicyDigests, policies.map(hashObject), "Expected installed steady policy digests");
  return "LOCAL_EVIDENCE_CONSISTENT_NOT_LIVE_ATTESTATION";
}
