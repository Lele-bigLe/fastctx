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
const { version } = JSON.parse(readFileSync(new URL("./manager/package.json", import.meta.url), "utf8"));
const sdk = join(kit, "memory/node_modules/@modelcontextprotocol/sdk/dist/esm/client");
const { Client } = await import(pathToFileURL(join(sdk, "index.js")));
const { StdioClientTransport } = await import(pathToFileURL(join(sdk, "stdio.js")));

test("统计含当天保留 30 个自然日，跨天补清且不清理自定义目录", t => {
  const root = mkdtempSync(join(tmpdir(), "fastctx-kit-retention-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "FastCtxKit", "stats");
  mkdirSync(dir, { recursive: true });
  const keep = ["2024-03-02.tsv", "2023-02-29.tsv", "notes.tsv", "2022-01-01.tsv.bak"];
  const files = ["2024-02-29.tsv", "2024-03-01.tsv", ...keep];
  for (const name of files) writeFileSync(join(dir, name), "2\t1\t2\t0\t0\t0\t0\n");
  const script = `
    import { record } from "./stats.mjs";
    import { mock } from "node:test";
    import { readdirSync } from "node:fs";
    import { join } from "node:path";
    const dir = join(process.env.LOCALAPPDATA, "FastCtxKit", "stats");
    mock.timers.enable({ apis: ["Date"], now: new Date(2024, 2, 30, 12) });
    for (let i = 0; i < 2; i++) {
      record({ name: "glob", start: performance.now(), linked: 0, omitted: 0 }, { content: [] });
      console.log(JSON.stringify(readdirSync(dir).sort()));
      mock.timers.tick(86400000);
    }
  `;
  function run(custom) {
    const out = execFileSync(join(kit, "node.exe"), ["--input-type=module", "-e", script], {
      cwd: kit, encoding: "utf8", windowsHide: true, env: { ...process.env, LOCALAPPDATA: root,
        FASTCTX_KIT_STATS: "1", FASTCTX_KIT_STATS_DIR: custom ? dir : "" },
    });
    return out.trim().split(/\r?\n/).map(line => JSON.parse(line));
  }
  const days = ["2024-03-30.tsv", "2024-03-31.tsv"];
  assert.deepEqual(run(true)[1], [...files, ...days].sort());
  const [first, second] = run(false);
  assert.deepEqual(first, ["2024-03-01.tsv", ...keep, ...days].sort());
  assert.deepEqual(second, [...keep, ...days].sort());
});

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
      // Windows may keep the shared engine alive after the test closes its clients.
      command: join(kit, "node.exe"), args: [join(kit, "serve.mjs")], cwd: kit,
      env: { MEMORY_MANAGER_DIR: join(dir, "isolated"), FASTCTX_KIT_STATS_DIR: stats, FASTCTX_KIT_INDEX_DIR: indexes }, stderr: "pipe",
    }));
    assert.equal(client.getServerVersion().name, "fastctx-kit");
    assert.equal(client.getServerVersion().version, version);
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

test("隐式版本局部保存、跨连接冲突与多查询去重检索", { timeout: 90000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "fastctx-kit-test-"));
  const root = join(dir, "workspace");
  const ledgerFile = join(root, "ledger.js");
  const billingFile = join(root, "billing.js");
  const alphaFile = join(root, "alpha.js");
  const betaFile = join(root, "beta.js");
  const gammaFile = join(root, "gamma.js");
  const deltaFile = join(root, "delta.js");
  mkdirSync(root);
  writeFileSync(ledgerFile, "export const ledger = 1;\n");
  writeFileSync(billingFile, "export const billing = 2;\n");
  writeFileSync(alphaFile, "export function calcTaxRate() { return 0.13; }\n");
  writeFileSync(betaFile, "export function sync_invoice_batch() { return true; }\n");
  writeFileSync(gammaFile, "export function dispatchLedgerEvent() { return true; }\n");
  writeFileSync(deltaFile, "export function calcOtherRate() { return 0.05; }\n");
  const clients = [];
  const stats = join(dir, "stats");
  const indexes = join(dir, "indexes");
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    if (dir.startsWith(join(tmpdir(), "fastctx-kit-test-"))) rmSync(dir, { recursive: true, force: true });
  });
  async function connect() {
    const client = new Client({ name: "kit-test-v032", version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: join(kit, "node.exe"), args: [join(kit, "serve.mjs")], cwd: kit,
      env: { MEMORY_MANAGER_DIR: join(dir, "isolated"), FASTCTX_KIT_STATS_DIR: stats, FASTCTX_KIT_INDEX_DIR: indexes }, stderr: "pipe",
    }));
    assert.equal(client.getServerVersion().name, "fastctx-kit");
    const call = (name, args) => client.callTool({ name, arguments: args });
    call.listTools = () => client.listTools();
    return call;
  }

  const setup = await connect();
  const ledgerName = "trial::Feature-Ledger";
  const billingName = "trial::Feature-Billing";
  const l1 = (await setup("memory_save", {
    project: "trial", name: ledgerName, keywords: ["ledger", "posting"], type: "Feature",
    content: "ledger overview\n\n## Rules\ninitial ledger rule\n",
    metadata: { projectRoot: root, files: ["ledger.js"], summary: "Ledger summary" }, refreshSources: true,
  })).structuredContent.revision;
  const b1 = (await setup("memory_save", {
    project: "trial", name: billingName, keywords: ["billing", "invoice"], type: "Feature",
    content: "billing overview\n\n## Rules\ninitial billing rule\n",
    metadata: { projectRoot: root, files: ["billing.js"], summary: "Billing summary" }, refreshSources: true,
  })).structuredContent.revision;

  const alphaName = "searchlab::Ident-Alpha";
  const betaName = "searchlab::Ident-Beta";
  const gammaName = "searchlab::Ident-Gamma";
  const deltaName = "searchlab::File-Delta";
  for (const seed of [
    {
      name: alphaName, keywords: ["alpha", "calcTaxRate"],
      content: "Alpha tax engine calls calcTaxRate for regional rounding.\n",
      files: ["alpha.js"], summary: "Alpha calcTaxRate summary",
    },
    {
      name: betaName, keywords: ["beta", "sync_invoice_batch"],
      content: "Beta scheduler runs sync_invoice_batch nightly.\n",
      files: ["beta.js"], summary: "Beta sync_invoice_batch summary",
    },
    {
      name: gammaName, keywords: ["gamma", "dispatchLedgerEvent"],
      content: "Gamma pipeline emits dispatchLedgerEvent on commit.\n",
      files: ["gamma.js"], summary: "Gamma dispatchLedgerEvent summary",
    },
    {
      name: deltaName, keywords: ["delta", "settlement"],
      content: "Delta settlement adapter uses calcOtherRate without tax identifier.\n",
      files: ["delta.js"], summary: "Delta file summary",
    },
  ]) {
    const saved = await setup("memory_save", {
      project: "searchlab", name: seed.name, keywords: seed.keywords, type: "Feature", content: seed.content,
      metadata: { projectRoot: root, files: seed.files, summary: seed.summary }, refreshSources: true,
    });
    assert.notEqual(saved.isError, true, saved.content?.[0]?.text);
  }

  // 1. project_context 后同连接省略 expectedRevision 局部更新及连续保存
  const connProject = await connect();
  const projectHint = await connProject("project_context", { project: "trial", task: "ledger" });
  assert.match(projectHint.content[0].text, /Ledger summary/);
  const lSave1 = await connProject("memory_save", {
    name: ledgerName, sections: { Rules: "updated via project_context" },
  });
  assert.notEqual(lSave1.isError, true, lSave1.content?.[0]?.text);
  assert.equal(lSave1.structuredContent.action, "updated");
  const l2 = lSave1.structuredContent.revision;
  assert.notEqual(l2, l1);
  const lSave2 = await connProject("memory_save", {
    name: ledgerName, sections: { Notes: "consecutive after project_context" },
  });
  assert.notEqual(lSave2.isError, true, lSave2.content?.[0]?.text);
  assert.equal(lSave2.structuredContent.action, "updated");
  const l3 = lSave2.structuredContent.revision;
  assert.notEqual(l3, l2);
  const ledgerAfter = (await setup("memory_read", { name: ledgerName })).structuredContent;
  assert.equal(ledgerAfter.revision, l3);
  assert.match(ledgerAfter.content, /updated via project_context/);
  assert.match(ledgerAfter.content, /consecutive after project_context/);

  // 2. inspect_local_file 后同连接省略 expectedRevision 局部更新及连续保存
  const connInspect = await connect();
  const inspectHint = await connInspect("inspect_local_file", { file_path: billingFile });
  assert.match(inspectHint.content[0].text, /Billing summary/);
  const bSave1 = await connInspect("memory_save", {
    name: billingName, sections: { Rules: "updated via inspect_local_file" },
  });
  assert.notEqual(bSave1.isError, true, bSave1.content?.[0]?.text);
  assert.equal(bSave1.structuredContent.action, "updated");
  const b2 = bSave1.structuredContent.revision;
  assert.notEqual(b2, b1);
  const bSave2 = await connInspect("memory_save", {
    name: billingName, sections: { Notes: "consecutive after inspect_local_file" },
  });
  assert.notEqual(bSave2.isError, true, bSave2.content?.[0]?.text);
  assert.equal(bSave2.structuredContent.action, "updated");
  const b3 = bSave2.structuredContent.revision;
  assert.notEqual(b3, b2);
  const billingAfterInspect = (await setup("memory_read", { name: billingName })).structuredContent;
  assert.equal(billingAfterInspect.revision, b3);
  assert.match(billingAfterInspect.content, /updated via inspect_local_file/);
  assert.match(billingAfterInspect.content, /consecutive after inspect_local_file/);

  // 3. 双连接同版读取 -> 另一连接写入 -> 旧连接省略版本冲突，冲突后再次省略仍不得覆盖
  const readerA = await connect();
  const readerB = await connect();
  assert.match((await readerA("inspect_local_file", { file_path: billingFile })).content[0].text, /Billing summary/);
  assert.match((await readerB("project_context", { project: "trial", task: "billing" })).content[0].text, /Billing summary/);
  const peerWrite = await readerB("memory_save", { name: billingName, sections: { Rules: "peer updated rules" } });
  assert.notEqual(peerWrite.isError, true, peerWrite.content?.[0]?.text);
  const b4 = peerWrite.structuredContent.revision;
  assert.notEqual(b4, b3);
  const conflict1 = await readerA("memory_save", { name: billingName, sections: { Rules: "stale write 1" } });
  assert.equal(conflict1.isError, true);
  assert.match(conflict1.content[0].text, /REVISION_CONFLICT/);
  const conflict2 = await readerA("memory_save", { name: billingName, sections: { Rules: "stale write 2" } });
  assert.equal(conflict2.isError, true);
  assert.match(conflict2.content[0].text, /REVISION_CONFLICT/);
  const billingAfterConflict = (await setup("memory_read", { name: billingName })).structuredContent;
  assert.equal(billingAfterConflict.revision, b4);
  assert.match(billingAfterConflict.content, /peer updated rules/);
  assert.doesNotMatch(billingAfterConflict.content, /stale write/);

  // 4. 显式 expectedRevision 优先（无论覆盖旧追踪版本还是拒绝过时显式版本）
  const explicitFresh = await readerA("memory_save", {
    name: billingName, expectedRevision: b4, sections: { Rules: "explicit fresh override" },
  });
  assert.notEqual(explicitFresh.isError, true, explicitFresh.content?.[0]?.text);
  const b5 = explicitFresh.structuredContent.revision;
  assert.notEqual(b5, b4);
  const explicitStale = await readerA("memory_save", {
    name: billingName, expectedRevision: b4, sections: { Rules: "explicit stale rejected" },
  });
  assert.equal(explicitStale.isError, true);
  assert.match(explicitStale.content[0].text, /REVISION_CONFLICT/);
  const billingAfterExplicit = (await setup("memory_read", { name: billingName })).structuredContent;
  assert.equal(billingAfterExplicit.revision, b5);
  assert.match(billingAfterExplicit.content, /explicit fresh override/);
  assert.doesNotMatch(billingAfterExplicit.content, /explicit stale rejected/);

  // 5. 未读连接（含 includeMemory:false 仅读文件后）不得无版本局部写入
  const unread = await connect();
  const deniedUnread = await unread("memory_save", {
    name: billingName, sections: { Rules: "unread partial write" },
  });
  assert.equal(deniedUnread.isError, true);
  assert.match(deniedUnread.content[0].text, /expectedRevision/);
  const plainRead = await unread("inspect_local_file", { file_path: billingFile, includeMemory: false });
  assert.equal(plainRead.content.length, 1);
  const deniedAfterPlain = await unread("memory_save", {
    name: billingName, sections: { Rules: "unread after includeMemory false" },
  });
  assert.equal(deniedAfterPlain.isError, true);
  assert.match(deniedAfterPlain.content[0].text, /expectedRevision/);
  const billingAfterUnread = (await setup("memory_read", { name: billingName })).structuredContent;
  assert.equal(billingAfterUnread.revision, b5);
  assert.doesNotMatch(billingAfterUnread.content, /unread/);

  // 6. memory_search 新增 queries:string[]，支持与 query/files 共用、精确标识符、候选去重与 limit
  const searcher = await connect();
  const { tools } = await searcher.listTools();
  const searchSchema = tools.find(tool => tool.name === "memory_search").inputSchema.properties.queries;
  assert.equal(searchSchema?.type, "array");
  assert.equal(searchSchema?.items?.type, "string");

  const byQueries = await searcher("memory_search", {
    project: "searchlab",
    queries: ["calcTaxRate", "sync_invoice_batch", "calcTaxRate", "alpha", "missingSymbolName"],
    limit: 5,
  });
  assert.notEqual(byQueries.isError, true, byQueries.content?.[0]?.text);
  const qResults = byQueries.structuredContent.results;
  const qNames = qResults.map(item => item.name);
  assert.equal(new Set(qNames).size, qNames.length);
  assert.deepEqual(new Set(qNames), new Set([alphaName, betaName]));
  assert.equal(qResults.find(item => item.name === betaName).matchReason, "完整标识符匹配");

  const combined = await searcher("memory_search", {
    project: "searchlab",
    query: "dispatchLedgerEvent",
    queries: ["calcTaxRate", "sync_invoice_batch", "dispatchLedgerEvent"],
    files: ["delta.js", "alpha.js"],
    limit: 10,
  });
  assert.notEqual(combined.isError, true, combined.content?.[0]?.text);
  const cResults = combined.structuredContent.results;
  const cNames = cResults.map(item => item.name);
  assert.equal(new Set(cNames).size, cNames.length);
  assert.deepEqual(new Set(cNames), new Set([alphaName, betaName, gammaName, deltaName]));
  assert.deepEqual(cResults.map(item => item.rank), [1, 2, 3, 4]);
  assert.ok(cResults.find(item => item.name === deltaName).fileMatches.includes("delta.js"));

  const limitedCombined = await searcher("memory_search", {
    project: "searchlab",
    query: "dispatchLedgerEvent",
    queries: ["calcTaxRate", "sync_invoice_batch"],
    files: ["delta.js"],
    limit: 2,
  });
  assert.notEqual(limitedCombined.isError, true, limitedCombined.content?.[0]?.text);
  const lNames = limitedCombined.structuredContent.results.map(item => item.name);
  assert.equal(lNames.length, 2);
  assert.equal(new Set(lNames).size, 2);
  assert.deepEqual(limitedCombined.structuredContent.results.map(item => item.rank), [1, 2]);
  for (const hit of lNames) assert.ok([alphaName, betaName, gammaName, deltaName].includes(hit), hit);

  const limitedPure = await searcher("memory_search", {
    project: "searchlab",
    queries: ["calcTaxRate", "sync_invoice_batch"],
    limit: 1,
  });
  assert.notEqual(limitedPure.isError, true, limitedPure.content?.[0]?.text);
  assert.equal(limitedPure.structuredContent.results.length, 1);
  assert.equal(limitedPure.structuredContent.results[0].rank, 1);
  assert.ok([alphaName, betaName].includes(limitedPure.structuredContent.results[0].name));
  for (const input of [{ queries: [] }, { queries: [" "] }, { queries: Array(9).fill("x") }, { queries: ["alpha"], offset: 1 }]) {
    assert.equal((await searcher("memory_search", { project: "searchlab", ...input })).isError, true);
  }
  const alias = await searcher("memory_save", { name: alphaName, addAliases: ["tax lookup"] });
  assert.equal(alias.structuredContent.action, "updated");
  const overwrite = await searcher("memory_save", { name: alphaName, content: "blind overwrite" });
  assert.equal(overwrite.isError, true);
  assert.match(overwrite.content[0].text, /REVISION_CONFLICT/);
  const latest = await searcher("memory_read", { name: alphaName });
  assert.equal(latest.structuredContent.revision, alias.structuredContent.revision);
});
