import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "memory-links-quality-"));
const memoryDir = path.join(sandbox, "memory");
process.env.MEMORY_MANAGER_DIR = memoryDir;
const coreUrl = new URL("../memory-core.js", import.meta.url).href;
const { auditMemories, deleteEntity, linkedMemories, readMemory, saveEntity } = await import(coreUrl);

after(() => {
  if (!path.resolve(sandbox).startsWith(path.join(os.tmpdir(), "memory-links-quality-"))) throw new Error("Unexpected cleanup path");
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}
function setupProject(project, sub = project) {
  const root = path.join(sandbox, sub);
  fs.mkdirSync(root, { recursive: true });
  const overview = `${project}::Architecture-Overview`;
  saveEntity({ name: overview, project, type: "Architecture", keywords: [project], content: `# ${project}\n\n项目总览。`, metadata: { role: "overview", projectRoot: root } });
  return { root, overview };
}
function save(project, local, content, metadata = {}, extra = {}) {
  const name = `${project}::${local}`;
  saveEntity({ name, project, type: "Feature", keywords: [local], content, metadata, ...extra });
  return name;
}
const linkedNames = files => linkedMemories(files).map(item => item.name).sort();
const snapshotDir = (dir, base = dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const full = path.join(dir, entry.name);
  return entry.isDirectory() ? snapshotDir(full, base) : [[path.relative(base, full), fs.readFileSync(full, "utf8")]];
}).sort((a, b) => a[0].localeCompare(b[0]));

test("linkedMemories 反向索引区分同名异目录、忽略相对路径并隔离多任务与多项目", () => {
  const p1 = setupProject("isoA"), p2 = setupProject("isoB");
  const a1 = writeFile(p1.root, "a/index.js", "export const v = 'a1';\n");
  const b1 = writeFile(p1.root, "b/index.js", "export const v = 'b1';\n");
  const a2 = writeFile(p2.root, "a/index.js", "export const v = 'a2';\n");
  const t1 = save("isoA", "Feature-TaskOne", "项目一任务一说明。", { files: ["a/index.js"] });
  const t1b = save("isoA", "Feature-TaskShared", "项目一共享文件说明。", { files: ["a/index.js"] });
  const t2 = save("isoA", "Feature-TaskTwo", "项目一任务二说明。", { files: ["b/index.js"] });
  const t3 = save("isoB", "Feature-TaskOne", "项目二任务一说明。", { files: ["a/index.js"] });
  assert.deepEqual(linkedNames([a1]), [t1, t1b].sort());
  assert.deepEqual(linkedNames([b1]), [t2]);
  assert.deepEqual(linkedNames([a2]), [t3]);
  assert.deepEqual(linkedNames([b1, a2]), [t2, t3].sort());
  assert.deepEqual(linkedMemories(["a/index.js", "index.js", "./b/index.js"]), []);
});

test("同进程新增关联、改路径、切换 projectRoot、改源码重核对以及弃用删除不残留", () => {
  const { root: rootA, overview } = setupProject("live", "live-a");
  const rootB = path.join(sandbox, "live-b");
  const aV1 = writeFile(rootA, "src/v1.js", "export const x = 1;\n");
  const aV2 = writeFile(rootA, "src/v2.js", "export const x = 2;\n");
  const bV2 = writeFile(rootB, "src/v2.js", "export const x = 2;\n");
  const bNext = writeFile(rootB, "src/next.js", "export const y = 1;\n");
  assert.deepEqual(linkedNames([aV1]), []);
  const flow = save("live", "Feature-Flow", "流程约定。", { files: ["src/v1.js"] }, { refreshSources: true });
  assert.deepEqual(linkedNames([aV1]), [flow]);
  saveEntity({ name: flow, expectedRevision: readMemory(flow).revision, metadata: { files: ["src/v2.js"] }, refreshSources: true });
  assert.deepEqual([linkedNames([aV1]), linkedNames([aV2])], [[], [flow]]);
  saveEntity({ name: overview, expectedRevision: readMemory(overview).revision, metadata: { role: "overview", projectRoot: rootB } });
  assert.deepEqual([linkedNames([aV2]), linkedNames([bV2])], [[], [flow]]);
  assert.equal(linkedMemories([bV2])[0].sources[0].status, "unchanged");
  fs.writeFileSync(bV2, "export const x = 200; // changed\n");
  assert.equal(linkedMemories([bV2])[0].sources[0].status, "changed");
  const next = save("live", "Feature-Next", "替代流程。", { files: ["src/next.js"] });
  saveEntity({ name: flow, expectedRevision: readMemory(flow).revision, status: "deprecated", replacement: next });
  assert.deepEqual([linkedNames([bV2]), linkedNames([bNext])], [[], [next]]);
  assert.equal(deleteEntity(next), true);
  assert.deepEqual(linkedNames([bNext]), []);
});

test("另一进程原子修改关联后，当前进程下次读取立即可见", () => {
  const { root } = setupProject("cross");
  const oldFile = writeFile(root, "src/old.js", "export const a = 1;\n");
  const newFile = writeFile(root, "src/new.js", "export const b = 2;\n");
  const target = save("cross", "Feature-Cross", "跨进程初始约定。", { files: ["src/old.js"] });
  assert.deepEqual([linkedNames([oldFile]), linkedNames([newFile])], [[target], []]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined));
  const script = `const core = await import(${JSON.stringify(coreUrl)});
const cur = core.readMemory(${JSON.stringify(target)});
core.saveEntity({ name: ${JSON.stringify(target)}, expectedRevision: cur.revision, metadata: { files: ["src/new.js"] } });`;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...env, MEMORY_MANAGER_DIR: memoryDir }, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  assert.deepEqual([linkedNames([oldFile]), linkedNames([newFile])], [[], [target]]);
});

test("同一个项目的目录链接和真实路径都能关联，旧总览不参与来源核对", () => {
  const { root: old, overview } = setupProject("alias", "old-root");
  writeFile(old, "src/file.js", "old");
  const real = path.join(sandbox, "real-root");
  const file = writeFile(real, "src/file.js", "new");
  const alias = path.join(sandbox, "alias-root");
  fs.symlinkSync(real, alias, process.platform === "win32" ? "junction" : "dir");
  const next = "alias::Architecture-Current";
  saveEntity({ name: overview, expectedRevision: readMemory(overview).revision, status: "deprecated", replacement: next });
  saveEntity({ name: next, project: "alias", type: "Architecture", content: "新总览", keywords: ["current"], metadata: { role: "overview", projectRoot: alias } });
  const name = save("alias", "Feature-File", "目录链接验证", { files: ["src/file.js"] }, { refreshSources: true });
  assert.deepEqual(linkedNames([file]), [name]);
  assert.deepEqual(linkedNames([path.join(alias, "src/file.js")]), [name]);
  assert.equal(linkedMemories([file])[0].sources[0].status, "unchanged");
  assert.deepEqual(auditMemories({ project: "alias" }).issues.changedSources, []);
});

test("auditMemories 识别重复正文、别名冲突与过期断言，不写记忆且不跨项目比较", () => {
  const { root: rootA } = setupProject("auditA");
  setupProject("auditB");
  const staleFile = writeFile(rootA, "src/stale.js", "export const ok = 1;\n");
  writeFile(rootA, "src/fresh.js", "export const ok = 1;\n");
  const dupBody = "# 投稿校验\n\n## 当前约定\n投稿前必须校验文章标题、摘要和作者姓名，且草稿清空字段统一传 null。\n";
  const dup1 = save("auditA", "Feature-DupOne", dupBody), dup2 = save("auditA", "Feature-DupTwo", dupBody);
  const dupOther = save("auditB", "Feature-DupOther", dupBody);
  const alias1 = save("auditA", "Feature-AliasOne", "订单同步主流程说明，与重试队列配合使用。", { aliases: ["Order-Sync"] });
  const alias2 = save("auditA", "Feature-AliasTwo", "订单对账回调处理说明，独立于主同步流程。", { aliases: ["order sync"] });
  const aliasOther = save("auditB", "Feature-AliasOther", "项目二订单归档流程说明，不参与项目一同步。", { aliases: ["order sync"] });
  const stale = save("auditA", "Feature-StaleClaim", "# 导出任务\n\n导出重试补偿逻辑待验收，上线前需复核结果。\n", { files: ["src/stale.js"] }, { refreshSources: true });
  const fresh = save("auditA", "Feature-FreshClaim", "# 导入任务\n\n导入校验提示文案待验收，目前源码未变更。\n", { files: ["src/fresh.js"] }, { refreshSources: true });
  const normal = save("auditA", "Feature-NormalChanged", "# 平均评分\n\n平均评分统一保留两位小数。\n", { files: ["src/stale.js"] }, { refreshSources: true });
  const shared = ["提交之前校验来源单据是否存在。", "审批通过以后才能继续同步业务数据。", "处理失败后必须显示错误原因。"];
  const mixed = save("auditA", "Feature-Mixed", [...shared, "TODO: 下载待验收"].join("\n"), { summary: "导出已完成", files: ["src/stale.js"] }, { refreshSources: true });
  save("auditA", "Feature-Workflow", "订单状态机流转：待处理 -> 待确认 -> 已完成");
  const similar = save("auditA", "Feature-Peer", [...shared, "已验收"].join("\n"));
  save("auditA", "Feature-Partial", shared.slice(0, 2).join("\n"));
  save("auditB", "Feature-Other", shared.join("\n"));
  fs.writeFileSync(staleFile, "export const ok = 200; // modified\n");
  const before = snapshotDir(memoryDir);
  const resA = auditMemories({ project: "auditA" }), resB = auditMemories({ project: "auditB" }), resAll = auditMemories({ project: "*" });
  assert.deepEqual(snapshotDir(memoryDir), before);
  assert.equal(resAll.issues.similarContent.length, 1);
  assert.ok([mixed, similar].every(name => resAll.issues.similarContent[0].includes(name)));
  assert.equal(resA.issues.mixedStatus.length, 1);
  assert.ok(resA.issues.staleClaims.some(item => item.includes(mixed)));
  assert.ok(resA.issues.mixedStatus[0].includes(mixed));
  for (const key of ["duplicateContent", "aliasConflicts", "staleClaims"]) {
    assert.ok(Array.isArray(resA.issues[key]) && resA.issues[key].every(item => typeof item === "string"));
  }
  assert.ok(resA.issues.duplicateContent.some(item => item.includes(dup1)) && resA.issues.duplicateContent.some(item => item.includes(dup2)) && resA.issues.duplicateContent.every(item => !item.includes(dupOther)));
  assert.ok(resA.issues.aliasConflicts.some(item => item.includes(alias1)) && resA.issues.aliasConflicts.some(item => item.includes(alias2)) && resA.issues.aliasConflicts.every(item => !item.includes(aliasOther)));
  assert.ok(resA.issues.staleClaims.some(item => item.includes(stale)) && resA.issues.staleClaims.every(item => !item.includes(fresh) && !item.includes(normal)));
  assert.deepEqual([resB.issues.duplicateContent, resB.issues.aliasConflicts, resB.issues.staleClaims], [[], [], []]);
  assert.ok(resAll.issues.duplicateContent.every(item => !item.includes(dupOther)) && resAll.issues.aliasConflicts.every(item => !item.includes(aliasOther)));
});
