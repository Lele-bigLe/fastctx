# FastCtx Kit 记忆模块

本地项目上下文助手。按任务或文件找到已知功能、共享约定和历史决定，再展开一层显式关联；提供来源和版本信息，供 Codex 与源码证据组合使用。

沿用 Node.js、STDIO MCP 和 Markdown，无新增数据库、模型 API 或后台代码扫描服务。

## 接入

[FastCtx Kit](../README.md) 已通过 `fastctx_kit` 提供全部记忆工具，无需重复注册。仅需独立运行记忆模块时，在本目录执行 `npm ci`，将下例中的路径替换为本机 `server.js` 的绝对路径。

```json
{
  "mcpServers": {
    "memory-manager": {
      "command": "node",
      "args": ["/absolute/path/to/fastctx/memory/manager/server.js"]
    }
  }
}
```

工具定义在连接时加载，升级后重新连接 MCP。路径按实际安装目录配置，依赖以 package.json 和锁文件为准。

## 能力

| 工具 | 用途 |
|---|---|
| memory_context | 组合项目入口及显式关联；按登记项目自动检测文件增删改，返回持久待核对清单 |
| memory_review_changes | 完成选中文件的核对，保留其他待办；拒绝核对期间再次变化的旧版本 |
| memory_search | 按名称、别名、主题或文件检索，省略查询和文件时分页浏览项目或实体 |
| memory_read | 正文、来源状态、关系、revision 和最近20个历史版本入口 |
| memory_save | 完整保存或带 revision 的局部更新，保留历史并检测版本冲突 |
| memory_restore | 按指定历史版本恢复 Markdown，校验当前版本并保留恢复前内容 |
| memory_handoff | 查看未完成任务列表或按项目、任务读取进度及 T3 会话链接 |
| memory_handoff_save | 新建、更新、完成或重开临时交接，已有任务需提供当前版本 |
| memory_delete | 删除实体及索引；历史快照保留，完全清理需单独处理 |
| memory_audit | 只读检查结构、关系、项目名误用路径、来源变化、重复内容、别名冲突及可能过期的待办。`issueCounts` 返回各项截断前的数量，`sourceCounts` 按涉及的记忆条数、来源变化、缺失和无法核对分别计数。`includeSources:false` 跳过来源和过期待办检查。原文提到未提交时单列在 `uncommittedMentions`，当前状态以 Git 为准。 |

普通查询限定“当前项目 + global”。仅传 `project:"*"` 列项目，仅传具体项目名列该项目的实体，下一页传 `offset: nextOffset`。弃用实体默认不参与检索，已知旧名称仍可读取其替代信息。

`memory_context` 默认总预算为 12000 字符，单条正文最多 4000 字符，分别由 `maxChars` 和 `maxEntryChars` 调整。

## 存储与兼容

默认 `~/.claude/memory/`，可用 MEMORY_MANAGER_DIR 指定目录：

- index.md：现有六列索引保持兼容。
- *.md：正文，可选 Memory Metadata JSON 章节和 Relations 章节。
- .history/<实体文件名>/<revision>.json：更新前正文及索引元数据快照。
- .handoffs/<项目哈希>/<任务哈希>.json 保存各任务的最新进度，独立于长期索引。已完成任务仍可回看。
- .project-baselines/<项目与根目录的哈希>.json：项目文件指纹；读取清单不推进已核对基线。

旧记忆无需批量转换即可搜索、读取和完整保存。无来源快照标为 unverified。

总览登记 projectRoot 后启用按需增量检查；不需要常驻服务。首次保留 Git 未提交变化及已有来源差异，之后也能发现已提交变动。Codex 核对并维护知识后单独完成对应文件；未匹配记忆的新文件仍留在清单中。首次无旧快照的历史变化不能追溯，范围与限制见 [自动增量维护](docs/codex.md#自动增量维护)。

局部更新在写锁内比较 SHA-256 revision，冲突返回 REVISION_CONFLICT 及当前 revision。全量旧调用仍兼容，省略 expectedRevision 时不提供版本冲突保护。所有写入客户端需重连升级；进程锁不能协调绕过 MCP 直接编辑文件的程序。

## 使用与维护

[Codex 使用指南](docs/codex.md) 包含场景、输入、结构、更新与结果解释。配套 [project-memory 技能](skills/project-memory/SKILL.md) 是按需入口，工具不拦截源码读取或安排业务操作。

使用技能时，将 `skills/project-memory` 整个目录复制到客户端支持的技能目录。若由 CC Switch 等管理器托管，先导入其维护源再同步客户端，避免创建多个同名入口。技能可配合 FastCtx Kit 或独立 memory-manager 使用，按当前连接提供的工具选择入口。

能力设计参考 [Basic Memory](https://github.com/basicmachines-co/basic-memory) 的关联上下文、[MCP Memory](https://github.com/modelcontextprotocol/servers/tree/main/src/memory) 的实体/事实/关系模型，以及 [Graphiti](https://github.com/getzep/graphiti) 的来源与新旧事实区分；实现沿用本项目代码，未引入这些项目作为运行依赖。

获得测试授权后，可用 `npm test` 运行回归与隔离 MCP 契约检查。
