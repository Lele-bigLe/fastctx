import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createContext } from "./context.mjs";

function topic(name, files, status = "unchanged", revision = "1") {
  return {
    name, project: "sample", revision, role: "direct", summary: "示例内容".repeat(35),
    reasons: ["文件匹配"], sectionNames: [], sources: files.map(path => ({ path, status })),
  };
}

test("按记忆去重，切换关联文件不误报，来源或版本变化重新提示", () => {
  let state = "unchanged", revision = "1";
  const ctx = createContext({ linkedMemories: files => [topic("A", files, state, revision)] });
  function read(file) {
    const result = { content: [{ type: "text", text: "1\ttext\n(Complete)" }] };
    ctx.annotate({ file_path: path.resolve(file) }, result);
    assert.equal(result.content.at(-1).text, "1\ttext\n(Complete)");
    return result.content.length > 1 ? result.content[0].text : "";
  }
  assert.match(read("a"), /关联记忆/);
  assert.equal(read("b"), "");
  assert.equal(read("a"), "");
  state = "changed";
  assert.match(read("a"), /有变化.*源码有变/);
  assert.equal(read("a"), "");
  revision = "2";
  assert.match(read("a"), /有变化/);
  state = "unchanged";
  assert.match(read("a"), /有变化/);
});

test("主动查询覆盖同版文件提示，源码状态变化后重新提示", () => {
  const file = path.resolve("one.js");
  let status = "unchanged";
  const ctx = createContext({
    buildMemoryContext: () => ({ entries: [topic("one", [file])], omitted: [] }),
    linkedMemories: () => [topic("one", [file], status)],
  });
  ctx.project({ project: "sample", task: "one" });
  ctx.observe("memory_search", { project: "sample" }, { results: [topic("one", [])] });
  for (const [state, count] of [["unchanged", 1], ["changed", 2], ["unchanged", 2]]) {
    status = state;
    const result = { content: [{ type: "text", text: "1\tx" }] };
    ctx.annotate({ file_path: file }, result);
    assert.equal(result.content.length, count);
  }
});

test("先见变化再看正常文件不重发，项目里展示过的全局主题也覆盖文件提示", () => {
  const entry = topic("shared", ["a"], "changed");
  entry.project = "global";
  const ctx = createContext({
    buildMemoryContext: () => ({ entries: [entry], omitted: [] }),
    linkedMemories: () => [entry],
  });
  function read() {
    const result = { content: [{ type: "text", text: "1\tx" }] };
    ctx.annotate({ file_path: path.resolve("demo.js") }, result);
    return result.content.length;
  }
  ctx.project({ project: "sample", task: "shared" });
  assert.equal(read(), 1);
  entry.sources = [{ path: "b", status: "unchanged" }];
  assert.equal(read(), 1);
  entry.sources = [{ path: "c", status: "unverified" }];
  assert.equal(read(), 1);
  entry.sources = [{ path: "b", status: "changed" }];
  assert.equal(read(), 2);
  assert.equal(read(), 1);
  entry.sources = [{ path: "b", status: "unchanged" }];
  const clean = createContext({ buildMemoryContext: () => ({ entries: [], omitted: [] }), linkedMemories: () => [entry] });
  const sharedRead = () => {
    const result = { content: [{ type: "text", text: "1\tx" }] };
    clean.annotate({ file_path: path.resolve("demo.js") }, result);
    return result.content.length;
  };
  assert.equal(sharedRead(), 2);
  assert.equal(sharedRead(), 1);
  clean.project({ project: "sample", refresh: true });
  assert.equal(sharedRead(), 2);
  clean.reset();
  assert.equal(sharedRead(), 2);
});

test("交接摘要受字符预算与版本去重约束，连接独立，完成后隐藏", () => {
  const item = { task: "接力", progress: "已核对", next: "继续核对".repeat(50), revision: "1" };
  const result = { entries: [], omitted: [], handoffs: [item] };
  const core = { buildMemoryContext: () => result };
  const ctx = createContext(core);
  const request = { project: "sample", task: "接力", maxChars: 400 };
  const first = ctx.project(request);
  assert.match(first, /临时交接.*已核对/);
  assert.ok(first.length <= 400);
  assert.match(ctx.project(request), /无变化/);
  assert.equal(createContext(core).project(request), first);
  item.progress = "补充验证";
  item.revision = "2";
  assert.match(ctx.project(request), /补充验证/);
  result.handoffs = [];
  assert.doesNotMatch(ctx.project(request), /补充验证/);
});

test("跨工具只省略同版本的自动提示，历史、章节、截断及新风险信息不被误吞", () => {
  const file = path.resolve("view.js");
  const entry = topic("read", [file]);
  const core = { linkedMemories: () => [entry] };
  function read(ctx) {
    const result = { content: [{ type: "text", text: "1\tx" }] };
    ctx.annotate({ file_path: file }, result);
    return result.content.length;
  }
  for (const [args, extra, count] of [[{}, {}, 1], [{sections:["A"]}, {}, 2], [{}, {contentTruncated:true}, 2], [{}, {historical:true}, 2]]) {
    const ctx = createContext(core);
    ctx.observe("memory_read", args, { ...entry, found: true, ...extra });
    assert.equal(read(ctx), count);
  }
  const ctx = createContext(core);
  ctx.observe("memory_context", { project: "sample" }, { entries: [entry] });
  assert.equal(read(ctx), 1);
  entry.revision = "2";
  assert.equal(read(ctx), 2);
  entry.sources[0].status = "missing";
  ctx.observe("memory_search", { project: "sample" }, { results: [{ ...entry, sources: [] }] });
  assert.equal(read(ctx), 2);
  assert.equal(read(ctx), 1);
});

test("批量读取只关联真正显示的文件，保留错误和分页尾行", () => {
  const file = path.resolve("Demo.js");
  const shown = process.platform === "win32" ? file.toUpperCase() : file;
  const ctx = createContext({ linkedMemories(files) {
    assert.deepEqual(files, [file]);
    return [topic("ok", files)];
  } });
  const body = "=== " + shown + " (lines 1-1 of 2) ===\n1\tt\n=== bad ===\nerror\n(Partial: ...)";
  const result = { content: [{ type: "text", text: body }] };
  ctx.annotate({ files: [file, "bad", "later"].map(path => ({ path })) }, result);
  assert.equal(result.content.length, 2);
  assert.equal(result.content[1].text, body);
});

test("预算外的记忆下一次继续，刷新只重置指定项目，不跨连接", () => {
  const core = { buildMemoryContext: ({ project }) => ({
    entries: ["One", "Two", "Three"].map(name => ({ ...topic(project + "::" + name, []), project })), omitted: [],
  }) };
  const ctx = createContext(core);
  const input = { project: "sample", maxChars: 400 };
  const first = ctx.project(input);
  assert.ok(first.length <= 400 && first.includes("还有"));
  assert.equal(ctx.prepareSave({ name: "sample::One" }).expectedRevision, "1");
  assert.throws(() => ctx.prepareSave({ name: "sample::Three" }), /expectedRevision/);
  assert.equal(createContext(core).project(input), first);
  assert.match(ctx.project(input), /Three/);
  assert.match(ctx.project(input), /无变化/);
  ctx.project({ project: "other", refresh: true });
  assert.match(ctx.project(input), /无变化/);
  assert.equal(ctx.project({ ...input, refresh: true }), first);
  assert.throws(() => ctx.prepareSave({ name: "sample::Three" }), /expectedRevision/);
  assert.equal(ctx.prepareSave({ name: "other::Three" }).expectedRevision, "1");
});

test("历史、截断、跨项目、重置和整篇保存不能盲用连接版本", () => {
  const ctx = createContext({});
  const entry = { ...topic("legacy", []), found: true };
  const partial = { name: entry.name, metadata: { summary: "new" } };
  const missing = () => assert.throws(() => ctx.prepareSave(partial), /expectedRevision/);
  ctx.observe("memory_read", {}, { ...entry, historical: true });
  ctx.observe("memory_read", {}, { ...entry, contentTruncated: true });
  missing();
  ctx.observe("memory_search", { project: "sample" }, { results: [entry] });
  assert.equal(ctx.prepareSave(partial).expectedRevision, "1");
  assert.throws(() => ctx.prepareSave({ ...partial, project: "other" }), /expectedRevision/);
  assert.equal(ctx.prepareSave({ name: entry.name, content: "full" }).expectedRevision, "");
  ctx.observe("memory_restore", partial, {});
  missing();
  ctx.observe("memory_context", { project: "sample" }, { entries: [entry] });
  assert.equal(ctx.prepareSave(partial).expectedRevision, "1");
  ctx.observe("memory_delete", partial, {});
  missing();
  ctx.observe("memory_read", { sections: ["A"] }, entry);
  assert.equal(ctx.prepareSave(partial).expectedRevision, "1");
  ctx.reset();
  missing();
});
