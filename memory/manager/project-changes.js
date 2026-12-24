import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { revisionOf } from "./memory-format.js";

const SKIP_DIRS = new Set([".git", ".hg", ".svn", "node_modules", ".venv", "venv", "__pycache__", "dist", "build", "coverage", ".next", ".nuxt", ".cache"]);
const MAX_FILES = 20000;
const MAX_HASH_BYTES = 5 * 1024 * 1024;
// 待核对文件尚未写入基线，分页或超时重试时只复用本进程已完成的指纹。
const scanCache = new Map();

export function sourcePath(root, file) {
  const relative = path.relative(root, path.resolve(root, file)).replace(/\\/g, "/");
  if (!relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) throw new Error(`来源超出登记项目或不是文件: ${file}`);
  return process.platform === "win32" ? relative.toLowerCase() : relative;
}

function stampOf(stat) {
  return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
}

export function fingerprint(root, file, previous, cache) {
  const absolute = path.resolve(root, sourcePath(root, file));
  let actual;
  try {
    actual = fs.realpathSync(absolute);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
  sourcePath(root, actual);
  const stat = fs.statSync(actual);
  if (!stat.isFile()) throw new Error(`来源不是普通文件: ${file}`);
  const stamp = stampOf(stat);
  if (previous?.stamp === stamp) return previous;
  const cached = cache?.get(actual);
  if (cached?.stamp === stamp && stat.mtimeMs < Date.now() - 1000) return cached;
  // 大文件只比较文件属性，避免每次召回读取大型二进制资源。
  const hash = stat.size > MAX_HASH_BYTES ? `stat:${stamp}` : revisionOf(fs.readFileSync(actual));
  if (stampOf(fs.statSync(actual)) !== stamp) throw new Error(`扫描期间文件变化: ${file}`);
  const result = { hash, stamp };
  if (cache) {
    if (cache.size >= MAX_FILES && !cache.has(actual)) cache.delete(cache.keys().next().value);
    cache.set(actual, result);
  }
  return result;
}

function git(root, args) {
  return execFileSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
    cwd: root, encoding: "utf8", windowsHide: true, timeout: 5000, maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function inventory(root, initial) {
  let prefix;
  try { prefix = git(root, ["rev-parse", "--show-prefix"]).trim(); }
  catch (error) {
    // Git 仓库发生权限/超时等故障时，不降级成另一种扫描范围。
    if (error.code !== "ENOENT" && !String(error.stderr).includes("not a git repository")) throw new Error("无法读取 Git 项目清单");
  }
  if (prefix !== undefined) {
    const relative = file => {
      if (prefix && !file.startsWith(prefix)) return null;
      return sourcePath(root, file.slice(prefix.length));
    };
    const files = git(root, ["ls-files", "--full-name", "--cached", "--others", "--exclude-standard", "-z", "--", "."])
      .split("\0").filter(Boolean).map(relative).filter(Boolean);
    const dirty = initial ? git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--", "."])
      .split("\0").filter(Boolean).map(row => ({ path: relative(row.slice(3)), status: row.slice(0, 2) })).filter(row => row.path) : [];
    return { mode: "git", files, dirty };
  }
  const files = [];
  let visited = 0;
  const walk = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (++visited > MAX_FILES) throw new Error(`项目清单超过 ${MAX_FILES} 项，未推进基线`);
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(absolute);
      } else files.push(sourcePath(root, absolute));
    }
  };
  walk(root);
  return { mode: "filesystem", files, dirty: [] };
}

export function scanProject(root, baseline, sources = []) {
  const started = Date.now();
  const listing = inventory(root, !baseline);
  // 已登记来源及旧基线继续核对，避免文件变为 ignored 后被误报为删除。
  const files = new Set([...listing.files, ...Object.keys(baseline?.files || {}), ...sources.map(source => source.path)]);
  if (files.size > MAX_FILES) throw new Error(`项目清单超过 ${MAX_FILES} 个文件，未推进基线`);
  const current = Object.create(null);
  const warnings = [];
  for (const file of files) {
    if (Date.now() - started > 10000) throw new Error("项目扫描超过 10 秒，未推进基线");
    try {
      const value = fingerprint(root, file, baseline?.files[file], scanCache);
      if (value) current[file] = value;
    } catch (error) {
      current[file] = null; // 读取失败与已删除不同，不能因此完成或丢掉待核对项。
      warnings.push(`${file}: ${error.message}`);
    }
  }
  return { ...listing, current, warnings };
}

export function initialBaseline(project, root, scan, sources) {
  const files = Object.assign(Object.create(null), Object.fromEntries(Object.entries(scan.current).filter(([, value]) => value)));
  for (const { path: file, status } of scan.dirty) {
    if (status === "??" || /A/.test(status)) delete files[file];
    else files[file] = { hash: "unreviewed" };
  }
  for (const { path: file, hash } of sources) {
    if (hash && scan.current[file]?.hash !== hash) files[file] = { hash };
  }
  return { version: 1, project, root, createdAt: new Date().toISOString(), files };
}

export function changeRevision(project, root, file, value) {
  return revisionOf(JSON.stringify([project, root, file, value?.hash || "deleted"]));
}

export function pendingChanges(project, root, baseline, current) {
  const changes = [];
  for (const file of new Set([...Object.keys(baseline.files), ...Object.keys(current)])) {
    if (current[file] === null) continue;
    const before = baseline.files[file];
    const after = current[file];
    if (before?.hash === after?.hash) continue;
    changes.push({ path: file, kind: !before ? "added" : !after ? "deleted" : "modified", revision: changeRevision(project, root, file, after) });
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}
