import assert from "node:assert/strict";
import { digest, equal, hash, hashObject, object, parseEvidenceJson } from "../../scripts/release/schema.mjs";
import { executionPolicies, target } from "./initialization.mjs";
import { assertLibraryApiTemplate } from "./library-api-contract.mjs";
import { assertCognitoLoginPhysicalArn } from "./cognito-login-contract.mjs";
import {
  ACCOUNT_PROVISIONING_PHASE, AUTH_ACCOUNT, AUTH_API_ID, AUTH_STACK_ARN, AUTH_BOUNDARY_ARN, AUTH_DATA_POLICY_ARN, AUTH_ENV,
  AUTH_LOG_NAME, AUTH_NAME, AUTH_PATHS, AUTH_PROVISIONING_ENV, AUTH_PROVISIONING_POLICY_NAME, AUTH_REGION, AUTH_TIMEOUT,
  AUTH_SESSION_POLICY_NAME, AUTH_SESSION_ROUTES, SESSION_INTEGRATION_PHASE,
  AUTH_WEST_BASELINE, AUTH_WEST_STEADY, oauthAccountProvisioningPolicy, oauthCode, oauthLogWrites,
  oauthRuntimeBoundary, oauthSessionPolicy, oauthTransactionPolicy,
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
export const AUTH_SESSION_TYPES = Object.freeze(Object.fromEntries(Object.keys(AUTH_SESSION_ROUTES).flatMap(kind => [
  [`Auth${kind}Route`, "AWS::ApiGatewayV2::Route"], [`Auth${kind}InvokePermission`, "AWS::Lambda::Permission"],
])));

const ref = Ref => ({ Ref });
const arn = id => ({ "Fn::GetAtt": [id, "Arn"] });
const tags = ["Environment", "ManagedBy", "Project"].map((Key, index) =>
  ({ Key, Value: ["dev", "AWS-CDK", "ShelfState"][index] }));

export function assertOAuthApiTemplate(template, asset, phase = "oauth-api") {
  const code = oauthCode(asset, phase);
  const sessions = phase === SESSION_INTEGRATION_PHASE;
  const provisioning = phase === ACCOUNT_PROVISIONING_PHASE || sessions;
  const baseline = structuredClone(template);
  const properties = {
    AuthLogGroup: { LogGroupName: AUTH_LOG_NAME, RetentionInDays: 7, Tags: tags },
    AuthRole: { RoleName: AUTH_NAME, PermissionsBoundary: AUTH_BOUNDARY_ARN, ManagedPolicyArns: [AUTH_DATA_POLICY_ARN],
      Tags: tags,
      AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [
        { Effect: "Allow", Action: "sts:AssumeRole", Principal: { Service: "lambda.amazonaws.com" } },
      ] },
      Policies: [
        { PolicyName: "AuthLogWrites", PolicyDocument: oauthLogWrites() },
        ...(provisioning ? [{ PolicyName: AUTH_PROVISIONING_POLICY_NAME, PolicyDocument: oauthAccountProvisioningPolicy() }] : []),
        ...(sessions ? [{ PolicyName: AUTH_SESSION_POLICY_NAME, PolicyDocument: oauthSessionPolicy() }] : []),
      ] },
    AuthFunction: { FunctionName: AUTH_NAME, Handler: "backend/auth/handler.handler", Runtime: "nodejs24.x",
      Architectures: ["arm64"], MemorySize: 256, Timeout: AUTH_TIMEOUT, ReservedConcurrentExecutions: 2,
      Role: arn("AuthRole"), Tags: tags, Code: code, Environment: { Variables: provisioning ? AUTH_PROVISIONING_ENV : AUTH_ENV },
      LoggingConfig: { LogGroup: ref("AuthLogGroup"), LogFormat: "JSON", ApplicationLogLevel: "FATAL", SystemLogLevel: "WARN" } },
    AuthIntegration: { ApiId: ref("Api"), IntegrationType: "AWS_PROXY", IntegrationMethod: "POST",
      IntegrationUri: arn("AuthFunction"), PayloadFormatVersion: "2.0", TimeoutInMillis: AUTH_TIMEOUT * 1000 },
  };
  const dependencies = { AuthFunction: ["AuthLogGroup"] };
  const routes = Object.entries(AUTH_PATHS).map(([kind, path]) => [kind, `GET ${path}`]);
  if (sessions) routes.push(...Object.entries(AUTH_SESSION_ROUTES));
  for (const [kind, routeKey] of routes) {
    const permission = `Auth${kind}InvokePermission`, route = `Auth${kind}Route`;
    dependencies[route] = [permission];
    properties[permission] = { Action: "lambda:InvokeFunction", FunctionName: arn("AuthFunction"),
      Principal: "apigateway.amazonaws.com", SourceAccount: AUTH_ACCOUNT,
      SourceArn: { "Fn::Join": ["", [`arn:aws:execute-api:${AUTH_REGION}:${AUTH_ACCOUNT}:`, ref("Api"), `/$default/${routeKey.replace(" ", "")}`]] } };
    properties[route] = { ApiId: ref("Api"), RouteKey: routeKey, AuthorizationType: "NONE",
      Target: { "Fn::Join": ["/", ["integrations", ref("AuthIntegration")]] } };
  }
  for (const [id, Type] of Object.entries(sessions ? { ...AUTH_TYPES, ...AUTH_SESSION_TYPES } : AUTH_TYPES)) {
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

function assertBootstrapParameter(parameter, template) {
  object(parameter, ["ParameterKey", "ParameterValue", "ResolvedValue"], "Stack bootstrap SSM binding");
  assert.equal(parameter.ParameterKey, "BootstrapVersion");
  assert.equal(parameter.ParameterValue, template.Parameters.BootstrapVersion.Default);
  assert.match(parameter.ResolvedValue, /^[1-9]\d*$/);
  assert.ok(Number.isSafeInteger(Number(parameter.ResolvedValue)) && Number(parameter.ResolvedValue) >= 6);
}

function authUpdateRequest(templateBytes, prefix) {
  return {
    StackName: AUTH_STACK_ARN, ChangeSetName: `${prefix}-${hash(templateBytes)}`, ChangeSetType: "UPDATE",
    RoleARN: stackTarget.executionRole, TemplateBody: Buffer.from(templateBytes).toString("utf8"),
    Parameters: [{ ParameterKey: "BootstrapVersion", UsePreviousValue: true }],
    Capabilities: ["CAPABILITY_NAMED_IAM"], IncludeNestedStacks: false, ImportExistingResources: false,
    RollbackConfiguration: structuredClone(rollback),
  };
}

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
      transactionPolicy: oauthTransactionPolicy(), boundaryArn: AUTH_BOUNDARY_ARN, boundary: oauthRuntimeBoundary({ identityAccount: false }) },
    asset: { ...code, sha256: approval.asset.sha256 }, rollbackConfiguration: rollback,
    noCompetingStackChanges: true,
  }, "Unexpected authenticated WP-010 preflight");
  equal(liveTemplate, baseline, "Native update would change the accepted API template");
  assertBootstrapParameter(bootstrapParameter, baseline);
  return authUpdateRequest(bundle.templateBytes, "wp010");
}

function reviewedAuthUpdate(approval, trustedApprovalDigest, preparation, bundle, changeSet, schema, prepare, requiredReadback = []) {
  digest(trustedApprovalDigest);
  assert.equal(hashObject(approval), trustedApprovalDigest, "Auth update review pin mismatch");
  object(approval, ["schema", "preparationSha256", "changeSetSha256"]);
  assert.equal(approval.schema, schema);
  const request = prepare(preparation, approval.preparationSha256, bundle);
  assert.equal(hashObject(changeSet), approval.changeSetSha256, "Change-set review substitution");
  object(changeSet, ["id", "recordedRequest", "stackArn", "name", "status", "executionStatus", "stackStatus",
    "allPagesRead", "storedTemplate", "bootstrapParameter", "capabilities", "rollbackConfiguration",
    "changes", "prepareAuthorityClosed", ...requiredReadback]);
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
  return { status: "LOCAL_REVIEW_VALIDATED_NOT_DEPLOYMENT_AUTHORIZATION",
    executionRequest: { StackName: AUTH_STACK_ARN, ChangeSetName: changeSet.id, DisableRollback: false } };
}

export function validateOAuthApiReview(approval, trustedApprovalDigest, preparation, bundle, changeSet) {
  const reviewed = reviewedAuthUpdate(approval, trustedApprovalDigest, preparation, bundle, changeSet, reviewSchema, validateOAuthApiPreparation);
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
  return reviewed;
}

export const ACCOUNT_PROVISIONING_PREPARE_SCHEMA = "shelfstate.wp011-account-provisioning-prepare/v1";
export const ACCOUNT_PROVISIONING_REVIEW_SCHEMA = "shelfstate.wp011-account-provisioning-review/v1";
export const ACCOUNT_PROVISIONING_DEPENDENCY_REVIEW_SCHEMA = "shelfstate.wp011-account-provisioning-review/v2";
export const DEPLOYED_OAUTH_ASSET = Object.freeze({
  sha256: "64d8e28735de22ad41a8e2f7572e64c69b055429049441a93bfb0dc3a39353ed",
  versionId: "6IUiF_bXiHyICietTu0boxDQJGzJQ8hn",
});
const deployedTemplateSha256 = "6d5eeb91a8c7e91138c76a8ddd3b5ae9d792439464cf2a262623ddfd51f20a1c";
const deployedResourcesSha256 = "1d6dc944802ac50bb4fc834577629d73e956e9f4787cd04c3e100f50566d199c";
const deployedRuntimeBoundarySha256 = "1d10d47637a99057bbc99d6e68af335278a4bf8eb4eb0a09cc66558700375f5a";
const changesForProvisioning = () => ["AuthFunction", "AuthRole"].map(logicalId => ({
  logicalId, physicalId: AUTH_NAME, type: AUTH_TYPES[logicalId], action: "Modify", replacement: "False", scope: ["Properties"],
}));

export function assertAccountProvisioningUpdate(liveTemplate, candidate, asset) {
  assert.equal(hashObject(liveTemplate), deployedTemplateSha256, "WP-010 template must match the accepted deployed template");
  assertOAuthApiTemplate(liveTemplate, DEPLOYED_OAUTH_ASSET);
  assertOAuthApiTemplate(candidate, asset, ACCOUNT_PROVISIONING_PHASE);
  const compared = structuredClone(candidate);
  for (const property of ["Code", "Environment"]) {
    compared.Resources.AuthFunction.Properties[property] = liveTemplate.Resources.AuthFunction.Properties[property];
  }
  compared.Resources.AuthRole.Properties.Policies = liveTemplate.Resources.AuthRole.Properties.Policies;
  equal(compared, liveTemplate, "WP-011 may update only AuthFunction Code/Environment and AuthRole Policies");
}

export function assertAccountProvisioningResourceIdentities(resources) {
  assert.equal(hashObject(resources), deployedResourcesSha256, "Complete WP-010 physical resource map must be preserved");
}

// Only a local projection of independently authenticated readback. Staging
// requires the accepted v3 default. Boundary activation is separately reviewed.
export function validateAccountProvisioningPreparation(approval, trustedApprovalDigest, bundle) {
  digest(trustedApprovalDigest);
  assert.equal(hashObject(approval), trustedApprovalDigest, "WP-011 preparation pin mismatch");
  object(approval, ["schema", "templateSha256", "asset", "preflightSha256"]);
  assert.equal(approval.schema, ACCOUNT_PROVISIONING_PREPARE_SCHEMA);
  object(bundle, ["templateBytes", "assetBytes", "preflight"]);
  assert.equal(hash(bundle.templateBytes), approval.templateSha256, "Template byte substitution");
  assert.ok(bundle.templateBytes.byteLength <= 51200, "Use the reviewed inline TemplateBody");
  assert.equal(hash(bundle.assetBytes), approval.asset.sha256, "Versioned ZIP byte substitution");
  const code = oauthCode(approval.asset, ACCOUNT_PROVISIONING_PHASE);
  const template = parseEvidenceJson(bundle.templateBytes);
  const preflight = bundle.preflight;
  assert.equal(hashObject(preflight), approval.preflightSha256, "Preflight substitution");
  object(preflight, ["account", "region", "stackArn", "executionRole", "status", "liveTemplate",
    "physicalResources", "bootstrapParameter", "callerWindowsClosed", "executionPolicyDigests", "runtimeBoundary",
    "runtimeDependenciesVerified", "asset", "rollbackConfiguration", "noCompetingStackChanges"]);
  const { status, liveTemplate, physicalResources, bootstrapParameter, ...bindings } = preflight;
  assert.ok(["UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"].includes(status), "Expected an idle existing auth stack");
  equal(bindings, {
    account: AUTH_ACCOUNT, region: AUTH_REGION, stackArn: AUTH_STACK_ARN, executionRole: stackTarget.executionRole,
    callerWindowsClosed: true, executionPolicyDigests: AUTH_WEST_STEADY,
    runtimeBoundary: { arn: AUTH_BOUNDARY_ARN, version: "v3", sha256: deployedRuntimeBoundarySha256 },
    runtimeDependenciesVerified: true, asset: { ...code, sha256: approval.asset.sha256 },
    rollbackConfiguration: rollback, noCompetingStackChanges: true,
  }, "Unexpected authenticated WP-011 preflight");
  assertAccountProvisioningResourceIdentities(physicalResources);
  assertAccountProvisioningUpdate(liveTemplate, template, approval.asset);
  assertBootstrapParameter(bootstrapParameter, liveTemplate);
  return authUpdateRequest(bundle.templateBytes, "wp011");
}

export function validateAccountProvisioningReview(approval, trustedApprovalDigest, preparation, bundle, changeSet) {
  const reviewed = reviewedAuthUpdate(approval, trustedApprovalDigest, preparation, bundle, changeSet,
    ACCOUNT_PROVISIONING_REVIEW_SCHEMA, validateAccountProvisioningPreparation);
  assert.ok(Array.isArray(changeSet.changes), "Expected two in-place property modifications");
  equal(changeSet.changes.slice().sort((a, b) => a.logicalId.localeCompare(b.logicalId)), changesForProvisioning(),
    "Expected AuthFunction and AuthRole in-place property modifications");
  return reviewed;
}

const directProperty = Name => ({
  Target: { Attribute: "Properties", Name, RequiresRecreation: "Never" },
  Evaluation: "Static", ChangeSource: "DirectModification",
});
const dependentProperty = (Name, CausingEntity, RequiresRecreation = "Never") => ({
  Target: { Attribute: "Properties", Name, RequiresRecreation },
  Evaluation: "Dynamic", ChangeSource: "ResourceAttribute", CausingEntity,
});
const permissionIds = ["AuthCallbackInvokePermission", "AuthLoginInvokePermission"];

function expectedDependencyChanges(resources) {
  const change = (logicalId, details, replacement = "False") => ({
    logicalId, physicalId: resources[logicalId].id, type: AUTH_TYPES[logicalId],
    action: "Modify", replacement, scope: ["Properties"], details,
  });
  return [
    change("AuthFunction", [directProperty("Code"), directProperty("Environment"), dependentProperty("Role", "AuthRole.Arn")]),
    change("AuthIntegration", [dependentProperty("IntegrationUri", "AuthFunction.Arn")]),
    change("AuthRole", [directProperty("Policies")]),
    ...permissionIds.map(id => change(id, [dependentProperty("FunctionName", "AuthFunction.Arn", "Always")], "Conditional")),
  ].sort((a, b) => a.logicalId.localeCompare(b.logicalId));
}

// Keep AWS Details complete in this projection. Preparation already proves
// exact equality of all other template properties and pins the account,
// region and physical map that resolve these unchanged ARN references.
export function validateAccountProvisioningDependencyReview(approval, trustedApprovalDigest, preparation, bundle, changeSet,
  replacementAuthorization) {
  const reviewed = reviewedAuthUpdate(approval, trustedApprovalDigest, preparation, bundle, changeSet,
    ACCOUNT_PROVISIONING_DEPENDENCY_REVIEW_SCHEMA, validateAccountProvisioningPreparation, ["physicalResources"]);
  assertAccountProvisioningResourceIdentities(changeSet.physicalResources);
  equal(changeSet.physicalResources, bundle.preflight.physicalResources, "Physical-resource inventory changed after preparation");
  assert.ok(Array.isArray(changeSet.changes));
  const actual = changeSet.changes.map(change => {
    assert.ok(Array.isArray(change.details), "Complete AWS property details required");
    return { ...change, details: change.details.slice().sort((a, b) => a.Target.Name.localeCompare(b.Target.Name)) };
  }).sort((a, b) => a.logicalId.localeCompare(b.logicalId));
  equal(actual, expectedDependencyChanges(changeSet.physicalResources), "Unexpected WP-011 direct or dependent change");

  const requiredAuthorization = {
    changeSetId: changeSet.id,
    changeSetSha256: approval.changeSetSha256,
    conditionalPermissionReplacements: permissionIds.map(logicalId => ({
      logicalId, physicalId: changeSet.physicalResources[logicalId].id,
    })),
  };
  if (replacementAuthorization === undefined) {
    return { status: "CONDITIONAL_PERMISSION_REPLACEMENT_AUTHORIZATION_REQUIRED", requiredAuthorization };
  }
  // The trusted digest must come from the separately authorized execution
  // operation. The inspected CloudFormation evidence supplies no approval.
  object(replacementAuthorization, ["approval", "trustedApprovalSha256"]);
  digest(replacementAuthorization.trustedApprovalSha256);
  assert.equal(hashObject(replacementAuthorization.approval), replacementAuthorization.trustedApprovalSha256,
    "Conditional replacement authorization pin mismatch");
  equal(replacementAuthorization.approval, requiredAuthorization, "Conditional replacement authorization scope differs");
  return { ...reviewed, conditionalPermissionReplacements: requiredAuthorization.conditionalPermissionReplacements };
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
