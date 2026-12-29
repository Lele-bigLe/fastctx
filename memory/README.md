# FastCtx Kit v0.3.7

一个 stdio MCP 提供 FastCtx 0.2.6 的文件工具、`project_context` 和十个记忆工具。记忆读写与文件提示共享进程内的记忆库，文件操作由随包的 Rust 引擎处理。无需单独启动 memory-manager。FastCtx 的可选 Bash 工具仍由原设置控制。

## 接入方式

Windows 发行目录中，MCP 的 command 填包内 `node.exe` 绝对路径，args 只传包内 `serve.mjs` 的绝对路径，名称建议为 `fastctx_kit`。支持批处理的客户端也可以直接运行 `fastctx-kit.cmd`。默认使用原 memory-manager 的记忆目录，隔离试用时指定环境变量 `MEMORY_MANAGER_DIR` 为独立绝对路径。不要同时注册重复的文件和记忆工具。

## 从源码打包

只需检出本仓库。Rust 引擎在 `src/`，Kit 入口在 `memory/serve.mjs`，记忆模块、依赖锁文件和回归用例在 `memory/manager/`。

Windows 下的 `memory/kit-node.cmd` 优先使用本仓库指定的 Node，未指定时使用 PATH 中的 Node 22 或更高版本。要复用已安装的 Kit，在仓库根目录执行一次以下命令，把示例路径改为实际路径。更换安装目录时同步更新。此设置仅保存在本地 Git 配置中。

```powershell
git config --local fastctx.kitNode "C:/Tools/FastCtx Kit/node.exe"
```

准备依赖、编译和打包时，在仓库根目录执行以下命令。安装依赖需要本机 npm，Kit 自带的 Node 可用于后续打包和回放。

```powershell
npm ci --prefix memory/manager
cargo build --release --locked
.\memory\kit-node.cmd memory/package.mjs target/release/fastctx.exe
```

引擎仍显示 0.2.6，请使用同一提交编译出的引擎。打包脚本自动读取仓库内的记忆模块，默认输出到 `dist/fastctx-kit`，可在引擎路径后追加新目录。已有目录不会被覆盖。发行包将记忆模块放在包内的 `memory/`，不包含个人记忆或会话记录。

Kit 和记忆模块共用 `memory/manager/package.json` 的版本号。发布时同步锁文件及中英文说明，使用一个 `kit-v<版本>` 标签。

源码调试用 `.\memory\kit-node.cmd memory/serve.mjs <引擎绝对路径>`。仅此模式允许记忆模块缺失时降级为文件服务。发行包缺少模块时直接报错，以免被误认为完整工具。

## 使用边界

- 项目摘要优先展示精确名称、本项目来源文件和本项目命中。跨项目补充全局记忆时，保留名称、别名、标识符、地址、文件、元数据全词等明确命中和显式关联，过滤弱相关的正文片段。主动使用 memory_search 或指定 global 仍可完整检索。
- 发行包在打包时从 MCP SDK 生成 memory-tools.json。Kit 运行时直接使用同一组处理函数及输入输出校验，无需启动内部 MCP 客户端。修改记忆工具定义后重新打包。
- 冷启动时按查询范围并发预读缺少缓存的记忆，使用前重新核对文件属性。文件关联复用磁盘快照，每个已知根目录优先预读一个代表条目。已有快照的格式不变。
- 批量读取遇到失败或空文件、越界等警告时，末行分列成功、失败、警告和仍待续读的条目数。失败计入 errors，失败或警告计入 incompleteCoverage。只有带 Continue with 的结果需要续读。
- 文本读取会尝试完整显示长行。只有输出含 `Continue with` 时才按剩余范围续读。长行截断会标注 `long lines truncated`，可用 grep 定位省略的内容。跳过文件或无法进入路径时，搜索结果会标注覆盖不完整。
- glob、grep 和批量替换可按固定路径前缀缩小遍历范围，明确排除的整棵子树（如 `!**/node_modules/**`）可直接跳过。glob 和 grep 还会按单层通配符及同层枚举（如 `src/{api,views}/*.ts`）筛选目录。没有固定前缀的递归搜索仍需遍历所有未排除的目录。
- 目录 grep 的编码提示以当前页展示的文件为准，`summary` 统计全部命中文件。跳过文件的提示仍反映扫描范围。
- 替换命中数超过 `max_replacements` 时，`dry_run:true` 仍可查看预览和超限警告，实际写入会被拒绝。
- 记忆审计默认完整检查。传 `includeSources:false` 快速检查结构和正文，跳过源码变化和疑似过期待办。`issueCounts` 为各类问题截断前的数量，`pathProjects` 提示使用绝对路径的项目名。未检查的类别不返回计数。
- 本地统计含 `p95Ms` 和 `maxMs`。分页只统计带续读提示或下一页参数的响应，部分写入失败计为错误。覆盖不完整和长行截断另计入 `incompleteCoverage` 与 `clippedReads`。历史统计保持原样。

- 维护已有记忆时，已知准确名称且有足够上下文，可直接传 `name` 与局部改动。Kit 在同一连接内保留最近 512 条已展示或成功保存的版本，支持项目摘要、文件提示、检索和当前版本读取。未展示的候选和历史读取不提供版本。重连、刷新或版本淘汰后，缺失时再读。传入的 `expectedRevision` 优先，冲突需读最新内容合并。
- 不传版本的 `content` 只用于新建。整篇覆盖须显式传版本，不能用截断内容覆盖。恢复、删除和交接继续按各自的授权与版本规则执行。
- 查重用 `memory_search({project:"demo",queries:["用户管理","pwdExpTime"],files:["src/users.vue"]})`。每组独立匹配，按实体保留最强命中，共用一个 `limit`。明确要修改哪条记忆时无需例行搜索。

- 发行包附带可选的 `skills/project-memory/SKILL.md`。需要时将 `project-memory` 目录导入客户端或技能管理器，已有同名技能时更新原入口。
- 读源码、搜内容和找文件优先用 `inspect_local_file`、`grep` 和 `glob`。新建记忆时，若已核对全部 `metadata.files` 且实体或同项目总览有 `projectRoot`，同次保存传 `refreshSources:true` 建快照。刷新会重算全部来源，部分核对时保持关闭。保存后直接复用返回的 `revision`。

- v0.3 为文件关联建立按绝对路径查找的反向索引。默认记忆库的可再生快照位于 `%LOCALAPPDATA%/FastCtxKit/indexes`，仅含散列、文件属性和总览标志，不写入源码、正文、项目名或原始路径。使用自定义 `MEMORY_MANAGER_DIR` 时默认只在进程内建索引，可另设 `FASTCTX_KIT_INDEX_DIR`。磁盘快照损坏时重建，无法写入时继续使用内存索引。
- 文件变化后按属性复用未变的索引项。项目总览换根目录会重新计算受影响的路径。实际命中仍回到当前文档检查路径、版本和源码状态。检索摘要、完整读取和详细上下文可以省略已经展示过的自动提示，历史版本、部分章节和截断内容不替代完整结果。
- `memory_audit` 新增同项目重复正文、相似长行、别名冲突、待办与源码变化并存及混合状态诊断。候选需结合原文和源码核实。工具不自动修改、合并或删除记忆。
- `startup` 包括进程启动到握手响应的时间和客户端等待。`avgInitMs` 记录记忆模块初始化，`avgHandshakeMs` 记录转发握手到收到响应，`avgLoadMs` 记录加载候选记忆，`avgIndexMs` 记录反向索引构建，`avgSearchMs` 记录检索排序。引擎和记忆模块并行启动，各阶段不能直接相加。旧版统计仍可读取。

- 不使用记忆时，单文件和批量读取均传 `includeMemory:false`，不会查关联、消耗已读标记或改变文件内容。此时也跳过 `project_context` 和 `memory_*`。
- 本地使用统计默认按天追加到 `%LOCALAPPDATA%/FastCtxKit/stats`，只记工具或启动编号、耗时、文本字符数、文件关联命中、去重条数、分页与错误标志、索引与检索耗时。字符数只计算返回的文本块，不代表 Token。默认目录保留含当天在内的最近 30 个本地自然日，每个进程每天首次记录时清理过期的日期 TSV 文件。统计留在本机，不自动上传。设置 `FASTCTX_KIT_STATS=0` 可关闭记录和清理，`FASTCTX_KIT_STATS_DIR` 指定的自定义目录由调用方自行管理。用 `fastctx-kit.cmd --stats` 只读查看现有统计，avgMs 为平均毫秒数，hits 为关联命中次数，omitted 为省略的重复记忆条数。

- 新会话接手时，`project_context` 只传项目名可查看最近未完成的交接，指定准确任务名可查看对应进度。使用 memory-manager 的 `memory_handoff` 展开文件与 T3 原始会话链接，`memory_handoff_save` 更新或结束交接。临时进度不参与长期记忆搜索。任务分派仍使用 T3 的模型编排。

- 读取文本时匹配已登记的完整绝对路径，也识别项目根目录链接对应的真实路径。批量读取只取已展示的条目，不按同名文件猜测。提示在原文前单列，原分页尾行保留，额外提示最多 400 个 UTF-16 单元。
- `project_context` 接收 `project` 和可选的 `task`、`files`，返回摘要、依据、章节、来源状态和一层显式关系。只接受具体项目或 global。跨项目搜索继续用 `memory_search`。不推进基线，不执行全项目扫描。摘要是线索，当前源码和用户说明优先。
- `maxChars` 默认 1800，范围 400–6000。预算外未展示的候选可重复查询。单条摘要有长度上限，详细内容使用 `memory_read`。去重按 stdio 连接保留最多 512 条记录，初始化握手重置。不同对话若共用同一连接，或在上下文压缩后，传 `refresh: true` 重置该项目的已读状态和未归属具体项目的全局文件提示。没有后台推送，变化在下次匹配时显示。
- 任务词未命中而文件找到唯一直接候选时，工具可提示补别名。确认同义后用现有 `memory_save` 的 `addAliases` 和 `expectedRevision` 追加，不自动保存查询。未核对的文件状态不会自动标成已核对。
- 提示可能含项目内部信息，只在允许读取同一记忆库的客户端启用。仅在本地处理，返回的提示和其他 MCP 结果一样会进入当前模型上下文。

## 源码测试

回放可用 `FASTCTX_REPLAY_FROM` 和 `FASTCTX_REPLAY_BEFORE` 指定 UTC 时间范围（ISO 8601，含毫秒，结尾 Z，含起点不含终点）。`actual` 下的 Local 统计按原会话顺序计算，FreshLocal 对每次查询使用独立连接，均只统计非全局项目的名称展示。

```powershell
.\memory\kit-node.cmd --test memory/manager/test/*.test.js
.\memory\kit-node.cmd --test memory/context.test.mjs
.\memory\kit-node.cmd --test memory/kit.test.mjs
.\memory\kit-node.cmd --permission --allow-fs-read=* memory/replay.mjs /absolute/sessions/YYYY/MM/DD [...]
```

回放只传一个或多个会话日目录。旧命令如果在首位传入了包含 `memory-core.js` 的记忆模块目录，请移除该参数。

回放用已有会话中的文本结果和检索参数对照当前记忆库。不执行历史命令，不重放保存或替换，不输出文件内容和查询。只在可信本地环境运行。需要对比工作区和已提交版本的排序时可设置 `COMPARE_HEAD=1`，将本仓库中 `git show HEAD:memory/manager/memory-core.js` 的 UTF-8 输出通过标准输入传入，作为旧实现执行。勿将会话数据传入标准输入。

成品测试可设置 `FASTCTX_KIT_DIR` 指向已打包的 v0.3 目录。回放时设置 `FASTCTX_KIT_BASELINE` 为可信的旧版成品目录（不要同时传 COMPARE_HEAD），即可比较相同记忆库上的文件关联、搜索顺序和上下文。测试磁盘索引复用时，给 `FASTCTX_KIT_INDEX_DIR` 指定独立缓存目录，仅为该目录开放写权限。

按会话文件模拟独立连接，`actual` 按历史顺序执行允许的只读查询，不调用模型，跳过修改操作和项目变化扫描。`files` 是关联与提示处理时间，不含 Rust 读取文件的时间。其他模拟指标把明确指定项目的历史查询映射成 `project_context`。长度只计算提示与上下文文本，不代表总长度或模型 Token 消耗。

## Attribution

This product includes FastCtx
(https://github.com/yc-duan/fastctx), Copyright (c) 2026 yc-duan,
used under the Apache License 2.0.

FastCtx is redistributed and/or modified here by the maintainer of
this distribution. Any such change is that maintainer's own work
and their sole responsibility. It is not endorsed by, not
supported by, and not attributable to the author of FastCtx, who
accepts no liability of any kind arising from this distribution or
from anything built on top of it.
