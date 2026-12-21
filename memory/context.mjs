import path from "node:path";

export const contextTool = {
  name: "project_context",
  description: "接手项目或跨模块修改时取简短摘要、交接和一层关联，不扫描全项目。同一连接只返回新增或变化项，压缩后传 refresh:true 重取。查全文、核对清单用 memory_context。",
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: {
    type: "object", additionalProperties: false, required: ["project"],
    properties: {
      project: { type: "string", minLength: 1 },
      task: { type: "string", maxLength: 1000 },
      files: { type: "array", maxItems: 32, items: { type: "string", minLength: 1 } },
      refresh: { type: "boolean", default: false },
      maxChars: { type: "integer", minimum: 400, maximum: 6000, default: 1800 },
    },
  },
};

function clip(text, limit) {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function pathKey(file) {
  const normalized = path.normalize(file);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

const status = { unchanged: "已核对版本", changed: "源码有变", missing: "来源缺失", unavailable: "无法核对", unverified: "未核对" };

function describe(entry, automatic) {
  const sources = entry.sources;
  const changed = sources.filter(s => s.status !== "unchanged");
  const detail = (changed.length ? changed : sources).slice(0, 3)
    .map(s => s.path + "·" + status[s.status]).join("、");
  const flags = [...new Set(sources.map(s => status[s.status]))].join("、");
  const name = entry.name.startsWith(entry.project + "::") ? entry.name : entry.project + " / " + entry.name;
  const lines = [name + (flags ? " [" + flags + "]" : ""), entry.summary.replace(/\s+/g, " ")];
  if (!automatic) {
    lines.push(entry.reasons.join("；"));
    if (detail) lines.push("来源 " + detail + (sources.length > 3 ? " 等" + sources.length + "项" : ""));
    if (entry.sectionNames.length) lines.push("章节 " + entry.sectionNames.slice(0, 5).join("、"));
  }
  return lines.filter(Boolean).join(automatic ? " · " : "\n");
}

// Each stdio connection owns its receipts. Never persist queries or copy source text.
export function createContext(core) {
  const seen = new Map();
  // Only revisions actually shown on this connection can guard a later partial save.
  const revisions = new Map();
  function track(entry, scope = entry.project) {
    if (!entry.revision || !entry.name) return;
    revisions.delete(entry.name);
    revisions.set(entry.name, { revision: entry.revision, project: entry.project, scope });
    if (revisions.size > 512) revisions.delete(revisions.keys().next().value);
  }
  function prepareSave(args) {
    if (args.expectedRevision !== undefined) return args;
    const last = revisions.get(args.name);
    if (args.content !== undefined) {
      // A full document without an explicit revision is a create, never a blind overwrite.
      return { ...args, expectedRevision: "" };
    }
    if (!last || (args.project && args.project !== last.project)) {
      throw new Error("未找到该实体的连接版本，请用 memory_read 读取，或传已知的 expectedRevision");
    }
    return { ...args, expectedRevision: last.revision };
  }
  function remember(key, receipt) {
    seen.set(key, receipt);
    while (seen.size > 512) seen.delete(seen.keys().next().value);
  }

  // Only suppress automatic hints. An explicit request for detail must still return its result.
  function observe(name, args, data) {
    if (!data) return;
    if (name === "memory_delete" || name === "memory_restore") {
      revisions.delete(args.name);
      return;
    }
    if (name === "memory_save") {
      const last = revisions.get(data.name);
      const project = args.project || last?.project || (data.name.includes("::") ? data.name.split("::")[0] : "global");
      track({ name: data.name, project, revision: data.revision }, last?.scope || project);
      return;
    }
    if (name === "memory_read" && data.found && !data.historical && !args.revision && !data.contentTruncated) track(data);
    if (name === "memory_search" || name === "memory_context") {
      for (const entry of data.results || data.entries || []) {
        if (!entry.contentTruncated && entry.status !== "deprecated") track(entry, args.project === "*" ? entry.project : args.project);
      }
    }
    let entries;
    if (name === "memory_context") entries = (data.entries || []).filter(e => !e.contentTruncated);
    else if (name === "memory_read" && data.found && !data.historical && !args.revision && !data.contentTruncated && !args.sections) entries = [data];
    else if (name === "memory_search") entries = (data.results || []).filter(e => e.summary);
    else return;
    for (const entry of entries) {
      const key = JSON.stringify([true, entry.project, entry.name]);
      const last = seen.get(key) ?? seen.get(JSON.stringify([false, entry.project, entry.name]));
      const states = new Map(last?.revision === entry.revision ? last.states : []);
      for (const s of entry.sources || []) states.set(s.path, s.status);
      remember(key, { project: args.project && args.project !== "*" ? args.project : entry.project,
        revision: entry.revision, states, limit: 155 });
    }
  }
  function render(entries, automatic, budget, scope, counts) {
    const lines = [];
    let skipped = 0;
    const overview = !automatic && entries.find(e => e.role === "overview" && e.project === scope);
    let localShown = false;
    let localSeen = false;
    let reserve = overview && entries[0] !== overview
      ? Math.min(200, Math.floor((budget - 40) / 3)) : 0;
    for (const entry of entries) {
      if (entry === overview) reserve = 0;
      const project = scope ?? entry.project;
      const key = JSON.stringify([automatic, project, entry.name]);
      // A detailed response covers file hints, but a short hint cannot replace a requested lookup.
      const before = seen.get(key) ?? (automatic ? seen.get(JSON.stringify([false, project, entry.name])) : undefined);
      const used = lines.join("\n").length;
      const limit = automatic ? 155 : Math.min(650, budget - 45 - reserve - (entry === overview ? used : 0));
      if (limit <= 0) { skipped++; continue; }
      const sameRevision = before?.revision === entry.revision;
      const states = new Map(sameRevision ? before.states : []);
      const changed = entry.sources.some(s => states.has(s.path) && states.get(s.path) !== s.status);
      const newWarning = entry.sources.some(s => !states.has(s.path) && s.status !== "unchanged" && s.status !== "unverified");
      for (const s of entry.sources) states.set(s.path, s.status);
      if (sameRevision && !changed && !newWarning && before.limit >= limit) {
        before.states = states;
        counts.omitted++;
        if (entry.project === scope) localSeen = true;
        continue;
      }
      const prefix = before && (!sameRevision || changed) ? "有变化 · " : "";
      const item = clip(prefix + describe(entry, automatic), limit);
      if (used + item.length + 1 > budget - 36 - reserve) {
        skipped++;
        continue;
      }
      lines.push(item);
      if (entry.project === scope) localShown = true;
      if (item.includes(entry.name)) track(entry, project);
      const receipt = { project, revision: entry.revision, states, limit };
      remember(key, receipt);
      if (!automatic) {
        const fileKey = JSON.stringify([true, entry.project, entry.name]);
        if (project !== entry.project) remember(fileKey, receipt);
        else seen.delete(fileKey);
      }
    }
    if (localSeen && !localShown && lines.length) lines.unshift("本项目记忆已展示，以下为补充");
    if (skipped) lines.push("还有 " + skipped + " 项未展示，可再次获取");
    return lines.join("\n");
  }

  function project({ project, task = "", files = [], maxChars = 1800, refresh = false }, counts = { omitted: 0 }) {
    if (typeof project !== "string" || !project.trim() || project.trim() === "*" ||
        typeof task !== "string" || task.length > 1000 || typeof refresh !== "boolean" ||
        !Array.isArray(files) || files.length > 32 || files.some(f => typeof f !== "string" || !f.trim()) ||
        !Number.isInteger(maxChars) || maxChars < 400 || maxChars > 6000) {
      throw new Error("无效的项目、任务、文件或字符上限");
    }
    project = project.trim();
    if (refresh) {
      for (const [name, last] of revisions) {
        if (last.project === project || last.scope === project || last.scope === "global") revisions.delete(name);
      }
      for (const [key, value] of seen) {
        if (value.project === project || value.project === "global" && key.startsWith('[true,')) seen.delete(key);
      }
    }
    const result = core.buildMemoryContext({
      project, task, files, includeChanges: false, view: "summary",
      limit: 4, relatedLimit: 3, maxChars: 50000,
    });
    const direct = result.entries.filter(e => e.role === "direct");
    const notes = [];
    const handoffs = result.handoffs || [];
    for (const item of handoffs) {
      const key = JSON.stringify(["handoff", project, item.task]);
      if (seen.get(key)?.revision === item.revision) continue;
      const hint = clip(`临时交接 [${item.task}] ${item.progress} · 下一步 ${item.next}`, Math.min(300, Math.floor(maxChars / 3)));
      if (notes.join("\n").length + hint.length > maxChars / 2) break;
      notes.push(hint);
      remember(key, { project, revision: item.revision });
    }
    if ((task.trim() || files.length) && !direct.length && !handoffs.length &&
        !result.entries.some(e => e.role === "overview" && e.reasons.length > 1)) notes.push("没有可靠的直接匹配");
    if (task.trim() && files.length && direct.length === 1 && direct[0].project === project &&
        direct[0].reasons.some(s => s.includes("任务文本未可靠命中"))) {
      notes.push("仅文件命中。若确认查询词是同义词，可用 memory_save 的 addAliases 追加");
    }
    if (result.omitted.length) notes.push("部分候选未展开，可缩小查询范围");
    const header = notes.length ? notes.join("\n") + "\n" : "";
    const text = render(result.entries, false, maxChars - header.length, project, counts);
    if (!text && handoffs.length && header) return header.trimEnd();
    return header + (text || (result.entries.length || handoffs.length ? "已展示的记忆无变化，可用 refresh 重取" : "未找到项目记忆"));
  }

  function annotate(args, result, counts = { omitted: 0 }) {
    if (args.includeMemory === false || result?.isError || !Array.isArray(result?.content) || args.view === "hex") return;
    const content = result.content;
    const text = content.filter(c => c.type === "text").map(c => c.text).join("\n");
    let files;
    if (args.files) {
      // Error and deferred entries have no numbered header. Ignore them even in a partial batch.
      const shown = new Set(Array.from(text.matchAll(/^=== (.+) \(lines \d+-\d+(?: of \d+)?\) ===\r?$/gm),
        match => pathKey(match[1])));
      files = args.files.map(f => f.path).filter(f => shown.has(pathKey(f)));
    } else {
      if (!args.file_path || !/^\d+\t/m.test(text)) return;
      files = [args.file_path];
    }
    if (!files.length) return;
    const entries = core.linkedMemories(files);
    counts.linked = Number(entries.length > 0);
    const message = render(entries, true, 380, undefined, counts);
    if (message) content.unshift({ type: "text", text: "关联记忆（参考，源码优先）\n" + message + "\n" });
  }
  return { project, annotate, observe, prepareSave, reset() { seen.clear(); revisions.clear(); } };
}
