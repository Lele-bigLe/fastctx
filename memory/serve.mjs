// FastCtx Kit owns the stdio connection. Only file and optional shell calls go to Rust.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { contextTool, createContext } from "./context.mjs";
import { record, report } from "./stats.mjs";

if (process.argv[2] === "--stats") {
  console.log(JSON.stringify(report(), null, 2));
  process.exit(0);
}

const root = path.dirname(fileURLToPath(import.meta.url));
const packaged = process.argv.length === 2;
const binary = packaged
  ? path.join(root, "engine", process.platform === "win32" ? "fastctx.exe" : "fastctx")
  : process.argv[2];
const manager = path.join(root, packaged ? "memory" : "manager");
if (process.argv.length > 3 || !path.isAbsolute(binary)) {
  console.error("Usage: node memory/serve.mjs <absolute FastCtx binary>");
  process.exit(2);
}
let context, timings, version, core, callMemoryTool;
let tools = [];
if (!process.env.MEMORY_MANAGER_DIR && !process.env.FASTCTX_KIT_INDEX_DIR) {
  process.env.FASTCTX_KIT_INDEX_DIR = path.join(process.env.LOCALAPPDATA || os.homedir(), "FastCtxKit", "indexes");
}
const server = spawn(binary, ["serve"], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
server.on("error", stop);
server.stdin.on("error", stop);
server.on("close", code => { process.exitCode = code ?? 1; });
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => server.kill());
const loading = performance.now();
try {
  const file = path.join(manager, "memory-core.js");
  if (!existsSync(file)) throw new Error();
  core = await import(pathToFileURL(file).href);
  timings = core.takeMemoryTimings;
  if (typeof core.linkedMemories !== "function" || typeof core.buildMemoryContext !== "function") throw new Error();
  version = JSON.parse(readFileSync(path.join(manager, "package.json"), "utf8")).version;
  const backend = await import(pathToFileURL(path.join(manager, "server.js")).href);
  callMemoryTool = backend.callMemoryTool;
  if (packaged) {
    tools = JSON.parse(readFileSync(path.join(root, "memory-tools.json"), "utf8"));
  } else {
    const client = await backend.connectMemoryTools();
    tools = (await client.listTools()).tools;
    await client.close();
  }
  if (!tools.length || tools.some(tool => !tool.name.startsWith("memory_"))) throw new Error("Invalid memory tools");
  context = createContext(core);
} catch (error) {
  if (packaged) {
    server.kill();
    throw error;
  }
  console.error("memory-manager 未就绪，仅提供原版 FastCtx 工具");
}

const initMicros = Math.round((performance.now() - loading) * 1000);
const pending = new Map();
let ready = false;
function stop(error) {
  console.error("FastCtx transport closed", error.code || "");
  server.kill();
  process.exit(1);
}
process.stdout.on("error", stop);

async function send(stream, line) {
  if (!stream.write(line + "\n")) await once(stream, "drain");
}

async function forward(input, output, transform) {
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { await send(output, line); continue; }
    const replacement = await transform(msg);
    if (replacement?.reply) await send(process.stdout, JSON.stringify(replacement.reply));
    else await send(output, replacement ? JSON.stringify(msg) : line);
  }
}

async function request({ method, id, params }) {
  if (method === "initialize" && context && id != null) pending.set(id, { handshake: performance.now() });
  if (method === "notifications/initialized") ready = true;
  if (!context || !ready || id == null) return;
  if (method === "tools/list") pending.set(id, null);
  if (method !== "tools/call" || !params?.name) return;
  const name = params.name;
  const call = { name, start: performance.now(), linked: 0, omitted: 0, failed: false };
  const args = params.arguments ?? {};
  if (name === contextTool.name || tools.some(tool => tool.name === name)) {
    let result;
    try {
      if (name === contextTool.name && typeof args.project === "string" && args.project.trim() !== "*") {
        await core.warmDocuments(args.project);
      }
      result = name === contextTool.name
        ? { content: [{ type: "text", text: context.project(args, call) }] }
        : await callMemoryTool(name, name === "memory_save" ? context.prepareSave(args) : args);
      if (!result.isError) context.observe(name, args, result.structuredContent);
    } catch (error) {
      result = { isError: true, content: [{ type: "text", text: error.message }] };
    }
    record(call, result, timings?.(name));
    return { reply: { jsonrpc: "2.0", id, result } };
  }
  if (name === "inspect_local_file" && Object.hasOwn(args, "includeMemory")) {
    if (typeof args.includeMemory !== "boolean") {
      record(call);
      return { reply: { jsonrpc: "2.0", id, error: { code: -32602, message: "includeMemory 须为布尔值" } } };
    }
    if (args.includeMemory) call.read = args;
    delete args.includeMemory;
    pending.set(id, call);
    return true;
  }
  if (name === "inspect_local_file") call.read = args;
  pending.set(id, call);
}

const descriptions = {
  inspect_local_file: "按绝对路径读源码并获取关联记忆，多个文本用 files 批读。禁用记忆时传 includeMemory:false。仅按 Continue with 续读，长行截断可用 grep 定位。",
  grep: "在文件或目录中按内容搜索。大目录优先限定路径或 glob 前缀。跳过文件时结果不完整，按 Continue with 续页。",
  glob: "按路径模式查找文件。大目录优先给固定前缀，可用 !**/node_modules/** 排除子树。按 Continue with 续页。",
  replace: "机械批量替换。超过 max_replacements 时，dry_run 仍预览并警告，实际写入会被拒绝。保留编码和换行，检查并发修改。",
  memory_context: "需要详细正文、关联或源码变化清单时使用。默认扫描已登记项目，快速查询可传 includeChanges:false。只查待核对项用 view:changes。",
  memory_search: "查重时用 queries 一次传入多组名称、别名或标识符，可同时传 files。单个词用 query。结果按实体去重，limit 限制总数。已有足够上下文时直接局部保存。",
  memory_save: "已召回且内容足够时，用准确 name 和差量直接保存。同连接局部更新可省略 expectedRevision，自动复用已展示或已保存的版本。冲突先读最新内容合并。新建传 content、keywords、type、project，全部来源核对且有根目录时同传 refreshSources:true。已有实体整篇覆盖必须显式传版本。",
  memory_read: "按实体名称读内容，sections 选章节。历史和来源按需传 includeHistory 或 includeSources。截断结果不可用于整篇覆盖。",
};

async function response({ id, method, result }) {
  if (method || !pending.has(id)) return;
  const call = pending.get(id);
  pending.delete(id);
  if (!result) {
    if (call?.name) record(call);
    return;
  }
  if (call?.handshake != null) {
    context.reset();
    result.serverInfo = { name: "fastctx-kit", version, title: "FastCtx Kit" };
    record({ name: "startup", start: 0, linked: 0, omitted: 0, failed: false }, { content: [] },
      { initMicros, handshakeMicros: Math.round((performance.now() - call.handshake) * 1000) });
    result.instructions = "读源码、搜内容、找文件优先用 inspect_local_file、grep、glob，能力不足再用终端。接手项目用 project_context，复用已见提示，以当前源码为准。禁用记忆时读取传 includeMemory:false，跳过上下文与记忆工具。临时进度用 memory_handoff，长期知识用 memory_save。恢复、删除须用户明确授权。";
    return true;
  }
  if (call === null) {
    if (!result.tools || result.nextCursor || result.tools.some(t => t.name === contextTool.name)) return;
    result.tools.push(contextTool, ...tools);
    for (const tool of result.tools) {
      if (Object.hasOwn(descriptions, tool.name)) tool.description = descriptions[tool.name];
      if (tool.name === "memory_save") {
        const fields = tool.inputSchema.properties;
        fields.expectedRevision.description = "显式版本优先。同连接局部更新默认沿用已见版本，缺版本才读取。整篇覆盖须显式传版本。";
        fields.addAliases.description = "只追加已确认的别名，沿用局部更新的版本规则，不与 content 或 metadata.aliases 同传";
      }
      if (tool.name === "inspect_local_file") {
        tool.inputSchema.properties.includeMemory = {
          type: "boolean", default: true, description: "false 时仅读文件，跳过记忆查询和已读记录",
        };
      }
    }
    return true;
  }
  if (!call.read) return record(call, result);
  const count = result.content?.length;
  try {
    if (!result.isError && call.read.view !== "hex" && result.content?.some(c => c.type === "text" && /^\d+\t/m.test(c.text))) {
      await core.warmLinks();
    }
    context.annotate(call.read, result, call);
    return result.content?.length !== count;
  } catch {
    call.failed = true;
    console.error("已跳过本次记忆提示，文件结果保持原样");
  } finally {
    record(call, result, timings?.(call.name));
  }
}

forward(process.stdin, server.stdin, request).then(() => server.stdin.end()).catch(stop);
forward(server.stdout, process.stdout, response).then(() => process.stdin.destroy()).catch(stop);
