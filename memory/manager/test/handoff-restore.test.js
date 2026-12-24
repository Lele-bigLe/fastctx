import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "memory-handoff-"));
const memoryDir = path.join(sandbox, "memory");
process.env.MEMORY_MANAGER_DIR = memoryDir;
const coreUrl = new URL("../memory-core.js", import.meta.url).href;
const {
  completeHandoff, listHandoffs, parseIndex, readHandoff, readMemory,
  restoreMemory, saveEntity, saveHandoff, searchMemories,
} = await import(coreUrl);

after(() => {
  if (!path.resolve(sandbox).startsWith(path.join(os.tmpdir(), "memory-handoff-"))) throw new Error("Unexpected cleanup path");
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function runInChild(code) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined));
  const script = `const core = await import(${JSON.stringify(coreUrl)});\n${code}`;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...env, MEMORY_MANAGER_DIR: memoryDir }, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  }));
}

test("跨进程交接、版本冲突、完成后可查但默认隐藏且不进入搜索", () => {
  assert.equal(readHandoff({ project: "alpha", task: "auth" }), null);
  const v1 = saveHandoff({ project: "alpha", task: "auth", progress: "完成登录校验 handoffOnlyToken9911", next: "补充刷新令牌测试", files: ["src/auth.js"] });
  assert.equal(v1.project, "alpha");
  assert.equal(v1.task, "auth");
  assert.equal(v1.status, "active");
  assert.deepEqual(v1.files, ["src/auth.js"]);
  assert.ok(v1.revision);
  assert.match(v1.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.throws(() => saveHandoff({ project: "alpha", task: "auth", progress: "缺版本更新", next: "忽略" }));

  const child = runInChild(`
    const current = core.readHandoff({ project: "alpha", task: "auth" });
    const updated = core.saveHandoff({
      project: "alpha", task: "auth", progress: "跨进程接力 handoffChildToken9911",
      next: "合并回归用例", files: ["src/auth.js", "src/token.js"], expectedRevision: current.revision,
    });
    console.log(JSON.stringify({ current, updated }));
  `);
  assert.equal(child.current.revision, v1.revision);
  assert.equal(child.current.progress, v1.progress);
  assert.notEqual(child.updated.revision, v1.revision);

  const v2 = readHandoff({ project: "alpha", task: "auth" });
  assert.equal(v2.revision, child.updated.revision);
  assert.equal(v2.progress, "跨进程接力 handoffChildToken9911");
  assert.deepEqual(v2.files, ["src/auth.js", "src/token.js"]);
  assert.throws(() => saveHandoff({ project: "alpha", task: "auth", progress: "旧版本", next: "无", expectedRevision: v1.revision }), { code: "REVISION_CONFLICT" });
  assert.throws(() => completeHandoff({ project: "alpha", task: "auth", expectedRevision: v1.revision }), { code: "REVISION_CONFLICT" });
  assert.deepEqual(searchMemories("handoffOnlyToken9911", { project: "alpha" }), []);
  assert.deepEqual(searchMemories("handoffChildToken9911", { project: "*" }), []);

  const completed = completeHandoff({ project: "alpha", task: "auth", expectedRevision: v2.revision });
  assert.equal(completed.status, "completed");
  assert.equal(readHandoff({ project: "alpha", task: "auth" }).status, "completed");
  assert.ok(!listHandoffs({ project: "alpha" }).some(item => item.task === "auth"));
  assert.ok(listHandoffs({ project: "alpha", includeCompleted: true }).some(item => item.task === "auth" && item.status === "completed"));
});

test("同项目不同任务与不同项目同任务彼此隔离", () => {
  const alphaBilling = saveHandoff({ project: "alpha", task: "billing", progress: "对账中", next: "核对税率" });
  const alphaSync = saveHandoff({ project: "alpha", task: "sync", progress: "同步队列", next: "重试策略", files: ["src/sync.js"] });
  saveHandoff({ project: "beta", task: "auth", progress: "Beta鉴权", next: "补单测" });
  assert.deepEqual(alphaBilling.files, []);
  assert.deepEqual(listHandoffs({ project: "alpha" }).map(item => item.task).sort(), ["billing", "sync"]);
  assert.deepEqual(listHandoffs({ project: "beta" }).map(item => item.task), ["auth"]);
  assert.equal(readHandoff({ project: "beta", task: "auth" }).progress, "Beta鉴权");
  completeHandoff({ project: "alpha", task: "sync", expectedRevision: alphaSync.revision });
  assert.deepEqual(listHandoffs({ project: "alpha" }).map(item => item.task), ["billing"]);
  assert.equal(readHandoff({ project: "beta", task: "auth" }).status, "active");
});

test("restoreMemory 恢复历史正文、保留当前索引字段与被替换版本，并拒绝异常恢复", () => {
  const name = "alpha::Note-RestoreTarget";
  saveEntity({ name, content: "# 恢复测试\n\n## 当前约定\n第一版正文\n", keywords: ["restore", "v1"], type: "Note", project: "alpha" });
  const v1 = readMemory(name);
  saveEntity({ name, expectedRevision: v1.revision, content: "# 恢复测试\n\n## 当前约定\n第二版正文\n", keywords: ["restore", "v2", "kept"], type: "Fix" });
  const v2 = readMemory(name);

  const restored = restoreMemory({ name, revision: v1.revision, expectedRevision: v2.revision });
  assert.equal(restored.name, name);
  assert.equal(restored.revision, v1.revision);
  assert.ok(typeof restored.action === "string" && restored.action.length > 0);
  const current = readMemory(name);
  assert.equal(current.content, v1.content);
  assert.equal(current.type, "Fix");
  assert.equal(parseIndex().find(row => row.name === name).keywords, "restore,v2,kept");
  const replaced = readMemory(name, v2.revision);
  assert.equal(replaced.found, true);
  assert.equal(replaced.historical, true);
  assert.equal(replaced.content, v2.content);

  assert.throws(() => restoreMemory({ name, revision: "0".repeat(64), expectedRevision: current.revision }));
  assert.throws(() => restoreMemory({ name, expectedRevision: current.revision }));
  assert.throws(() => restoreMemory({ name, revision: v2.revision }));
  assert.throws(() => restoreMemory({ name, revision: v2.revision, expectedRevision: v2.revision }), { code: "REVISION_CONFLICT" });
  assert.equal(readMemory(name).content, v1.content);
});
