import fs from "fs";
import { isIPv4 } from "node:net";
import os from "os";
import path from "path";
import { METADATA_SECTION, parseMetadata, parseRelations, revisionOf, sectionsOf, updateSections, validateMetadata, withoutMachineSections, writeMetadata } from "./memory-format.js";
import { changeRevision, fingerprint, initialBaseline, pendingChanges, scanProject, sourcePath } from "./project-changes.js";

const MEMORY_DIR = path.resolve(
  process.env.MEMORY_MANAGER_DIR || path.join(os.homedir(), ".claude", "memory")
);
const INDEX_FILE = path.join(MEMORY_DIR, "index.md");
const WRITE_LOCK_FILE = path.join(MEMORY_DIR, ".memory-manager.lock");
const CANONICAL_TYPES = [
  "Preference",
  "TechStack",
  "Architecture",
  "Feature",
  "Fix",
  "Solution",
  "Config",
  "Note",
];
const VALID_STATUSES = new Set(["active", "deprecated"]);
const LEGACY_TOOLS = [
  "memory_brief",
  "smart_search",
  "memory_fulltext_search",
  "memory_list",
  "memory_stats",
  "memory_index_raw",
  "memory_search_relations",
];

if (!fs.existsSync(MEMORY_DIR)) fs.mkdirSync(MEMORY_DIR, { recursive: true });

const MAX_HISTORY_PER_ENTITY = Math.max(5, Number(process.env.MEMORY_MANAGER_MAX_HISTORY) || 30);
const MAX_SOURCE_HASH_CACHE = 4000;
export const MAX_RECALL_LIMIT = 20;
let indexCache = null;
let directoryStamp;
const entityDocCache = new Map();
const sourceHashCache = new Map();
let links = null;
let watching = false;
let indexMicros = 0;
let searchMicros = 0;
let loadMicros = 0;

export function takeMemoryTimings(tool) {
  if (tool === "inspect_local_file") {
    const sample = { indexMicros };
    indexMicros = 0;
    return sample;
  }
  const sample = { searchMicros, loadMicros };
  searchMicros = 0;
  loadMicros = 0;
  return sample;
}

try {
  const watcher = fs.watch(MEMORY_DIR, { persistent: false }, (_event, filename) => {
    if (!filename || filename.toLowerCase().endsWith(".md")) {
      indexCache = null;
      links = null;
      if (!filename) {
        entityDocCache.clear();
      } else if (filename !== "index.md") {
        const key = filename.toLowerCase();
        for (const [name, entry] of entityDocCache) {
          if (entry.fileKey === key) entityDocCache.delete(name);
        }
      }
    }
  });
  watching = true;
  watcher.on("error", () => {
    watching = false;
    invalidateCache();
  });
} catch {
  // 文件监听只是外部编辑的失效提示，核心写操作仍会主动清缓存。
}

function invalidateCache(entityName) {
  indexCache = null;
  links = null;
  if (entityName) entityDocCache.delete(entityName);
  else entityDocCache.clear();
}

function atomicWriteFile(file, content, mode = 0o666) {
  const tempFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tempFile, content, { encoding: "utf-8", mode });
    fs.renameSync(tempFile, file);
  } finally {
    if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
  }
}

const lockWaitBuffer = new Int32Array(new SharedArrayBuffer(4));

function withWriteLock(action) {
  const deadline = Date.now() + 5000;
  let lock;

  while (lock === undefined) {
    try {
      lock = fs.openSync(WRITE_LOCK_FILE, "wx");
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        if (Date.now() - fs.statSync(WRITE_LOCK_FILE).mtimeMs > 30000) {
          fs.unlinkSync(WRITE_LOCK_FILE);
          continue;
        }
      } catch (statError) {
        if (statError.code === "ENOENT") continue;
        throw statError;
      }
      if (Date.now() >= deadline) throw new Error("记忆库正被其他进程写入，请稍后重试");
      Atomics.wait(lockWaitBuffer, 0, 0, 25);
    }
  }

  // ponytail: coarse process lock; use a transactional store only if write throughput becomes relevant.
  try {
    return action();
  } finally {
    fs.closeSync(lock);
    try {
      fs.unlinkSync(WRITE_LOCK_FILE);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

function clampLimit(limit, fallback = 3, max = 50) {
  const numeric = Number(limit);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.min(Math.floor(numeric), max);
}

function normalizeText(value, splitIdentifiers = true) {
  let text = String(value || "").normalize("NFKC");
  if (splitIdentifiers) text = text.replace(/([a-z\d])([A-Z])/g, "$1 $2");
  return text
    .toLocaleLowerCase()
    .replace(splitIdentifiers ? /[^\p{L}\p{N}]+/gu : /[^\p{L}\p{N}_]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function compactKey(value) {
  return normalizeText(value).replace(/\s+/g, "");
}

const wordSegmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter("zh-CN", { granularity: "word" })
  : null;

export function tokenize(query) {
  const normalized = String(query || "")
    .normalize("NFKC")
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .toLocaleLowerCase();
  const tokens = new Set();

  for (const part of normalized.split(/[^\p{L}\p{N}]+/u)) {
    const value = part.trim();
    if (!value) continue;
    if (wordSegmenter && /\p{Script=Han}/u.test(value)) {
      const words = [...wordSegmenter.segment(value)]
        .filter(segment => segment.isWordLike && segment.segment.trim().length >= 2)
        .map(segment => segment.segment.trim());
      if (words.length > 1) {
        for (const word of words) tokens.add(word);
        continue;
      }
    }
    if (value.length >= 2) tokens.add(value);
  }

  return [...tokens];
}

function parseTableLine(line) {
  if (!line.trim().startsWith("|")) return null;
  const cells = line.trim().split("|").slice(1, -1).map(cell => cell.trim());
  if (cells.length < 4 || cells[0] === "关键词" || cells.every(cell => /^-+$/.test(cell))) {
    return null;
  }
  const [keywords, name, type, project, rawStatus = "active", replacement = ""] = cells;
  return {
    keywords,
    name,
    type,
    project,
    status: VALID_STATUSES.has(rawStatus) ? rawStatus : rawStatus || "active",
    replacement,
  };
}

export function parseIndex() {
  if (!fs.existsSync(INDEX_FILE)) return [];
  return fs.readFileSync(INDEX_FILE, "utf-8")
    .split(/\r?\n/)
    .map(parseTableLine)
    .filter(Boolean);
}

function assertIndexValue(label, value) {
  if (!String(value || "").trim()) throw new Error(`${label}不能为空`);
  if (/[\r\n|]/.test(String(value))) throw new Error(`${label}不能包含换行或竖线`);
}

function normalizeKeywords(keywords) {
  const values = Array.isArray(keywords) ? keywords : String(keywords || "").split(/[,，]/);
  return [...new Set(values.map(value => String(value).trim()).filter(Boolean))].join(",");
}

function serializeIndex(rows) {
  const lines = [
    "# 记忆索引表",
    "",
    "| 关键词 | 实体名称 | EntityType | 项目 | 状态 | 替代实体 |",
    "|--------|---------|------------|------|------|----------|",
    ...rows.map(row =>
      `| ${row.keywords} | ${row.name} | ${row.type} | ${row.project} | ${row.status || "active"} | ${row.replacement || ""} |`
    ),
    "",
  ];
  return lines.join("\n");
}

function writeIndex(rows, entityName) {
  atomicWriteFile(INDEX_FILE, serializeIndex(rows));
  invalidateCache(entityName);
}

export function entityFilePath(name) {
  const safe = String(name).replace(/[\\/:*?"<>|]/g, "_");
  return path.join(MEMORY_DIR, `${safe}.md`);
}

export function readEntity(name) {
  try {
    return fs.readFileSync(entityFilePath(name), "utf-8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function compactLine(line) {
  return line
    .replace(/^[-*]\s+/, "")
    .replace(/^#+\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function contentLines(body, name = "") {
  return body
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith("#"))
    .map(compactLine)
    .filter(line =>
      line &&
      line !== name &&
      !/^(?:#keywords\s*[:：]|#[\w-]+(?:\s+#[\w-]+)*$)/i.test(line) &&
      !/^(Created|Updated|Scope|Keywords|EntityType|Project|Status|Replacement):/i.test(line) &&
      !/^(类型|项目|关键词|标签|用途|创建时间|更新时间|状态|替代实体)：/.test(line) &&
      !["Observations", "Preference", "Relations"].includes(line)
    );
}

function truncateText(value, maxLength) {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength - 1)}…`;
}

function bodySummary(body, name, maxLength = 140) {
  return truncateText(contentLines(body, name)[0] || "", maxLength);
}

export function summarizeContent(content, name = "", maxLength = 140) {
  const headings = sectionsOf(content);
  const { metadata } = parseMetadata(content, headings);
  return metadata.summary ? truncateText(metadata.summary, maxLength) : bodySummary(withoutMachineSections(content, headings), name, maxLength);
}

const IPV4_PATTERN = /(?<!\d)(?<!\d\.)(?:\d{1,3}\.){3}\d{1,3}(?!\d|\.\d)/g;

function matchedExcerpt(body, name, tokens, queryText, fallback, addresses, maxLength = 220) {
  let bestLine = "";
  let bestScore = 0;

  for (const line of contentLines(body, name)) {
    const text = normalizeText(line);
    const addressHit = addresses.size && line.match(IPV4_PATTERN)?.some(ip => addresses.has(ip));
    const score = (addressHit ? 200 : 0) + (queryText && text.includes(queryText) ? 100 : 0)
      + tokens.filter(token => matchesToken(text, token)).length;
    if (score > bestScore) {
      bestLine = line;
      bestScore = score;
    }
  }

  return truncateText(bestLine || fallback || "", maxLength);
}

export function saveEntity({
  name,
  content,
  sections,
  metadata,
  addAliases,
  relations,
  expectedRevision,
  refreshSources = false,
  keywords,
  type,
  project,
  status,
  replacement,
}, { returnResult = false, restoreRevision } = {}) {
  assertIndexValue("实体名称", name);
  return withWriteLock(() => {
    const file = entityFilePath(name);
    const isNew = !fs.existsSync(file);
    const allRows = parseIndex();
    if (allRows.some(row => row.name !== name && entityFilePath(row.name).toLowerCase() === file.toLowerCase())) throw new Error("实体名称与既有文件路径冲突");
    const previousRow = allRows.find(row => row.name === name);
    const previous = isNew ? null : readEntity(name);
    const currentRevision = previous === null ? "" : revisionOf(previous);
    if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
      const error = new Error("记忆已被其他会话更新，请读取最新版本后合并");
      error.code = "REVISION_CONFLICT";
      error.currentRevision = currentRevision;
      throw error;
    }
    if (restoreRevision !== undefined) {
      if (!expectedRevision || !/^[a-f0-9]{64}$/.test(restoreRevision)) throw new Error("恢复需要有效的历史版本与当前版本");
      if (!previousRow || isNew) throw new Error("只能恢复仍存在的记忆");
      if (restoreRevision === currentRevision) return { action: "unchanged", name, revision: currentRevision };
      const saved = readMemory(name, restoreRevision, { includeHistory: false, includeSources: false });
      if (!saved.found) throw new Error("找不到指定历史版本");
      // 恢复原始 Markdown，索引沿用当前记录，不把旧来源当成刚刚核对过。
      content = saved.content;
    }
    if (content !== undefined && sections !== undefined) throw new Error("content与sections不能同时提供");
    if (content === undefined && expectedRevision === undefined) throw new Error("局部更新需要memory_read返回的expectedRevision");
    if (isNew && content === undefined) throw new Error("新实体需要完整content");
    if (sections && Object.keys(sections).some(key => [METADATA_SECTION, "Relations"].includes(key))) throw new Error("元数据和关系请通过metadata/relations更新");
    let next = content === undefined ? previous : content;
    if (typeof next !== "string" || !next.trim()) throw new Error("实体内容不能为空");
    if (sections) next = updateSections(next, sections);
    const parsed = parseMetadata(next);
    if (parsed.warnings.length) throw new Error(parsed.warnings.join("；"));
    const nextMetadata = metadata === undefined ? parsed.metadata : validateMetadata({ ...parsed.metadata, ...metadata });
    let aliasesAdded = false;
    if (addAliases !== undefined) {
      if (isNew || !expectedRevision || content !== undefined || metadata?.aliases !== undefined) {
        throw new Error("追加别名仅用于已有记忆的版本化局部更新，不能同时替换别名或正文");
      }
      validateMetadata({ aliases: addAliases });
      const aliases = [...(nextMetadata.aliases || [])];
      const seen = new Set(aliases.map(compactKey));
      const added = new Set();
      for (const value of addAliases) {
        const key = compactKey(value);
        if (!key) throw new Error("别名至少包含一个文字或数字");
        if (seen.has(key)) continue;
        seen.add(key);
        added.add(key);
        aliases.push(value.trim());
      }
      if (added.size) {
        for (const row of allRows) {
          if (row.name === name || row.project !== (project ?? previousRow?.project) || row.status !== "active") continue;
          const other = parseMetadata(readEntity(row.name) || "").metadata;
          if (other.aliases?.some(alias => added.has(compactKey(alias)))) {
            throw new Error(`别名已由同项目的 ${row.name} 使用，请先核对`);
          }
        }
        nextMetadata.aliases = aliases;
        aliasesAdded = true;
      }
    }
    const nextRow = {
      name,
      keywords: normalizeKeywords(keywords ?? previousRow?.keywords),
      type: type ?? previousRow?.type,
      project: project ?? previousRow?.project,
      status: status ?? previousRow?.status ?? "active",
      replacement: replacement ?? previousRow?.replacement ?? "",
    };
    for (const [label, value] of [["实体类型", nextRow.type], ["所属项目", nextRow.project], ["关键词", nextRow.keywords]]) assertIndexValue(label, value);
    if (!CANONICAL_TYPES.includes(nextRow.type)) throw new Error(`实体类型不受支持: ${nextRow.type}`);
    if (!VALID_STATUSES.has(nextRow.status)) throw new Error(`实体状态不受支持: ${nextRow.status}`);
    if (nextRow.status === "deprecated" && !nextRow.replacement) throw new Error("弃用实体必须指定替代实体");
    if (nextRow.replacement) assertIndexValue("替代实体", nextRow.replacement);
    if (nextRow.status !== "deprecated") nextRow.replacement = "";
    if (relations !== undefined) {
      if (!Array.isArray(relations) || relations.length > 100) throw new Error("relations须为最多100项的数组");
      const lines = relations.map(relation => {
        if (!/^\w+$/.test(relation.type)) throw new Error("关系类型只使用英文、数字或下划线");
        assertIndexValue("关联实体", relation.target);
        if (relation.target === name) throw new Error("不保存自引用关系");
        return `- ${relation.type}: ${relation.target}`;
      });
      next = updateSections(next, { Relations: [...new Set(lines)].join("\n") });
    }
    if (metadata?.files !== undefined && !refreshSources) {
      nextMetadata.sourceHashes = Object.fromEntries(Object.entries(nextMetadata.sourceHashes || {}).filter(([key]) => nextMetadata.files.includes(key)));
    }
    if (refreshSources) {
      let root = nextMetadata.projectRoot;
      if (!root) {
        for (const row of allRows) {
          if (row.project !== nextRow.project || row.status === "deprecated") continue;
          const { metadata: candidate } = parseMetadata(readEntity(row.name) || "");
          if (candidate.role === "overview" && candidate.projectRoot) {
            root = candidate.projectRoot;
            break;
          }
        }
      }
      if (!root) throw new Error("核对来源需要实体或项目总览中的projectRoot");
      nextMetadata.sourceHashes = {};
      for (const source of nextMetadata.files || []) nextMetadata.sourceHashes[source] = sourceHash(root, source, true);
      nextMetadata.reviewedAt = new Date().toISOString();
    }
    if (metadata !== undefined || aliasesAdded || refreshSources) next = writeMetadata(next, nextMetadata);
    const indexChanged = !previousRow || Object.keys(nextRow).some(key => nextRow[key] !== previousRow[key]);
    if (!isNew && next === previous && !indexChanged) return returnResult ? { action: "unchanged", name, revision: currentRevision } : false;
    if (!isNew) {
      const historyDir = path.join(MEMORY_DIR, ".history", path.basename(file, ".md"));
      fs.mkdirSync(historyDir, { recursive: true });
      const historyFile = path.join(historyDir, `${currentRevision}.json`);
      if (!fs.existsSync(historyFile)) {
        atomicWriteFile(historyFile, JSON.stringify({ row: previousRow || nextRow, content: previous, savedAt: new Date().toISOString() }));
        pruneHistory(historyDir);
      }
    }
    atomicWriteFile(file, next);
    try {
      if (indexChanged) {
        const rows = allRows.filter(row => row.name !== name);
        rows.push(nextRow);
        writeIndex(rows, name);
      }
    } catch (error) {
      if (isNew) fs.unlinkSync(file);
      else atomicWriteFile(file, previous);
      throw error;
    }
    invalidateCache(name);
    return returnResult ? { action: isNew ? "created" : "updated", name, revision: revisionOf(next) } : isNew;
  });
}

export const writeEntity = saveEntity;

export function restoreMemory({ name, revision, expectedRevision }) {
  if (![revision, expectedRevision].every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value))) {
    throw new Error("请提供历史 revision 和当前 expectedRevision");
  }
  return saveEntity({ name, expectedRevision }, { returnResult: true, restoreRevision: revision });
}

// 交接单独存放，项目和任务名都不直接作为路径。未完成的进度不进入长期记忆索引。
function handoffKey(value, field) {
  if (typeof value !== "string" || !value.trim() || value.trim() === "*" || /[\r\n\0]/.test(value)) {
    throw new Error(`${field} 须为具体的单行名称`);
  }
  return value.trim();
}

function handoffDirectory(project) {
  return path.join(MEMORY_DIR, ".handoffs", revisionOf(project));
}

function readProgress(project, key) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(handoffDirectory(project), key + ".json"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const record = JSON.parse(raw);
  if (record.project !== project || revisionOf(record.task) !== key) throw new Error("交接文件与任务不一致");
  return { ...record, revision: revisionOf(raw) };
}

export function readHandoff({ project, task }) {
  return readProgress(handoffKey(project, "project"), revisionOf(handoffKey(task, "task")));
}

export function listHandoffs({ project, includeCompleted = false }) {
  project = handoffKey(project, "project");
  const dir = handoffDirectory(project);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(file => /^[a-f0-9]{64}\.json$/.test(file))
    .map(file => readProgress(project, file.slice(0, -5)))
    .filter(item => item && (includeCompleted || item.status === "active"))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.task.localeCompare(b.task));
}

function updateHandoff(input, complete) {
  const project = handoffKey(input.project, "project");
  const task = handoffKey(input.task, "task");
  const key = revisionOf(task);
  return withWriteLock(() => {
    const previous = readProgress(project, key);
    if (complete && !previous) throw new Error("交接任务不存在");
    if ((previous?.revision ?? "") !== (input.expectedRevision ?? "")) {
      const error = new Error("进度已被其他会话更新，请重新读取后合并");
      error.code = "REVISION_CONFLICT";
      error.currentRevision = previous?.revision ?? "";
      throw error;
    }
    const { progress, next } = complete ? previous : input;
    const files = input.files ?? previous?.files ?? [];
    const threads = input.threads ?? previous?.threads ?? [];
    if (!Array.isArray(threads) || threads.length > 8 || threads.some(link =>
      typeof link !== "string" || link.length > 2000 || !/^\[[^\r\n]+\]\(t3-thread:\/\/v2\/[^\s/()]+\/[^\s()]+\)$/.test(link))) {
      throw new Error("请使用 T3 返回的原始会话链接，最多 8 条");
    }
    if (typeof progress !== "string" || !progress.trim() || typeof next !== "string" ||
        !Array.isArray(files) || files.some(file => typeof file !== "string" || !file.trim())) {
      throw new Error("保存进度需要 progress、next 和可选的文件路径列表");
    }
    const status = complete ? "completed" : "active";
    const updatedAt = new Date(Math.max(Date.now(), previous ? Date.parse(previous.updatedAt) + 1 : 0)).toISOString();
    const record = { project, task, progress, next, files: [...new Set(files)], threads: [...new Set(threads)], status, updatedAt };
    const raw = JSON.stringify(record);
    fs.mkdirSync(handoffDirectory(project), { recursive: true });
    atomicWriteFile(path.join(handoffDirectory(project), key + ".json"), raw);
    return { ...record, revision: revisionOf(raw) };
  });
}

export function saveHandoff(input) {
  return updateHandoff(input, false);
}

export function completeHandoff({ project, task, expectedRevision }) {
  return updateHandoff({ project, task, expectedRevision }, true);
}

function handoffHints(project, task, warnings) {
  if (project === "*" || !fs.existsSync(handoffDirectory(project))) return [];
  try {
    const items = task.trim()
      ? [readProgress(project, revisionOf(task.trim()))].filter(item => item?.status === "active")
      : listHandoffs({ project }).slice(0, 3);
    return items.map(({ task, progress, next, revision }) => ({
      task, progress: truncateText(progress, 120), next: truncateText(next, 100), revision,
    }));
  } catch {
    warnings.push("临时进度暂不可读，请用 memory_handoff 核对");
    return [];
  }
}

export function deleteEntity(name) {
  return withWriteLock(() => {
    const file = entityFilePath(name);
    const rows = parseIndex();
    const existed = fs.existsSync(file) || rows.some(row => row.name === name);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    writeIndex(rows.filter(row => row.name !== name), name);
    return existed;
  });
}

export function listEntities(project) {
  const rows = parseIndex();
  return project ? rows.filter(row => row.project === project) : rows;
}

function bodySectionNames(headings) {
  return headings.filter(section => section.name !== METADATA_SECTION && section.name !== "Relations")
    .map(section => section.name);
}

function prepareDocument(row) {
  const content = Object.hasOwn(row, "content") ? String(row.content || "") : readEntity(row.name) || "";
  const localName = row.name.includes("::") ? row.name.split("::").slice(1).join("::") : row.name;
  const headings = sectionsOf(content);
  const parsed = parseMetadata(content, headings);
  const body = withoutMachineSections(content, headings);
  let contentText, identifierTexts;
  return {
    ...row,
    content,
    body,
    sectionNames: bodySectionNames(headings),
    summary: parsed.metadata.summary ? truncateText(parsed.metadata.summary, 140) : bodySummary(body, row.name),
    updatedAt: String(row.updatedAt || ""),
    metadata: parsed.metadata,
    warnings: parsed.warnings,
    revision: revisionOf(content),
    relations: parseRelations(content, headings),
    _fullNameKey: compactKey(row.name),
    _aliasKeys: (parsed.metadata.aliases || []).map(compactKey),
    _nameText: normalizeText(localName),
    _keywordsText: normalizeText([row.keywords, ...(parsed.metadata.aliases || [])].join(" ")),
    _typeText: normalizeText(row.type),
    get _contentText() {
      return contentText ??= normalizeText([parsed.metadata.summary || "", body].join(" "));
    },
    get _identifierTexts() {
      return identifierTexts ??= [localName, row.keywords, ...(parsed.metadata.aliases || []), parsed.metadata.summary, body]
        .map(value => normalizeText(value, false));
    },
  };
}

function pruneHistory(historyDir) {
  const files = fs.readdirSync(historyDir).filter(file => /^[a-f0-9]{64}\.json$/.test(file));
  if (files.length <= MAX_HISTORY_PER_ENTITY) return;
  const entries = files.map(file => {
    const full = path.join(historyDir, file);
    let sortKey = "";
    try {
      sortKey = String(JSON.parse(fs.readFileSync(full, "utf-8")).savedAt || "");
    } catch {
      try { sortKey = fs.statSync(full).mtime.toISOString(); } catch { sortKey = ""; }
    }
    return { full, sortKey };
  }).sort((a, b) => b.sortKey.localeCompare(a.sortKey));
  for (const entry of entries.slice(MAX_HISTORY_PER_ENTITY)) {
    try { fs.unlinkSync(entry.full); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

function indexRows(force = false) {
  // 原子替换会改变目录时间，即使另一进程刚写完、watch 回调尚未运行也能发现。
  const stamp = fileStamp(fs.statSync(MEMORY_DIR, { bigint: true }));
  if (force || !indexCache || !watching || stamp !== directoryStamp) {
    links = null;
    indexCache = parseIndex();
    directoryStamp = stamp;
    const activeNames = new Set(indexCache.map(row => row.name));
    for (const name of entityDocCache.keys()) {
      if (!activeNames.has(name)) entityDocCache.delete(name);
    }
  }
  return indexCache;
}

function getDocuments({ project = "*", includeDeprecated = true, force = false } = {}) {
  const start = performance.now();
  try {
    return scopeDocuments(indexRows(force), project, includeDeprecated).map(row => loadDocument(row, force));
  } finally {
    loadMicros += Math.round((performance.now() - start) * 1000);
  }
}

// Only warm cold entries. Recheck their stamps synchronously before using them,
// including when another connection replaced a file during the asynchronous read.
async function warmRows(index, rows) {
  let cursor = 0;
  async function worker() {
    while (cursor < rows.length && index === indexCache) {
      const row = rows[cursor++];
      if (entityDocCache.has(row.name)) continue;
      const file = entityFilePath(row.name);
      const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
      if (!stat) continue;
      let content;
      try { content = await fs.promises.readFile(file, "utf8"); }
      catch { continue; } // The regular synchronous lookup reports persistent read errors.
      if (index === indexCache && !entityDocCache.has(row.name)) {
        entityDocCache.set(row.name, { fileKey: path.basename(file).toLowerCase(), stamp: fileStamp(stat), content });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, rows.length) }, worker));
}

export async function warmDocuments(project, includeDeprecated = false) {
  if (!watching || typeof project !== "string" || !project.trim()) return;
  const start = performance.now();
  const index = indexRows();
  await warmRows(index, scopeDocuments(index, project.trim(), includeDeprecated));
  loadMicros += Math.round((performance.now() - start) * 1000);
}

function loadDocument(row, force = false) {
  const cached = !force ? entityDocCache.get(row.name) : null;
  if (cached?.row === row) return cached.doc;
  const file = entityFilePath(row.name);
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  const stamp = fileStamp(stat);
  const rowKey = `${row.keywords}\0${row.type}\0${row.project}\0${row.status}\0${row.replacement}`;
  if (cached && cached.stamp === stamp && cached.rowKey === rowKey) {
    cached.row = row;
    return cached.doc;
  }
  const content = cached?.stamp === stamp ? cached.content ?? cached.doc.content : readEntity(row.name) || "";
  const doc = prepareDocument({ ...row, updatedAt: stat?.mtime.toISOString(), content });
  entityDocCache.set(row.name, { fileKey: path.basename(file).toLowerCase(), row, stamp, rowKey, doc });
  return doc;
}

function fileStamp(stat) {
  return stat ? `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}` : "missing";
}

function scopeDocuments(documents, project, includeDeprecated) {
  return documents.filter(document => {
    if (!includeDeprecated && document.status === "deprecated") return false;
    if (project === "*") return true;
    if (project === "global") return document.project === "global";
    return document.project === project || document.project === "global";
  });
}

function matchesToken(text, token) {
  if (/\p{Script=Han}/u.test(token)) return text.includes(token);
  return text === token ||
    text.startsWith(`${token} `) ||
    text.endsWith(` ${token}`) ||
    text.includes(` ${token} `);
}

export function rankDocuments(documents, query, options = {}) {
  const start = performance.now();
  try {
    return rankCandidates(documents, query, options);
  } finally {
    searchMicros += Math.round((performance.now() - start) * 1000);
  }
}

function rankCandidates(documents, query, options) {
  const project = String(options.project || "").trim();
  if (!project) throw new Error("project参数不能为空");
  const limit = clampLimit(options.limit, 3, options.maxLimit || 50);
  const includeDeprecated = Boolean(options.includeDeprecated);
  const scoped = scopeDocuments(documents, project, includeDeprecated)
    .map(document => document._nameText ? document : prepareDocument(document));
  const terms = [...new Set([query, ...(options.queries || [])].filter(term => String(term || "").trim()))];
  if (!terms.length) terms.push("");
  const top = hits => hits.sort(compareHits).slice(0, limit).map((hit, index) => formatHit(hit, index, options));
  if (terms.length === 1) return top(scoreQuery(scoped, terms[0], options, project));
  const matches = new Map();
  for (const term of terms) {
    for (const hit of scoreQuery(scoped, term, options, project)) {
      const prior = matches.get(hit.name);
      if (!prior || compareHits(hit, prior) < 0) matches.set(hit.name, hit);
    }
  }
  return top([...matches.values()]);
}

function scoreQuery(scoped, query, options, project) {
  const filler = new Set(["修改", "调整", "处理", "相关", "当前", "需要", "帮我", "一下", "查找", "查询", "如何", "怎么"]);
  const addresses = new Set();
  const words = String(query || "").normalize("NFKC").replace(IPV4_PATTERN, value => {
    if (!isIPv4(value)) return value;
    addresses.add(value);
    return " ";
  });
  const queryTokens = tokenize(words).filter(token => !filler.has(token));
  const projectTokens = project === "*" || project === "global"
    ? new Set()
    : new Set(tokenize(project));
  const queryText = normalizeText(words);
  const queryKey = compactKey(query);
  const identifiers = [...new Set(String(query || "").normalize("NFKC").match(/[A-Za-z][A-Za-z0-9_]*/g) || [])]
    .filter(value => /[a-z\d][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]/.test(value))
    .filter(value => normalizeText(value) !== normalizeText(project));
  const identifierForms = [...new Set(identifiers.flatMap(value => {
    const words = normalizeText(value);
    return [normalizeText(value, false), words, words.replace(/ /g, "_"), compactKey(value)];
  }))];

  const documentFrequency = new Map();
  // 词频和排序共用命中结果，避免为每个词扫描两遍正文。
  const hits = scoped.map(document => {
    const name = [], keywords = [], type = [], content = [];
    for (const token of queryTokens) {
      const inName = matchesToken(document._nameText, token);
      const inKeywords = matchesToken(document._keywordsText, token);
      const inType = matchesToken(document._typeText, token);
      const inBody = matchesToken(document._contentText, token);
      if (inName || inKeywords || inType || inBody) documentFrequency.set(token, (documentFrequency.get(token) || 0) + 1);
      if (document.project !== "global" && projectTokens.has(token)) continue;
      if (inName) name.push(token);
      if (inKeywords) keywords.push(token);
      if (inType) type.push(token);
      if (inBody) content.push(token);
    }
    return { document, nameHits: name, keywordHits: keywords, typeHits: type, contentHits: content };
  });

  // 混合字母与数字的产品名（如 T3）比其他项目共用的普通词更能限定主题。
  const codes = queryTokens.filter(token => /^[a-z]+\d+[a-z\d]*$/.test(token)
    && !projectTokens.has(token) && documentFrequency.get(token));
  const ranked = [];
  const projectWords = queryTokens.filter(token => !projectTokens.has(token));
  // The rarest known term anchors a query. It depends on the scope, not on each hit.
  function anchorsFor(tokens) {
    if (codes.length) return codes;
    const known = tokens.filter(token => documentFrequency.has(token));
    const least = Math.min(...known.map(token => documentFrequency.get(token)));
    return known.filter(token => documentFrequency.get(token) === least);
  }
  const localAnchors = anchorsFor(projectWords);
  const globalAnchors = anchorsFor(queryTokens);
  for (const { document, nameHits, keywordHits, typeHits, contentHits } of hits) {
    const tokens = document.project === "global" ? queryTokens : projectWords;
    let addressHits = [];
    if (addresses.size) {
      const fields = [document.name, document.keywords, ...(document.metadata.aliases || []), document.metadata.summary, document.body];
      const found = fields.join(" ").normalize("NFKC").match(IPV4_PATTERN) || [];
      addressHits = [...new Set(found.filter(ip => addresses.has(ip)))];
    }
    const exactName = !addresses.size && queryKey && queryKey === document._fullNameKey;
    const exactAlias = !addresses.size && queryKey && document._aliasKeys.includes(queryKey);
    const phraseInName = queryText.length >= 2 && document._nameText.includes(queryText);
    const phraseInKeywords = queryText.length >= 2 && document._keywordsText.includes(queryText);
    const identifierMatch = identifierForms.length && document._identifierTexts.some(text => identifierForms.some(identifier => matchesToken(text, identifier)));
    const metadataHits = [...new Set([...nameHits, ...keywordHits, ...typeHits])];
    const fileMatches = [];
    if (options.files?.length && document.metadata.files?.length) {
      const root = projectRootFor(document.project, document.metadata, scoped);
      for (const file of document.metadata.files) {
        if (options.files.some(requested => sameSourceFile(file, requested, root))) fileMatches.push(file);
      }
    }
    const allMetadata = tokens.length > 0 && metadataHits.length === tokens.length;
    const allContent = tokens.length > 0 && contentHits.length === tokens.length;

    let tier = 0;
    let matchReason = "";
    if (exactName) {
      tier = 6;
      matchReason = "实体名称精确匹配";
    } else if (addressHits.length) {
      tier = 5;
      matchReason = "完整 IPv4 地址匹配";
    } else if (exactAlias) {
      tier = 5;
      matchReason = "别名精确匹配";
    } else if (identifierMatch) {
      tier = 5;
      matchReason = "完整标识符匹配";
    } else if (phraseInName || phraseInKeywords) {
      tier = 5;
      matchReason = phraseInName ? "实体名称短语匹配" : "关键词短语匹配";
    } else if (allMetadata) {
      tier = 4;
      matchReason = "元数据全词命中";
    } else if (metadataHits.length > 0) {
      tier = 3;
      matchReason = "元数据部分命中";
    } else if (allContent) {
      tier = 2;
      matchReason = "正文全词命中";
    } else if (contentHits.length > 0) {
      tier = 1;
      matchReason = "正文部分命中";
    } else if (fileMatches.length) {
      tier = 5;
      matchReason = "来源文件匹配";
    } else {
      continue;
    }

    const matchedTokens = [...new Set([...addressHits, ...metadataHits, ...contentHits])];
    const tokenCount = tokens.length + addresses.size;
    const coverage = tokenCount ? matchedTokens.length / tokenCount : Number(exactName);
    const exactness = exactName ? 3 : exactAlias ? 2 : identifierMatch || (!identifiers.length && (phraseInName || phraseInKeywords)) ? 1 : 0;
    const anchors = document.project === "global" ? globalAnchors : localAnchors;
    const reliableText = Boolean(addressHits.length || exactness || (
      !identifiers.length && matchedTokens.length &&
      (!anchors.length || anchors.some(token => matchedTokens.includes(token))) &&
      (tokens.length < 4 || matchedTokens.length / tokens.length >= 0.4)
    ));
    if (!reliableText) {
      if (!fileMatches.length) continue;
      tier = 5;
      matchReason = queryText ? "来源文件匹配（任务文本未可靠命中）" : "来源文件匹配";
    }
    const rarity = matchedTokens.reduce((sum, token) => {
      const frequency = documentFrequency.get(token) || 0;
      return sum + Math.log((scoped.length + 1) / (frequency + 1));
    }, 0);
    const fieldPriority = nameHits.length * 3 + keywordHits.length * 2 + typeHits.length;
    const scopePriority = project !== "*" && document.project === project ? 2 : 1;

    ranked.push({
      queryText, addresses,
      name: document.name,
      type: document.type,
      project: document.project,
      status: document.status,
      replacement: document.replacement,
      summary: document.summary,
      body: document.body,
      sectionNames: document.sectionNames,
      tokens,
      updatedAt: document.updatedAt,
      matchReason,
      matchedTokens,
      fileMatches,
      revision: document.revision,
      role: document.metadata.role || "",
      _addressCount: addressHits.length,
      _filePriority: fileMatches.length ? 1 : 0,
      _textPriority: reliableText ? 1 : 0,
      _exactness: exactness,
      _tier: tier,
      _coverage: coverage,
      _rarity: rarity,
      _fieldPriority: fieldPriority,
      _scopePriority: scopePriority,
    });
  }

  // Keep address and context filtering local to each independent query.
  let selected = ranked.some(hit => hit._addressCount) ? ranked.filter(hit => hit._addressCount || hit.fileMatches.length) : ranked;
  if (options.forContext && project !== "*" && project !== "global") {
    selected = selected.filter(item => item.project === project || item._exactness || item._addressCount
      || item._filePriority || (item._coverage === 1 && item._tier >= 4));
  }
  return selected;
}

function compareHits(a, b) {
  return (
    b._addressCount - a._addressCount ||
    b._exactness - a._exactness ||
    b._textPriority - a._textPriority ||
    b._filePriority - a._filePriority ||
    b._coverage - a._coverage ||
    b._scopePriority - a._scopePriority ||
    b._tier - a._tier ||
    b._rarity - a._rarity ||
    b._fieldPriority - a._fieldPriority ||
    a.name.localeCompare(b.name)
  );
}

function formatHit(result, index, options) {
  const { addresses, queryText } = result;
  return {
    rank: index + 1,
    ...(options.forContext ? { exactName: result._exactness === 3, exactAlias: result._exactness === 2 } : {}),
    ...(index === 0 && result.sectionNames.length ? { sectionNames: result.sectionNames.slice(0, 10) } : {}),
    name: result.name,
    type: result.type,
    project: result.project,
    status: result.status,
    replacement: result.replacement,
    summary: result.summary,
    excerpt: options.includeExcerpt === false ? "" : matchedExcerpt(result.body, result.name, result.tokens, queryText, result.summary, addresses),
    updatedAt: result.updatedAt,
    matchReason: addresses.size && !result._addressCount ? `${result.matchReason}（未命中完整 IPv4 地址）` : result.matchReason,
    matchedTokens: result.matchedTokens,
    fileMatches: result.fileMatches,
    revision: result.revision,
    role: result.role,
  };
}

export function browseIndex({ project, limit, offset = 0, includeDeprecated = false }) {
  const rows = parseIndex().filter(row => includeDeprecated || row.status !== "deprecated");
  const listing = project === "*"
    ? Object.entries(countBy(rows, "project")).map(([name, count]) => ({ name, count }))
    : rows.filter(row => row.project === project).map(({ name, type, status, replacement }) => ({ name, type, status, replacement }));
  listing.sort((a, b) => a.name.localeCompare(b.name));
  const total = listing.length;
  const end = offset + clampLimit(limit, 3, MAX_RECALL_LIMIT);
  return {
    total, offset, nextOffset: end < total ? end : null,
    [project === "*" ? "projects" : "entities"]: listing.slice(offset, end),
  };
}

export function searchMemories(query, options = {}) {
  if (!String(query || "").trim() && !options.queries?.length && !options.files?.length) return [];
  const project = String(options.project || "").trim();
  return rankDocuments(getDocuments({ project, includeDeprecated: Boolean(options.includeDeprecated) }), query, options);
}

function projectRootFor(project, metadata = {}, documents = []) {
  return metadata.projectRoot || documents.find(document => document.project === project && document.status !== "deprecated" && document.metadata?.role === "overview" && document.metadata.projectRoot)?.metadata.projectRoot || "";
}

function fileKey(file, root) {
  let value = String(file).replace(/\\/g, "/");
  if (root && path.isAbsolute(file)) value = path.relative(root, file).replace(/\\/g, "/");
  value = path.posix.normalize(value).replace(/^\.\//, "");
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function sameSourceFile(left, right, root) {
  const a = fileKey(left, root);
  const b = fileKey(right, root);
  return a === b || (!b.includes("/") && path.posix.basename(a) === b);
}

function sourceHash(root, source, bypassCache = false) {
  if (!path.isAbsolute(root)) throw new Error("projectRoot须为绝对路径");
  const actualRoot = fs.realpathSync(root);
  const actual = fs.realpathSync(path.resolve(actualRoot, source));
  const relative = path.relative(actualRoot, actual);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`来源超出登记项目: ${source}`);
  const stat = fs.statSync(actual, { bigint: true });
  if (!stat.isFile() || stat.size > 5n * 1024n * 1024n) throw new Error(`来源不是文件或超过5MiB: ${source}`);
  const stamp = `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`;
  const mtimeMs = Number(stat.mtimeNs / 1000000n);
  if (!bypassCache && mtimeMs < Date.now() - 1000) {
    const cached = sourceHashCache.get(actual);
    if (cached && cached.stamp === stamp) return cached.hash;
  }
  const hash = revisionOf(fs.readFileSync(actual));
  if (sourceHashCache.size >= MAX_SOURCE_HASH_CACHE) sourceHashCache.clear();
  sourceHashCache.set(actual, { stamp, hash });
  return hash;
}

function sourceStatus(document, documents, files = document.metadata.files || []) {
  const root = projectRootFor(document.project, document.metadata, documents);
  return files.map(file => {
    const expected = document.metadata.sourceHashes?.[file];
    if (!root || !expected) return { path: file, status: "unverified" };
    try {
      return { path: file, status: sourceHash(root, file) === expected ? "unchanged" : "changed" };
    } catch (error) {
      return { path: file, status: error.code === "ENOENT" ? "missing" : "unavailable", detail: error.message };
    }
  });
}

// 快照只保存散列和文件属性。它只能提供候选，命中后仍从 Markdown 验证实际路径和版本。
const linkCacheFile = process.env.FASTCTX_KIT_INDEX_DIR
  ? path.join(process.env.FASTCTX_KIT_INDEX_DIR, revisionOf(MEMORY_DIR) + ".links-v1.json") : null;
let linkRecords;

function cachedLinkRecords() {
  if (!linkCacheFile) return new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(linkCacheFile, "utf8"));
    const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
    if (Array.isArray(raw.records) && raw.records.every(([id, r]) =>
      digest(id) && typeof r.stamp === "string" && typeof r.overview === "boolean" && typeof r.ownRoot === "boolean" &&
      (r.rootHash === "" || digest(r.rootHash)) && Array.isArray(r.paths) && r.paths.every(digest)
    ) && revisionOf(JSON.stringify(raw.records)) === raw.checksum) return new Map(raw.records);
  } catch { /* 缺失或损坏时按记忆文件重建。 */ }
  return new Map();
}

function realPathOrSelf(file) {
  try { return fs.realpathSync.native(file); } catch { return file; }
}

function sourceKeys(root, file, realRoot) {
  if (!root || !path.isAbsolute(root)) return [];
  const absolute = path.resolve(root, file);
  const relative = path.relative(root, absolute);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return [];
  const keys = [revisionOf(fileKey(absolute))];
  if (realRoot !== root) keys.push(revisionOf(fileKey(path.resolve(realRoot, relative))));
  return keys;
}

export async function warmLinks() {
  if (!watching || links) return;
  const index = indexRows();
  const start = performance.now();
  linkRecords ??= cachedLinkRecords();
  const roots = new Set();
  const rows = index.filter(row => {
    if (row.status === "deprecated") return false;
    const record = linkRecords.get(revisionOf(row.name));
    if (!record) return true;
    if (!record.ownRoot || roots.has(record.rootHash)) return false;
    roots.add(record.rootHash);
    return true;
  });
  await warmRows(index, rows);
  indexMicros += Math.round((performance.now() - start) * 1000);
}

function buildLinks(index) {
  const start = performance.now();
  linkRecords ??= cachedLinkRecords();
  const rows = index.filter(row => row.status !== "deprecated");
  const next = new Map();
  const roots = new Map();
  const byPath = new Map();
  const metadata = new Map();
  const prefetched = new Map();
  const realRoots = new Map();
  const sharedRoots = new Map();
  function resolveRoot(root) {
    if (root && !realRoots.has(root)) realRoots.set(root, realPathOrSelf(root));
    return realRoots.get(root);
  }
  function meta(row) {
    if (!metadata.has(row)) {
      const text = prefetched.get(row) ?? readEntity(row.name) ?? "";
      metadata.set(row, text.includes(METADATA_SECTION) ? parseMetadata(text).metadata : {});
    }
    return metadata.get(row);
  }
  let dirty = rows.length !== linkRecords.size;
  const records = rows.map(row => {
    const id = revisionOf(row.name);
    const stat = fs.statSync(entityFilePath(row.name), { bigint: true, throwIfNoEntry: false });
    const stamp = fileStamp(stat);
    const cached = entityDocCache.get(row.name);
    if (cached?.stamp === stamp) {
      if (cached.doc) metadata.set(row, cached.doc.metadata);
      else prefetched.set(row, cached.content);
    }
    let record = linkRecords.get(id);
    if (record?.stamp !== stamp) {
      const data = meta(row);
      record = { stamp, ownRoot: Boolean(data.projectRoot), overview: data.role === "overview" && Boolean(data.projectRoot) };
      dirty = true;
    }
    if (record.overview && !roots.has(row.project)) roots.set(row.project, row);
    next.set(id, record);
    return record;
  });
  for (const [order, row] of rows.entries()) {
    const record = records[order];
    const overview = roots.get(row.project);
    // Only unchanged owners retain their previous root hash. Resolve each distinct root again for junction changes.
    const previous = record.ownRoot && record.rootHash;
    const root = record.ownRoot ? (previous && sharedRoots.get(previous)) || meta(row).projectRoot
      : overview && meta(overview).projectRoot;
    if (previous) sharedRoots.set(previous, root);
    const rootHash = root ? revisionOf(JSON.stringify([root, resolveRoot(root)])) : "";
    if (record.rootHash !== rootHash) {
      const data = meta(row);
      record.paths = [...new Set((data.files || []).flatMap(file => sourceKeys(root, file, resolveRoot(root))))];
      record.rootHash = rootHash;
      dirty = true;
    }
    for (const key of record.paths) {
      if (!byPath.has(key)) byPath.set(key, []);
      byPath.get(key).push(order);
    }
  }
  linkRecords = next;
  if (dirty && linkCacheFile) {
    try {
      const records = [...next];
      fs.mkdirSync(path.dirname(linkCacheFile), { recursive: true, mode: 0o700 });
      atomicWriteFile(linkCacheFile, JSON.stringify({ records, checksum: revisionOf(JSON.stringify(records)) }), 0o600);
    } catch { /* 只读环境仍可使用当前进程内的索引。 */ }
  }
  indexMicros += Math.round((performance.now() - start) * 1000);
  return { byPath, rows, roots };
}

export function linkedMemories(files) {
  const requested = new Set();
  for (const file of files) {
    if (!path.isAbsolute(file)) continue;
    const absolute = path.resolve(file);
    requested.add(revisionOf(fileKey(absolute)));
    const real = realPathOrSelf(absolute);
    if (real !== absolute) requested.add(revisionOf(fileKey(real)));
  }
  if (!requested.size) return [];
  const index = indexRows();
  links ??= buildLinks(index);
  const candidates = new Set();
  for (const key of requested) for (const order of links.byPath.get(key) || []) candidates.add(order);
  const matches = [];
  for (const order of [...candidates].sort((a, b) => a - b)) {
    const doc = loadDocument(links.rows[order]);
    const overview = links.roots.get(doc.project);
    const documents = overview && !doc.metadata.projectRoot ? [loadDocument(overview)] : [];
    const root = projectRootFor(doc.project, doc.metadata, documents);
    const realRoot = root && realPathOrSelf(root);
    const sources = (doc.metadata.files || []).filter(file => sourceKeys(root, file, realRoot).some(key => requested.has(key)));
    if (sources.length) matches.push({
      name: doc.name, project: doc.project, revision: doc.revision, summary: doc.summary,
      sources: sourceStatus(doc, documents, sources),
    });
  }
  return matches;
}

export function readMemory(name, revision, { sections, summaryOnly = false, includeHistory = true, includeSources = true, maxChars } = {}) {
  const rows = parseIndex();
  let row = rows.find(item => item.name === name);
  let content = readEntity(name);
  const requestedName = name;
  // 只兼容同项目未带前缀的旧名称。历史版本和写入仍按原名精确定位。
  if (!revision && !row && content === null && name.includes("::")) {
    const matches = rows.filter(item => !item.name.includes("::") && `${item.project}::${item.name}` === name);
    if (matches.length === 1) {
      const legacyContent = readEntity(matches[0].name);
      if (legacyContent !== null) {
        row = matches[0];
        name = row.name;
        content = legacyContent;
      }
    }
  }
  const currentRevision = content === null ? "" : revisionOf(content);
  const historical = Boolean(revision && revision !== currentRevision);
  if (historical) {
    if (!/^[a-f0-9]{64}$/.test(revision)) throw new Error("revision须为SHA-256");
    const historyFile = path.join(MEMORY_DIR, ".history", path.basename(entityFilePath(name), ".md"), `${revision}.json`);
    if (!fs.existsSync(historyFile)) content = null;
    else {
      const saved = JSON.parse(fs.readFileSync(historyFile, "utf-8"));
      if (saved.row.name !== name || revisionOf(saved.content) !== revision) throw new Error("历史版本内容与标识不一致");
      row = saved.row;
      content = saved.content;
    }
  }
  const historyDir = path.join(MEMORY_DIR, ".history", path.basename(entityFilePath(name), ".md"));
  const history = includeHistory && fs.existsSync(historyDir) ? fs.readdirSync(historyDir).filter(file => /^[a-f0-9]{64}\.json$/.test(file)).map(file => {
    const saved = JSON.parse(fs.readFileSync(path.join(historyDir, file), "utf-8"));
    return { revision: file.slice(0, -5), savedAt: saved.savedAt || "" };
  }).sort((a, b) => b.savedAt.localeCompare(a.savedAt)).slice(0, 20) : [];
  if (content === null) return { found: false, name, type: "", project: "", status: "", replacement: "", content: "", revision: "", currentRevision, historical, history, metadata: {}, relations: [], sources: [], warnings: [] };
  const availableSections = sectionsOf(content);
  const { metadata, warnings } = parseMetadata(content, availableSections);
  if (requestedName !== name) warnings.push(`已匹配旧名称，更新请使用 ${name}`);
  const missingSections = (sections || []).filter(name => !availableSections.some(section => section.name === name));
  let selectedContent = content;
  if (summaryOnly) {
    selectedContent = metadata.summary || bodySummary(withoutMachineSections(content, availableSections), name);
  } else if (sections) {
    selectedContent = availableSections.filter(section => sections.includes(section.name)).map(section => content.slice(section.start, section.end)).join("\n");
  }
  const contentTruncated = maxChars !== undefined && selectedContent.length > maxChars;
  if (contentTruncated) selectedContent = selectedContent.slice(0, maxChars);
  let sources = [];
  if (!historical && includeSources && metadata.files?.length) {
    const documents = metadata.projectRoot || !row ? [] : getDocuments({ project: row.project });
    sources = sourceStatus({ ...row, metadata }, documents);
  }
  return {
    found: true, name, type: row?.type || "", project: row?.project || "", status: row?.status || "", replacement: row?.replacement || "", content: selectedContent,
    sectionNames: bodySectionNames(availableSections), missingSections, contentTruncated,
    revision: revision || currentRevision, currentRevision, historical, history,
    metadata, relations: parseRelations(content, availableSections),
    sources, warnings,
  };
}

function projectTracking(project, documents) {
  if (["global", "*"].includes(project)) return null;
  const roots = [...new Set(documents.filter(document => document.project === project && document.metadata.role === "overview" && document.metadata.projectRoot)
    .map(document => {
      if (!path.isAbsolute(document.metadata.projectRoot)) throw new Error("projectRoot须为绝对路径");
      return fs.realpathSync(document.metadata.projectRoot);
    }))];
  if (!roots.length) return null;
  if (roots.length !== 1) throw new Error("项目总览登记了多个不同的projectRoot，请先明确项目入口");
  const root = roots[0];
  const sources = [];
  const warnings = [];
  for (const document of documents.filter(item => item.project === project)) {
    const ownRoot = projectRootFor(project, document.metadata, documents);
    for (const file of document.metadata.files || []) {
      try {
        sources.push({ path: sourcePath(root, path.resolve(ownRoot, file)), hash: document.metadata.sourceHashes?.[file], name: document.name });
      } catch (error) { warnings.push(`${document.name}: ${error.message}`); }
    }
  }
  return { root, sources, warnings, file: path.join(MEMORY_DIR, ".project-baselines", `${revisionOf(JSON.stringify([project, root]))}.json`) };
}

function readBaseline(file, project, root) {
  if (!fs.existsSync(file)) return null;
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  if (saved.version !== 1 || saved.project !== project || saved.root !== root || !saved.files || Array.isArray(saved.files) || typeof saved.files !== "object"
    || Object.entries(saved.files).some(([file, value]) => sourcePath(root, file) !== file || !value || typeof value.hash !== "string" || (value.stamp !== undefined && typeof value.stamp !== "string"))) {
    throw new Error("项目变化基线无效，保留原文件且不自动重置");
  }
  saved.files = Object.assign(Object.create(null), saved.files);
  return saved;
}

function projectReviewQueue(project, documents, changeOffset, changeLimit, files, entryNames) {
  const result = { status: "not_registered", root: "", mode: "", initialized: false, total: 0, offset: changeOffset, nextOffset: null, changes: [], warnings: [] };
  try {
    const tracking = projectTracking(project, documents);
    if (!tracking) return result;
    const { root, sources, file } = tracking;
    result.root = root;
    result.warnings.push(...tracking.warnings);
    let baseline = readBaseline(file, project, root);
    let scan;
    if (!baseline) {
      withWriteLock(() => {
        baseline = readBaseline(file, project, root);
        if (!baseline) {
          scan = scanProject(root, null, sources);
          baseline = initialBaseline(project, root, scan, sources);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          atomicWriteFile(file, JSON.stringify(baseline));
          result.initialized = true;
        }
      });
    }
    if (!scan) scan = scanProject(root, baseline, sources);
    result.mode = scan.mode;
    result.warnings.push(...scan.warnings);
    const changes = pendingChanges(project, root, baseline, scan.current);
    const preferred = new Set();
    for (const source of files) {
      try { preferred.add(sourcePath(root, source)); } catch { /* 查询文件可属于其他项目。 */ }
    }
    const relevant = new Set(sources.filter(source => entryNames.has(source.name)).map(source => source.path));
    const priority = change => preferred.has(change.path) ? 0 : relevant.has(change.path) ? 1 : 2;
    changes.sort((a, b) => priority(a) - priority(b) || a.path.localeCompare(b.path));
    result.total = changes.length;
    result.status = result.warnings.length ? "partial" : "ready";
    result.changes = changes.slice(changeOffset, changeOffset + changeLimit).map(change => {
      const names = new Set(sources.filter(source => source.path === change.path).map(source => source.name));
      const related = new Set();
      for (const document of documents) for (const relation of document.relations) {
        if (names.has(document.name) && documents.some(item => item.name === relation.target)) related.add(relation.target);
        if (names.has(relation.target)) related.add(document.name);
      }
      for (const name of names) related.delete(name);
      return { ...change, memories: [...names].slice(0, 10), relatedMemories: [...related].slice(0, 10), omittedMemories: Math.max(0, names.size - 10) + Math.max(0, related.size - 10) };
    });
    if (changeOffset + changeLimit < changes.length) result.nextOffset = changeOffset + changeLimit;
    result.warnings = result.warnings.slice(0, 20);
    return result;
  } catch (error) {
    return { ...result, status: "unavailable", warnings: [...result.warnings, `增量检查未完成，未推进基线: ${error.message}`].slice(0, 20) };
  }
}

export function reviewProjectChanges({ project, changes }) {
  if (!Array.isArray(changes) || !changes.length || changes.length > 100) throw new Error("changes须包含1至100个已核对文件");
  return withWriteLock(() => {
    const tracking = projectTracking(project, getDocuments({ project, includeDeprecated: false, force: true }));
    if (!tracking) throw new Error("当前项目尚未登记projectRoot");
    const { root, file } = tracking;
    const baseline = readBaseline(file, project, root);
    if (!baseline) throw new Error("尚无变化基线，请先调用memory_context获取待核对清单");
    const reviewed = new Set();
    for (const change of changes) {
      const relative = sourcePath(root, change.path);
      const current = fingerprint(root, relative);
      if (change.revision !== changeRevision(project, root, relative, current)) {
        const error = new Error(`文件在核对后发生变化，请重新查看: ${relative}`);
        error.code = "CHANGE_CONFLICT";
        throw error;
      }
      if (current) baseline.files[relative] = current;
      else delete baseline.files[relative];
      reviewed.add(relative);
    }
    // 整批校验成功后才写入；只推进选中文件，不改变记忆或来源快照。
    atomicWriteFile(file, JSON.stringify(baseline));
    return { project, reviewed: [...reviewed] };
  });
}

export function buildMemoryContext({ project, task = "", files = [], limit = 3, relatedLimit = 6, maxChars = 12000, maxEntryChars = 4000, view = "full", includeChanges = true, changeOffset = 0, changeLimit = 20 }) {
  if (!String(project || "").trim()) throw new Error("project参数不能为空");
  if (!["full", "summary", "changes"].includes(view)) throw new Error("view须为full、summary或changes");
  limit = clampLimit(limit, 3, MAX_RECALL_LIMIT);
  relatedLimit = Math.max(0, Math.min(Number(relatedLimit) || 0, 20));
  maxChars = Math.max(2000, Math.min(Number(maxChars) || 12000, 50000));
  maxEntryChars = clampLimit(maxEntryChars, 4000, 50000);
  changeOffset = Math.max(0, Math.floor(Number(changeOffset) || 0));
  changeLimit = clampLimit(changeLimit, 20, 100);
  const documents = getDocuments({ project, includeDeprecated: false });
  const byName = new Map(documents.map(document => [document.name, document]));
  // The overview supplies orientation, not a reason to expand every module for a specific task.
  const hasQuery = Boolean(task.trim() || files.length);
  const matches = hasQuery ? rankDocuments(documents, task, {
    project, files, forContext: true, includeExcerpt: false, limit: documents.length || 1, maxLimit: documents.length || 1,
  }) : [];
  // Keep ordinary search unchanged. Within a project, reserve the first slots
  // for explicit names, attached files and local hits before broad global hits.
  const priority = hit => hit.exactName ? 0
    : hit.fileMatches.length && hit.project === project ? 1
    : hit.project === project || hit.fileMatches.length || hit.exactAlias ? 2 : 3;
  const direct = matches.filter(hit => hit.role !== "overview").sort((a, b) => priority(a) - priority(b));
  const overviews = documents.filter(document => document.project === project && document.metadata.role === "overview");
  const seeds = direct.slice(0, limit);
  const queue = new Map();
  const connections = [];
  const warnings = [];
  const omitted = direct.slice(limit).map(result => ({ name: result.name, reason: "direct_limit" }));
  const add = (document, role, reason) => {
    if (!queue.has(document.name)) queue.set(document.name, { document, role, reasons: [] });
    const entry = queue.get(document.name);
    if (role === "direct") entry.role = role;
    if (!entry.reasons.includes(reason)) entry.reasons.push(reason);
  };
  const addDirect = result => {
    add(byName.get(result.name), "direct", result.matchReason);
    if (result.fileMatches.length) add(byName.get(result.name), "direct", `文件匹配: ${result.fileMatches.join(", ")}`);
  };
  // A ranked overview can be the only match without becoming a relation seed.
  const overviewHit = matches.find(hit => hit.project === project && hit.role === "overview" &&
    (!seeds.length || hit.exactName || hit.exactAlias || hit.fileMatches.length));
  for (const result of seeds) if (result.exactName) addDirect(result);
  if (overviewHit) add(byName.get(overviewHit.name), "overview", overviewHit.matchReason);
  for (const result of seeds) if (!result.exactName && priority(result) < 3) addDirect(result);
  for (const overview of overviews) add(overview, "overview", "项目总览入口");
  for (const result of seeds) if (priority(result) === 3) addDirect(result);
  const seedNames = new Set(seeds.map(result => result.name));
  if (!hasQuery) for (const overview of overviews) seedNames.add(overview.name);
  for (const document of documents) {
    for (const relation of document.relations) {
      if (!seedNames.has(document.name) && !seedNames.has(relation.target)) continue;
      if (!byName.has(relation.target)) {
        warnings.push(`未展开关联: ${document.name} → ${relation.target}（缺失、弃用或不在当前作用域）`);
        continue;
      }
      connections.push({ from: document.name, type: relation.type, to: relation.target });
      if (seedNames.has(document.name)) add(byName.get(relation.target), "related", `${document.name} → ${relation.type}`);
      if (seedNames.has(relation.target)) add(document, "related", `${relation.type} → ${relation.target}（反向关联）`);
    }
  }
  if (!overviews.length) warnings.push("当前项目尚未登记总览入口；结果只覆盖已命中的记忆");
  if (!seeds.length && hasQuery && !overviewHit) warnings.push("未找到可靠的直接匹配；项目总览可提供进一步查找入口");
  if (view === "changes") return {
    project, task, files, view, entries: [], connections: [], warnings: [...new Set(warnings)], omitted: [], truncated: false,
    reviewQueue: projectReviewQueue(project, documents, changeOffset, changeLimit, files, new Set(queue.keys())),
    scope: "仅返回待核对清单，不展开记忆正文或逐条来源状态；空entries不表示没有项目记忆。",
  };
  const makeEntry = ({ document, role, reasons }) => ({
    name: document.name, project: document.project, role, summary: document.summary,
    revision: document.revision, reviewedAt: document.metadata.reviewedAt || "", reasons,
    sources: sourceStatus(document, documents), warnings: document.warnings,
    sectionNames: document.sectionNames, content: "", contentTruncated: false,
  });
  // 先为项目入口的摘要和定位信息留位，直接命中的正文仍优先使用剩余空间。
  const overview = overviews.length ? makeEntry(queue.get(overviews[0].name)) : null;
  let reserve = overview ? JSON.stringify(overview).length : 0;
  let overviewReduced = false;
  const entries = [];
  let relatedCount = 0;
  let remaining = maxChars;
  for (const item of queue.values()) {
    const { document, role } = item;
    if (role === "related" && relatedCount++ >= relatedLimit) {
      omitted.push({ name: document.name, reason: "related_limit" });
      continue;
    }
    const entry = document === overviews[0] ? overview : makeEntry(item);
    if (overview && !overviewReduced && !entries.length && reserve + (entry === overview ? 0 : JSON.stringify(entry).length) > remaining) {
      // 总览登记的文件或章节过多时，保留可展开的名称、版本和摘要。
      overview.sources = [];
      overview.sectionNames = [];
      overview.warnings = [...overview.warnings, "预算有限，已省略总览来源和章节，可用 memory_read 展开"];
      overviewReduced = true;
      reserve = JSON.stringify(overview).length;
    }
    const overhead = JSON.stringify(entry).length;
    if (entry === overview) reserve = 0;
    if (remaining - reserve < overhead) {
      omitted.push({ name: document.name, reason: "budget" });
      continue;
    }
    if (view === "full") {
      const body = document.body.trim();
      const room = remaining - reserve - overhead;
      let length = Math.min(body.length, maxEntryChars, room);
      if (entry === overview && length < body.length && room < entry.summary.length) length = 0;
      // JSON 中的引号、换行等需要转义，不能挤占为总览保留的字符。
      let used = JSON.stringify(body.slice(0, length)).length - 2;
      while (used > room) {
        length = Math.floor(length * room / used);
        used = JSON.stringify(body.slice(0, length)).length - 2;
      }
      if (length < body.length && /[\uD800-\uDBFF]/.test(body[length - 1])) length--;
      entry.content = body.slice(0, length);
      entry.contentTruncated = length < body.length;
    }
    remaining -= JSON.stringify(entry).length;
    entries.push(entry);
  }
  const included = new Set(entries.map(entry => entry.name));
  return {
    project, task, files, view, entries, handoffs: handoffHints(project, task, warnings),
    connections: connections.filter(connection => included.has(connection.from) && included.has(connection.to)),
    warnings: [...new Set(warnings)], omitted: omitted.filter(item => !included.has(item.name)).slice(0, 100),
    truncated: overviewReduced || omitted.some(item => !included.has(item.name)) || entries.some(entry => entry.contentTruncated),
    reviewQueue: includeChanges
      ? projectReviewQueue(project, documents, changeOffset, changeLimit, files, included)
      : { status: "skipped", root: "", mode: "", initialized: false, total: 0, offset: changeOffset, nextOffset: null, changes: [], warnings: [] },
    scope: `直接命中与一层显式关联。maxChars约束正文及条目元数据，列表与诊断另计。${view === "summary" ? "摘要模式，可按sectionNames用memory_read展开。" : `每条正文最多${maxEntryChars}字符，可用maxEntryChars调整。`}`,
  };
}

function isCanonicalName(row) {
  if (row.project === "global") return /^[A-Za-z][A-Za-z0-9]*-[^|\s]+$/.test(row.name);
  return row.name.startsWith(`${row.project}::`) && /^[^|\s]+::[A-Za-z][A-Za-z0-9]*-[^|\s]+$/.test(row.name);
}

// 同项目内比较有效记忆，排除标题、来源指纹和关系。只返回线索，不自动调整正文或状态。
function qualityChecks(issues) {
  const aliases = new Map();
  const paragraphs = new Map();
  const bodies = new Map();
  return (doc, sources) => {
    const key = value => JSON.stringify([doc.project, value]);
    for (const alias of new Set((doc.metadata.aliases || []).map(compactKey).filter(Boolean))) {
      const first = aliases.get(key(alias));
      if (first && first !== doc.name) issues.aliasConflicts.push(`${first} ↔ ${doc.name}（别名重叠，请核对用词）`);
      else aliases.set(key(alias), doc.name);
    }
    const body = doc.body.replace(/^#[ \t]+[^\r\n]*$/gm, "").trim();
    const digest = key(revisionOf(body.replace(/\s+/g, " ")));
    const first = bodies.get(digest);
    if (first && first !== doc.name) {
      issues.duplicateContent.push(`${first} ↔ ${doc.name}（正文相同）`);
    } else if (body) {
      bodies.set(digest, doc.name);
      // 只比较共享完整长行的候选，避免全库两两比较。
      const lines = new Set(body.split(/\r?\n/).map(line => line.trim()).filter(line => line.length >= 12 && !line.startsWith("#")));
      const shared = new Map();
      const current = { name: doc.name, count: lines.size };
      for (const line of lines) {
        const id = key(line);
        const peers = paragraphs.get(id) || [];
        for (const peer of peers) shared.set(peer, (shared.get(peer) || 0) + 1);
        peers.push(current);
        paragraphs.set(id, peers);
      }
      for (const [peer, count] of shared) {
        if (count >= 3 && count / Math.max(peer.count, lines.size) >= 0.8) {
          issues.similarContent.push(`${peer.name} ↔ ${doc.name}（${count} 条长行相同，建议核对）`);
        }
      }
    }
    const pending = /待(?:用户)?(?:验收|验证|联调|上线|重连)|尚未(?:完成|验证|验收)|(?:仍|有|需)待(?:确认|处理)|(?<!等)待(?:确认|处理)(?=[：:。；;]|$)|\bTODO\b|^\s*[-*] \[ \]/im;
    const status = [doc.metadata.summary || "", ...body.split(/\r?\n/)]
      .filter(line => !/(?:->|→|=>|流转|状态机|状态枚举)/.test(line)).join("\n");
    if (status.includes("未提交")) issues.uncommittedMentions.push(doc.name);
    const hasPending = pending.test(status);
    if (hasPending && sources.some(s => ["changed", "missing"].includes(s.status))) {
      issues.staleClaims.push(`${doc.name}（仍有待办描述且来源已变化，请确认是否已完成）`);
    }
    if (hasPending && /已(?:解决|验收|完成|上线)|验证通过/.test(status)) {
      issues.mixedStatus.push(`${doc.name}（同时出现已完成和待办，建议区分事项）`);
    }
  };
}

export function auditMemories(options = {}) {
  const project = options.project || "*";
  const includeSources = options.includeSources !== false;
  const rows = indexRows(true);
  const scopedRows = project === "*" ? rows : rows.filter(row => row.project === project);
  // indexRows(true) gives fresh rows, so a quick audit still checks each
  // document's stamp and index fields before reusing its parsed body.
  const documents = scopedRows.map(row => loadDocument(row, includeSources));
  const fileNames = project !== "*" ? [] : fs.readdirSync(MEMORY_DIR)
    .filter(file => file.endsWith(".md") && !["index.md", "MEMORY.md"].includes(file));
  const indexedFiles = new Set(rows.map(row => path.basename(entityFilePath(row.name))));
  const counts = new Map();

  for (const row of scopedRows) counts.set(row.name, (counts.get(row.name) || 0) + 1);

  const issues = {
    duplicateNames: [...counts.entries()].filter(([, count]) => count > 1).map(([name]) => name),
    missingFiles: scopedRows.filter(row => !fs.existsSync(entityFilePath(row.name))).map(row => row.name),
    orphanFiles: project === "*" ? fileNames.filter(file => !indexedFiles.has(file)) : [],
    emptyKeywords: scopedRows.filter(row => !row.keywords.trim()).map(row => row.name),
    invalidTypes: scopedRows.filter(row => !CANONICAL_TYPES.includes(row.type)).map(row => `${row.name}: ${row.type}`),
    nonCanonicalNames: scopedRows.filter(row => !isCanonicalName(row)).map(row => row.name),
    pathProjects: scopedRows.filter(row => path.win32.isAbsolute(row.project) || path.posix.isAbsolute(row.project))
      .map(row => `${row.name}（项目名为路径 ${row.project}，请核对项目归属）`),
    projectMismatches: scopedRows
      .filter(row => row.name.includes("::") && row.name.split("::")[0] !== row.project)
      .map(row => `${row.name}: ${row.project}`),
    invalidStatuses: scopedRows.filter(row => !VALID_STATUSES.has(row.status)).map(row => `${row.name}: ${row.status}`),
    deprecatedWithoutReplacement: scopedRows
      .filter(row => row.status === "deprecated" && !row.replacement)
      .map(row => row.name),
    legacyToolReferences: documents.filter(doc => doc.status !== "deprecated" && LEGACY_TOOLS.some(tool => doc.content.includes(tool))).map(doc => doc.name),
    invalidMetadata: documents.filter(doc => doc.warnings.length).map(doc => `${doc.name}: ${doc.warnings.join("；")}`),
    duplicateContent: [], similarContent: [], aliasConflicts: [], staleClaims: [], mixedStatus: [], uncommittedMentions: [],
    brokenRelations: [],
    deprecatedRelations: [],
    crossProjectRelations: [],
    changedSources: [],
  };
  const byName = new Map(rows.map(row => [row.name, row]));
  const check = qualityChecks(issues);
  const sourceCounts = { entities: 0, changed: 0, missing: 0, unavailable: 0 };
  for (const row of documents.filter(row => row.status !== "deprecated")) {
    for (const relation of row.relations) {
      const target = byName.get(relation.target);
      const label = `${row.name} → ${relation.target}`;
      if (!target) issues.brokenRelations.push(label);
      else if (target.status === "deprecated") {
        if (relation.type !== "supersedes" || target.replacement !== row.name) issues.deprecatedRelations.push(label);
      } else if (target.project !== row.project && target.project !== "global") issues.crossProjectRelations.push(label);
    }
    const sources = includeSources ? sourceStatus(row, documents) : [];
    check(row, sources);
    const before = issues.changedSources.length;
    for (const source of sources) {
      if (!["changed", "missing", "unavailable"].includes(source.status)) continue;
      sourceCounts[source.status]++;
      issues.changedSources.push(`${row.name}: ${source.path} (${source.status})`);
    }
    if (issues.changedSources.length > before) sourceCounts.entities++;
  }

  // Do not report a zero count for checks that were not performed.
  if (!includeSources) {
    delete issues.changedSources;
    delete issues.staleClaims;
  }
  return {
    includeSources,
    ...(includeSources ? { sourceCounts } : {}),
    issueCounts: Object.fromEntries(Object.entries(issues).map(([name, values]) => [name, values.length])),
    total: scopedRows.length,
    active: scopedRows.filter(row => row.status !== "deprecated").length,
    deprecated: scopedRows.filter(row => row.status === "deprecated").length,
    projects: countBy(scopedRows, "project"),
    types: countBy(scopedRows, "type"),
    issues,
  };
}

function countBy(rows, field) {
  const counts = Object.create(null);
  for (const row of rows) counts[row[field]] = (counts[row[field]] || 0) + 1;
  return counts;
}

export function getStats() {
  const rows = parseIndex();
  return {
    total: rows.length,
    active: rows.filter(row => row.status !== "deprecated").length,
    deprecated: rows.filter(row => row.status === "deprecated").length,
    projects: countBy(rows, "project"),
    types: countBy(rows, "type"),
  };
}

export function getIndexRaw() {
  if (!fs.existsSync(INDEX_FILE)) return null;
  return fs.readFileSync(INDEX_FILE, "utf-8");
}

export function getRelations(name) {
  const content = readEntity(name);
  if (!content) return null;
  return parseRelations(content);
}

export { MEMORY_DIR, INDEX_FILE, CANONICAL_TYPES, parseRelations, revisionOf };
