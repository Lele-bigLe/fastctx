---
name: project-memory
description: 用 FastCtx Kit 或 memory-manager 接手项目、查找跨模块约定、交接进度和整理记忆。已知文件的小改可直接读源码。
---

# 项目记忆与交接

按已连接的工具选择入口。用户要求不用记忆时，FastCtx Kit 读取传 `includeMemory:false`，跳过上下文与记忆工具。

## 按需召回

- Kit 可用时，读源码用 `inspect_local_file`，搜内容用 `grep`，找文件用 `glob`。已知多个文件用 `files` 批读。工具不适用或失败再用终端，避免重复读取同一内容。
- 按用户指定的项目与路径确定 `project`，全局用 `global`。Kit 接手项目用 `project_context`，可传 `task` 和 `files`。同一连接会省略已展示的提示，压缩后缺上下文可传 `refresh:true`。已有摘要够用就复用，未命中也可继续查源码。
- 需要详细关联或只连接了独立服务时，用 `memory_context`。默认返回正文，`view:"summary"` 取摘要，`includeChanges:false` 跳过扫描，`view:"changes"` 专查待核对清单。
- 新建或目标不明确时，在项目内查重一次。已知线索合并到 `memory_search` 的 `queries`（主题、标识符等）和 `files`，旧版用 `query` 配合 `files`。已有准确名称且信息足够时直接局部更新。需要补正文才用 `memory_read`，用 `summaryOnly`、`sections`、`maxChars` 控制范围，追溯历史或核对来源才传 `includeHistory`、`includeSources`。不凭公共文件命中扩大到其他项目。

## 临时进度与长期知识

- 跨会话接力用 `memory_handoff` 按项目和任务读取，`memory_handoff_save` 保存进度、下一步与必要文件，完成后标记结束。更新或完成已有任务都带当前 `expectedRevision`。
- 只把已确认、可复用的事实写入 `memory_save`。人工维护默认只更新 MCP，不另写内置记忆。临时状态、凭据、原始会话和猜测不写入长期记忆。
- 一条记忆负责一个主题。更新固定章节，同一轮合并 `sections` 和 `metadata`，截断正文不能用于整篇覆盖。已有版本直接传 `expectedRevision`。Kit v0.3.2 起，同连接已展示或成功保存的记忆可按准确名称省略局部更新版本。缺版本时按名称读取，冲突时读最新内容合并。整篇覆盖必须显式传版本。成功后不例行回查。
- 新建时若已核对全部 `metadata.files`，且本实体或同项目总览有 `projectRoot`，同次传 `refreshSources:true` 建立快照。只补快照时按局部更新规则传 `name` 和 `refreshSources:true`，无需重发正文。刷新会覆盖全部来源快照，只核对部分文件或仅改正文时保持默认关闭。
- 总览引用功能条目。修改 `relations` 会替换全部出向关系，保留仍适用的项，依据源码、契约或用户确认建立关联。关系类型只用英文、数字和下划线。

## 核对与整理

- 整理记忆或排查异常时按需用 `memory_audit`，优先限定项目。对照正文、当前源码和用户说明，区分业务状态、历史记录与真实待办。来源变化、相似内容、混合状态都只提供线索，不据此自动合并、弃用或标记完成。
- 核对 `reviewQueue` 中与任务有关的文件后，用 `memory_review_changes` 提交对应 `path` 和 `revision`。发生 `CHANGE_CONFLICT` 时重新核对。推进清单不会刷新记忆来源快照，两者均不证明运行通过。
- 删除、恢复和批量清理须用户明确授权。恢复前核对历史版本和当前版本，恢复正文会保留现有索引字段。

参数与兼容性见 [memory-manager 使用指南](https://github.com/Lele-bigLe/fastctx/blob/stable-v0.2.6/memory/manager/docs/codex.md)。以当前连接提供的工具定义为准。
