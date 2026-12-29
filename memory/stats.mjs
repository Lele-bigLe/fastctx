import { appendFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The index is the on-disk ID. Append new names at the end. Never persist untrusted input.
const names = ["inspect_local_file", "grep", "glob", "replace", "project_context", "memory_context",
  "memory_search", "memory_read", "memory_save", "memory_review_changes", "memory_audit",
  "memory_handoff", "memory_handoff_save", "memory_restore", "memory_delete",
  "run", "run_background", "job_output", "job_kill", "job_list", "startup"];
const dir = process.env.FASTCTX_KIT_STATS_DIR || path.join(process.env.LOCALAPPDATA || os.homedir(), "FastCtxKit", "stats");
let disabled = process.env.FASTCTX_KIT_STATS === "0";
let lastDay;
const dailyFile = /^\d{4}-\d\d-\d\d\.tsv$/;

function pruneStats(day) {
  // Custom destinations can contain unrelated TSVs. Only manage our private directory.
  if (process.env.FASTCTX_KIT_STATS_DIR) return;
  try {
    if (!lstatSync(dir).isDirectory() || !lstatSync(path.dirname(dir)).isDirectory()) return;
    const cutoff = new Date(day);
    cutoff.setUTCDate(cutoff.getUTCDate() - 29);
    const oldest = cutoff.toISOString().slice(0, 10);
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (!file.isFile() || !dailyFile.test(file.name)) continue;
      const date = file.name.slice(0, 10);
      if (date >= oldest || !Number.isFinite(Date.parse(date)) ||
          new Date(date).toISOString().slice(0, 10) !== date) continue;
      try { unlinkSync(path.join(dir, file.name)); } catch { /* Busy or pruned by a peer. */ }
    }
  } catch { /* Retention must not disable recording. */ }
}

export function record(call, result, { indexMicros = 0, searchMicros = 0, loadMicros = 0, initMicros = 0, handshakeMicros = 0 } = {}) {
  const id = names.indexOf(call.name);
  if (disabled || id < 0) return;
  try {
    const ms = Math.round(performance.now() - call.start);
    const parts = result?.content || [];
    const chars = parts.reduce((total, part) => total + (part.text?.length || 0), 0);
    const text = parts.at(-1)?.text?.trimEnd() || "";
    const footer = text.slice(text.lastIndexOf("\n") + 1);
    const partial = footer.startsWith("(Partial:");
    const page = Boolean((partial && /Continue with |Call job_(output|list) again/.test(footer)) ||
      result?.structuredContent?.nextOffset != null || result?.structuredContent?.reviewQueue?.nextOffset != null);
    const batch = call.name === "inspect_local_file" && partial && /\d+ succeeded, \d+ failed, \d+ warnings, \d+ pending\./.test(footer);
    const failed = !result || result.isError || call.failed || (call.name === "replace" && partial)
      || (batch && /\b[1-9]\d* failed,/.test(footer));
    const gaps = batch || (partial && /files? skipped|paths? unreachable/.test(footer));
    const clipped = partial && footer.includes("long lines truncated");
    const row = [id, ms, chars, call.linked, call.omitted, Number(page), Number(failed), indexMicros, searchMicros,
      loadMicros, initMicros, handshakeMicros, Number(gaps), Number(clipped)];
    const day = new Date().toLocaleDateString("sv-SE");
    if (lastDay !== day) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      pruneStats(day);
      lastDay = day;
    }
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
  for (const file of files.filter(f => dailyFile.test(f))) {
    let content;
    try { content = readFileSync(path.join(dir, file), "utf8"); }
    catch (error) {
      if (error.code === "ENOENT") continue; // Another process just pruned the file.
      throw error;
    }
    for (const line of content.split(/\r?\n/)) {
      const fields = line.split("\t");
      if (![7, 9, 14].includes(fields.length) || !fields.every(value => /^\d+$/.test(value))) continue;
      const [id, ms, chars, hits, omitted, pages, errors, index = 0, search = 0,
        load = 0, init = 0, handshake = 0, gaps = 0, clipped = 0] = fields.map(Number);
      if (!names[id]) continue;
      const item = rows.get(id) || { tool: names[id], calls: 0, ms: 0, chars: 0, hits: 0, omitted: 0, pages: 0, errors: 0, indexBuilds: 0, indexMicros: 0, searches: 0, searchMicros: 0 };
      if (index) { item.indexBuilds++; item.indexMicros += index; }
      if (search) { item.searches++; item.searchMicros += search; }
      item.incompleteCoverage = (item.incompleteCoverage || 0) + gaps;
      item.clippedReads = (item.clippedReads || 0) + clipped;
      for (const [key, us] of [["Load", load], ["Init", init], ["Handshake", handshake]]) {
        if (!us) continue;
        const count = key.toLowerCase() + "Samples";
        item[count] = (item[count] || 0) + 1;
        const field = "avg" + key + "Ms";
        item[field] = (item[field] || 0) + (us / 1000 - (item[field] || 0)) / item[count];
      }
      (item.durations ??= []).push(ms);
      item.calls++; item.ms += ms; item.chars += chars; item.hits += hits;
      item.omitted += omitted; item.pages += pages; item.errors += errors;
      rows.set(id, item);
    }
  }
  return Array.from(rows.values(), ({ ms, indexMicros, searchMicros, durations, ...row }) => ({
    ...row, avgMs: Math.round(ms / row.calls),
    p95Ms: durations.sort((a, b) => a - b)[Math.ceil(row.calls * 0.95) - 1],
    maxMs: durations.at(-1),
    avgIndexMs: indexMicros / (row.indexBuilds || 1) / 1000,
    avgSearchMs: searchMicros / (row.searches || 1) / 1000,
  }));
}
