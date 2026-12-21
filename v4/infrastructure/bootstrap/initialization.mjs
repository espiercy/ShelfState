// Local proposal only: no SDK, credential discovery, network, or deployment path.
import assert from "node:assert/strict";
import { deploymentPolicy, REGIONS, QUALIFIER, westExecutionPolicy, eastExecutionPolicy, identitySessionExecutionStatements } from "./model.mjs";
import { equal, hashObject, object } from "../../scripts/release/schema.mjs";
import { COGNITO_LOGIN_ACTION_INVENTORY, cognitoLoginExecutionStatements } from "./cognito-login-authority.mjs";
import { oauthApiExecutionStatements } from "./oauth-api-authority.mjs";
import { ACCOUNT_PROVISIONING_PHASE, AUTH_ACCOUNT, AUTH_STACK_ARN, AUTH_WEST_BASELINE, AUTH_WEST_STEADY } from "./oauth-api-model.mjs";
import {
  COGNITO_LOGIN_TYPES, assertCognitoLoginPhysicalArn, assertCognitoLoginPoolArn, cognitoLoginDomainPrefix,
} from "./cognito-login-contract.mjs";

export const PHASES = Object.freeze({
  edge: { region: "us-west-2", capability: "edge-delivery" },
  "edge-static": { region: "us-west-2", capability: "edge-delivery" },
  "edge-routing": { region: "us-west-2", capability: "edge-delivery" },
  "edge-waf": { region: "us-east-1", capability: "edge-waf" },
  "api-parent": { region: "us-west-2", capability: "library-api" },
  "api-children": { region: "us-west-2", capability: "library-api" },
  "oauth-api": { region: "us-west-2", capability: "library-api" },
  [ACCOUNT_PROVISIONING_PHASE]: { region: "us-west-2", capability: "library-api" },
  certificate: { region: "us-east-1", capability: "edge-certificate" },
  "identity-session": { region: "us-west-2", capability: "identity-session" },
  "cognito-login": { region: "us-west-2", capability: "cognito-login" },
});
const doc = Statement => ({ Version: "2012-10-17", Statement });
const allow = (Sid, Action, Resource, Condition) => ({ Sid, Effect: "Allow", Action, Resource, ...(Condition ? { Condition } : {}) });
const ownership = { "aws:RequestTag/Project": "ShelfState", "aws:RequestTag/Environment": "dev", "aws:RequestTag/ManagedBy": "AWS-CDK" };
const owned = { StringEquals: Object.fromEntries(Object.entries(ownership).map(([k, v]) => [k.replace("RequestTag", "ResourceTag"), v])) };
const cloudFormationTagKeys = ["Project", "Environment", "ManagedBy", "aws:cloudformation:logical-id", "aws:cloudformation:stack-id", "aws:cloudformation:stack-name"];
const apiParentTagResource = "arn:aws:apigateway:us-west-2::/tags/arn%3Aaws%3Aapigateway%3Aus-west-2%3A%3A%2Fv2%2Fapis%2F*";

// Required service-level classes, NOT a claim of a fully observed handler trace.
// Unknown handler requirements are proof obligations, never speculative grants.
export const ACTION_INVENTORY = Object.freeze([
  { kind: "distribution", phase: "edge", type: "distribution", id: "distributionId",
    create: ["cloudfront:CreateDistribution", "cloudfront:TagResource"],
    read: ["cloudfront:GetDistribution", "cloudfront:GetDistributionConfig", "cloudfront:ListTagsForResource"],
    rollback: ["cloudfront:UpdateDistribution", "cloudfront:DeleteDistribution"],
    update: ["cloudfront:UpdateDistribution", "cloudfront:TagResource", "cloudfront:UntagResource"],
    proof: "Creation tagging authorization and stabilization calls; disable/wait/delete rollback. Initial tagging may reach unrelated distributions: tags are not ownership isolation." },
  ...[["OriginAccessControl", "origin-access-control", "oacId"], ["CachePolicy", "cache-policy", "cachePolicyId"],
    ["OriginRequestPolicy", "origin-request-policy", "originRequestPolicyId"], ["ResponseHeadersPolicy", "response-headers-policy", "responseHeadersPolicyId"]]
    .map(([name, type, id]) => ({ kind: type, phase: "edge", type, id,
      create: [`cloudfront:Create${name}`], read: [`cloudfront:Get${name}`, `cloudfront:Get${name}Config`],
      rollback: [`cloudfront:Delete${name}`], update: [`cloudfront:Update${name}`],
      proof: "Provider Get versus GetConfig sequence; ETag and dependency teardown. No speculative List, Update, or tag grant during initialization." })),
  { kind: "http-api", phase: "api-parent", id: "apiId", create: ["apigateway:POST"], read: ["apigateway:GET"],
    rollback: ["apigateway:DELETE"], update: ["apigateway:PATCH"],
    proof: "The observed CloudFormation handler performs a separate TagResource POST on the encoded west API tag endpoint. Any create-time PATCH still requires separate evidence. No REST tag inheritance premise." },
  { kind: "http-children", phase: "api-children", create: ["apigateway:POST"], read: ["apigateway:GET"],
    rollback: ["apigateway:DELETE"], update: ["apigateway:PATCH"],
    stageTagCreate: ["apigateway:TagResource"], stageTagUpdate: ["apigateway:TagResource", "apigateway:UntagResource"],
    proof: "Fixed stage name, integration/route IDs and provider-declared stage tagging. Any create-time PATCH remains ungranted pending handler evidence." },
  { kind: "certificate", phase: "certificate", id: "certificateId", create: ["acm:RequestCertificate", "acm:AddTagsToCertificate"],
    read: ["acm:DescribeCertificate", "acm:ListTagsForCertificate"], rollback: ["acm:DeleteCertificate"],
    update: ["acm:UpdateCertificateOptions", "acm:AddTagsToCertificate", "acm:RemoveTagsFromCertificate"],
    proof: "Pending physical ARN availability, CNAME readback, tag authorization, handler timeout and rollback. No Route53 publication by certificate stack." },
  { kind: "web-acl", phase: "edge-waf", id: "webAclId", create: ["wafv2:CreateWebACL", "wafv2:TagResource"],
    read: ["wafv2:GetWebACL", "wafv2:ListTagsForResource"], rollback: ["wafv2:DeleteWebACL"],
    update: ["wafv2:UpdateWebACL", "wafv2:TagResource", "wafv2:UntagResource"],
    proof: "CloudFront-scope WAF calls use the us-east-1 endpoint. Tagged creation requires the provider-declared TagResource dependency and CloudFormation system tag keys; stabilization and rollback remain live proof obligations." },
  { kind: "identity-tables", phase: "identity-session", create: ["dynamodb:CreateTable"],
    read: ["dynamodb:DescribeTable", "dynamodb:DescribeContinuousBackups", "dynamodb:DescribeTimeToLive", "dynamodb:ListTagsOfResource"],
    rollback: [], update: ["dynamodb:UpdateTable", "dynamodb:UpdateContinuousBackups", "dynamodb:UpdateTimeToLive", "dynamodb:TagResource", "dynamodb:UntagResource"],
    proof: "Both exact named tables are retained and deletion-protected. Create uses request-tag conditions; existing-resource calls use exact ARNs. DeleteTable is intentionally absent from rollback and recovery authority." },
  { kind: "identity-managed-policies", phase: "identity-session", create: ["iam:CreatePolicy"],
    read: ["iam:GetPolicy", "iam:GetPolicyVersion", "iam:ListPolicyVersions", "iam:ListEntitiesForPolicy"],
    rollback: ["iam:DeletePolicy"], update: ["iam:CreatePolicyVersion", "iam:SetDefaultPolicyVersion", "iam:DeletePolicyVersion"],
    proof: "Four exact unattached policy ARNs only. No role, user or group attachment action is authorized; rollback may remove only these unattached policy definitions." },
].map(row => Object.freeze({ ...row, replacement: "Separately authorized initialization; keep old exact IDs until terminal cleanup." })).concat(COGNITO_LOGIN_ACTION_INVENTORY));

export function target(account, phase) {
  assert.match(account, /^\d{12}$/); assert.ok(Object.hasOwn(PHASES, phase), "Unknown initialization phase");
  if (phase === "oauth-api" || phase === ACCOUNT_PROVISIONING_PHASE) {
    assert.equal(account, AUTH_ACCOUNT, "Authentication deployment is bound to the accepted development account");
  }
  const { region, capability } = PHASES[phase];
  const name = `shelfstate-v4-dev-${capability}`;
  return { account, phase, region, name, stackArn: phase === ACCOUNT_PROVISIONING_PHASE
    ? AUTH_STACK_ARN : `arn:aws:cloudformation:${region}:${account}:stack/${name}/*`,
    executionRole: `arn:aws:iam::${account}:role/cdk-${QUALIFIER}-cfn-exec-role-${account}-${region}` };
}
function id(value) { assert.equal(typeof value, "string"); assert.match(value, /^[A-Za-z0-9-]{1,64}$/, "Exact physical ID required"); return value; }
function edgeRoutingWebAclArn(account, bindings) {
  assert.equal(typeof bindings?.webAclArn, "string", "Exact CloudFront-scope Web ACL ARN binding required");
  assert.match(bindings.webAclArn,
    new RegExp(`^arn:aws:wafv2:us-east-1:${account}:global/webacl/shelfstate-v4-dev-edge/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`),
    "Exact same-account CloudFront-scope Web ACL ARN required");
  return bindings.webAclArn;
}

// Generated-resource fragment only; never union with the legacy generated-ID
// statements. Named S3/Lambda/IAM/log and support permissions remain separately
// reviewed. No artifact here is an installable complete-role authorization.
export function generatedAuthority(account, phase, mode, bindings = {}) {
  const t = target(account, phase); assert.ok(["initialization", "steady"].includes(mode));
  if (phase === "cognito-login") return doc(cognitoLoginExecutionStatements(account, mode, bindings).flat());
  if (phase === "oauth-api") return doc(oauthApiExecutionStatements(account, mode, bindings).flat());
  assert.notEqual(phase, ACCOUNT_PROVISIONING_PHASE, "WP-011 has no new execution-role statements");
  const initial = mode === "initialization", statements = [];
  if (phase === "identity-session") {
    const identityStatements = identitySessionExecutionStatements(account);
    if (initial) return doc(identityStatements);
    const temporaryActions = new Set(ACTION_INVENTORY.filter(row => row.phase === phase)
      .flatMap(row => [...row.create, ...row.rollback]));
    return doc(identityStatements.map(statement => ({
      ...statement,
      Action: statement.Action.filter(action => !temporaryActions.has(action)),
    })).filter(statement => statement.Action.length > 0));
  }
  const add = (sid, actions, resources, conditions) => statements.push(allow(sid, [...new Set(actions)], resources, conditions));
  const inventory = ACTION_INVENTORY.filter(r => ["edge-static", "edge-routing"].includes(phase)
    ? r.phase === "edge" && ["distribution", "origin-access-control", "response-headers-policy"].includes(r.kind)
    : r.phase === phase);
  for (const row of inventory) {
    if (["edge", "edge-static", "edge-routing"].includes(phase)) {
      const resource = `arn:aws:cloudfront::${account}:${row.type}/${initial ? "*" : id(bindings[row.id])}`;
      if (initial) {
        add(`Create${row.id}`, row.create.filter(a => a !== "cloudfront:TagResource"), ["*"], row.kind === "distribution" ? { StringEquals: ownership } : undefined);
        if (row.kind === "distribution") add("CreationTaggingResidual", ["cloudfront:TagResource"], [resource], { StringEquals: ownership });
      }
      add(`Lifecycle${row.id}`, [...row.read, ...row.rollback, ...(initial ? [] : row.update)], [resource], initial && row.kind === "distribution" ? owned : undefined);
    } else if (phase === "api-parent") {
      const api = `arn:aws:apigateway:us-west-2::/apis/${initial ? "*" : id(bindings.apiId)}`;
      if (initial) {
        add("CreateExactNamedApi", row.create, ["arn:aws:apigateway:us-west-2::/apis"], { StringEquals: { "apigateway:Request/ApiName": "shelfstate-v4-dev-health", ...ownership } });
        // TagResource is a separate POST /v2/tags/{resource-arn} operation. Its
        // IAM resource is the URL-encoded API tag path observed from the provider,
        // not /apis. The pre-ID wildcard is west/API-only but can tag another API;
        // the exact caller window contains that residual and steady mode removes it.
        add("TagCreatedApiDuringInitialization", ["apigateway:POST"], [apiParentTagResource]);
      }
      add("ApiLifecycle", [...row.read, ...row.rollback, ...(initial ? [] : row.update)], [api]);
    } else if (phase === "api-children") {
      const api = `arn:aws:apigateway:us-west-2::/apis/${id(bindings.apiId)}`;
      if (initial) add("CreateChildrenWithinExactApi", row.create, ["integrations", "routes", "stages"].map(p => `${api}/${p}`));
      add("ChildLifecycle", [...row.read, ...row.rollback, ...(initial ? [] : row.update)], [
        `${api}/integrations/${initial ? "*" : id(bindings.integrationId)}`,
        `${api}/routes/${initial ? "*" : id(bindings.routeId)}`, `${api}/stages/$default`,
      ]);
      add("DefaultStageTags", initial ? row.stageTagCreate : row.stageTagUpdate,
        [initial ? `${api}/stages` : `${api}/stages/$default`], initial ? { StringEquals: ownership } : undefined);
    } else if (phase === "certificate") {
      const cert = `arn:aws:acm:us-east-1:${account}:certificate/${initial ? "*" : id(bindings.certificateId)}`;
      if (initial) {
        add("RequestExactCertificate", ["acm:RequestCertificate"], ["*"], {
          // CloudFormation documents omitted export preference as non-exportable,
          // while omitted validation defaults to EMAIL. Ownership request tags
          // are constrained when present but are not treated as provider proof.
          StringEquals: { "aws:RequestedRegion": t.region, "acm:ValidationMethod": "DNS" },
          StringEqualsIfExists: { ...ownership, "acm:Export": "DISABLED" },
          "ForAllValues:StringEquals": { "acm:DomainNames": ["dev.shelfstate.codecorax.com"] },
          Null: { "acm:DomainNames": "false", "acm:CertificateAuthority": "true" },
        });
        add("CertificateCreationTaggingResidual", ["acm:AddTagsToCertificate"], [cert], {
          StringEquals: ownership,
          "ForAllValues:StringEquals": { "aws:TagKeys": cloudFormationTagKeys },
          Null: { "aws:TagKeys": "false" },
        });
      }
      // Before a physical ID and tags are authenticated, CloudFormation must be
      // able to stabilize or roll back any certificate in this account/region
      // pattern. Steady mode replaces that residual with the exact certificate.
      add("CertificateLifecycle", [...row.read, ...row.rollback, ...(initial ? [] : row.update)], [cert]);
    } else {
      const webAcl = `arn:aws:wafv2:us-east-1:${account}:global/webacl/shelfstate-v4-dev-edge/${initial ? "*" : id(bindings.webAclId)}`;
      if (initial) add("CreateExactEdgeWebAcl", row.create, [webAcl], {
        StringEquals: { ...ownership, "aws:RequestedRegion": "us-east-1" },
        "ForAllValues:StringEquals": { "aws:TagKeys": cloudFormationTagKeys },
        Null: { "aws:TagKeys": "false" },
      });
      add("EdgeWebAclLifecycle", [...row.read, ...row.rollback, ...(initial ? [] : row.update)], [webAcl], initial ? owned : undefined);
    }
  }
  return doc(statements);
}

export function assertGeneratedAuthority(candidate, account, phase, mode, bindings = {}) {
  equal(candidate, generatedAuthority(account, phase, mode, bindings), "Generated authority differs: no stale creation grant or unrelated binding permitted");
}

const IDENTITY_STEADY_RETAINED_PHASES = Object.freeze(["api-children", "api-parent", "edge-routing"]);

function identitySessionSteadyExecutionPolicies(account, bindings) {
  const [apiWest, apiWestEdge] = executionPolicies(account, "api-children", "steady", bindings, ["api-parent"]);
  const [routingWest, routingWestEdge] = executionPolicies(account, "edge-routing", "steady", bindings);
  const routingOnlyWest = routingWest.Statement.filter(statement => {
    const shared = apiWest.Statement.find(candidate => candidate.Sid === statement.Sid);
    if (!shared) return true;
    equal(statement, shared, `Conflicting shared WP-007 execution statement: ${statement.Sid}`);
    return false;
  });
  const west = [...apiWest.Statement, ...routingOnlyWest];
  const westEdge = [...apiWestEdge.Statement, ...routingWestEdge.Statement];
  for (const statement of generatedAuthority(account, "identity-session", "steady").Statement) {
    // Preserve the installed partition, including the WestEdge TTL statement.
    const edge = statement.Sid === "ConfigureSessionAuthTtl" || statement.Action[0].startsWith("iam:");
    (edge ? westEdge : west).push(statement);
  }
  return [doc(west), doc(westEdge)];
}

// Full proposed execution-policy composition preserves the existing two-west /
// one-east attachment topology. Legacy generated-ID statements are REPLACED,
// never overlaid. Previously completed phases enter only as exact steady grants.
export function executionPolicies(account, phase, mode, bindings, retainedPhases = []) {
  const t = target(account, phase);
  if (phase === ACCOUNT_PROVISIONING_PHASE) {
    assert.equal(mode, "steady", "WP-011 updates existing resources under steady authority");
    assert.equal(retainedPhases.length, 0, "WP-011 reuses only the exact deployed partitions");
    const deployed = executionPolicies(account, "oauth-api", "steady", bindings);
    equal(deployed.map(hashObject), AUTH_WEST_STEADY, "WP-011 requires the accepted West v14 and WestEdge v13 documents");
    return deployed;
  }
  if (phase === "oauth-api") {
    assert.equal(retainedPhases.length, 0, "WP-010 retains the complete deployed west baseline");
    const baseline = executionPolicies(account, "cognito-login", "steady", bindings);
    equal(baseline.map(hashObject), AUTH_WEST_BASELINE, "WP-007–009 execution-policy baseline mismatch");
    const additions = oauthApiExecutionStatements(account, mode, bindings);
    return baseline.map((policy, index) => {
      const composed = doc([...policy.Statement, ...additions[index]]);
      assert.ok(JSON.stringify(composed).length <= 6144, "WP-010 composition exceeds the IAM managed-policy size limit");
      return composed;
    });
  }
  if (phase === "cognito-login") {
    assert.ok(["initialization", "steady"].includes(mode), "Unsupported Cognito authority mode");
    assert.equal(retainedPhases.length, 0, "WP-009 always retains the complete deployed west baseline");
    const baseline = identitySessionSteadyExecutionPolicies(account, bindings);
    const additions = cognitoLoginExecutionStatements(account, mode, bindings);
    return baseline.map((policy, index) => {
      const composed = doc([...policy.Statement, ...additions[index]]);
      assert.ok(JSON.stringify(composed).length <= 6144, "WP-009 composition exceeds the IAM managed-policy size limit");
      return composed;
    });
  }
  const identityPhase = phase === "identity-session";
  if (identityPhase && mode === "steady") {
    // This closeout always retains the complete deployed WP-007 west surface.
    if (retainedPhases.length) {
      assert.deepEqual([...retainedPhases].sort(), IDENTITY_STEADY_RETAINED_PHASES,
        "Identity-session steady state requires the exact deployed WP-007 west phases");
    }
    return identitySessionSteadyExecutionPolicies(account, bindings);
  }
  const routingWebAclArn = phase === "edge-routing" ? edgeRoutingWebAclArn(account, bindings) : null;
  const isolatedEdgePhase = ["edge-static", "edge-routing", "edge-waf"].includes(phase);
  if (isolatedEdgePhase) assert.equal(retainedPhases.length, 0, "Edge-only window cannot retain unrelated phase authority");
  if (identityPhase) assert.equal(retainedPhases.length, 0, "Identity-session window cannot retain unrelated phase authority");
  assert.equal(new Set(retainedPhases).size, retainedPhases.length);
  assert.ok(!retainedPhases.includes(phase));
  for (const retained of retainedPhases) assert.equal(target(account, retained).region, t.region);
  if (phase === "api-parent") assert.deepEqual(retainedPhases, [], "Parent API window cannot retain unrelated phase authority");
  if (phase === "api-children") assert.deepEqual(retainedPhases, ["api-parent"], "Only exact parent authority may survive child phase rollback");
  const base = t.region === "us-west-2" ? westExecutionPolicy() : eastExecutionPolicy();
  const apiPhase = ["api-parent", "api-children"].includes(phase);
  const apiShared = new Set(["ReadRegionalTemplateAssets", "ResolveBootstrapVersion", "NeverEditBoundaryPolicy"]);
  const apiChildren = new Set(["CreateHealthFunction", "ManageHealthFunction", "ApiMayInvokeHealth", "HealthLogGroup", "FindLogGroupMetadata", "ReadLogServiceConfiguration",
    "CreateBoundedHealthRole", "ManageHealthRole", "NeverChangeApplicationBoundary", "PassHealthToLambdaOnly"]);
  const identitySids = new Set(identitySessionExecutionStatements().map(statement => statement.Sid));
  const original = identityPhase
    ? base.Statement.filter(s => s.Sid === "ResolveBootstrapVersion")
    : apiPhase
    ? base.Statement.filter(s => apiShared.has(s.Sid) || (phase === "api-children" && apiChildren.has(s.Sid)))
    : base.Statement.filter(s => (!isolatedEdgePhase || ["CreateStaticBucket", "ConfigureStaticBucket", "ReadRegionalTemplateAssets", "ResolveBootstrapVersion"].includes(s.Sid)) &&
      !identitySids.has(s.Sid) &&
      !s.Action.some(a => /^(cloudfront|apigateway|acm):/.test(a)) &&
      !(t.region === "us-east-1" && s.Action.some(a => a.startsWith("route53:"))));
  // Named resource creation also ceases after initialization. Independently
  // reviewed config/update/delete permissions remain on exact named resources.
  const steadyExcluded = new Set(["s3:CreateBucket", "lambda:CreateFunction", "iam:CreateRole", "logs:CreateLogGroup"]);
  const kept = original.map(s => ({ ...s, Action: s.Action.filter(a => mode !== "steady" || !steadyExcluded.has(a)) })).filter(s => s.Action.length);
  const bound = JSON.parse(JSON.stringify(kept).replace(/\$\{([A-Z_]+)\}/g, (_, key) => {
    if (key === "ACCOUNT_ID") return account;
    assert.equal(key, "SELECTED_ZONE_ID", "Unexpected unresolved execution binding");
    assert.match(bindings.zoneId, /^Z[A-Z0-9]{1,32}$/); return bindings.zoneId;
  }));
  const generated = [generatedAuthority(account, phase, mode, bindings), ...retainedPhases.map(p => generatedAuthority(account, p, "steady", bindings))];
  // Sids identify phase as well as operation; shared regional attachments must
  // remain unambiguous even when the parent and children coexist.
  const all = [...bound, ...generated.flatMap((p, i) => p.Statement.map(s => ({ ...s, Sid: `Phase${i}${s.Sid}` }))),
    ...(routingWebAclArn ? [allow("ReadBoundEdgeWebAcl", ["wafv2:GetWebACL"], [routingWebAclArn])] : [])];
  if (t.region === "us-east-1") return [doc(all)];
  const edge = [], regional = [];
  for (const s of all) (["cloudfront", "route53", "iam", "wafv2"].includes(s.Action[0].split(":")[0]) ? edge : regional).push(s);
  return [doc(regional), doc(edge)];
}

// Proposed explicit-deny guardrail on BOTH existing regional deployment roles,
// not a voluntarily supplied STS session policy. All narrower stack operators
// must have the same cap or be denied stack mutation before expansion. Replacing
// the role's broad allow alone is insufficient. This does not install a boundary.
export function callerWindowCap(account, phase, regionalRole, changeSetName, state, executionBinding) {
  const t = target(account, phase);
  const cognitoPhase = phase === "cognito-login";
  const provisioningPhase = phase === ACCOUNT_PROVISIONING_PHASE;
  const oauthPhase = phase === "oauth-api" || provisioningPhase;
  const prefix = provisioningPhase ? "wp011" : oauthPhase ? "wp010" : cognitoPhase ? "wp009" : phase === "identity-session" ? "wp008" : "wp007";
  return buildCallerWindow({ ...t, ...(oauthPhase && { stackArn: AUTH_STACK_ARN }) }, regionalRole, changeSetName,
    state, executionBinding, { cognitoPhase, oauthPhase, prefix });
}

export const WP020_UPDATE_STACKS = Object.freeze({
  api: AUTH_STACK_ARN,
  edge: `arn:aws:cloudformation:us-west-2:${AUTH_ACCOUNT}:stack/shelfstate-v4-dev-edge-delivery/0bd52970-e403-11f1-b6a8-0679320b6301`,
});

// The package contract selects the physical stack and derives the change-set
// name. WP-020 accepts only the two previously deployed stack identities.
export function callerWindowCapForUpdate(account, stackArn, regionalRole, changeSetName, state, changeSetId) {
  const t = target(account, ACCOUNT_PROVISIONING_PHASE);
  const prefix = changeSetName.split("-").slice(0, 2).join("-");
  if (prefix === "wp020-api" || prefix === "wp020-edge") {
    assert.equal(stackArn, WP020_UPDATE_STACKS[prefix.slice(6)], "WP-020 requires the exact deployed stack ARN");
  } else {
    const name = { "wp012-api": "library-api", "wp012-cognito": "cognito-login", "wp012-edge": "edge-delivery" }[prefix];
    assert.ok(name, "Expected a reviewed WP-012 or WP-020 update component");
    assertCognitoLoginPhysicalArn(stackArn, `arn:aws:cloudformation:${t.region}:${account}:stack/shelfstate-v4-dev-${name}/`);
  }
  return buildCallerWindow({ ...t, stackArn }, regionalRole, changeSetName, state, { stackArn, changeSetId }, { oauthPhase: true, prefix });
}

function buildCallerWindow(t, regionalRole, changeSetName, state, executionBinding, { cognitoPhase = false, oauthPhase = false, prefix }) {
  const { account } = t;
  assert.ok(REGIONS.includes(regionalRole));
  const bounded = cognitoPhase || oauthPhase;
  assert.match(changeSetName, new RegExp(`^${prefix}-[a-f0-9]{64}$`));
  assert.ok(["prepare", "execute", "closed"].includes(state));
  if (regionalRole !== t.region || state === "closed") return doc([
    { Sid: "NoInitializationFromThisRole", Effect: "Deny", Action: ["cloudformation:*", "iam:PassRole"], Resource: "*" },
  ]);
  let stackResource = t.stackArn;
  if (bounded && state === "execute") {
    object(executionBinding, ["stackArn", "changeSetId"], "Reviewed immutable execution binding");
    if (oauthPhase) assert.equal(executionBinding.stackArn, t.stackArn);
    else assertCognitoLoginPhysicalArn(executionBinding.stackArn, t.stackArn.slice(0, -1));
    assertCognitoLoginPhysicalArn(executionBinding.changeSetId,
      `arn:aws:cloudformation:${t.region}:${account}:changeSet/${changeSetName}/`);
    // CloudFormation authorizes ExecuteChangeSet using the stack ARN and name.
    // The review validator separately binds the actual request to the full ID.
    stackResource = executionBinding.stackArn;
  }
  const base = deploymentPolicy(t.region, account);
  const supportSids = ["ReadToolkitOutputs", "ReadBootstrapVersion", ...(!bounded ? ["ReadAssetBucketMetadata", "ReadRegionalAssets"] : [])];
  const support = base.Statement.filter(s => supportSids.includes(s.Sid));
  const tagActions = ["cloudformation:TagResource", "cloudformation:UntagResource"];
  const termination = !oauthPhase && (!cognitoPhase || state === "execute");
  const actions = ["cloudformation:DescribeChangeSet", "cloudformation:DescribeStacks", "cloudformation:DescribeStackEvents", "cloudformation:DescribeStackResources", "cloudformation:GetTemplate", ...tagActions,
    ...(termination ? ["cloudformation:UpdateTerminationProtection"] : []), ...support.flatMap(s => s.Action)];
  const windowAction = state === "prepare" ? "cloudformation:CreateChangeSet" : "cloudformation:ExecuteChangeSet";
  const tagOperation = windowAction.split(":")[1];
  const passRole = !bounded || state === "prepare";
  actions.push(windowAction);
  const cap = doc([
    { Sid: "OnlyWindowOperations", Effect: "Deny", NotAction: [...actions, ...(passRole ? ["iam:PassRole"] : [])], Resource: "*" },
    { Sid: "OnlyOneStack", Effect: "Deny", Action: ["cloudformation:*"], NotResource: [stackResource, `arn:aws:cloudformation:${t.region}:${account}:stack/CDKToolkit/*`] },
    { Sid: "ToolkitReadOnly", Effect: "Deny", Action: ["cloudformation:CreateChangeSet", "cloudformation:ExecuteChangeSet", "cloudformation:TagResource", "cloudformation:UntagResource", "cloudformation:UpdateTerminationProtection"], Resource: [`arn:aws:cloudformation:${t.region}:${account}:stack/CDKToolkit/*`] },
    { Sid: "OnlyExecutionRole", Effect: "Deny", Action: ["iam:PassRole"], NotResource: [t.executionRole] },
    { Sid: "NoOtherChangeSetName", Effect: "Deny", Action: ["cloudformation:CreateChangeSet", "cloudformation:ExecuteChangeSet"], Resource: "*",
      Condition: { StringNotEquals: { "cloudformation:ChangeSetName": changeSetName } } },
    ...(bounded ? [{ Sid: "NoStandaloneStackTagging", Effect: "Deny", Action: tagActions, Resource: "*",
      Condition: { StringNotEquals: { "cloudformation:CreateAction": tagOperation } } }] : []),
  ]);
  // Existing allow is replaced as well, to enforce exact request conditions.
  // Prepare has no execute; execute has no create/delete (prevents name reuse).
  const reads = base.Statement.filter(s => s.Sid === "ReadDevStacks").map(s => ({ ...s, Resource: [stackResource] }));
  const conditions = { StringEquals: { "cloudformation:ChangeSetName": changeSetName, ...(state === "prepare" ? { "cloudformation:RoleArn": t.executionRole } : {}) },
    Null: { "cloudformation:ChangeSetName": "false", ...(state === "prepare" ? { "cloudformation:RoleArn": "false" } : {}) } };
  if (bounded && state === "prepare") {
    conditions.BoolIfExists = { "cloudformation:DisableValidation": "false" };
    Object.assign(conditions.Null, { "cloudformation:ResourceTypes": oauthPhase ? "true" : "false",
      "cloudformation:ImportResourceTypes": "true", "cloudformation:TemplateUrl": "true", "aws:TagKeys": "true" });
    if (cognitoPhase) conditions["ForAllValues:StringEquals"] = { "cloudformation:ResourceTypes": Object.values(COGNITO_LOGIN_TYPES) };
    if (oauthPhase) conditions.Null["cloudformation:StackPolicyUrl"] = "true";
  }
  return doc([...cap.Statement, ...reads, ...support,
    allow("OneReviewedChangeSet", [windowAction], [stackResource], conditions),
    allow("InspectChangeSet", ["cloudformation:DescribeChangeSet"], [stackResource], bounded ? { StringEquals: { "cloudformation:ChangeSetName": changeSetName } } : undefined),
    allow("ExactStackTags", tagActions, [stackResource], bounded ? { StringEquals: { "cloudformation:CreateAction": tagOperation } } : undefined),
    ...(termination ? [allow("ExactTerminationProtection", ["cloudformation:UpdateTerminationProtection"], [stackResource])] : []),
    ...base.Statement.filter(s => passRole && s.Sid === "PassRegionalExecutionRole"),
  ]);
}

// Pure state projection, not an AWS status observer and never a cleanup command.
export function closureDecision(status, phase) {
  if (phase === "cognito-login" && !["CREATE_COMPLETE", "CREATE_IN_PROGRESS", "ROLLBACK_IN_PROGRESS"].includes(status)) return "STOP_HUMAN_RECOVERY_REQUIRED";
  if (["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(status)) return "VERIFY_COMPLETE_ID_MAP_THEN_NARROW_AND_READ_BACK";
  if (["ROLLBACK_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"].includes(status)) return "VERIFY_ABSENCE_OR_REVIEWED_REMNANTS_THEN_CLOSE";
  if (["CREATE_IN_PROGRESS", "UPDATE_IN_PROGRESS", "UPDATE_COMPLETE_CLEANUP_IN_PROGRESS", "ROLLBACK_IN_PROGRESS", "UPDATE_ROLLBACK_IN_PROGRESS", "UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS"].includes(status)) return "KEEP_AUTHORITY_NO_NEXT_OPERATION";
  return "STOP_HUMAN_RECOVERY_REQUIRED";
}

export function assertClosure(evidence, expectedResources, phase, account) {
  assert.notEqual(phase, "oauth-api", "WP-010 requires validateOAuthApiClosure");
  assert.notEqual(phase, ACCOUNT_PROVISIONING_PHASE, "WP-011 requires its update preservation check");
  object(evidence, ["status", "resources", "narrowedPolicyMatches", "effectiveReadbackMatches", "otherWindowOpen"]);
  assert.equal(closureDecision(evidence.status, phase), "VERIFY_COMPLETE_ID_MAP_THEN_NARROW_AND_READ_BACK", "Not terminal successful initialization");
  equal(evidence.resources, expectedResources, "Complete independently verified physical map required");
  if (phase === "cognito-login") {
    target(account, phase);
    const resources = evidence.resources;
    object(resources, Object.keys(COGNITO_LOGIN_TYPES), "Complete WP-009 physical map required");
    object(resources.UserPool, ["arn"]);
    object(resources.AppClient, ["userPoolId", "clientId"]);
    object(resources.LoginDomain, ["userPoolId", "prefix"]);
    object(resources.LoginBranding, ["userPoolId", "clientId", "brandingId"]);
    assertCognitoLoginPoolArn(account, resources.UserPool.arn);
    const poolId = resources.UserPool.arn.split("/").at(-1);
    for (const resource of [resources.AppClient, resources.LoginDomain, resources.LoginBranding]) assert.equal(resource.userPoolId, poolId);
    assert.match(resources.AppClient.clientId ?? "", /^[\w+]{1,128}$/);
    assert.equal(resources.LoginDomain.prefix, cognitoLoginDomainPrefix(account));
    assert.equal(resources.LoginBranding.clientId, resources.AppClient.clientId);
    assert.match(resources.LoginBranding.brandingId ?? "", /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
  }
  assert.equal(evidence.narrowedPolicyMatches, true); assert.equal(evidence.effectiveReadbackMatches, true);
  assert.equal(evidence.otherWindowOpen, false);
  return "LOCAL_EVIDENCE_CONSISTENT_NOT_LIVE_ATTESTATION";
}
