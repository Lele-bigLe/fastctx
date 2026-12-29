// Windows offline build. Only ship runtime files; do not copy a checkout, credentials or a memory store.
import { cpSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const source = path.dirname(fileURLToPath(import.meta.url));
const manager = path.join(source, "manager");
const [binary, output = path.resolve(source, "../dist/fastctx-kit")] = process.argv.slice(2);
if (Number(process.versions.node.split(".")[0]) < 22) {
  throw new Error(`Found Node ${process.version}. Use Node 22+ via memory/kit-node.cmd (see memory/README.md).`);
}
if (process.platform !== "win32" || !binary || !output || process.argv.length > 4) {
  throw new Error("Windows Node 22+: node memory/package.mjs <fastctx.exe> [new output directory]");
}
if (execFileSync(binary, ["--version"], { encoding: "utf8", windowsHide: true }).trim() !== "fastctx 0.2.6") {
  throw new Error("Only FastCtx 0.2.6 is supported");
}
if (existsSync(output)) throw new Error("Use a new output directory; existing builds are never overwritten");
// Resolve the installed production tree, including nested versions. Do not copy unrelated packages.
const modules = new Map();
function collect(folder) {
  const pkg = JSON.parse(readFileSync(path.join(manager, folder, "package.json"), "utf8"));
  if (folder) modules.set(folder, pkg.version);
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies })) {
    if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name)) throw new Error("Invalid dependency name");
    let base = folder;
    while (true) {
      const rel = path.join(base, "node_modules", name);
      const dir = path.join(manager, rel);
      if (existsSync(path.join(dir, "package.json"))) {
        if (lstatSync(dir).isSymbolicLink()) throw new Error("Linked dependency: " + rel);
        if (!modules.has(rel)) collect(rel);
        break;
      }
      if (!base) {
        if (!pkg.optionalDependencies?.[name] && !pkg.peerDependenciesMeta?.[name]?.optional) {
          throw new Error(`Missing ${name}. Run npm ci --prefix memory/manager from the repository root.`);
        }
        break;
      }
      base = base.split("node_modules" + path.sep).slice(0, -1).join("node_modules" + path.sep).replace(/[\\/]$/, "");
    }
  }
}
collect("");
// Capture the validated schemas once so file-only sessions need not start the SDK.
process.env.MEMORY_MANAGER_DIR = manager;
const { connectMemoryTools } = await import("./manager/server.js");
const client = await connectMemoryTools();
const { tools } = await client.listTools();
await client.close();
function copy(src, dest) {
  const target = path.join(output, dest);
  mkdirSync(path.dirname(target), { recursive: true });
  copyFileSync(src, target);
}
const nodeLicense = ["NODE-LICENSE", "LICENSE"].map(name => path.join(path.dirname(process.execPath), name)).find(file => existsSync(file));
if (!nodeLicense) throw new Error("The Node.js distribution license is missing");
copy(nodeLicense, "NODE-LICENSE");
copy(process.execPath, "node.exe");
copy(binary, "engine/fastctx.exe");
writeFileSync(path.join(output, "memory-tools.json"), JSON.stringify(tools));
for (const file of ["serve.mjs", "context.mjs", "stats.mjs", "README.md"]) copy(path.join(source, file), file);
for (const file of ["NOTICE", "LICENSE-APACHE", "THIRD_PARTY_LICENSES.md", "THIRD_PARTY_LICENSES_RUST.md"]) {
  copy(path.resolve(source, "..", file), file);
}
for (const file of ["package.json", "memory-core.js", "memory-format.js", "project-changes.js", "server.js"]) {
  copy(path.join(manager, file), path.join("memory", file));
}
const skill = "skills/project-memory/SKILL.md";
copy(path.join(manager, skill), skill);
for (const [name] of modules) {
  const root = path.join(manager, name);
  cpSync(root, path.join(output, "memory", name), {
    recursive: true,
    filter: file => file === root || (!lstatSync(file).isSymbolicLink() && !["node_modules", ".git", ".npmrc", ".env"].includes(path.basename(file))),
  });
}
writeFileSync(path.join(output, "versions.json"), JSON.stringify({ node: process.version, fastctx: "0.2.6", packages: Object.fromEntries(modules) }, null, 2));
writeFileSync(path.join(output, "fastctx-kit.cmd"), '@echo off\r\n"%~dp0node.exe" "%~dp0serve.mjs" %*\r\n');
console.log("FastCtx Kit: " + output);
