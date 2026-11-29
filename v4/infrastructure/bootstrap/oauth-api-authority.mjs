import assert from "node:assert/strict";
import {
  AUTH_ACCOUNT, AUTH_API_ID, AUTH_BOUNDARY_ARN, AUTH_DATA_POLICY_ARN, AUTH_FUNCTION_ARN,
  AUTH_LOG_ARN, AUTH_REGION, AUTH_ROLE_ARN,
} from "./oauth-api-model.mjs";

const api = `arn:aws:apigateway:${AUTH_REGION}::/apis/${AUTH_API_ID}`;
const allow = (Action, Resource, StringEquals) => ({
  Effect: "Allow", Action, Resource, ...(StringEquals ? { Condition: { StringEquals } } : {}),
});
const actions = (service, names) => names.map(name => `${service}:${name}`);
const requestTags = {
  "aws:RequestTag/Environment": "dev",
  "aws:RequestTag/ManagedBy": "AWS-CDK",
  "aws:RequestTag/Project": "ShelfState",
};

export function oauthApiExecutionStatements(account, mode, bindings) {
  assert.equal(account, AUTH_ACCOUNT);
  assert.equal(bindings.apiId, AUTH_API_ID);
  assert.ok(["initialization", "steady"].includes(mode));
  const initial = mode === "initialization";
  const childIds = [bindings.authIntegrationId, bindings.authLoginRouteId, bindings.authCallbackRouteId];
  if (initial) {
    assert.ok(childIds.every(id => id === undefined), "Auth children do not yet exist");
  } else {
    for (const id of childIds) assert.match(id, /^[a-z0-9]{1,32}$/, "Exact auth child ID required");
    assert.notEqual(childIds[0], "ilww7o2", "Health integration cannot bind as auth");
    assert.equal(new Set(["9cegm9d", ...childIds.slice(1)]).size, 3, "Route IDs must be distinct from health and each other");
  }
  const children = initial ? [`${api}/integrations/*`, `${api}/routes/*`]
    : childIds.map((id, index) => `${api}/${index === 0 ? "integrations" : "routes"}/${id}`);

  return [[
    ...(initial ? [allow("lambda:CreateFunction", AUTH_FUNCTION_ARN, requestTags)] : []),
    allow(actions("lambda", [
      "GetFunction", "GetFunctionConfiguration", "GetFunctionCodeSigningConfig", "GetFunctionRecursionConfig",
      "GetRuntimeManagementConfig", "GetFunctionScalingConfig", "PutFunctionConcurrency", "DeleteFunctionConcurrency",
      "DeleteFunction", "GetPolicy", "RemovePermission", "ListTags", "TagResource",
      ...(!initial ? ["UntagResource", "UpdateFunctionCode", "UpdateFunctionConfiguration"] : []),
    ]), AUTH_FUNCTION_ARN),
    allow("lambda:AddPermission", AUTH_FUNCTION_ARN, { "lambda:Principal": "apigateway.amazonaws.com" }),
    allow(["apigateway:GET", "apigateway:DELETE", ...(!initial ? ["apigateway:PATCH"] : [])], children),
  ], [
    ...(initial ? [allow("apigateway:POST", [`${api}/integrations`, `${api}/routes`])] : []),
    ...(initial ? [allow("iam:CreateRole", AUTH_ROLE_ARN, { ...requestTags, "iam:PermissionsBoundary": AUTH_BOUNDARY_ARN })] : []),
    allow(actions("iam", [
      "GetRole", "DeleteRole", "GetRolePolicy", "ListRolePolicies", "ListAttachedRolePolicies", "PutRolePolicy",
      "DeleteRolePolicy", "TagRole", ...(!initial ? ["UntagRole"] : []),
    ]), AUTH_ROLE_ARN),
    allow(["iam:AttachRolePolicy", "iam:DetachRolePolicy"], AUTH_ROLE_ARN, { "iam:PolicyARN": AUTH_DATA_POLICY_ARN }),
    allow("iam:PassRole", AUTH_ROLE_ARN, { "iam:PassedToService": "lambda.amazonaws.com" }),
    { Effect: "Deny", Action: ["iam:PutRolePermissionsBoundary", "iam:DeleteRolePermissionsBoundary"], Resource: AUTH_ROLE_ARN },
    allow(actions("logs", [
      ...(initial ? ["CreateLogGroup"] : ["UntagResource", "DeleteRetentionPolicy"]),
      "DeleteLogGroup", "PutRetentionPolicy", "ListTagsForResource", "TagResource", "GetDataProtectionPolicy",
    ]), [AUTH_LOG_ARN, `${AUTH_LOG_ARN}:*`]),
  ]];
}
