import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { z } from "zod";
import {
  CANONICAL_TYPES,
  MAX_RECALL_LIMIT,
  auditMemories,
  browseIndex,
  buildMemoryContext,
  completeHandoff,
  deleteEntity,
  listHandoffs,
  readHandoff,
  readMemory,
  restoreMemory,
  reviewProjectChanges,
  saveEntity,
  saveHandoff,
  searchMemories,
  warmDocuments,
} from "./memory-core.js";

const MIN_NODE_MAJOR = 18;
const nodeMajor = Number(String(process.versions.node || "").split(".")[0]);
if (!Number.isFinite(nodeMajor) || nodeMajor < MIN_NODE_MAJOR) {
  process.stderr.write(
    `[memory-manager] 需要 Node.js >= ${MIN_NODE_MAJOR}，当前为 v${process.versions.node}（请切高版本或在 MCP 配置中指定高版本 node.exe 路径）\n`
  );
  process.exit(1);
}

let connected = false;

function log(message) {
  process.stderr.write(`[memory-manager ${new Date().toISOString()}] ${message}\n`);
}

const { version } = createRequire(import.meta.url)("./package.json");
const definitions = new Map();
function registerTool(name, config, handler) {
  definitions.set(name, { config, handler });
}

// Both transports share the handlers, defaults and validation schemas.
export async function callMemoryTool(name, args) {
  const tool = definitions.get(name);
  if (!tool) throw new Error("Unknown memory tool");
  tool.input ??= z.object(tool.config.inputSchema);
  const result = await tool.handler(tool.input.parse(args));
  if (!result.isError && tool.config.outputSchema) {
    tool.output ??= z.object(tool.config.outputSchema);
    tool.output.parse(result.structuredContent);
  }
  return result;
}

async function createServer() {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const server = new McpServer({
    name: "memory-manager",
    version,
  }, {
    instructions: "项目上下文助手，按需召回已知功能、共享约定、历史决定及其来源。memory_context可按项目、任务或文件组合项目总览、直接命中与一层显式关联；memory_search适合精确查找，memory_read可展开正文和历史版本。当前会话已有且仍适用的结果可以复用，Codex自行选择如何与源码阅读组合。结果解释已知关联，不代表完整源码依赖；changed/unverified、无匹配和截断是信息提示，当前用户说明与真实源码优先。memory_save支持完整保存及带expectedRevision的局部更新；新事实在已授权范围内主动维护，没有新信息则不写入。登记projectRoot的项目在memory_context召回时自动生成reviewQueue，按任务选取相关变化核对并维护记忆后，可用memory_review_changes推进选中文件；无业务影响也可记录已核对，不要求先清空全项目清单。来源快照仅在明确核对后用refreshSources更新。删除、批量清理等不可恢复操作仍须明确确认。详细使用指导见仓库内 memory/manager/docs/codex.md。",
  });
  for (const [name, { config, handler }] of definitions) server.registerTool(name, config, handler);
  return server;
}

const readOnlyAnnotations = {
  readOnlyHint: true,
  idempotentHint: true,
  openWorldHint: false,
};
const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

const searchResultShape = {
  rank: z.number(),
  sectionNames: z.array(z.string()).optional(),
  name: z.string(),
  type: z.string(),
  project: z.string(),
  status: z.string(),
  replacement: z.string(),
  summary: z.string(),
  excerpt: z.string(),
  updatedAt: z.string(),
  matchReason: z.string(),
  matchedTokens: z.array(z.string()),
  fileMatches: z.array(z.string()),
  revision: z.string(),
  role: z.string(),
};

const metadataShape = {
  summary: z.string().max(1000).optional(),
  role: z.enum(["overview", "feature", "rule", "decision", "note"]).optional(),
  aliases: z.array(z.string().min(1).max(300)).max(100).optional(),
  files: z.array(z.string().min(1).max(1000)).max(100).optional().describe("来源文件，优先用项目相对路径。新建时已核对全部来源且有项目根目录，同次传 refreshSources:true 建立快照"),
  projectRoot: z.string().max(2000).optional().describe("项目绝对路径；refreshSources要求本实体或同项目总览已登记此字段"),
  reviewedAt: z.string().max(50).optional(),
};
const relationSchema = z.object({
  type: z.string().regex(/^\w+$/, "关系类型只使用英文、数字或下划线")
    .describe("仅英文、数字或下划线，例如 follows、uses_rule、depends_on；示例不是固定枚举"),
  target: z.string().min(1),
});
const sourceSchema = z.object({ path: z.string(), status: z.string(), detail: z.string().optional() });
const recallLimit = z.number().int().min(1).optional().default(3)
  .describe(`直接命中条数，默认3，超过${MAX_RECALL_LIMIT}按${MAX_RECALL_LIMIT}条处理`);

function textResult(text, structuredContent) {
  return {
    content: [{ type: "text", text }],
    structuredContent,
  };
}

function errorResult(message, error) {
  return {
    content: [{ type: "text", text: ["REVISION_CONFLICT", "CHANGE_CONFLICT"].includes(error?.code) ? `${message}\n${JSON.stringify({ code: error.code, currentRevision: error.currentRevision })}` : message }],
    isError: true,
  };
}

function formatReviewQueue(review) {
  if (review.status === "skipped") return "已跳过项目增量检查（includeChanges=false）";
  if (review.status === "not_registered") return "未登记项目projectRoot，尚未启用增量检查";
  const lines = [
    `待核对文件 ${review.total} 个 [${review.status}${review.mode ? `/${review.mode}` : ""}]${review.initialized ? "；首次建立基线，不能追溯未留快照的历史变动" : ""}`,
  ];
  if (review.warnings.length) lines.push(`告警: ${review.warnings.join("；")}`);
  for (const change of review.changes) {
    const memories = change.memories.length ? ` | 记忆: ${change.memories.join(", ")}` : "";
    const related = change.relatedMemories.length ? ` | 关联: ${change.relatedMemories.join(", ")}` : "";
    lines.push(`- [${change.kind}] ${change.path} (rev:${change.revision})${memories}${related}`);
  }
  if (review.nextOffset !== null) lines.push(`更多待核对项请传 changeOffset=${review.nextOffset}`);
  return lines.join("\n");
}

function formatSources(sources) {
  return sources.map(source => `${source.path} (${source.status}${source.detail ? `，${source.detail}` : ""})`).join("；") || "未登记";
}

function formatMemoryRead(result, options) {
  const { name, metadata, history, sources, relations, warnings } = result;
  const lines = [];
  if (!result.found) {
    lines.push(`实体或版本 "${name}" 不存在`);
  } else {
    lines.push(`${name} [${result.type}/${result.project}]`, `revision: ${result.revision}`, ...warnings);
    if (result.status === "deprecated") lines.push(`[已弃用，替代实体: ${result.replacement || "未指定"}]`);
    if (result.historical) lines.push("[历史版本]");
    if (options.summaryOnly || result.contentTruncated || result.missingSections.length) {
      lines.push(`章节: ${result.sectionNames.join("、") || "无正文二级章节"}`);
    }
    if (options.summaryOnly) {
      if (metadata.role) lines.push(`角色: ${metadata.role}`);
      if (metadata.aliases?.length) lines.push(`别名: ${metadata.aliases.join("、")}`);
      if (metadata.projectRoot) lines.push(`项目目录: ${metadata.projectRoot}`);
      if (metadata.reviewedAt) lines.push(`核对时间: ${metadata.reviewedAt}`);
      if (metadata.files?.length && (!options.includeSources || result.historical)) lines.push(`登记文件: ${metadata.files.join("、")}`);
      if (relations.length) lines.push(`关联: ${relations.map(link => `${link.type} → ${link.target}`).join("；")}`);
    }
    if (result.content) lines.push(result.content);
    if (result.contentTruncated) lines.push("[正文已截断]");
    if (result.missingSections.length) lines.push(`未找到章节: ${result.missingSections.join("、")}`);
    if (options.includeSources) lines.push(result.historical ? "历史版本未核对当前来源" : `来源: ${formatSources(sources)}`);
  }
  if (result.currentRevision && result.revision !== result.currentRevision) lines.push(`currentRevision: ${result.currentRevision}`);
  if (options.includeHistory) {
    lines.push(`历史版本: ${history.length} 条`, ...history.map(item => `- ${item.savedAt} ${item.revision}`));
  }
  return lines.join("\n");
}

function formatSearchResults(results) {
  if (results.length === 0) return "未找到可靠匹配";
  return results.map(result => {
    const summary = result.summary ? `\n  摘要: ${result.summary}` : "";
    const excerpt = result.excerpt && result.excerpt !== result.summary ? `\n  命中片段: ${result.excerpt}` : "";
    const updatedAt = result.updatedAt ? `\n  更新时间: ${result.updatedAt}` : "";
    const tokens = result.matchedTokens.length > 0 ? ` (${result.matchedTokens.join(", ")})` : "";
    const sections = result.sectionNames ? `\n  章节: ${result.sectionNames.join("、")}` : "";
    const files = result.fileMatches.length ? `\n  命中文件: ${result.fileMatches.join("、")}` : "";
    const status = result.status === "deprecated" ? ` [已弃用，替代实体: ${result.replacement || "未指定"}]` : "";
    return `${result.rank}. **${result.name}** [${result.type}/${result.project}]${status}\n  revision: ${result.revision}`
      + `\n  匹配: ${result.matchReason}${tokens}${files}${summary}${excerpt}${sections}${updatedAt}`;
  }).join("\n");
}

function formatListing(listing) {
  const items = listing.projects || listing.entities;
  const lines = [`${listing.projects ? "项目" : "记忆"}共 ${listing.total} 条，本页 ${items.length} 条`];
  for (const item of items) {
    if (listing.projects) lines.push(`- ${item.name} (${item.count})`);
    else lines.push(`- ${item.name} [${item.type}]${item.status === "deprecated" ? ` 已弃用 → ${item.replacement}` : ""}`);
  }
  if (listing.nextOffset !== null) lines.push(`下一页传 offset=${listing.nextOffset}`);
  return lines.join("\n");
}

registerTool(
  "memory_search",
  {
    title: "搜索记忆",
    description: "按名称、别名、标识符或来源文件查重。多组词用 queries 一次查询，按实体去重，共用 limit。返回摘要、依据和 revision。不传搜索条件时分页浏览项目或实体。",
    inputSchema: {
      query: z.string().optional().default("").describe("单组查询，可与 queries 和 files 同传。无查询条件时 project=* 列项目，否则列该项目实体"),
      queries: z.array(z.string().trim().min(1).max(300)).min(1).max(8).optional().describe("一次查重的 1–8 组独立查询词，如主题和字段名。每组独立匹配，同一实体仅保留最强匹配"),
      project: z.string().trim().min(1).describe("当前项目名；global表示仅全局，*表示全库"),
      limit: recallLimit,
      offset: z.number().int().min(0).optional().default(0).describe("仅浏览目录时使用，下一页传nextOffset"),
      includeDeprecated: z.boolean().optional().default(false),
      files: z.array(z.string().min(1)).max(50).optional().default([]),
    },
    outputSchema: {
      query: z.string(),
      queries: z.array(z.string()).optional(),
      project: z.string(),
      results: z.array(z.object(searchResultShape)),
      projects: z.array(z.object({ name: z.string(), count: z.number() })).optional(),
      entities: z.array(z.object({ name: z.string(), type: z.string(), status: z.string(), replacement: z.string() })).optional(),
      total: z.number().optional(), offset: z.number().optional(), nextOffset: z.number().nullable().optional(),
    },
    annotations: readOnlyAnnotations,
  },
  async ({ query, queries, project, limit, includeDeprecated, files, offset }) => {
    log(`memory_search: queryLength=${query.length}, project="${project}", limit=${limit}`);
    try {
      if (!query.trim() && !queries?.length && !files.length) {
        const listing = browseIndex({ project, limit, includeDeprecated, offset });
        return textResult(formatListing(listing), { query, project, results: [], ...listing });
      }
      if (offset) return errorResult("offset 只适用于目录浏览");
      await warmDocuments(project, includeDeprecated);
      const results = searchMemories(query, {
        queries,
        files,
        project,
        limit,
        includeDeprecated,
        maxLimit: MAX_RECALL_LIMIT,
      });
      return textResult(formatSearchResults(results), { query, ...(queries && { queries }), project, results });
    } catch (error) {
      log(`memory_search异常: ${error.message}\n${error.stack}`);
      return errorResult(`搜索异常: ${error.message}`);
    }
  }
);

registerTool(
  "memory_context",
  {
    title: "项目任务上下文",
    description: "组合项目总览、直接命中与一层显式关系。view=summary只返回摘要和章节定位，view=changes只取待核对清单，默认full返回正文。登记projectRoot后自动检查文件变化；首次建立基线，读取不完成待办，changeOffset/changeLimit可分页。不推断完整源码依赖。",
    inputSchema: {
      project: z.string().min(1),
      task: z.string().optional().default(""),
      files: z.array(z.string().min(1)).max(50).optional().default([]),
      limit: recallLimit,
      relatedLimit: z.number().int().min(0).max(20).optional().default(6),
      maxChars: z.number().int().min(2000).max(50000).optional().default(12000).describe("条目预算2000—50000字符，默认12000；只取待核对清单用view=changes，不必降低预算"),
      maxEntryChars: z.number().int().min(1).max(50000).optional().default(4000).describe("full模式单条正文上限，默认4000，仍受maxChars总预算约束"),
      view: z.enum(["full", "summary", "changes"]).optional().default("full").describe("full返回正文；summary返回摘要、章节名和来源状态；changes仅返回待核对清单，保留task/files的优先排序"),
      includeChanges: z.boolean().optional().default(true).describe("是否扫描项目增量变化，默认true；仅需快速召回记忆时可设为false跳过项目扫描（view=changes时始终扫描）"),
      changeOffset: z.number().int().min(0).optional().default(0),
      changeLimit: z.number().int().min(1).max(100).optional().default(20),
    },
    outputSchema: {
      project: z.string(), task: z.string(), files: z.array(z.string()), view: z.enum(["full", "summary", "changes"]),
      handoffs: z.array(z.object({ task: z.string(), progress: z.string(), next: z.string(), revision: z.string() })).optional(),
      entries: z.array(z.object({
        name: z.string(), project: z.string(), role: z.string(), summary: z.string(), revision: z.string(), reviewedAt: z.string(),
        reasons: z.array(z.string()), sources: z.array(sourceSchema), warnings: z.array(z.string()), sectionNames: z.array(z.string()), content: z.string(), contentTruncated: z.boolean(),
      })),
      connections: z.array(z.object({ from: z.string(), type: z.string(), to: z.string() })),
      warnings: z.array(z.string()), omitted: z.array(z.object({ name: z.string(), reason: z.string() })), truncated: z.boolean(), scope: z.string(),
      reviewQueue: z.object({
        status: z.enum(["ready", "partial", "not_registered", "unavailable", "skipped"]), root: z.string(), mode: z.string(), initialized: z.boolean(),
        total: z.number(), offset: z.number(), nextOffset: z.number().nullable(), warnings: z.array(z.string()),
        changes: z.array(z.object({ path: z.string(), kind: z.enum(["added", "modified", "deleted"]), revision: z.string(), memories: z.array(z.string()), relatedMemories: z.array(z.string()), omittedMemories: z.number() })),
      }),
    },
    annotations: readOnlyAnnotations,
  },
  async input => {
    try {
      await warmDocuments(input.project);
      const context = buildMemoryContext(input);
      const text = context.entries.map(entry => [
        `### ${entry.name} [${entry.role}]`, `依据: ${entry.reasons.join("；")}`, `revision: ${entry.revision}`,
        entry.sources.length ? `来源: ${formatSources(entry.sources)}` : "",
        entry.sectionNames.length ? `章节: ${entry.sectionNames.join("、")}` : "",
        ...entry.warnings, context.view === "summary" || !entry.content ? entry.summary : entry.content,
        entry.contentTruncated ? "[正文已截断，可用memory_read展开]" : "",
      ].filter(Boolean).join("\n")).join("\n\n");
      const tail = [...context.warnings, ...context.omitted.map(item => `未展开: ${item.name} (${item.reason})`), context.scope].join("\n");
      const review = context.reviewQueue;
      const reviewText = formatReviewQueue(review);
      const progress = context.handoffs?.map(item => `临时交接 [${item.task}] ${item.progress}\n下一步 ${item.next}（详情用 memory_handoff）`).join("\n");
      return textResult([progress, text || (context.view === "changes" || progress ? "" : "未找到已登记上下文"), tail, reviewText].filter(Boolean).join("\n\n"), context);
    } catch (error) {
      return errorResult(`上下文查询失败: ${error.message}`);
    }
  }
);

registerTool(
  "memory_review_changes",
  {
    title: "完成项目变化核对",
    description: "核对当前源码并维护相关记忆后，将选中文件标为已核对；确认无需更新记忆也可完成。changes使用memory_context.reviewQueue返回的path和revision。仅推进这些文件的基线，其他待办保留；不会改写记忆或刷新来源快照。文件再次变化返回CHANGE_CONFLICT，整批不推进。",
    inputSchema: {
      project: z.string().min(1),
      changes: z.array(z.object({ path: z.string().min(1), revision: z.string().regex(/^[a-f0-9]{64}$/) })).min(1).max(100),
    },
    outputSchema: { project: z.string(), reviewed: z.array(z.string()) },
    annotations: { ...writeAnnotations, destructiveHint: false },
  },
  async input => {
    try {
      const result = reviewProjectChanges(input);
      return textResult(`已核对 ${result.reviewed.length} 个文件；未改写记忆正文或来源快照`, result);
    } catch (error) { return errorResult(`核对记录失败: ${error.message}`, error); }
  }
);

registerTool(
  "memory_read",
  {
    title: "读取记忆",
    description: "按已知名称读取记忆及revision。可用summaryOnly、sections、maxChars减少正文；历史列表和来源核对仅在includeHistory/includeSources为true时执行。传revision可读历史版本；局部更新使用完整实体revision，不能用截断正文全量覆盖。",
    inputSchema: {
      name: z.string().min(1).describe("原样使用搜索结果的name，旧名称可能不含项目名。后续更新使用本次返回的name"),
      revision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      sections: z.array(z.string().min(1)).min(1).max(30).optional().describe("按sectionNames原样指定二级章节，不匹配的列入missingSections。未知标题可先用summaryOnly查看"),
      summaryOnly: z.boolean().optional().default(false).describe("只返回摘要及元数据，不展开正文"),
      includeHistory: z.boolean().optional().default(false).describe("按需读取历史版本列表，默认不扫描"),
      includeSources: z.boolean().optional().default(false).describe("按需核对登记来源，默认不读取来源文件"),
      maxChars: z.number().int().min(200).max(100000).optional().describe("正文字符预算；截断时contentTruncated为true"),
    },
    outputSchema: {
      found: z.boolean(),
      name: z.string(),
      type: z.string(),
      project: z.string(),
      status: z.string(),
      replacement: z.string(),
      content: z.string(),
      revision: z.string(), currentRevision: z.string(), historical: z.boolean(),
      history: z.array(z.object({ revision: z.string(), savedAt: z.string() })),
      sectionNames: z.array(z.string()).optional(), missingSections: z.array(z.string()).optional(), contentTruncated: z.boolean().optional(),
      metadata: z.record(z.string(), z.unknown()), relations: z.array(relationSchema), sources: z.array(sourceSchema), warnings: z.array(z.string()),
    },
    annotations: readOnlyAnnotations,
  },
  async ({ name, revision, ...options }) => {
    try {
      const structuredContent = readMemory(name, revision, options);
      return textResult(formatMemoryRead(structuredContent, options), structuredContent);
    } catch (error) {
      log(`memory_read异常: ${error.message}\n${error.stack}`);
      return errorResult(`读取异常: ${error.message}`);
    }
  }
);

const versionHash = z.string().regex(/^[a-f0-9]{64}$/);
const projectName = z.string().trim().min(1).max(300);
const taskName = z.string().trim().min(1).max(300);

registerTool(
  "memory_handoff",
  {
    title: "读取临时交接",
    description: "接手项目时列出最近的未完成任务。指定 task 精确读取进度、下一步、文件和版本，含已完成任务。与长期记忆分开。",
    inputSchema: {
      project: projectName, task: taskName.optional(), includeCompleted: z.boolean().optional(),
      offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(20).default(5),
    },
    annotations: readOnlyAnnotations,
  },
  async ({ project, task, includeCompleted, offset, limit }) => {
    try {
      if (task) {
        const record = readHandoff({ project, task });
        if (!record) return textResult("未找到交接任务", { found: false });
        return textResult([
          `${record.task} [${record.status}] ${record.updatedAt}`, record.progress, `下一步 ${record.next}`,
          ...record.files, ...record.threads, `revision: ${record.revision}`,
        ].join("\n"), { found: true, ...record });
      }
      const all = listHandoffs({ project, includeCompleted });
      const items = all.slice(offset, offset + limit).map(({ task, status, updatedAt }) => ({ task, status, updatedAt }));
      const nextOffset = offset + items.length < all.length ? offset + items.length : null;
      const lines = items.map(item => `${item.task} [${item.status}] ${item.updatedAt}`);
      if (nextOffset !== null) lines.push(`nextOffset: ${nextOffset}`);
      return textResult(lines.join("\n") || "没有符合条件的任务", { project, items, total: all.length, nextOffset });
    } catch (error) {
      return errorResult(error.message, error);
    }
  }
);

registerTool(
  "memory_handoff_save",
  {
    title: "保存临时进度或结束交接",
    description: "按项目和任务名保存进度。新建传 progress 和 next，更新或重新开启需 expectedRevision。完成时传 complete 和版本，保留原内容并从待办隐藏。不要写凭据或原始会话。",
    inputSchema: {
      project: projectName, task: taskName, progress: z.string().trim().min(1).max(4000).optional(),
      next: z.string().trim().max(2000).optional(), files: z.array(z.string().trim().min(1).max(1000)).max(32).optional(),
      threads: z.array(z.string().max(2000)).max(8).optional().describe("T3 返回的原始 Markdown 会话链接，可含主会话和委派任务。省略保留已有链接，传空数组清空"),
      expectedRevision: versionHash.optional(), complete: z.boolean().default(false),
    },
    annotations: { ...writeAnnotations, idempotentHint: false },
  },
  async input => {
    try {
      if (input.complete && [input.progress, input.next, input.files, input.threads].some(value => value !== undefined)) {
        throw new Error("完成操作仅变更状态，请先单独保存进度");
      }
      const { project, task, status, revision, updatedAt } = input.complete ? completeHandoff(input) : saveHandoff(input);
      return textResult(`${task} [${status}]\nrevision: ${revision}`, { project, task, status, revision, updatedAt });
    } catch (error) {
      return errorResult(error.message, error);
    }
  }
);

registerTool(
  "memory_restore",
  {
    title: "恢复记忆历史版本",
    description: "仅在用户明确要求恢复时使用。用 memory_read 核对历史 revision 和当前 expectedRevision。恢复完整 Markdown，保留当前索引与恢复前快照，不改变源码。",
    inputSchema: { name: z.string().min(1), revision: versionHash, expectedRevision: versionHash },
    annotations: writeAnnotations,
  },
  async input => {
    try {
      const result = restoreMemory(input);
      return textResult(`${result.name} ${result.action === "unchanged" ? "已是当前版本" : "已恢复"}\nrevision: ${result.revision}`, result);
    } catch (error) {
      return errorResult(error.message, error);
    }
  }
);

registerTool(
  "memory_save",
  {
    title: "保存记忆",
    description: "保存已确认的长期事实。新建传 content、keywords、type、project。登记了来源文件且全部核对过、有项目根目录时，同次传 refreshSources:true 建快照。已有实体用 expectedRevision 合并局部更新，历史版本自动保留。成功后复用返回的 revision，无需为取版本再次查询。",
    inputSchema: {
      name: z.string().min(1),
      content: z.string().min(1).optional().describe("完整Markdown正文，与sections二选一"),
      sections: z.record(z.string(), z.string()).optional().describe("按二级标题更新正文，其他章节保留"),
      metadata: z.object(metadataShape).optional(),
      addAliases: z.array(z.string().trim().min(1).max(300)).min(1).max(100).optional()
        .describe("仅追加已确认的别名，保留旧别名，需 expectedRevision，不可同时传 content 或 metadata.aliases"),
      relations: z.array(relationSchema).max(100).optional().describe("替换本实体的出向关系集合，反向关系由工具计算"),
      expectedRevision: z.string().regex(/^(?:[a-f0-9]{64})?$/).optional().describe("已有实体使用读取或上次保存返回的 revision。发生冲突时先读最新内容再合并"),
      refreshSources: z.boolean().optional().default(false).describe("重算全部 metadata.files 的快照。新建或补快照时，已核对全部来源且本实体或同项目总览有 projectRoot 才传 true。只核对部分文件或仅改正文保持 false。快照不代表运行通过"),
      keywords: z.array(z.string().min(1)).min(1).max(30).optional(),
      type: z.enum(CANONICAL_TYPES).optional(),
      project: z.string().min(1).optional(),
      status: z.enum(["active", "deprecated"]).optional(),
      replacement: z.string().optional(),
    },
    outputSchema: {
      action: z.enum(["created", "updated", "unchanged"]),
      name: z.string(),
      revision: z.string(),
    },
    annotations: writeAnnotations,
  },
  async input => {
    try {
      const structuredContent = saveEntity(input, { returnResult: true });
      const label = { created: "创建成功", updated: "更新成功", unchanged: "内容未变化" }[structuredContent.action];
      return textResult(`${label}: ${input.name}\nrevision: ${structuredContent.revision}`, structuredContent);
    } catch (error) {
      log(`memory_save异常: ${error.message}\n${error.stack}`);
      return errorResult(`保存异常: ${error.message}`, error);
    }
  }
);

registerTool(
  "memory_delete",
  {
    title: "删除记忆",
    description: "删除实体文件及索引记录。调用前必须获得用户对本次删除的明确确认。",
    inputSchema: {
      name: z.string().min(1),
    },
    outputSchema: {
      deleted: z.boolean(),
      name: z.string(),
    },
    annotations: writeAnnotations,
  },
  async ({ name }) => {
    try {
      const deleted = deleteEntity(name);
      return textResult(
        deleted ? `已删除: ${name}` : `实体 "${name}" 不存在`,
        { deleted, name }
      );
    } catch (error) {
      log(`memory_delete异常: ${error.message}\n${error.stack}`);
      return errorResult(`删除异常: ${error.message}`);
    }
  }
);

registerTool(
  "memory_audit",
  {
    title: "审计记忆库",
    description: "只读诊断来源变化、过期待办、混合状态、别名和重复等。includeSources:false 跳过源码和过期待办。issueCounts 是截断前数量，sourceCounts 按状态和实体汇总，uncommittedMentions 只表示原文提到未提交。",
    inputSchema: {
      project: z.string().optional().default("*"),
      limit: z.number().int().min(1).max(100).optional().default(20).describe("每类问题最多返回的明细条数，默认20"),
      includeSources: z.boolean().optional().default(true),
    },
    outputSchema: {
      total: z.number(),
      active: z.number(),
      deprecated: z.number(),
      projects: z.record(z.string(), z.number()),
      types: z.record(z.string(), z.number()),
      issues: z.record(z.string(), z.array(z.string())),
      includeSources: z.boolean(),
      issueCounts: z.record(z.string(), z.number()),
      sourceCounts: z.record(z.string(), z.number()).optional(),
    },
    annotations: readOnlyAnnotations,
  },
  async ({ project, limit, includeSources }) => {
    try {
      const audit = auditMemories({ project, includeSources });
      const issues = Object.fromEntries(
        Object.entries(audit.issues).map(([name, values]) => [name, values.slice(0, limit)])
      );
      const structuredContent = { ...audit, issues };
      const issueLines = Object.entries(issues)
        .filter(([, values]) => values.length > 0)
        .flatMap(([name, values]) => [
          `- ${name}: ${audit.issueCounts[name]}（展示 ${values.length}）`,
          ...values.map(value => `  · ${value}`),
        ]);
      const text = [
        includeSources
          ? `来源涉及 ${audit.sourceCounts.entities} 条记忆，变化 ${audit.sourceCounts.changed}，缺失 ${audit.sourceCounts.missing}，无法核对 ${audit.sourceCounts.unavailable}`
          : "快速检查已跳过来源变化和过期待办",
        ...(audit.issueCounts.uncommittedMentions ? ["未提交仅为原文提及，当前状态请查 Git"] : []),
        `总实体数: ${audit.total}`,
        `有效: ${audit.active}`,
        `已弃用: ${audit.deprecated}`,
        `项目: ${Object.entries(audit.projects).map(([key, count]) => `${key} (${count})`).join("、") || "无"}`,
        `类型: ${Object.entries(audit.types).map(([key, count]) => `${key} (${count})`).join("、") || "无"}`,
        issueLines.length > 0 ? "问题:\n" + issueLines.join("\n") : "未发现结构问题",
      ].join("\n");
      return textResult(text, structuredContent);
    } catch (error) {
      log(`memory_audit异常: ${error.message}\n${error.stack}`);
      return errorResult(`审计异常: ${error.message}`);
    }
  }
);

// Only schema generation and the standalone entry point need the MCP SDK.
export async function connectMemoryTools() {
  const server = await createServer();
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [local, peer] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "fastctx-kit", version });
  await server.connect(local);
  await client.connect(peer);
  return client;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.on("uncaughtException", error => {
    log(`uncaughtException: ${error.message}\n${error.stack}`);
    if (!connected) process.exit(1);
  });
  process.on("unhandledRejection", reason => {
    log(`unhandledRejection: ${reason}`);
    if (!connected) process.exit(1);
  });
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const server = await createServer();
  await server.connect(new StdioServerTransport());
  connected = true;
  log(`server v${version} 已启动，等待 MCP 客户端连接`);
}
