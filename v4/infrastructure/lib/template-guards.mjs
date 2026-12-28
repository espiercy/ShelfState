import { CAPABILITY_DEFINITIONS } from "./capabilities.mjs";
import assert from "node:assert/strict";
import { assertLibraryApiTemplate } from "../bootstrap/library-api-contract.mjs";
import { assertEdgeCertificateTemplate } from "../bootstrap/edge-certificate-contract.mjs";
import { assertStaticEdgeTemplate } from "../bootstrap/static-edge-contract.mjs";
import { assertEdgeRoutingTemplate } from "../bootstrap/edge-routing-contract.mjs";
import { assertEdgeWafTemplate } from "../bootstrap/edge-waf-contract.mjs";
import { assertIdentitySessionTemplate } from "../bootstrap/identity-session-contract.mjs";
import { assertLibraryPersistenceDevelopment, assertLibraryPersistenceTemplate, LIBRARY_PERSISTENCE_PHASE } from "../bootstrap/library-persistence-contract.mjs";
import { assertDevCognitoLoginTemplate } from "../bootstrap/cognito-login-contract.mjs";
import { assertOAuthApiTemplate } from "../bootstrap/oauth-api-contract.mjs";
import { ACCOUNT_PROVISIONING_PHASE, AUTH_ACCOUNT, AUTH_REGION } from "../bootstrap/oauth-api-model.mjs";
import { assertWp012Development, assertWp012Template, WP012_COMPONENTS } from "../bootstrap/wp012-integration.mjs";
import {
  assertWp020Bindings, libraryCode, LIBRARY_CURSOR_SECRET, LIBRARY_LOG_NAME, LIBRARY_RUNTIME_NAME,
  libraryRuntimeBoundary, libraryRuntimePolicy, WP020_LIBRARY_PHASE, WP020_WRITE_PATHS,
  WP021_BOOKSHELF_PHASE, WP021_WRITE_PATHS,
} from "../bootstrap/wp020-library.mjs";
import { LIBRARY_ROUTES, WP020_LIBRARY_ROUTES } from "../../contracts/library-http.mjs";
import { CLOUDFRONT_POST_METHODS } from "../bootstrap/edge-routing-contract.mjs";

export const STATEFUL_POLICY_METADATA = "ShelfStateStatefulPolicy";

const protectedResourceTypes = new Set([
  "AWS::Backup::BackupPlan",
  "AWS::Backup::BackupVault",
  "AWS::CertificateManager::Certificate",
  "AWS::Cognito::UserPool",
  "AWS::DynamoDB::Table",
  "AWS::Route53::RecordSet",
  "AWS::Route53::RecordSetGroup",
  "AWS::S3::Bucket",
]);

const forbiddenResourceTypes = new Set([
  "AWS::Amplify::App",
  "AWS::Amplify::Branch",
  "AWS::DynamoDB::GlobalTable",
  "AWS::EC2::NatGateway",
  "AWS::EC2::VPC",
  "AWS::EC2::VPCEndpoint",
  "AWS::EC2::VPCEndpointConnectionNotification",
  "AWS::EC2::VPCEndpointService",
  "AWS::ECS::CapacityProvider",
  "AWS::ECS::Cluster",
  "AWS::ECS::Service",
  "AWS::ECS::TaskDefinition",
  "AWS::KMS::Key",
  "AWS::StepFunctions::StateMachine",
  "AWS::WAF::WebACL",
  "AWS::WAFRegional::WebACL",
  "AWS::WAFv2::WebACL",
]);

function templateResources(template) {
  return template.Resources ?? {};
}

function hasEnabledExpiration(resource) {
  const rules = resource.Properties?.LifecycleConfiguration?.Rules;
  return (
    Array.isArray(rules) &&
    rules.some(
      (rule) =>
        rule.Status === "Enabled" &&
        (Number.isInteger(rule.ExpirationInDays) || rule.ExpirationDate),
    )
  );
}

function assertRetained(logicalId, resource) {
  if (
    resource.DeletionPolicy !== "Retain" ||
    resource.UpdateReplacePolicy !== "Retain"
  ) {
    throw new Error(
      `${logicalId} is classified retained but lacks Retain deletion and update-replace policies.`,
    );
  }
}

export function assertStatefulResourceSafeguards(
  template,
  environmentName,
) {
  for (const [logicalId, resource] of Object.entries(templateResources(template))) {
    if (!protectedResourceTypes.has(resource.Type)) continue;

    const policy = resource.Metadata?.[STATEFUL_POLICY_METADATA];
    if (!policy) {
      throw new Error(
        `${logicalId} (${resource.Type}) lacks ${STATEFUL_POLICY_METADATA} classification.`,
      );
    }

    if (policy === "retained") {
      assertRetained(logicalId, resource);

      if (
        environmentName === "prod" &&
        resource.Type === "AWS::DynamoDB::Table" &&
        resource.Properties?.DeletionProtectionEnabled !== true
      ) {
        throw new Error(`${logicalId} must enable DynamoDB deletion protection.`);
      }

      if (
        environmentName === "prod" &&
        resource.Type === "AWS::Cognito::UserPool" &&
        resource.Properties?.DeletionProtection !== "ACTIVE"
      ) {
        throw new Error(`${logicalId} must enable Cognito deletion protection.`);
      }

      if (
        environmentName === "prod" &&
        resource.Type === "AWS::Backup::BackupVault"
      ) {
        const lockConfiguration = resource.Properties?.LockConfiguration;
        if (!lockConfiguration) {
          throw new Error(`${logicalId} must declare backup vault lock configuration.`);
        }
        if (Object.hasOwn(lockConfiguration, "ChangeableForDays")) {
          throw new Error(
            `${logicalId} must use Governance Vault Lock; ChangeableForDays must be absent (Compliance mode is not approved).`,
          );
        }
      }
      continue;
    }

    if (policy === "ephemeral") {
      if (resource.Type !== "AWS::S3::Bucket" || !hasEnabledExpiration(resource)) {
        throw new Error(
          `${logicalId} may be ephemeral only as an S3 bucket with an enabled expiration rule.`,
        );
      }
      continue;
    }

    if (policy === "destroy-approved" && environmentName === "dev") continue;

    throw new Error(
      `${logicalId} has unsupported stateful policy "${policy}" for ${environmentName}.`,
    );
  }
}

export function assertNoDeferredInfrastructure(template) {
  for (const [logicalId, resource] of Object.entries(templateResources(template))) {
    const properties = resource.Properties ?? {};

    if (forbiddenResourceTypes.has(resource.Type)) {
      throw new Error(`${logicalId} uses deferred resource type ${resource.Type}.`);
    }

    if (
      resource.Type === "AWS::DynamoDB::Table" &&
      (properties.GlobalSecondaryIndexes || properties.StreamSpecification)
    ) {
      throw new Error(`${logicalId} enables a deferred DynamoDB GSI or stream.`);
    }

    if (
      resource.Type.startsWith("AWS::Lambda::") &&
      properties.ProvisionedConcurrencyConfig
    ) {
      throw new Error(`${logicalId} enables deferred provisioned concurrency.`);
    }

    if (
      resource.Type === "AWS::Lambda::Function" &&
      properties.TracingConfig?.Mode === "Active"
    ) {
      throw new Error(`${logicalId} enables deferred X-Ray tracing.`);
    }

    if (
      ["AWS::ApiGateway::Stage", "AWS::ApiGatewayV2::Stage"].includes(
        resource.Type,
      ) &&
      properties.TracingEnabled === true
    ) {
      throw new Error(`${logicalId} enables deferred X-Ray tracing.`);
    }

    if (
      resource.Type === "AWS::S3::Bucket" &&
      (properties.WebsiteConfiguration || properties.AccessControl === "PublicRead")
    ) {
      throw new Error(`${logicalId} enables deferred public S3 website hosting.`);
    }

    if (
      resource.Type === "AWS::CloudFront::Distribution" &&
      JSON.stringify(properties).includes("LambdaFunctionAssociations")
    ) {
      throw new Error(`${logicalId} includes a deferred Lambda@Edge association.`);
    }
  }
}

export function assertFoundationTemplate(template, environmentName) {
  assertNoDeferredInfrastructure(template);
  assertStatefulResourceSafeguards(template, environmentName);

  const resourceCount = Object.keys(templateResources(template)).length;
  if (resourceCount !== 0) {
    throw new Error(
      `WP-003 foundation templates must contain zero resources; found ${resourceCount}.`,
    );
  }
}

export function validateFoundationAssembly(assembly, config) {
  const artifacts = assembly.stacks;
  if (artifacts.length !== CAPABILITY_DEFINITIONS.length) {
    throw new Error(
      `Expected ${CAPABILITY_DEFINITIONS.length} capability stacks; found ${artifacts.length}.`,
    );
  }

  const expectedCapabilities = new Set(
    CAPABILITY_DEFINITIONS.map((definition) => definition.key),
  );

  for (const artifact of artifacts) {
    const shelfStateMetadata = artifact.template.Metadata?.ShelfState;
    if (!shelfStateMetadata) {
      throw new Error(`${artifact.stackName} lacks ShelfState topology metadata.`);
    }
    if (shelfStateMetadata.Environment !== config.environmentName) {
      throw new Error(`${artifact.stackName} has mismatched environment metadata.`);
    }
    if (!expectedCapabilities.delete(shelfStateMetadata.Capability)) {
      throw new Error(`${artifact.stackName} has an unexpected capability boundary.`);
    }
    assertFoundationTemplate(artifact.template, config.environmentName);
  }

  if (expectedCapabilities.size !== 0) {
    throw new Error(
      `Synthesized topology is missing capabilities: ${[...expectedCapabilities].join(", ")}.`,
    );
  }
}

export function validateLibraryPersistenceAssembly(assembly, config) {
  assertLibraryPersistenceDevelopment(config);
  assert.equal(assembly.stacks.length, 1, "WP-014 must synthesize only the Library persistence stack");
  const [artifact] = assembly.stacks;
  assert.equal(artifact.stackName, `${config.namePrefix}-${LIBRARY_PERSISTENCE_PHASE}`);
  assert.equal(artifact.environment.name, `aws://${config.accountId}/${config.primaryRegion}`);
  assert.equal(artifact.terminationProtection, true);
  assert.deepEqual(artifact.template.Metadata?.ShelfState, {
    Capability: LIBRARY_PERSISTENCE_PHASE, Environment: "dev", Region: config.primaryRegion,
    WorkPackage: "WP-014", ImplementationPhase: LIBRARY_PERSISTENCE_PHASE,
  });
  assertNoDeferredInfrastructure(artifact.template);
  assertStatefulResourceSafeguards(artifact.template, "dev");
  assertLibraryPersistenceTemplate(artifact.template, config);
}

// WP-008 repository-only inspection. This validates both environments without
// granting deployment authority or changing the ordinary empty-foundation path.
export function validateIdentitySessionAssembly(assembly, config, phase) {
  assert.equal(phase, "identity-session");
  assert.equal(assembly.stacks.length, CAPABILITY_DEFINITIONS.length);
  const seen = new Set();
  for (const artifact of assembly.stacks) {
    const metadata = artifact.template.Metadata?.ShelfState;
    const capability = metadata?.Capability;
    const definition = CAPABILITY_DEFINITIONS.find((item) => item.key === capability);
    assert.ok(definition && !seen.has(capability), "Unknown/duplicate capability");
    seen.add(capability);
    assert.equal(metadata.Environment, config.environmentName);
    assert.equal(metadata.Region, config[definition.regionSource]);
    assert.equal(artifact.stackName, `${config.namePrefix}-${capability}`);
    assert.equal(
      artifact.environment.name,
      `aws://${config.accountId ?? "unknown-account"}/${config[definition.regionSource]}`,
    );
    assert.equal(artifact.terminationProtection, config.environmentName === "prod");
    assertNoDeferredInfrastructure(artifact.template);
    assertStatefulResourceSafeguards(artifact.template, config.environmentName);
    if (capability === "identity-session") {
      assert.equal(metadata.WorkPackage, "WP-008");
      assert.equal(metadata.ImplementationPhase, phase);
      assertIdentitySessionTemplate(artifact.template, config);
    } else {
      assertFoundationTemplate(artifact.template, config.environmentName);
    }
  }
  assert.equal(seen.size, CAPABILITY_DEFINITIONS.length);
}

// A separate local inspection stack. Ordinary foundation and release guards
// still accept only the original empty capability topology.
export function validateDevCognitoLoginAssembly(assembly, config) {
  const wp009 = assembly.stacks.filter(artifact => artifact.template.Metadata?.ShelfState?.Capability === "cognito-login");
  assert.equal(wp009.length, 1, "Expected exactly one WP-009 Cognito login stack");
  const [artifact] = wp009;
  validateFoundationAssembly({ stacks: assembly.stacks.filter(stack => stack !== artifact) }, config);
  assert.equal(artifact.stackName, "shelfstate-v4-dev-cognito-login");
  assert.equal(artifact.environment.name, `aws://${config.accountId}/us-west-2`);
  assert.equal(artifact.terminationProtection, true);
  assert.equal(artifact.dependencies.some(dependency => assembly.stacks.some(stack => stack.id === dependency.id)), false,
    "Cognito login must not depend on other application stacks");
  assertStatefulResourceSafeguards(artifact.template, "dev");
  assertDevCognitoLoginTemplate(artifact.template, config);
}

export function validateWp012Assembly(assembly, config, asset) {
  assertWp012Development(config);
  assert.equal(assembly.stacks.length, CAPABILITY_DEFINITIONS.length + 1);
  const seen = new Set();
  for (const artifact of assembly.stacks) {
    const capability = artifact.template.Metadata?.ShelfState?.Capability;
    const selected = Object.entries(WP012_COMPONENTS).find(([, props]) => props.capability === capability);
    const definition = CAPABILITY_DEFINITIONS.find(item => item.key === capability);
    assert.ok((selected || definition) && !seen.has(capability), "Unexpected WP-012 stack");
    seen.add(capability);
    assert.equal(artifact.stackName, `shelfstate-v4-dev-${capability}`);
    assert.equal(artifact.environment.name, `aws://${AUTH_ACCOUNT}/${selected ? AUTH_REGION : config[definition.regionSource]}`);
    assert.equal(artifact.terminationProtection, capability === "cognito-login");
    if (selected) assertWp012Template(selected[0], artifact.template, config, asset);
    else assertFoundationTemplate(artifact.template, "dev");
  }
}

// Local synthesis check. Effective authority and actual change sets are
// verified separately against the deployed baseline before execution.
function validateLibraryAssembly(assembly, config, bindings, phase) {
  assertWp020Bindings(config, bindings, phase);
  const expectedRoutes = phase === WP021_BOOKSHELF_PHASE ? LIBRARY_ROUTES : WP020_LIBRARY_ROUTES;
  const expectedPaths = phase === WP021_BOOKSHELF_PHASE ? WP021_WRITE_PATHS : WP020_WRITE_PATHS;
  const boundary = "LibraryRuntimeBoundary";
  const secret = { Ref: "LibraryCursorSecret" };
  const added = {
    LibraryCursorSecret: "AWS::SecretsManager::Secret", [boundary]: "AWS::IAM::ManagedPolicy", LibraryRuntimeRole: "AWS::IAM::Role",
    LibraryLogGroup: "AWS::Logs::LogGroup", LibraryFunction: "AWS::Lambda::Function", LibraryIntegration: "AWS::ApiGatewayV2::Integration",
  };
  for (const name of Object.keys(expectedRoutes)) {
    added[`Library${name}Route`] = "AWS::ApiGatewayV2::Route";
    added[`Library${name}InvokePermission`] = "AWS::Lambda::Permission";
  }
  const stacks = assembly.stacks.map(artifact => {
    const template = structuredClone(artifact.template);
    const capability = template.Metadata?.ShelfState?.Capability;
    const resources = template.Resources ?? {};
    if (capability === "library-api") {
      for (const [id, type] of Object.entries(added)) assert.equal(resources[id]?.Type, type, id);
      const { LibraryFunction: handler, LibraryRuntimeRole: role, LibraryCursorSecret: cursor } = resources;
      assertRetained("LibraryCursorSecret", cursor);
      assert.equal(cursor.Properties.Name, LIBRARY_CURSOR_SECRET);
      assert.equal(cursor.Properties.SecretString, undefined);
      assert.deepEqual(handler.Properties.Code, libraryCode(bindings.library, phase));
      assert.equal(handler.Properties.FunctionName, LIBRARY_RUNTIME_NAME);
      assert.equal(handler.Properties.Handler, "backend/http/library-runtime.handler");
      assert.deepEqual(handler.Properties.Role, { "Fn::GetAtt": ["LibraryRuntimeRole", "Arn"] });
      assert.equal(handler.Properties.LoggingConfig.LogGroup.Ref, "LibraryLogGroup");
      assert.equal(resources.LibraryLogGroup.Properties.LogGroupName, LIBRARY_LOG_NAME);
      assert.deepEqual(handler.Properties.Environment.Variables.SHELFSTATE_LIBRARY_CURSOR_SECRET_ARN, secret);
      assert.equal(role.Properties.RoleName, LIBRARY_RUNTIME_NAME);
      assert.equal(role.Properties.ManagedPolicyArns, undefined);
      assert.deepEqual(role.Properties.AssumeRolePolicyDocument, { Version: "2012-10-17", Statement: [
        { Effect: "Allow", Action: "sts:AssumeRole", Principal: { Service: "lambda.amazonaws.com" } },
      ] });
      assert.deepEqual(role.Properties.PermissionsBoundary, { Ref: boundary });
      assert.deepEqual(role.Properties.Policies, [{ PolicyName: "LibraryApiAccess", PolicyDocument: libraryRuntimePolicy(secret, phase) }]);
      assert.deepEqual(resources[boundary].Properties.PolicyDocument, libraryRuntimeBoundary(secret));
      const functionArn = { "Fn::GetAtt": ["LibraryFunction", "Arn"] };
      const integration = resources.LibraryIntegration.Properties;
      assert.deepEqual(integration.ApiId, { Ref: "Api" });
      assert.deepEqual(integration.IntegrationUri, functionArn);
      assert.equal(integration.IntegrationType, "AWS_PROXY");
      assert.equal(integration.PayloadFormatVersion, "2.0");
      for (const [name, key] of Object.entries(expectedRoutes)) {
        const permissionId = `Library${name}InvokePermission`;
        const route = resources[`Library${name}Route`];
        assert.deepEqual(route.DependsOn, [permissionId]);
        assert.deepEqual(route.Properties, {
          ApiId: { Ref: "Api" }, AuthorizationType: "NONE", RouteKey: key,
          Target: { "Fn::Join": ["/", ["integrations", { Ref: "LibraryIntegration" }]] },
        });
        assert.deepEqual(resources[permissionId].Properties, {
          Action: "lambda:InvokeFunction", FunctionName: functionArn, Principal: "apigateway.amazonaws.com", SourceAccount: AUTH_ACCOUNT,
          SourceArn: { "Fn::Join": ["", [`arn:aws:execute-api:${AUTH_REGION}:${AUTH_ACCOUNT}:`, { Ref: "Api" },
            `/$default/${key.replace(" ", "").replace(/\{[^}]+\}/g, "*")}`]] },
        });
      }
      for (const id of Object.keys(added)) delete resources[id];
    }
    if (capability === "edge-delivery") {
      const behaviors = resources.Distribution.Properties.DistributionConfig.CacheBehaviors;
      const fallback = behaviors.at(-1);
      const newBehaviors = behaviors.splice(-1 - expectedPaths.length, expectedPaths.length);
      assert.deepEqual(newBehaviors, expectedPaths.map(PathPattern => ({ ...fallback, PathPattern, AllowedMethods: [...CLOUDFRONT_POST_METHODS] })));
    }
    return { stackName: artifact.stackName, environment: artifact.environment, terminationProtection: artifact.terminationProtection, template };
  });
  validateWp012Assembly({ stacks }, config, bindings.auth);
}

export function validateWp020Assembly(assembly, config, bindings) {
  return validateLibraryAssembly(assembly, config, bindings, WP020_LIBRARY_PHASE);
}

export function validateWp021Assembly(assembly, config, bindings) {
  return validateLibraryAssembly(assembly, config, bindings, WP021_BOOKSHELF_PHASE);
}

// Local inspection ONLY. The normal foundation/release validator remains empty-
// only. This entry point accepts just the selected API phase, never arbitrary stacks.
export function validateLocalApiAssembly(assembly, config, phase, bindings) {
  assert.equal(config.environmentName, "dev");
  assert.match(config.accountId ?? "", /^\d{12}$/);
  const oauthPhase = phase === "oauth-api" || phase === ACCOUNT_PROVISIONING_PHASE;
  assert.ok(oauthPhase || ["api-parent", "api-children"].includes(phase));
  assert.equal(assembly.stacks.length, CAPABILITY_DEFINITIONS.length);
  const seen = new Set();
  for (const artifact of assembly.stacks) {
    const capability = artifact.template.Metadata?.ShelfState?.Capability;
    const definition = CAPABILITY_DEFINITIONS.find(d => d.key === capability);
    assert.ok(definition && !seen.has(capability), "Unknown/duplicate capability"); seen.add(capability);
    assert.equal(artifact.stackName, `shelfstate-v4-dev-${capability}`);
    assert.equal(artifact.environment.name, `aws://${config.accountId}/${config[definition.regionSource]}`);
    assert.equal(artifact.terminationProtection, false);
    if (capability === "library-api" && oauthPhase) assertOAuthApiTemplate(artifact.template, bindings, phase);
    else if (capability === "library-api") assertLibraryApiTemplate(artifact.template, config.accountId, phase);
    else assertFoundationTemplate(artifact.template, "dev");
  }
}

// Separate local-only certificate inspection; neither foundation nor release
// acceptance is broadened. Never accepts the API and certificate in one window.
export function validateLocalCertificateAssembly(assembly, config, phase) {
  assert.equal(config.environmentName, "dev");
  assert.match(config.accountId ?? "", /^\d{12}$/);
  assert.equal(config.primaryRegion, "us-west-2");
  assert.equal(config.edgeCertificateRegion, "us-east-1");
  assert.equal(phase, "certificate");
  assert.equal(assembly.stacks.length, CAPABILITY_DEFINITIONS.length);
  const seen = new Set();
  for (const artifact of assembly.stacks) {
    const metadata = artifact.template.Metadata?.ShelfState;
    const capability = metadata?.Capability;
    const definition = CAPABILITY_DEFINITIONS.find(d => d.key === capability);
    assert.ok(definition && !seen.has(capability), "Unknown/duplicate capability"); seen.add(capability);
    assert.equal(metadata.Environment, "dev");
    assert.equal(metadata.Region, config[definition.regionSource]);
    assert.equal(artifact.stackName, `shelfstate-v4-dev-${capability}`);
    assert.equal(artifact.environment.name, `aws://${config.accountId}/${config[definition.regionSource]}`);
    assert.equal(artifact.terminationProtection, false);
    assertNoDeferredInfrastructure(artifact.template);
    assertStatefulResourceSafeguards(artifact.template, "dev");
    if (capability === "edge-certificate") assertEdgeCertificateTemplate(artifact.template, config.accountId, phase);
    else assertFoundationTemplate(artifact.template, "dev");
  }
}

// This separate inspection path never broadens ordinary proof/release acceptance.
export function validateLocalStaticEdgeAssembly(assembly, config, phase, bindings) {
  assert.equal(config.environmentName, "dev");
  assert.match(config.accountId ?? "", /^\d{12}$/);
  assert.equal(config.primaryRegion, "us-west-2");
  assert.equal(config.edgeCertificateRegion, "us-east-1");
  assert.equal(phase, "edge-static");
  assert.equal(assembly.stacks.length, CAPABILITY_DEFINITIONS.length);
  const seen = new Set();
  for (const artifact of assembly.stacks) {
    const metadata = artifact.template.Metadata?.ShelfState;
    const capability = metadata?.Capability;
    const definition = CAPABILITY_DEFINITIONS.find(d => d.key === capability);
    assert.ok(definition && !seen.has(capability), "Unknown/duplicate capability"); seen.add(capability);
    assert.equal(metadata.Environment, "dev");
    assert.equal(metadata.Region, config[definition.regionSource]);
    assert.equal(artifact.stackName, `shelfstate-v4-dev-${capability}`);
    assert.equal(artifact.environment.name, `aws://${config.accountId}/${config[definition.regionSource]}`);
    assert.equal(artifact.terminationProtection, false);
    assertNoDeferredInfrastructure(artifact.template);
    assertStatefulResourceSafeguards(artifact.template, "dev");
    if (capability === "edge-delivery") assertStaticEdgeTemplate(artifact.template, config.accountId, phase, bindings);
    else assertFoundationTemplate(artifact.template, "dev");
  }
}

// Separate local-only inspection for the prospective initial combined template.
// Ordinary foundation/release acceptance remains resource-empty.
export function validateLocalEdgeRoutingAssembly(assembly, config, phase, bindings) {
  assert.equal(config.environmentName, "dev");
  assert.match(config.accountId ?? "", /^\d{12}$/);
  assert.equal(config.primaryRegion, "us-west-2");
  assert.equal(config.edgeCertificateRegion, "us-east-1");
  assert.equal(phase, "edge-routing");
  assert.equal(assembly.stacks.length, CAPABILITY_DEFINITIONS.length);
  const seen = new Set();
  for (const artifact of assembly.stacks) {
    const metadata = artifact.template.Metadata?.ShelfState;
    const capability = metadata?.Capability;
    const definition = CAPABILITY_DEFINITIONS.find(d => d.key === capability);
    assert.ok(definition && !seen.has(capability), "Unknown/duplicate capability"); seen.add(capability);
    assert.equal(metadata.Environment, "dev");
    assert.equal(metadata.Region, config[definition.regionSource]);
    assert.equal(artifact.stackName, `shelfstate-v4-dev-${capability}`);
    assert.equal(artifact.environment.name, `aws://${config.accountId}/${config[definition.regionSource]}`);
    assert.equal(artifact.terminationProtection, false);
    assertNoDeferredInfrastructure(artifact.template);
    assertStatefulResourceSafeguards(artifact.template, "dev");
    if (capability === "edge-delivery") assertEdgeRoutingTemplate(artifact.template, config.accountId, phase, bindings);
    else assertFoundationTemplate(artifact.template, "dev");
  }
}

// WAF is a seventh, explicit local-only stack. Ordinary foundation and all
// previously accepted phase assemblies remain the original six-stack topology.
export function validateLocalEdgeWafAssembly(assembly, config, phase) {
  assert.equal(config.environmentName, "dev");
  assert.match(config.accountId ?? "", /^\d{12}$/);
  assert.equal(config.primaryRegion, "us-west-2");
  assert.equal(config.edgeCertificateRegion, "us-east-1");
  assert.equal(phase, "edge-waf");
  assert.equal(assembly.stacks.length, CAPABILITY_DEFINITIONS.length + 1);
  const seen = new Set();
  for (const artifact of assembly.stacks) {
    const metadata = artifact.template.Metadata?.ShelfState;
    const capability = metadata?.Capability;
    assert.ok(!seen.has(capability), "Duplicate capability"); seen.add(capability);
    if (capability === "edge-waf") {
      assert.equal(artifact.stackName, "shelfstate-v4-dev-edge-waf");
      assert.equal(artifact.environment.name, `aws://${config.accountId}/us-east-1`);
      assert.equal(artifact.terminationProtection, false);
      assertStatefulResourceSafeguards(artifact.template, "dev");
      assertEdgeWafTemplate(artifact.template, config.accountId, phase);
      continue;
    }
    const definition = CAPABILITY_DEFINITIONS.find(d => d.key === capability);
    assert.ok(definition, "Unknown capability");
    assert.equal(artifact.stackName, `shelfstate-v4-dev-${capability}`);
    assert.equal(artifact.environment.name, `aws://${config.accountId}/${config[definition.regionSource]}`);
    assertFoundationTemplate(artifact.template, "dev");
  }
  assert.equal(seen.size, CAPABILITY_DEFINITIONS.length + 1);
}
