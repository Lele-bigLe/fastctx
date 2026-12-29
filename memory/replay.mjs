// Replay only read requests and recorded file results. Never dispatch historical commands.
import { createReadStream, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { createContext } from "./context.mjs";

const days = process.argv.slice(2);
if (!days.length || !process.permission || process.permission.has("fs.write")) {
  throw new Error("Usage (Node 22+): node --permission --allow-fs-read=* memory/replay.mjs <session day directory> [...]");
}
if (existsSync(path.join(days[0], "memory-core.js"))) {
  throw new Error("Remove the legacy memory-manager directory argument. replay.mjs loads memory/manager automatically. Pass only session day directories.");
}
const core = await import("./manager/memory-core.js");
if (process.permission.has("fs.write", core.MEMORY_DIR)) throw new Error("The memory directory must be read-only");
const reference = process.env.FASTCTX_KIT_BASELINE;
const compare = reference ? await import(pathToFileURL(path.resolve(reference, "context.mjs"))) : null;
const stats = {
  sessions: 0, reads: 0, matchedReads: 0, withHints: 0, matchedSessions: 0,
  allHintChars: 0, hintChars: 0, maxHintChars: 0, suppressedReads: 0,
  searches: 0, searchMatches: 0, contexts: 0, scopedQueries: 0, scopedDirectHits: 0,
  incrementalChars: 0, freshChars: 0, maxContextChars: 0, newTopByExactAlias: 0,
};
const times = [];
const baselineTimes = [];
const searches = [], oldSearches = [];
const actual = { readMemory: 0, changedReads: 0, linkedCompared: 0, changedLinks: 0, contextsCompared: 0, changedContexts: 0,
  projectCalls: 0, changedProjects: 0, changedHints: 0, changedSearches: 0,
  scopedProjects: 0, previousLocal: 0, currentLocal: 0, lostLocal: 0,
  previousFreshLocal: 0, currentFreshLocal: 0, lostFreshLocal: 0,
  previousHints: 0, currentHints: 0, previousChars: 0, currentChars: 0, changedWarningsLost: 0 };
function measure(samples, fn) {
  const start = performance.now();
  const result = fn();
  samples.push(performance.now() - start);
  return result;
}
function metrics(values) {
  const [first, ...warm] = values;
  warm.sort((a,b) => a-b);
  const ms = n => Math.round((n || 0) * 1000) / 1000;
  return { firstMs: ms(first), medianMs: ms(warm[Math.floor(warm.length / 2)]), p95Ms: ms(warm[Math.ceil(warm.length * 0.95) - 1]) };
}
const ranks = [];
// Optional previous memory-core source on stdin, from the same trusted local checkout.
const previous = process.env.COMPARE_HEAD ? readFileSync(0, "utf8") : "";
let baseline = reference ? await import(pathToFileURL(path.resolve(reference, "memory/memory-core.js"))) : null;
if (previous) {
  const source = previous.replace(/from "\.\/(memory-format|project-changes)\.js"/g, (_, file) =>
    "from " + JSON.stringify(new URL("./manager/" + file + ".js", import.meta.url).href));
  baseline = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
}

for (const day of days) {
  for (const name of readdirSync(day).filter(n => n.endsWith(".jsonl"))) {
    const session = createContext(core);
    // Keep real memory tool calls separate from the optional project_context simulation.
    const live = createContext(core);
    const old = compare?.createContext(baseline);
    const pending = new Map();
    const seen = new Set();
    let matched = false;
    const input = createReadStream(path.join(day, name), { encoding: "utf8" });
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!line.slice(0, 250).includes('"function_call')) continue;
      const event = JSON.parse(line);
      if (process.env.FASTCTX_REPLAY_FROM && event.timestamp < process.env.FASTCTX_REPLAY_FROM) continue;
      if (process.env.FASTCTX_REPLAY_BEFORE && event.timestamp >= process.env.FASTCTX_REPLAY_BEFORE) break;
      const call = event.payload;
      const id = call.call_id;
      if (call.type === "function_call_output" && pending.has(id)) {
        const args = pending.get(id);
        pending.delete(id);
        if (!Array.isArray(call.output)) throw new Error("Unexpected file result format");
        const content = call.output.filter(part => part.type === "input_text").map(part => ({ type: "text", text: part.text }));
        function hint(ctx) {
          const result = { content: content.slice() };
          ctx.annotate(args, result);
          return result.content.length > content.length ? result.content[0].text.trimEnd() : "";
        }
        const started = performance.now();
        if (args.includeMemory !== false && args.view !== "hex" && content.some(c => /^\d+\t/m.test(c.text))) {
          await core.warmLinks();
        }
        const currentHint = hint(live);
        times.push(performance.now() - started);
        const previousHint = old ? measure(baselineTimes, () => hint(old)) : "";
        const size = hint(session).length;
        const fresh = hint(createContext(core)).length;
        if (old) {
          const paths = args.files?.map(f => f.path) || [args.file_path];
          if (args.includeMemory !== false) {
            actual.linkedCompared++;
            if (JSON.stringify(core.linkedMemories(paths)) !== JSON.stringify(baseline.linkedMemories(paths))) actual.changedLinks++;
          }
          if (previousHint) actual.previousHints++;
          if (previousHint !== currentHint) actual.changedHints++;
          if (currentHint) actual.currentHints++;
          actual.previousChars += previousHint.length;
          actual.currentChars += currentHint.length;
          for (const line of previousHint.split("\n")) {
            if (/源码有变|来源缺失|无法核对/.test(line) && !currentHint.includes(line.replace(/^有变化 · /, ""))) actual.changedWarningsLost++;
          }
        }
        stats.reads++;
        if (fresh) {
          matched = true;
          stats.matchedReads++;
          stats.allHintChars += fresh;
          if (!size) stats.suppressedReads++;
        }
        if (size) stats.withHints++;
        stats.hintChars += size;
        stats.maxHintChars = Math.max(stats.maxHintChars, size);
      }
      if (call.type !== "function_call" || seen.has(id)) continue;
      if (!["mcp__fastctx", "mcp__memory_manager", "mcp__fastctx_kit"].includes(call.namespace)) continue;
      if (!seen.size) stats.sessions++;
      seen.add(id);
      if (["mcp__fastctx","mcp__fastctx_kit"].includes(call.namespace) && call.name === "inspect_local_file") {
        pending.set(id, JSON.parse(call.arguments));
      }
      if (!["mcp__memory_manager","mcp__fastctx_kit"].includes(call.namespace) ||
          !["memory_search", "memory_context", "memory_read", "project_context"].includes(call.name)) continue;
      const inputArgs = JSON.parse(call.arguments);
      const { project, task, query, queries, files, limit } = inputArgs;
      if (call.name === "memory_read") {
        const read = library => library.readMemory(inputArgs.name, inputArgs.revision, {includeSources:false,includeHistory:false,...inputArgs});
        const result = read(core);
        if (compare) {
          const prior = read(baseline);
          old.observe?.(call.name, inputArgs, prior);
          if (JSON.stringify(result) !== JSON.stringify(prior)) actual.changedReads++;
        }
        live.observe(call.name, inputArgs, result);
        actual.readMemory++;
        continue;
      }
      if (call.name === "project_context") {
        actual.projectCalls++;
        await core.warmDocuments(project);
        const current = live.project(inputArgs);
        if (old) {
          const prior = old.project(inputArgs);
          if (current !== prior) actual.changedProjects++;
          if (project !== "global") {
            const local = text => text.split("\n").some(line => {
              const label = line.replace(/^有变化 · /, "");
              return label.startsWith(project + "::") || label.startsWith(project + " / ");
            });
            actual.scopedProjects++;
            if (local(prior)) actual.previousLocal++;
            if (local(current)) actual.currentLocal++;
            else if (local(prior)) actual.lostLocal++;
            const wasLocal = local(compare.createContext(baseline).project(inputArgs));
            const nowLocal = local(createContext(core).project(inputArgs));
            if (wasLocal) actual.previousFreshLocal++;
            if (nowLocal) actual.currentFreshLocal++;
            else if (wasLocal) actual.lostFreshLocal++;
          }
        }
        continue;
      }
      if (call.name === "memory_search") {
        const find = library => library.searchMemories(query, { project, queries, files, limit, includeDeprecated: inputArgs.includeDeprecated, maxLimit: 20 });
        const started = performance.now();
        if (query?.trim() || queries?.length || files?.length) await core.warmDocuments(project, inputArgs.includeDeprecated);
        const results = find(core);
        searches.push(performance.now() - started);
        live.observe(call.name, inputArgs, { results });
        const current = results.map(hit => hit.name);
        stats.searches++;
        if (current.length) stats.searchMatches++;
        if (baseline) {
          const prior = measure(oldSearches, () => find(baseline));
          old?.observe?.(call.name, inputArgs, { results: prior });
          if (JSON.stringify(prior) !== JSON.stringify(results)) actual.changedSearches++;
          const before = prior.map(hit => hit.name);
          if (current[0] !== before[0] && results[0]?.matchReason === "别名精确匹配") stats.newTopByExactAlias++;
          ranks.push({ unchanged: JSON.stringify(current) === JSON.stringify(before),
            lost: before.filter(n => !current.includes(n)).length, top: current[0] === before[0] });
        }
      } else {
        stats.contexts++;
        if (inputArgs.view === "changes") continue;
        const input = { ...inputArgs, includeChanges: false };
        await core.warmDocuments(project);
        const current = core.buildMemoryContext(input);
        live.observe(call.name, inputArgs, current);
        if (compare) {
          actual.contextsCompared++;
          const prior = baseline.buildMemoryContext(input);
          old.observe?.(call.name, inputArgs, prior);
          if (JSON.stringify(current) !== JSON.stringify(prior)) actual.changedContexts++;
        }
      }
      if (!project || project === "*") continue;
      const args = { project, task: task ?? query ?? "", files };
      const fresh = createContext(core).project(args);
      const text = session.project(args);
      stats.scopedQueries++;
      if ((args.task || files?.length) && !fresh.includes("没有可靠的直接匹配")) stats.scopedDirectHits++;
      stats.incrementalChars += text.length;
      stats.freshChars += fresh.length;
      stats.maxContextChars = Math.max(stats.maxContextChars, text.length);
    }
    if (matched) stats.matchedSessions++;
  }
}
stats.files = metrics(times);
stats.search = metrics(searches);
if (compare) Object.assign(stats, { actual, oldFiles: metrics(baselineTimes), oldSearch: metrics(oldSearches) });
stats.firstReadMs = Math.round(times[0] || 0);
times.sort((a, b) => a - b);
stats.readP95Ms = Math.ceil(times[Math.ceil(times.length * 0.95) - 1] || 0);
if (baseline) stats.searchComparison = {
  sameRanking: ranks.filter(row => row.unchanged).length,
  sameTop: ranks.filter(row => row.top).length,
  lostResults: ranks.reduce((sum, row) => sum + row.lost, 0),
};
console.log(JSON.stringify(stats, null, 2));
