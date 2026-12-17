// Run against a packaged Windows directory, without importing the development checkout.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const kit = process.env.FASTCTX_KIT_DIR || fileURLToPath(new URL("../dist/fastctx-kit/", import.meta.url));
const sdk = join(kit, "memory/node_modules/@modelcontextprotocol/sdk/dist/esm/client");
const { Client } = await import(pathToFileURL(join(sdk, "index.js")));
const { StdioClientTransport } = await import(pathToFileURL(join(sdk, "stdio.js")));

test("单入口跨连接完成文件、记忆、进度、并发冲突和历史恢复", { timeout: 60000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "fastctx-kit-test-"));
  const root = join(dir, "sample 项目");
  const file = join(root, "rate.js");
  mkdirSync(root);
  writeFileSync(file, "export const rate = 23;\n");
  const clients = [];
  const stats = join(dir, "stats");
  const indexes = join(dir, "indexes");
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    if (dir.startsWith(join(tmpdir(), "fastctx-kit-test-"))) rmSync(dir, { recursive: true, force: true });
  });
  async function connect() {
    const client = new Client({ name: "kit-test", version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: join(kit, "node.exe"), args: [join(kit, "serve.mjs")], cwd: root,
      env: { MEMORY_MANAGER_DIR: join(dir, "isolated"), FASTCTX_KIT_STATS_DIR: stats, FASTCTX_KIT_INDEX_DIR: indexes }, stderr: "pipe",
    }));
    assert.equal(client.getServerVersion().name, "fastctx-kit");
    assert.equal(client.getServerVersion().version, "0.3.0");
    const { tools } = await client.listTools();
    assert.equal(tools.find(tool => tool.name === "inspect_local_file").inputSchema.properties.includeMemory.default, true);
    const names = tools.map(tool => tool.name);
    assert.equal(new Set(names).size, names.length);
    for (const name of [
      "grep", "glob", "replace", "inspect_local_file", "project_context", "memory_context", "memory_search",
      "memory_read", "memory_save", "memory_audit", "memory_review_changes", "memory_delete",
      "memory_restore", "memory_handoff", "memory_handoff_save",
    ]) assert.ok(names.includes(name), name);
    return (name, args) => client.callTool({ name, arguments: args });
  }
  const first = await connect();
  assert.equal((await first("memory_audit", {})).structuredContent.total, 0);
  const name = "trial::Feature-Rate";
  const created = await first("memory_save", {
    project: "trial", name, keywords: ["rate"], content: "pricing rule", type: "Feature",
    metadata: { projectRoot: root, files: ["rate.js"], summary: "Rate summary" }, refreshSources: true,
  });
  const v1 = created.structuredContent.revision;
  const read = () => first("inspect_local_file", { file_path: file });
  for (const args of [{ file_path: file }, { files: [{ path: file }] }]) {
    const plain = await first("inspect_local_file", { ...args, includeMemory: false });
    assert.equal(plain.content.length, 1);
    assert.match(plain.content[0].text, /rate = 23/);
  }
  assert.match((await read()).content[0].text, /Rate summary/);
  assert.doesNotMatch((await read()).content[0].text, /Rate summary/);
  const original = (await first("memory_read", { name })).structuredContent.content;
  assert.match(original, /^pricing rule/);
  const snapshot = join(indexes, readdirSync(indexes)[0]);
  assert.doesNotMatch(readFileSync(snapshot, "utf8"), /rate\.js|pricing rule|Feature-Rate|sample 项目/);
  const key = { project: "trial", task: "rate" };
  await first("memory_handoff_save", { ...key, progress: "first pass", next: "review" });
  const second = await connect();
  const resumed = await second("project_context", key);
  assert.match(resumed.content[0].text, /first pass/);
  assert.match(resumed.content[0].text, /Rate summary/);
  assert.equal((await second("memory_handoff", key)).structuredContent.next, "review");
  assert.equal((await second("inspect_local_file", { file_path: file })).content.length, 1);
  const broken = JSON.parse(readFileSync(snapshot, "utf8"));
  delete broken.records[0][1].paths;
  broken.checksum = createHash("sha256").update(JSON.stringify(broken.records)).digest("hex");
  writeFileSync(snapshot, JSON.stringify(broken));
  const third = await connect();
  const search = await third("memory_search", { project: "trial", query: "rate" });
  assert.equal(search.structuredContent.results[0].name, name);
  assert.equal((await third("inspect_local_file", { file_path: file })).content.length, 1);
  assert.ok(JSON.parse(readFileSync(snapshot, "utf8")).records[0][1].paths.length);
  writeFileSync(file, "export const rate = 77; // changed");
  assert.match((await third("inspect_local_file", { file_path: file })).content[0].text, /源码有变/);
  const update = await second("memory_save", { name, expectedRevision: v1, sections: { Details: "changed" } });
  const v2 = update.structuredContent.revision;
  const stale = await first("memory_save", { name, expectedRevision: v1, sections: { Details: "stale" } });
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /REVISION_CONFLICT/);
  const restored = await first("memory_restore", { name, expectedRevision: v2, revision: v1 });
  assert.equal(restored.structuredContent.revision, v1);
  assert.match((await second("memory_read", { name, revision: v2 })).structuredContent.content, /changed/);
  assert.equal((await second("memory_read", { name })).structuredContent.content, original);
  const output = execFileSync(join(kit, "node.exe"), [join(kit, "serve.mjs"), "--stats"], {
    env: { ...process.env, FASTCTX_KIT_STATS_DIR: stats }, windowsHide: true, encoding: "utf8",
  });
  const rows = JSON.parse(output);
  const reads = rows.find(row => row.tool === "inspect_local_file");
  assert.equal(reads.calls, 7);
  assert.equal(reads.hits, 5);
  assert.equal(reads.omitted, 3);
  assert.equal(reads.indexBuilds, 3);
  assert.ok(reads.avgIndexMs > 0);
  assert.equal(rows.find(row => row.tool === "startup").calls, 3);
  assert.ok(rows.find(row => row.tool === "memory_search").avgSearchMs > 0);
  assert.equal(rows.find(row => row.tool === "memory_save").errors, 1);
  for (const f of readdirSync(stats)) assert.match(readFileSync(join(stats, f), "utf8"), /^[0-9\t\n]+$/);
});
