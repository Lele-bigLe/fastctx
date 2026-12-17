import { appendFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The index is the on-disk ID. Append new names at the end. Never persist untrusted input.
const names = ["inspect_local_file", "grep", "glob", "replace", "project_context", "memory_context",
  "memory_search", "memory_read", "memory_save", "memory_review_changes", "memory_audit",
  "memory_handoff", "memory_handoff_save", "memory_restore", "memory_delete",
  "run", "run_background", "job_output", "job_kill", "job_list", "startup"];
const dir = process.env.FASTCTX_KIT_STATS_DIR || path.join(process.env.LOCALAPPDATA || os.homedir(), "FastCtxKit", "stats");
let disabled = process.env.FASTCTX_KIT_STATS === "0";
let initialized = false;

export function record(call, result, { indexMicros = 0, searchMicros = 0 } = {}) {
  const id = names.indexOf(call.name);
  if (disabled || id < 0) return;
  try {
    const ms = Math.round(performance.now() - call.start);
    const parts = result?.content || [];
    const chars = parts.reduce((total, part) => total + (part.text?.length || 0), 0);
    const page = Boolean(/^\(Partial:/m.test(parts.at(-1)?.text?.slice(-4096) || "") ||
      result?.structuredContent?.nextOffset != null || result?.structuredContent?.reviewQueue?.nextOffset != null);
    const row = [id, ms, chars, call.linked, call.omitted, Number(page), Number(!result || result.isError || call.failed), indexMicros, searchMicros];
    if (!initialized) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      initialized = true;
    }
    const day = new Date().toLocaleDateString("sv-SE");
    appendFileSync(path.join(dir, day + ".tsv"), row.join("\t") + "\n", { mode: 0o600 });
  } catch {
    disabled = true;
    console.error("本次连接无法写入本地统计，工具仍可正常使用");
  }
}

export function report() {
  const rows = new Map();
  let files;
  try { files = readdirSync(dir); } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return [];
  }
  for (const file of files.filter(f => /^\d{4}-\d\d-\d\d\.tsv$/.test(f))) {
    for (const line of readFileSync(path.join(dir, file), "utf8").split("\n")) {
      if (!/^\d+(?:\t\d+){6}(?:\t\d+\t\d+)?$/.test(line)) continue;
      const [id, ms, chars, hits, omitted, pages, errors, index = 0, search = 0] = line.split("\t").map(Number);
      if (!names[id]) continue;
      const item = rows.get(id) || { tool: names[id], calls: 0, ms: 0, chars: 0, hits: 0, omitted: 0, pages: 0, errors: 0, indexBuilds: 0, indexMicros: 0, searches: 0, searchMicros: 0 };
      if (index) { item.indexBuilds++; item.indexMicros += index; }
      if (search) { item.searches++; item.searchMicros += search; }
      item.calls++; item.ms += ms; item.chars += chars; item.hits += hits;
      item.omitted += omitted; item.pages += pages; item.errors += errors;
      rows.set(id, item);
    }
  }
  return Array.from(rows.values(), ({ ms, indexMicros, searchMicros, ...row }) => ({
    ...row, avgMs: Math.round(ms / row.calls),
    avgIndexMs: indexMicros / (row.indexBuilds || 1) / 1000,
    avgSearchMs: searchMicros / (row.searches || 1) / 1000,
  }));
}
