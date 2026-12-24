import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { rankDocuments } from "../memory-core.js";

const documents = [
  {
    name: "Preference-OnDemandLookup",
    type: "Preference",
    project: "global",
    status: "active",
    replacement: "",
    keywords: "memory-manager,按需检索,memory_search,memory_read,记忆查询,全局规则",
    content: "需要历史上下文时先搜索，再按需读取选中的实体。",
  },
  {
    name: "Preference-MemorySearchFlow",
    type: "Preference",
    project: "global",
    status: "deprecated",
    replacement: "Preference-OnDemandLookup",
    keywords: "memory_search,memory_list,memory_fulltext_search,旧搜索流程",
    content: "旧的多步强制搜索流程。",
  },
  {
    name: "Config-EditorSync",
    type: "Config",
    project: "global",
    status: "active",
    replacement: "",
    keywords: "Editor,skills,root,同步,settings.json,prompt",
    content: "从编辑器设置同步工作区模板。",
  },
  {
    name: "Fix-PowerShellSyntax",
    type: "Fix",
    project: "global",
    status: "active",
    replacement: "",
    keywords: "Console,PowerShell,foreach,管道,ParserError,rg",
    content: "Windows PowerShell 命令形态和解析错误处理。",
  },
  {
    name: "Fix-DocsNodeRuntime",
    type: "Fix",
    project: "global",
    status: "active",
    replacement: "",
    keywords: "docs,MCP,Editor,Node 18,File is not defined",
    content: "Docs MCP 的 Node 运行时兼容问题。",
  },
  {
    name: "demo-portal::Fix-ExternalSidebarRefreshPersistence",
    type: "Fix",
    project: "demo-portal",
    status: "active",
    replacement: "",
    keywords: "source=blog,sidebar,refresh,persistence,externalAccess",
    content: "博客入口刷新后保持侧边栏状态。",
  },
  {
    name: "demo-portal::Config-AttachmentDownloadAes",
    type: "Config",
    project: "demo-portal",
    status: "active",
    replacement: "",
    keywords: "AES,download,filePath,timestamp,fileDetails",
    content: "文章附件下载参数加密。",
  },
  {
    name: "demo-portal::Fix-ExternalRouteAliasAndDetailReturn",
    type: "Fix",
    project: "demo-portal",
    status: "active",
    replacement: "",
    keywords: "external,route,alias,detail,return,permission",
    content: "外部文章查询路由别名与详情返回。",
  },
  {
    name: "demo-shop::Fix-StockReportImportExportStoreId",
    type: "Fix",
    project: "demo-shop",
    status: "active",
    replacement: "",
    keywords: "stockReport,import,export,storeId,库存报表",
    content: "库存报表导入导出补齐门店编号。",
  },
  {
    name: "demo-shop::Fix-CategoryOptionKeyUniqueness",
    type: "Fix",
    project: "demo-shop",
    status: "active",
    replacement: "",
    keywords: "categoryOptions,duplicate-keys,categoryCode,Vue",
    content: "分类选项使用唯一 key。",
  },
  {
    name: "demo-shop::Solution-AmountDecimalInputFilter",
    type: "Solution",
    project: "demo-shop",
    status: "active",
    replacement: "",
    keywords: "amount,decimal,input,filter,iView,金额,小数",
    content: "金额输入的小数过滤方案。",
  },
  {
    name: "demo-mobile::Fix-MobileReaderFilePreview",
    type: "Fix",
    project: "demo-mobile",
    status: "active",
    replacement: "",
    keywords: "mobile,reader,library,attachment,preview,MobileFilePreview",
    content: "移动端书库附件预览。",
  },
  {
    name: "demo-mobile::Fix-MobileRecommendedBooksDisplay",
    type: "Fix",
    project: "demo-mobile",
    status: "active",
    replacement: "",
    keywords: "mobile,recommended books,amount,percentage,阅读进度",
    content: "移动端推荐读物数量和百分比展示。",
  },
  {
    name: "demo-mobile::Solution-RedirectPreviewClosePage",
    type: "Solution",
    project: "demo-mobile",
    status: "active",
    replacement: "",
    keywords: "redirect,openPreview,closePage,小程序,阅读器",
    content: "阅读器重定向预览并关闭页面。",
  },
  {
    name: "demo-web::Config-DevServer",
    type: "Config",
    project: "demo-web",
    status: "active",
    replacement: "",
    keywords: "dev server,proxy,ECONNREFUSED,IPv6,127.0.0.1",
    content: "开发服务器代理连接配置。",
  },
  {
    name: "demo-web::Feature-I18n",
    type: "Feature",
    project: "demo-web",
    status: "active",
    replacement: "",
    keywords: "i18n,Accept-Language,loadLocale,远程语言包",
    content: "国际化语言包与请求头同步。",
  },
  {
    name: "demo-diff::Fix-LocalChangesGating",
    type: "Fix",
    project: "demo-diff",
    status: "active",
    replacement: "",
    keywords: "localChanges,attribution,gating,pending,retry",
    content: "只跟踪本地文件变更。",
  },
  {
    name: "demo-tray::Fix-InstallerStall",
    type: "Fix",
    project: "demo-tray",
    status: "active",
    replacement: "",
    keywords: "installer,NSIS,taskkill,stall,PowerShell",
    content: "托盘应用安装器卡顿处理。",
  },
  {
    name: "demo-daemon::Feature-DaemonIpcMode",
    type: "Feature",
    project: "demo-daemon",
    status: "active",
    replacement: "",
    keywords: "daemon,IPC,cold startup,popup,延迟",
    content: "守护进程 IPC 模式降低弹窗冷启动延迟。",
  },
  {
    name: "demo-sync::Fix-SchedulerProbeAndSyncLocal",
    type: "Fix",
    project: "demo-sync",
    status: "active",
    replacement: "",
    keywords: "scheduler,feed,probe,local sync,定时探测",
    content: "调度器探测订阅源并同步本地列表。",
  },
];

const cases = [
  ["memory-manager 按需检索 search read", "global", "Preference-OnDemandLookup"],
  ["Editor skills root prompt 同步", "global", "Config-EditorSync"],
  ["PowerShell foreach 管道 ParserError", "global", "Fix-PowerShellSyntax"],
  ["Docs Node 18 File is not defined", "global", "Fix-DocsNodeRuntime"],
  ["source blog sidebar refresh persistence", "demo-portal", "demo-portal::Fix-ExternalSidebarRefreshPersistence"],
  ["AES download filePath timestamp", "demo-portal", "demo-portal::Config-AttachmentDownloadAes"],
  ["external route alias detail return", "demo-portal", "demo-portal::Fix-ExternalRouteAliasAndDetailReturn"],
  ["库存报表 import export storeId", "demo-shop", "demo-shop::Fix-StockReportImportExportStoreId"],
  ["categoryOptions duplicate keys categoryCode", "demo-shop", "demo-shop::Fix-CategoryOptionKeyUniqueness"],
  ["金额 decimal input filter", "demo-shop", "demo-shop::Solution-AmountDecimalInputFilter"],
  ["移动端 reader library attachment preview", "demo-mobile", "demo-mobile::Fix-MobileReaderFilePreview"],
  ["mobile recommended books amount percentage", "demo-mobile", "demo-mobile::Fix-MobileRecommendedBooksDisplay"],
  ["阅读器 redirect openPreview closePage 小程序", "demo-mobile", "demo-mobile::Solution-RedirectPreviewClosePage"],
  ["dev server ECONNREFUSED IPv6", "demo-web", "demo-web::Config-DevServer"],
  ["i18n Accept-Language loadLocale", "demo-web", "demo-web::Feature-I18n"],
  ["localChanges attribution gating", "demo-diff", "demo-diff::Fix-LocalChangesGating"],
  ["installer NSIS taskkill stall", "demo-tray", "demo-tray::Fix-InstallerStall"],
  ["daemon IPC cold startup", "demo-daemon", "demo-daemon::Feature-DaemonIpcMode"],
  ["scheduler feed probe local sync", "demo-sync", "demo-sync::Fix-SchedulerProbeAndSyncLocal"],
  ["external system route permission", "demo-portal", "demo-portal::Fix-ExternalRouteAliasAndDetailReturn"],
];

test("跨项目示例查询保持预期排序", () => {
  for (const [query, project, expected] of cases) {
    const results = rankDocuments(documents, query, { project, limit: 3 });
    assert.equal(results[0]?.name, expected, `${project}: ${query}`);
  }
});

test("项目作用域和弃用状态不会泄漏", () => {
  const scoped = rankDocuments(documents, "external route", { project: "demo-portal", limit: 10 });
  assert.ok(scoped.every(result => ["demo-portal", "global"].includes(result.project)));

  const hidden = rankDocuments(documents, "Preference-MemorySearchFlow", {
    project: "global",
    limit: 3,
  });
  assert.notEqual(hidden[0]?.name, "Preference-MemorySearchFlow");

  const visible = rankDocuments(documents, "Preference-MemorySearchFlow", {
    project: "global",
    limit: 3,
    includeDeprecated: true,
  });
  assert.equal(visible[0]?.name, "Preference-MemorySearchFlow");
});

test("项目名在项目记忆中降权，但仍可定位同主题的全局记忆", () => {
  const scopedDocuments = [
    {
      name: "memory-manager::Feature-WebUI",
      type: "Feature",
      project: "memory-manager",
      status: "active",
      replacement: "",
      keywords: "memory-manager,Web界面",
      content: "本地网页管理界面。",
    },
    {
      name: "Preference-MemoryManagerToolVisibility",
      type: "Preference",
      project: "global",
      status: "active",
      replacement: "",
      keywords: "memory-manager,工具,可见性",
      content: "确保记忆工具在 AI 会话中直接可见。",
    },
    {
      name: "Config-UnrelatedTool",
      type: "Config",
      project: "global",
      status: "active",
      replacement: "",
      keywords: "工具,配置",
      content: "其他工具配置。",
    },
  ];

  const results = rankDocuments(scopedDocuments, "memory-manager 工具可见性", {
    project: "memory-manager",
    limit: 5,
  });
  assert.equal(results[0]?.name, "Preference-MemoryManagerToolVisibility");
});

test("正文高覆盖命中优先于泛化元数据，英文按完整词匹配", () => {
  const noisyDocuments = [
    {
      name: "global::Plan-UnrelatedMigration",
      type: "Note",
      project: "global",
      status: "active",
      replacement: "",
      keywords: "数据,修改,更新,立即,frontmatter",
      content: "无关的迁移方案。",
    },
    {
      name: "global::Note-WeakMatch",
      type: "Note",
      project: "global",
      status: "active",
      replacement: "",
      keywords: "数据,修改,更新",
      content: "只有几个泛化词。",
    },
    {
      name: "demo-web::Feature-DictionaryCache",
      type: "Feature",
      project: "demo-web",
      status: "active",
      replacement: "",
      keywords: "i18n,字典",
      content: "数据字典修改后更新对应缓存，缓存清除后立即刷新。",
    },
  ];

  const ranked = rankDocuments(
    noisyDocuments,
    "数据字典修改后更新对应缓存，缓存清除后立即刷新",
    { project: "demo-web", limit: 5 }
  );
  assert.equal(ranked[0]?.name, "demo-web::Feature-DictionaryCache");
  assert.match(ranked[0]?.excerpt || "", /缓存/);
  assert.ok(!ranked.some(result => result.name === "global::Note-WeakMatch"));

  const substring = rankDocuments(noisyDocuments, "front end", {
    project: "demo-web",
    limit: 5,
  });
  assert.deepEqual(substring, []);
});

test("热查询 P95 不高于 50ms", () => {
  const benchmarkDocuments = Array.from({ length: 12 }, (_, batch) =>
    documents.map(document => ({
      ...document,
      name: `${document.name}-${batch}`,
    }))
  ).flat();
  const samples = [];
  for (let index = 0; index < 100; index++) {
    const start = performance.now();
    rankDocuments(benchmarkDocuments, cases[index % cases.length][0], {
      project: cases[index % cases.length][1],
      limit: 5,
    });
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  assert.ok(samples[Math.floor(samples.length * 0.95)] <= 50);
});
