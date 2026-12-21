import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { hash } from "./release/schema.mjs";

const v4 = fileURLToPath(new URL("../", import.meta.url));
const appFiles = [
  "backend/auth/handler.mjs", "backend/auth/cognito-oauth.mjs", "backend/auth/oauth-handlers.mjs",
  "backend/auth/account-provisioning.mjs", "backend/auth/application-session.mjs", "backend/http/api-gateway.mjs",
  "backend/persistence/session-auth-repository.mjs", "backend/persistence/identity-account-repository.mjs",
  "contracts/oauth.mjs", "contracts/cognito-login.mjs", "contracts/identity-session.mjs",
];
const dependencies = ["@aws-sdk/client-dynamodb", "@aws-sdk/lib-dynamodb", "jose"];
const readJson = path => JSON.parse(readFileSync(path, "utf8"));

// The reviewed lock currently resolves the runtime closure flat. Stop if a
// dependency change needs a different layout or platform-specific installation.
function runtimePackages(dependencies) {
  const { packages } = readJson(join(v4, "package-lock.json"));
  const entries = new Map();
  const add = name => {
    if (entries.has(name)) return;
    assert.match(name, /^(?:@[a-z0-9-]+\/)?[a-z0-9._-]+$/i);
    const path = `node_modules/${name}`;
    const locked = packages[path];
    assert.ok(locked?.integrity && !locked.link && !locked.hasInstallScript && !locked.optionalDependencies &&
      !locked.os && !locked.cpu && !Object.keys(packages).some(key => key.startsWith(`${path}/node_modules/`)),
    `Unsupported runtime dependency layout: ${name}`);
    const installed = readJson(join(v4, path, "package.json"));
    assert.equal(installed.name, name);
    assert.equal(installed.version, locked.version, `Run the pinned npm ci for ${name}`);
    entries.set(name, path);
    for (const dependency of Object.keys({ ...locked.dependencies, ...locked.peerDependencies })) add(dependency);
  };
  dependencies.forEach(add);
  return [...entries.values()].sort();
}

export function packageLambda(destination, appFiles, dependencies) {
  assert.equal(process.versions.node.split(".")[0], "24", "Use the pinned V4 Node.js 24 runtime");
  const output = resolve(destination);
  assert.match(output, /\.zip$/i);
  assert.ok(!existsSync(output), "Use a new path for the reviewed archive");
  mkdirSync(dirname(output), { recursive: true });
  const packages = runtimePackages(dependencies);
  const tempRoot = resolve(tmpdir());
  const stage = mkdtempSync(join(tempRoot, "shelfstate-lambda-"));
  try {
    for (const path of [...appFiles, ...packages]) {
      const targetPath = join(stage, path);
      mkdirSync(dirname(targetPath), { recursive: true });
      cpSync(join(v4, path), targetPath, {
        recursive: true,
        filter: source => {
          const stats = lstatSync(source);
          assert.ok(stats.isFile() || stats.isDirectory(), "Package inputs must be regular files or directories");
          return true;
        },
      });
    }
    const inputs = ["backend", "contracts", "node_modules"];
    const [program, args] = process.platform === "win32"
      ? ["tar.exe", ["-a", "-cf", output, ...inputs]]
      : ["zip", ["-q", "-X", "-r", output, ...inputs]];
    execFileSync(program, args, { cwd: stage, stdio: "inherit" });
    const bytes = readFileSync(output);
    assert.ok(bytes.length < 50 * 1024 * 1024, "Unexpected Lambda ZIP size");
    return { file: output, bytes: bytes.length, sha256: hash(bytes), runtimePackages: packages.length };
  } finally {
    assert.ok(stage.startsWith(`${tempRoot}${sep}shelfstate-lambda-`) && dirname(stage) === tempRoot);
    rmSync(stage, { recursive: true, force: true });
  }
}

export function packageAuthLambda(destination) {
  return packageLambda(destination, appFiles, dependencies);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length, 3, "Pass the output ZIP path");
  console.log(JSON.stringify(packageAuthLambda(process.argv[2])));
}
