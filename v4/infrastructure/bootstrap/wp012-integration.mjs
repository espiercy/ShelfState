import assert from "node:assert/strict";
import { digest, equal, hash, hashObject, object, parseEvidenceJson } from "../../scripts/release/schema.mjs";
import { assertDevCognitoLoginTemplate } from "./cognito-login-contract.mjs";
import { assertEdgeRoutingTemplate, CLOUDFRONT_POST_METHODS } from "./edge-routing-contract.mjs";
import { AUTH_SESSION_TYPES, assertOAuthApiTemplate } from "./oauth-api-contract.mjs";
import {
  ACCOUNT_PROVISIONING_PHASE, AUTH_ACCOUNT, AUTH_API_ID, AUTH_REGION, AUTH_SESSION_ROUTES, AUTH_STACK_ARN,
  oauthCode, SESSION_INTEGRATION_PHASE,
} from "./oauth-api-model.mjs";
import { callerWindowCapForUpdate, executionPolicies, target } from "./initialization.mjs";

export const WP012_PREVIEW_VERSION = "OfflinePreview";
const stackArn = (name, id) => `arn:aws:cloudformation:${AUTH_REGION}:${AUTH_ACCOUNT}:stack/shelfstate-v4-dev-${name}/${id}`;
export const WP012_COMPONENTS = Object.freeze({
  api: Object.freeze({ capability: "library-api", stackArn: AUTH_STACK_ARN,
    priorTemplate: "60ab82ff887cba145d2c1754b6a96e4ee9a2b8138bfb298fc5216b683b8a3ff6" }),
  cognito: Object.freeze({ capability: "cognito-login", stackArn: stackArn("cognito-login", "a6044dd0-eb35-11f1-990e-0affde1e3045"),
    priorTemplate: "1ee3dc24c019986263b2a6e9f528108e51bb1ec4210febabd201b2beb0734e1e" }),
  edge: Object.freeze({ capability: "edge-delivery", stackArn: stackArn("edge-delivery", "0bd52970-e403-11f1-b6a8-0679320b6301"),
    priorTemplate: "d1a2a6dedcf42c03ee22e7e143b04f5a5811bd7bd760200496ee29def4c1f387" }),
});

export const WP012_EDGE_BINDINGS = Object.freeze({
  apiId: AUTH_API_ID,
  certificateArn: `arn:aws:acm:us-east-1:${AUTH_ACCOUNT}:certificate/df89808f-4454-467b-928b-b237f47f758c`,
  webAclArn: `arn:aws:wafv2:us-east-1:${AUTH_ACCOUNT}:global/webacl/shelfstate-v4-dev-edge/459bf955-cb3a-491f-97e8-9584c6d1a9ac`,
});
export const WP012_POST_PATHS = Object.freeze(Object.values(AUTH_SESSION_ROUTES).filter(key => key.startsWith("POST ")).map(key => key.slice(5)));
const wp011Asset = { sha256: "9f23a20e5f8d0df374be200c5d8dbbe468bdf360af618a7d8c0f094ea8eaa2ae", versionId: "BT8yVtbpXYF5vHOvsLuAaNUEn.hfBrnX" };
const executionBindings = Object.freeze({
  apiId: AUTH_API_ID, integrationId: "ilww7o2", routeId: "9cegm9d",
  distributionId: "E12TCUGJF32BOD", oacId: "EN5JXKYHO4DZP", responseHeadersPolicyId: "0137bf2a-82ae-4d9e-9ff3-a1715aebd4c8",
  webAclArn: WP012_EDGE_BINDINGS.webAclArn, userPoolArn: `arn:aws:cognito-idp:${AUTH_REGION}:${AUTH_ACCOUNT}:userpool/us-west-2_CE9uHxYds`,
  authIntegrationId: "1v366jh", authLoginRouteId: "roczgge", authCallbackRouteId: "rvhl2xm",
});

function component(name) {
  assert.ok(Object.hasOwn(WP012_COMPONENTS, name), "Unknown WP-012 update component");
  return WP012_COMPONENTS[name];
}

export function assertWp012Development(config) {
  assert.equal(config.environmentName, "dev", "WP-012 integration is development-only");
  assert.equal(config.accountId, AUTH_ACCOUNT, "WP-012 must target the accepted development account");
  assert.equal(config.primaryRegion, AUTH_REGION);
}

// Each projection restores only the requested changes. Every other template
// property must match the previously accepted stack template.
export function assertWp012Template(name, candidate, config, asset) {
  assertWp012Development(config);
  const { priorTemplate } = component(name);
  const baseline = structuredClone(candidate);
  if (name === "api") {
    assertOAuthApiTemplate(candidate, asset, SESSION_INTEGRATION_PHASE);
    for (const id of Object.keys(AUTH_SESSION_TYPES)) delete baseline.Resources[id];
    baseline.Resources.AuthRole.Properties.Policies.pop();
    baseline.Resources.AuthFunction.Properties.Code = oauthCode(wp011Asset, ACCOUNT_PROVISIONING_PHASE);
    assertOAuthApiTemplate(baseline, wp011Asset, ACCOUNT_PROVISIONING_PHASE);
  } else if (name === "edge") {
    const behaviors = baseline.Resources.Distribution.Properties.DistributionConfig.CacheBehaviors;
    assert.equal(behaviors.length, WP012_POST_PATHS.length + 1, "Expected only the four POST path behaviors and the existing API fallback");
    const fallback = behaviors.at(-1);
    equal(behaviors.splice(0, WP012_POST_PATHS.length), WP012_POST_PATHS.map(PathPattern => ({
      ...fallback, PathPattern, AllowedMethods: [...CLOUDFRONT_POST_METHODS],
    })), "Only exact WP-012 mutation paths may forward POST");
    assertEdgeRoutingTemplate(baseline, AUTH_ACCOUNT, "edge-routing", WP012_EDGE_BINDINGS);
  } else {
    const props = baseline.Resources.AppClient.Properties;
    equal(props.ExplicitAuthFlows, [], "Direct Cognito auth flows must stay disabled");
    equal(props.RefreshTokenRotation, { Feature: "ENABLED", RetryGracePeriodSeconds: 0 }, "Expected OAuth refresh rotation without a reuse interval");
    props.ExplicitAuthFlows = ["ALLOW_REFRESH_TOKEN_AUTH"];
    delete props.RefreshTokenRotation;
    assertDevCognitoLoginTemplate(baseline, config);
  }
  assert.equal(hashObject(baseline), priorTemplate, `WP-012 ${name} candidate differs from the accepted stack outside its update`);
  return baseline;
}

export function wp012UpdateRequest(name, templateBytes, config, { liveTemplate, asset, assetBytes } = {}) {
  const { stackArn: arn } = component(name);
  assert.ok(templateBytes.byteLength <= 51200, "Use an inline CloudFormation template");
  const projected = assertWp012Template(name, parseEvidenceJson(templateBytes), config, asset);
  equal(liveTemplate, projected, "Fresh authenticated stack template differs from the accepted baseline");
  if (name === "api") {
    assert.notEqual(asset.versionId, WP012_PREVIEW_VERSION, "Prepare only after the asset version has been published and verified");
    assert.equal(hash(assetBytes), asset.sha256, "Auth ZIP bytes differ from the version-pinned asset");
  }
  return {
    StackName: arn, ChangeSetName: `wp012-${name}-${hash(templateBytes)}`, ChangeSetType: "UPDATE",
    RoleARN: target(AUTH_ACCOUNT, ACCOUNT_PROVISIONING_PHASE).executionRole,
    TemplateBody: Buffer.from(templateBytes).toString("utf8"),
    Parameters: [{ ParameterKey: "BootstrapVersion", UsePreviousValue: true }],
    ...(name === "api" && { Capabilities: ["CAPABILITY_NAMED_IAM"] }),
    IncludeNestedStacks: false, ImportExistingResources: false,
    RollbackConfiguration: { MonitoringTimeInMinutes: 0, RollbackTriggers: [] },
  };
}

export function wp012CallerWindow(name, templateSha256, regionalRole, state, changeSetId) {
  digest(templateSha256);
  return callerWindowCapForUpdate(AUTH_ACCOUNT, component(name).stackArn, regionalRole, `wp012-${name}-${templateSha256}`, state, changeSetId);
}

export function wp012ExecutionPolicies(newRoutes) {
  const [west, westEdge] = executionPolicies(AUTH_ACCOUNT, ACCOUNT_PROVISIONING_PHASE, "steady", executionBindings);
  const api = `arn:aws:apigateway:${AUTH_REGION}::/apis/${AUTH_API_ID}`;
  const precedingRoutes = [executionBindings.routeId, executionBindings.authLoginRouteId, executionBindings.authCallbackRouteId];
  const routeArns = ids => ids.map(id => `${api}/routes/${id}`);
  const readAndRollback = Resource => ({ Effect: "Allow", Action: ["apigateway:GET", "apigateway:DELETE"], Resource });
  let additions;
  let regional = west;
  if (newRoutes === undefined) {
    additions = [
      { Effect: "Allow", Action: "apigateway:POST", Resource: `${api}/routes` },
      readAndRollback(`${api}/routes/*`),
      { Effect: "Deny", Action: "apigateway:DELETE", Resource: routeArns(precedingRoutes) },
    ];
  } else {
    object(newRoutes, Object.keys(AUTH_SESSION_ROUTES), "Exact WP-012 route IDs required");
    const ids = Object.keys(AUTH_SESSION_ROUTES).map(kind => newRoutes[kind]);
    assert.ok(ids.every(id => typeof id === "string" && /^[a-z0-9]{1,32}$/.test(id)));
    assert.equal(new Set([...ids, ...precedingRoutes]).size, ids.length + precedingRoutes.length);
    additions = [readAndRollback(routeArns(ids))];
    // Both existing attachments are available. Long generated IDs may need one
    // exact grant in West to stay within the managed-policy size limit.
    if (JSON.stringify({ ...westEdge, Statement: [...westEdge.Statement, ...additions] }).length > 6144) {
      regional = { ...west, Statement: [...west.Statement, readAndRollback(routeArns(ids.slice(0, 1)))] };
      additions = [readAndRollback(routeArns(ids.slice(1)))];
    }
  }
  const candidate = { Version: westEdge.Version, Statement: [...westEdge.Statement, ...additions] };
  assert.ok([regional, candidate].every(policy => JSON.stringify(policy).length <= 6144), "WP-012 execution policy exceeds the IAM managed-policy limit");
  return [regional, candidate];
}
