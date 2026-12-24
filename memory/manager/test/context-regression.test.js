import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "memory-context-"));
process.env.MEMORY_MANAGER_DIR = path.join(directory, "memory");
const { buildMemoryContext, readMemory, saveEntity, searchMemories, auditMemories, linkedMemories } = await import("../memory-core.js");
const projectRoot = path.join(directory, "project");
fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
fs.writeFileSync(path.join(projectRoot, "src", "rate.js"), "export const rate = 1;\n");

after(() => {
  if (!directory.startsWith(path.join(os.tmpdir(), "memory-context-"))) throw new Error("Unexpected cleanup path");
  fs.rmSync(directory, { recursive: true, force: true });
});

function create(name, content, metadata = {}, relations) {
  saveEntity({ name: `sample::${name}`, content, keywords: [name], type: "Feature", project: "sample", metadata, relations });
  return `sample::${name}`;
}

test("任务召回按主题过滤噪声，并沿显式关系带出共享约定", () => {
  const rule = create("Config-Submission", "# 保存提交\n\n## 当前约定\n保存与提交互斥。", { role: "rule", aliases: ["保存提交"] });
  const draft = create("Feature-Draft", "# 文章草稿\n\n## 当前约定\n文章清空字段传null。", { role: "feature", aliases: ["文章", "草稿清空"] }, [{ type: "uses_rule", target: rule }]);
  const dark = create("Feature-Dark", "文章页面使用暗色主题。", { role: "feature", aliases: ["暗色主题"] });
  create("Architecture-Project", "# 项目入口\n\n文章与共享约定。", { role: "overview", projectRoot }, [{ type: "contains", target: draft }]);
  const results = searchMemories("文章 草稿清空", { project: "sample" });
  assert.equal(results[0].name, draft);
  assert.ok(!results.some(result => result.name === dark));
  const context = buildMemoryContext({ project: "sample", task: "文章 草稿清空" });
  assert.ok(context.entries.some(entry => entry.name === draft && entry.role === "direct"));
  assert.ok(context.entries.some(entry => entry.name === rule && entry.role === "related"));
  assert.ok(context.connections.some(link => link.from === draft && link.to === rule));
  assert.ok(context.entries.some(entry => entry.role === "overview"));
});

test("文件召回支持绝对路径，并反向找到依赖同一工具的功能", () => {
  const rate = create("Config-Rate", "# 帧率\n\n视频预览的帧率设置。", { role: "rule", aliases: ["帧率"], files: ["src/rate.js"] });
  const pages = ["Player", "Recorder", "Preview"].map(name => create(`Feature-${name}`, `${name}功能`, { role: "feature" }, [{ type: "depends_on", target: rate }]));
  const context = buildMemoryContext({ project: "sample", files: [path.join(projectRoot, "src", "rate.js")] });
  assert.ok(context.entries.some(entry => entry.name === rate && entry.role === "direct"));
  assert.ok(pages.every(name => context.entries.some(entry => entry.name === name)));
  assert.ok(context.connections.filter(link => link.to === rate).length === 3);
});

test("自动关联只按项目内绝对路径，追加别名需版本且不抢占已有别名", () => {
  const name = create("Feature-Links", "文件提示", { projectRoot, files: ["src/hint.js", "../outside.js"], aliases: ["旧名字"] });
  create("Feature-OtherName", "其他功能", { aliases: ["其他名字"] });
  const file = path.join(projectRoot, "src", "hint.js");
  assert.deepEqual(linkedMemories([file]).map(m => m.name), [name]);
  assert.deepEqual(linkedMemories(["hint.js", path.join(projectRoot, "hint.js"), path.join(directory, "outside.js")]), []);
  const expectedRevision = readMemory(name).revision;
  const append = addAliases => saveEntity({ name, expectedRevision, addAliases });
  assert.throws(() => append(["---"]), /文字或数字/);
  assert.throws(() => append(["其他名字"]), /同项目/);
  assert.throws(() => saveEntity({ name, addAliases: ["abc"] }), /expectedRevision/);
  append(["新名字", "旧名字", "newLabel", "New Label"]);
  assert.deepEqual(readMemory(name).metadata.aliases, ["旧名字", "新名字", "newLabel"]);
  assert.equal(searchMemories("new label", { project: "sample" })[0].matchReason, "别名精确匹配");
  assert.throws(() => append(["newer"]), e => e.code === "REVISION_CONFLICT");
});

test("局部更新保留CRLF、其他章节与代码示例，旧revision不能覆盖新内容", () => {
  const original = "# 规则\r\n\r\n## 当前约定\r\n旧内容\r\n\r\n## 其他约定\r\n保留原样\r\n```md\r\n## 示例标题\r\n```\r\n";
  const name = create("Config-Partial", original);
  const before = readMemory(name);
  const suffix = before.content.slice(before.content.indexOf("## 其他约定"));
  saveEntity({ name, expectedRevision: before.revision, sections: { 当前约定: "新内容" } });
  const afterRead = readMemory(name);
  assert.ok(afterRead.content.includes("新内容\r\n"));
  assert.equal(afterRead.content.slice(afterRead.content.indexOf("## 其他约定")), suffix);
  assert.throws(() => saveEntity({ name, expectedRevision: before.revision, sections: { 当前约定: "过期写入" } }), error => error.code === "REVISION_CONFLICT" && error.currentRevision === afterRead.revision);
  assert.equal(readMemory(name).content, afterRead.content);
  assert.equal(readMemory(name, before.revision).content, before.content);
  assert.ok(afterRead.history.some(item => item.revision === before.revision));
  assert.throws(() => saveEntity({ name, sections: { 当前约定: "无版本写入" } }), /expectedRevision/);
  const empty = create("Config-EmptySection", "# 空章节\n\n## 当前约定");
  saveEntity({ name: empty, expectedRevision: readMemory(empty).revision, sections: { 当前约定: "补充内容" } });
  assert.match(readMemory(empty).content, /## 当前约定\n补充内容/);
});

test("来源核对提示真实变化，不能读取越出登记项目的路径", () => {
  const name = "sample::Config-Rate";
  let current = readMemory(name);
  saveEntity({ name, expectedRevision: current.revision, refreshSources: true });
  assert.equal(readMemory(name).sources[0].status, "unchanged");
  fs.writeFileSync(path.join(projectRoot, "src", "rate.js"), "export const rate = 2;\n");
  assert.equal(readMemory(name).sources[0].status, "changed");
  fs.writeFileSync(path.join(directory, "outside.txt"), "outside");
  current = readMemory(name);
  assert.throws(() => saveEntity({ name, expectedRevision: current.revision, metadata: { files: ["../outside.txt"] }, refreshSources: true }), /超出登记项目/);
  assert.equal(readMemory(name).revision, current.revision);
});

test("作用域隔离、旧格式关系与诊断保留明确边界", () => {
  saveEntity({ name: "other::Config-Foreign", content: "草稿清空", keywords: ["草稿清空"], type: "Config", project: "other" });
  const name = create("Feature-LegacyRelations", "# 旧格式\n\nRelations:\n- related_to: sample::Config-Rate\n- related_to: other::Config-Foreign\n- related_to: sample::Missing\n", { aliases: ["旧格式关系"] });
  const context = buildMemoryContext({ project: "sample", task: "旧格式关系" });
  assert.ok(context.entries.some(entry => entry.name === "sample::Config-Rate"));
  assert.ok(context.entries.every(entry => entry.project !== "other"));
  assert.ok(context.warnings.some(item => item.includes("sample::Missing")));
  const audit = auditMemories({ project: "sample" });
  assert.ok(audit.issues.brokenRelations.some(item => item.includes(name)));
  assert.ok(audit.issues.crossProjectRelations.some(item => item.includes("other::Config-Foreign")));
});

test("预算截断可见，弃用内容不被当作当前事实", () => {
  const old = create("Note-Old", "旧关系约定", { aliases: ["旧关系约定"] });
  const next = create("Note-New", "新关系约定", { aliases: ["新关系约定"] });
  saveEntity({ name: old, expectedRevision: readMemory(old).revision, status: "deprecated", replacement: next });
  assert.ok(!searchMemories("旧关系约定", { project: "sample", limit: 20 }).some(item => item.name === old));
  assert.equal(readMemory(old).replacement, next);
  create("Feature-Large", "# 长文\n\n" + "详细说明".repeat(2000), { aliases: ["预算长文"] });
  const context = buildMemoryContext({ project: "sample", task: "预算长文", maxChars: 2000 });
  assert.equal(context.truncated, true);
  assert.ok(context.entries.some(entry => entry.contentTruncated) || context.omitted.length);
});

test("项目总览提到任务关键词时，不把其他模块展开为任务关联", () => {
  create("Architecture-Project", "项目入口包含草稿清空和暗色主题。", { role: "overview", projectRoot, aliases: ["草稿清空"] }, [
    { type: "contains", target: "sample::Feature-Dark" },
    { type: "contains", target: "sample::Feature-Draft" },
  ]);
  const context = buildMemoryContext({ project: "sample", task: "草稿清空" });
  assert.ok(context.entries.some(entry => entry.name === "sample::Architecture-Project" && entry.role === "overview"));
  assert.ok(context.entries.some(entry => entry.name === "sample::Config-Submission"));
  assert.ok(!context.entries.some(entry => entry.name === "sample::Feature-Dark"));
});
