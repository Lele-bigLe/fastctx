import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("STDIO MCP 暴露稳定工具契约并在隔离目录完成读写", async t => {
  const memoryDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-manager-"));
  const serverPath = fileURLToPath(new URL("../server.js", import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { ...env, MEMORY_MANAGER_DIR: memoryDir },
    stderr: "pipe",
  });
  const client = new Client({ name: "memory-manager-test", version: "1.0.0" });
  let concurrentClient;

  t.after(async () => {
    await client.close();
    await concurrentClient?.close();
    fs.rmSync(memoryDir, { recursive: true, force: true });
  });

  await client.connect(transport);
  assert.match(client.getInstructions() || "", /memory_context/);

  const listed = await client.listTools();
  assert.deepEqual(
    listed.tools.map(tool => tool.name).sort(),
    ["memory_audit", "memory_context", "memory_delete", "memory_handoff", "memory_handoff_save", "memory_read", "memory_restore", "memory_review_changes", "memory_save", "memory_search"]
  );

  const name = "sample::Note-McpContract";
  const saved = await client.callTool({
    name: "memory_save",
    arguments: {
      name,
      content: "MCP contract test",
      keywords: ["mcp", "contract"],
      type: "Note",
      project: "sample",
    },
  });
  assert.notEqual(saved.isError, true);
  assert.equal(saved.structuredContent?.action, "created");
  assert.equal(saved.structuredContent?.name, name);
  assert.match(saved.structuredContent?.revision || "", /^[a-f0-9]{64}$/);

  const searched = await client.callTool({
    name: "memory_search",
    arguments: { query: "MCP contract", project: "sample" },
  });
  assert.equal(searched.structuredContent?.results?.[0]?.name, name);
  assert.match(searched.structuredContent?.results?.[0]?.excerpt || "", /MCP contract test/);
  assert.match(searched.structuredContent?.results?.[0]?.updatedAt || "", /^\d{4}-\d{2}-\d{2}T/);

  const read = await client.callTool({ name: "memory_read", arguments: { name } });
  assert.equal(read.structuredContent?.content, "MCP contract test");

  const revision = read.structuredContent.revision;
  concurrentClient = new Client({ name: "memory-manager-concurrent-test", version: "1.0.0" });
  await concurrentClient.connect(new StdioClientTransport({
    command: process.execPath, args: [serverPath],
    env: { ...env, MEMORY_MANAGER_DIR: memoryDir }, stderr: "pipe",
  }));
  const updates = await Promise.all([client, concurrentClient].map((writer, index) => writer.callTool({
    name: "memory_save",
    arguments: { name, expectedRevision: revision, sections: { Decision: String(index) }, metadata: { aliases: ["协议检查"], role: "feature" } },
  })));
  assert.equal(updates.filter(result => !result.isError).length, 1);
  assert.match(updates.find(result => result.isError).content[0].text, /REVISION_CONFLICT/);
  const context = await client.callTool({ name: "memory_context", arguments: { project: "sample", task: "协议检查" } });
  assert.notEqual(context.isError, true);
  assert.equal(context.structuredContent.entries[0].name, name);
  assert.match(context.structuredContent.entries[0].content, /MCP contract test/);
  assert.match(context.structuredContent.entries[0].content, /## Decision/);
  const historical = await client.callTool({ name: "memory_read", arguments: { name, revision } });
  assert.equal(historical.structuredContent.content, "MCP contract test");
  assert.equal(historical.structuredContent.historical, true);

  const currentRevision = historical.structuredContent.currentRevision;
  const restored = await concurrentClient.callTool({ name: "memory_restore", arguments: { name, revision, expectedRevision: currentRevision } });
  assert.equal(restored.structuredContent?.revision, revision);
  const staleRestore = await client.callTool({ name: "memory_restore", arguments: { name, revision, expectedRevision: currentRevision } });
  assert.match(staleRestore.content[0].text, /REVISION_CONFLICT/);

  const key = { project: "sample", task: "接口联调" };
  const link = "[独立测试](t3-thread://v2/example/thread%3Aexample)";
  const handoff = (client, args) => client.callTool({ name: "memory_handoff_save", arguments: { ...key, ...args } });
  const created = await handoff(client, { progress: "已核对字段", next: "核对提交", threads: [link] });
  const resumed = await concurrentClient.callTool({ name: "memory_handoff", arguments: key });
  assert.equal(resumed.structuredContent.revision, created.structuredContent.revision);
  assert.ok(resumed.content[0].text.includes(link));
  const pendingContext = () => concurrentClient.callTool({ name: "memory_context", arguments: { ...key, includeChanges: false } });
  assert.equal((await pendingContext()).structuredContent.handoffs[0].next, "核对提交");
  const finish = { complete: true, expectedRevision: created.structuredContent.revision };
  assert.equal((await handoff(concurrentClient, finish)).structuredContent.status, "completed");
  assert.deepEqual((await pendingContext()).structuredContent.handoffs, []);
  assert.match((await handoff(client, finish)).content[0].text, /REVISION_CONFLICT/);

  const projectRoot = path.join(memoryDir, "project");
  fs.mkdirSync(projectRoot);
  await client.callTool({ name: "memory_save", arguments: {
    name: "sample::Architecture-Overview", project: "sample", type: "Architecture", keywords: ["overview"], content: "Project overview",
    metadata: { role: "overview", projectRoot },
  } });
  const initial = await client.callTool({ name: "memory_context", arguments: { project: "sample" } });
  assert.equal(initial.structuredContent.reviewQueue.initialized, true);
  fs.writeFileSync(path.join(projectRoot, "new.js"), "new");
  const pending = await concurrentClient.callTool({ name: "memory_context", arguments: { project: "sample", changeLimit: 1, changeOffset: 0 } });
  assert.equal(pending.structuredContent.reviewQueue.initialized, false);
  assert.equal(pending.structuredContent.reviewQueue.total, 1);
  const changes = pending.structuredContent.reviewQueue.changes.map(({ path, revision }) => ({ path, revision }));
  fs.writeFileSync(path.join(projectRoot, "new.js"), "changed");
  const stale = await client.callTool({ name: "memory_review_changes", arguments: { project: "sample", changes } });
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /CHANGE_CONFLICT/);
  const fresh = await client.callTool({ name: "memory_context", arguments: { project: "sample" } });
  const reviewed = await concurrentClient.callTool({ name: "memory_review_changes", arguments: { project: "sample", changes: fresh.structuredContent.reviewQueue.changes.map(({ path, revision }) => ({ path, revision })) } });
  assert.deepEqual(reviewed.structuredContent, { project: "sample", reviewed: ["new.js"] });
  const complete = await client.callTool({ name: "memory_context", arguments: { project: "sample" } });
  assert.equal(complete.structuredContent.reviewQueue.total, 0);

  const deleted = await client.callTool({ name: "memory_delete", arguments: { name } });
  assert.deepEqual(deleted.structuredContent, { deleted: true, name });
});
