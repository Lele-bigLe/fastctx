# Codex 项目上下文助手

工具提供已登记的项目知识和关联线索。Codex选择何时使用、是否展开及如何与 FastCtx 读取的当前源码结合；来源变化、无结果或截断都是信息提示，不是任务门禁。

## 按问题选择入口

通过 FastCtx Kit 接入时，接手项目可先用 `project_context({project})` 查看摘要和交接。已知文件可直接读取，复用已有提示。独立服务使用下表中的记忆工具。整理或排查记忆时才按需运行 `memory_audit({project})`，根据原文和来源核实诊断结果。

| 场景 | 可选调用 |
|---|---|
| 浏览项目和记忆数量 | `memory_search({project:"*",limit:20})` |
| 浏览指定项目的实体 | `memory_search({project:"demo-web",limit:20,offset:0})` |
| 接手已有项目 | `memory_context({project:"demo-web"})`，读取项目入口与相邻功能 |
| 修改相关功能 | `memory_context({project:"demo-web",task:"编辑器 草稿清空"})` |
| 已知要改的文件 | `memory_context({project:"demo-web",files:["src/hooks/useDraft.js"]})` |
| 精确查找或查重 | `memory_search({project:"demo-web",query:"草稿清空"})` |
| 展开正文/旧做法 | `memory_read({name:"完整实体名称",revision:"可选历史版本"})` |

用户不需要每次补“查记忆”。适合召回时，Codex可自行给出项目、任务关键词或文件；明确的单文件修改也可以直接读源码。同一会话仍适用的上下文可复用。project 从当前任务和项目路径确定，全局事务使用 global。

传相对文件路径最稳定；绝对路径通过实体或项目入口的 projectRoot 对齐。只传文件名可能匹配多个来源，结果保留实际路径。

多组线索一次查重，例如 `memory_search({project:"demo",queries:["用户管理","pwdExpTime"],files:["src/users.vue"]})`。可与原有 `query` 同传，`queries` 允许 1–8 组，每组最多 300 字符。各组独立匹配，文件条件共用，同一实体保留最强命中，合并排序后按总 `limit` 截取。

`memory_search` 省略 `query`、`queries` 和 `files` 时浏览索引。全库返回 `projects` 中的项目名和数量，具体项目返回 `entities` 中的名称、类型和状态，不混入其他项目或全局条目。默认排除弃用实体，传 `includeDeprecated:true` 可包含。目录模式下 `results` 为空，`total` 是目录总数。下一页将 `nextOffset` 传给 `offset`，返回 null 表示已到末页。

按关键词或文件搜索时，纯文本和结构化结果都提供 revision 和命中文件。首条结果有正文二级标题时，`sectionNames` 返回前 10 个，可直接用于 `memory_read.sections`。查看全部正文标题可用 `memory_read({name, summaryOnly:true})`。标题列表不包含系统维护的 `Memory Metadata` 和 `Relations`。

搜索会优先使用项目范围内已知的字母数字混合词定位主题。IPv4 地址按完整地址匹配，不会拆成数字片段。命中地址时只保留完整地址命中和明确匹配的来源文件。没有命中地址时，其他关键词或文件仍可独立召回，`matchReason` 会注明未命中完整地址。

搜索和读取时请原样使用返回的 `name`。旧条目可能没有项目前缀。如果 `memory_read` 找不到传入的 `项目::名称`，且索引中只有一条同项目的旧名称与之对应，读取当前版本时会返回实际 `name` 并在 `warnings` 中提示。指定历史版本、保存和删除仍须使用实际名称。旧条目未填写摘要时，`summaryOnly` 会从正文提取简短内容，跳过标签和关键词行。

查重优先读取 memory_search 的摘要；需要组合上下文且服务支持时显式用 view:"summary"，确定目标后按章节展开。已知实体可直接 memory_read(summaryOnly:true)。项目内未找到目标时，不因弱相关结果自动扩大到全库或展开其他业务全文；有跨项目依据时再扩大范围。已有且仍适用的会话证据与 revision 直接复用，只补查缺失或可能变化的事实。

驼峰或下划线标识符保留完整匹配，支持完整规范化形式，不把仅命中拆分通用词的结果作为可靠文本匹配。普通自然语言仍使用分词召回。任务与文件同时提供时，可靠文本匹配优先于仅来源文件命中；只按文件查询仍返回文件关联。files 优先填写目标业务文件，公共文件作为辅助线索。

## 临时交接与 T3 Code

同一记忆目录下的不同会话可以接续同一个任务。交接仅保存主动填写的进度，不抓取聊天记录，不包含凭据。项目概览最多展示最近三项未完成交接，提供任务名时只展示精确匹配。长期知识仍通过 memory_save 维护。

- 接手项目时用 `memory_handoff({project})` 浏览，按 `project` 和稳定的 `task` 名精确读取详情。项目内的并行任务用不同的任务名。
- 暂停前用 `memory_handoff_save({project,task,progress,next,files,threads})` 记录已完成工作和下一步。不传 files 或 threads 会沿用已有值。T3 的主会话和委派任务可直接保存工具返回的 Markdown 链接，按需用 T3 查看原会话。调度、模型选择和执行状态由 T3 负责。
- 更新时传入上次读到的 `expectedRevision`。冲突后重新读取、合并再写。完成时只传项目、任务、当前版本与 `complete:true`，不会删除记录。使用 `includeCompleted:true` 查看全部任务，带当前版本保存新的进度可重开。

## 恢复历史记忆

先用 `memory_read({name,includeHistory:true})` 找到当前和目标版本，用 `memory_read({name,revision})` 查看旧内容。用户明确要求恢复后，调用 `memory_restore({name,revision,expectedRevision})`。revision 是目标历史内容的哈希，expectedRevision 是刚核对的当前版本。恢复完整 Markdown（包括关系、别名与当时的来源记录），保留当前索引中的项目、类型、关键词和状态。被替换的内容按原有历史保留策略保存，可再次恢复。不会改源码或刷新来源指纹，已删除的实体不能通过此入口恢复。

## 结果解释

质量诊断仅在同一项目的有效条目间比较。duplicateContent 忽略顶层标题、空白差异和机器维护章节。similarContent 提示至少三条长度不小于 12 的相同长行，且覆盖双方长行的 80% 以上。aliasConflicts 表示规范化后的别名重叠。staleClaims 表示含待办描述的记忆有来源变更或缺失。mixedStatus 表示同时提到完成和待办。后两项检查摘要和正文，跳过含箭头或状态机流转字样的行。不同事项、历史记录也可能触发提示，须核对原文，不能据此直接判定业务冲突或自动清理。

- entries.role：overview 为项目入口，direct 为任务/文件命中，related 为显式关系展开。
- reasons/connections：说明为何相关及关系方向；反向关系自动计算，不重复存储。
- 同时命中文本和文件时 reasons 保留两种依据；“来源文件匹配（任务文本未可靠命中）”仅表示共用来源文件，不能据此认定业务相关。
- sources：unchanged 仅表示与来源快照字节一致，changed 表示文件变过，missing/unavailable 表示无法核对，unverified 表示尚无快照；都不代表业务验收通过。
- revision：记忆正文的 SHA-256，用于更新时检测是否已有其他会话修改。
- truncated/omitted/contentTruncated：预算或条数留下的未展开内容，可提高预算或按名称读取。

`memory_search` 和 `memory_context` 的 `limit` 默认取 3 条直接命中，超过 20 按 20 处理。上下文默认再展开 6 条一层关联。maxChars 为2000—50000字符，默认12000，约束正文及条目元数据，诊断与列表另计。项目总览的完整关系集合可用 memory_read 查看。

memory_context 默认 view:"full" 保持正文召回；view:"summary" 返回摘要、sectionNames、revision和来源状态，正文为空且不视为截断；可按章节名直接用 memory_read 展开。只需刷新待核对清单时用 view:"changes"，不返回正文或逐条来源状态，保留 task/files 对清单的优先排序；此时空 entries 不表示没有记忆。完整模式也返回 sectionNames，正文截断后无需猜测后部章节。

在 `full` 模式下，单条正文上限 `maxEntryChars` 默认为 4000，可设为 1 到 50000。要展开长文可同时提高 `maxChars` 和 `maxEntryChars`，也可直接用 `memory_read`。首个项目总览会预留摘要空间。预算紧张时，总览可仅有摘要，省略的来源和章节会在告警中说明。

带任务或文件时，总览只提供背景。已有项目直接候选时，全局记忆仅部分撞词不会占用直接候选名额，完整标识符、完整地址、名称或关键词短语、全词命中、文件命中和显式关联仍可召回。不带任务与文件时才从总览展开一层入口。

纯文本客户端可用 `summaryOnly:true` 查看正文标题和常用元数据。显式请求 `includeHistory` 或 `includeSources` 时文本会列出历史版本和时间、来源核对结果。`memory_audit` 文本包含项目和类型统计及各类问题明细，`limit` 分别限制每类的展示条数。

关系只覆盖已登记知识，不等于所有调用方。关键修改结合源码引用和当前接口契约确认；sources 只核对登记来源，reviewQueue 另按项目文件基线检查变化。

## 自动增量维护

项目总览登记绝对路径 `metadata.projectRoot` 后，`memory_context` 默认检查文件新增、修改和删除，返回 `reviewQueue`。只需召回记忆时可传 `includeChanges:false` 跳过项目扫描，此时 `reviewQueue.status` 为 `skipped`，仍会核对命中条目的登记来源。`view:"changes"` 始终扫描。关闭 Codex 时不执行，下一次扫描会比较持久基线，仍能发现期间已提交或拉取的变动。只调用 memory_search/read 不会触发项目扫描。

首次调用建立文件基线，同时保留 Git 未提交变化和已有来源快照的差异。没有旧快照的历史已提交变动无法倒推；首次建立基线不等于已梳理全部项目知识。新项目仍由 Codex 结合目录、入口和关键源码建立总览、功能及关系。

同一进程重复扫描或翻页时，工具重新检查文件路径和属性，复用未变化文件的指纹。超时前已经算出的指纹也可在下次扫描时复用。缓存只在内存中保存，不推进基线。`memory_review_changes` 正式核对时会重新计算指纹。

- `reviewQueue.changes`：文件路径、added/modified/deleted、文件状态 revision、关联记忆 memories 和一层显式 relatedMemories。没有匹配的文件仍显示，不根据文件名猜业务关系。
- `total/nextOffset`：全部待核对数量和下一页位置；默认20条，可传 changeOffset/changeLimit。当前 files 及已召回条目的来源优先展示，其他文件保留。分页时保持 task/files 一致；完成部分文件后从第0页重取，避免列表缩短导致跳项。
- 每个文件最多展示10个直接记忆、10个关联记忆，超出数量见 omittedMemories；可按文件搜索进一步展开。
- `status`：ready 为扫描完成，partial 为部分来源不可读，not_registered 为尚未登记项目根目录，unavailable 为检查未完成。warnings 说明原因；错误不会清空旧基线或阻断上下文召回。

Codex 按当前任务选择相关文件，核对源码与关联约定，使用 memory_save 局部维护有变化的知识。无需先处理全项目待办；确认没有知识变化的文件也可完成核对。核对完成后，从清单复制该文件的 path 和 revision：

```json
{
  "project": "demo-web",
  "changes": [{"path": "src/example.js", "revision": "reviewQueue中的文件状态revision"}]
}
```

将以上参数传给 `memory_review_changes`，只推进选中文件的基线。读取、分页、更新记忆正文均不会自动完成待办。文件再次变化返回 CHANGE_CONFLICT，整批不推进；重新核对变化后再提交。它不刷新实体的 sources；需要更新来源快照时，在核对后单独使用 refreshSources。删除或重命名文件时先按实际调整相关实体的 metadata.files；重命名作为删除和新增呈现，不自动删除知识。

Git 项目检查 tracked 与非 ignored 的 untracked 文件；既有基线及显式登记来源继续检查。非 Git 目录或未安装 Git 时，目录扫描跳过 .git/.hg/.svn、node_modules、虚拟环境、dist/build、coverage、.next/.nuxt 等常见产物目录，不解释 .gitignore；显式登记的文件不受这些默认排除影响。不递归符号链接目录，不读取越出根目录的目标。单次清单上限20000项，扫描约10秒超时保留基线并提示；超过5MiB的文件只比较大小和时间等属性，小文件按内容哈希核对并复用未变文件的属性缓存。工具只存路径和指纹，不保存源码副本。

手动触发也可直接说：`使用 $project-memory，检查 demo-web 的项目变化并更新相关记忆。` 若只想查看清单，可说明“只检查，先不更新”。这是 Codex 的使用入口，不是后台自动改写所有记忆的开关。

## 组织记忆

项目入口使用 Architecture 类型与 role:"overview"，说明模块职责、工作入口和共享能力。功能条目负责一个业务能力，跨功能约定单独保存并引用。

memory_save 可传以下可选信息，工具会写入 Markdown 元数据与关系章节：

```json
{
  "metadata": {
    "role": "feature",
    "summary": "功能职责和适用范围",
    "aliases": ["业务中文名", "常见叫法"],
    "files": ["src/views/example/detail.vue"]
  },
  "relations": [{"type": "uses_rule", "target": "项目::Config-共享约定"}]
}
```

项目总览登记一次 projectRoot，同项目条目可复用。关系可用 contains、depends_on、uses_rule、related_to，依据已确认需求、代码或文档登记。关键词相似只作为线索。

relations[].type 仅允许英文、数字或下划线，例如 follows、uses_rule、depends_on；这些是示例而非固定枚举。中文关系名称不会自动翻译，非法值会明确报错。

正文按实际内容使用“当前约定”“实现入口”“待确认”等二级章节；无需每条套完整模板，不把无关进度继续追加到同一功能。

## 局部更新与历史

服务需要 Node.js 18 或更高版本。每个实体默认保留最近 30 份历史快照。写入新快照时会删除超出上限的旧快照，当前版本不计入上限。可通过环境变量 `MEMORY_MANAGER_MAX_HISTORY` 设置保留数量，建议填写不小于 5 的整数。`memory_read` 传 `includeHistory:true` 时最多列出最近 20 份，已知 revision 可直接读取仍保留的快照。

新实体仍传 name/content/keywords/type/project。已有实体可省略未变化的索引字段；content 与 sections 二选一。

读取当前 revision 后可提交；保存返回新的 revision，下一次更新直接沿用，无需再次搜索。保存返回 unchanged 表示内容及索引未变化，不创建历史版本：

```json
{
  "name": "项目::Feature-示例功能",
  "expectedRevision": "读取结果中的revision",
  "sections": {"当前约定": "- 本次已确认的新约定。"}
}
```

sections 按二级标题替换该章节正文，其他章节原样保留；缺失章节会追加，重名章节拒绝歧义更新。Memory Metadata 和 Relations 使用 metadata/relations 参数更新。

metadata 按字段合并，未传字段保留；aliases/files 传空数组可清空。relations 替换本条完整出向关系集合，修改前先查看现有集合。独立服务局部更新须传 expectedRevision，全量保存也建议携带。从 FastCtx Kit v0.3.2 起，同连接局部保存可复用已展示的准确名称对应的版本，整篇覆盖必须显式传版本。已有足够上下文时无需重复检索。

冲突返回 REVISION_CONFLICT 和 currentRevision；读取最新内容后合并有依据的改动，不需要因此反复询问用户，也不直接用冲突版本号重试旧内容。memory_read 传 includeHistory:true 才扫描并返回最近20个旧版本入口。正式替代继续使用 active/deprecated 与 replacement。

## 精简读取与维护

- 已知实体直接 memory_read；summaryOnly:true 只展开摘要，sections:["当前约定"] 只展开指定二级章节，sectionNames 可用于定位。missingSections 明确列出未找到的章节，不表示该实体不存在。
- maxChars 限制返回正文长度，contentTruncated 标记截断；revision 始终属于完整实体，不能用部分正文做全量 content 覆盖。局部更新使用 sections。
- memory_read 默认不枚举历史、不核对来源；需要时传 includeHistory:true 或 includeSources:true。默认空 sources 表示未请求核对，不表示来源未变。memory_context 的来源与项目增量检查保持原行为。
- 同一轮同一实体合并差量保存，复用成功结果的 revision。无新事实不保存，不在保存成功后重复查重或读取。
- 当前进度使用固定章节更新；不要每轮追加日期章节形成流水账。总览只存入口和摘要，细节归功能实体，构建日志只引用项目路径。已有长记录的整理单独安排，不自动删除历史。

新建记忆时，如果已逐一核对 `metadata.files` 中的来源，且本实体或同项目总览登记了绝对路径 `metadata.projectRoot`，同次保存传 `refreshSources:true` 建立初始快照。只登记路径不会生成哈希。已有记忆补快照时只需传 `name`、`expectedRevision` 和 `refreshSources:true`，无需重发正文。

刷新会重算全部登记文件的哈希。只核对部分文件或仅修改正文时保持默认 `false`。来源须为项目内存在的普通文件，每个不超过 5 MiB，符号链接不可越出根目录。来源核对与运行验收分开记录。

## 配合现有工作体系

FastCtx 负责真实文件，MCP提供历史与关系线索，交接文档承载当前进度；通过名称和路径引用，减少重复复制正文。

MCP 功能实体保存详细业务契约与必要证据；获授权维护本地摘要时，以实体名称、入口、关键纠正及必要恢复信息为主，不复制整套接口、权限和操作经过。短暂 Git 状态仅在影响接手时简要保留。工具不自动压缩、删除或同步另一套记忆。

CC Switch 仍是全局规则和托管技能维护源。工具不会自动修改业务代码、项目 AGENTS.md 或编辑器配置。形成可复用的新事实后按既有授权维护，无新信息无需写入；删除及不可恢复操作沿用现有授权边界。

升级后需要重新连接 MCP 才能加载新定义；旧会话可继续使用已有搜索和读取能力。所有写入客户端重连后才会获得新的局部更新与版本保护。
