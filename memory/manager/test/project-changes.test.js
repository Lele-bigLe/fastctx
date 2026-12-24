import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test, { after } from "node:test";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "memory-changes-"));
const gitConfig = path.join(sandbox, "empty.gitconfig");
fs.writeFileSync(gitConfig, "");
process.env.MEMORY_MANAGER_DIR = path.join(sandbox, "memory");
const { buildMemoryContext, saveEntity, readMemory, reviewProjectChanges, revisionOf } = await import("../memory-core.js");
after(() => {
  assert.ok(path.resolve(sandbox).startsWith(path.join(os.tmpdir(), "memory-changes-")));
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function fixture(project) {
  const root = path.join(sandbox, project);
  fs.mkdirSync(root, { recursive: true });
  saveEntity({ name: `${project}::Architecture-Overview`, project, type: "Architecture", keywords: [project], content: "Project overview", metadata: { role: "overview", projectRoot: root } });
  return root;
}
const queue = (project, options = {}) => buildMemoryContext({ project, ...options }).reviewQueue;
const write = (root, file, content) => fs.writeFileSync(path.join(root, file), content);

test("文件增删改持久保留，按来源与正反向关系给出线索，翻页不完成待办", () => {
  const root = fixture("files");
  write(root, "shared.js", "old");
  write(root, "removed.js", "old");
  const name = "files::Feature-Shared";
  saveEntity({ name, project: "files", type: "Feature", keywords: ["shared"], content: "Shared rule", metadata: { files: ["shared.js"] }, refreshSources: true });
  saveEntity({ name: "files::Feature-Consumer", project: "files", type: "Feature", keywords: ["consumer"], content: "Consumer", relations: [{ type: "depends_on", target: name }] });
  const first = queue("files");
  assert.equal(first.initialized, true);
  assert.equal(first.total, 0);
  const memoryRevision = readMemory(name).revision;
  write(root, "shared.js", "updated");
  write(root, "added.js", "new");
  fs.unlinkSync(path.join(root, "removed.js"));
  const all = queue("files");
  assert.equal(all.status, "ready");
  assert.deepEqual(all.changes.map(item => [item.path, item.kind]), [["added.js", "added"], ["removed.js", "deleted"], ["shared.js", "modified"]]);
  assert.deepEqual(all.changes[0].memories, []);
  assert.deepEqual(all.changes[2].memories, [name]);
  assert.deepEqual(all.changes[2].relatedMemories, ["files::Feature-Consumer"]);
  const page = queue("files", { changeLimit: 1 });
  assert.equal(page.nextOffset, 1);
  assert.equal(queue("files", { changeOffset: 1, changeLimit: 1 }).changes[0].path, "removed.js");
  assert.deepEqual(queue("files").changes, all.changes);
  assert.equal(queue("files", { files: ["shared.js"], changeLimit: 1 }).changes[0].path, "shared.js");
  reviewProjectChanges({ project: "files", changes: [all.changes[0]] });
  assert.equal(queue("files").total, 2);
  // 已完成项重复调用幂等；未核对的正文、来源快照及其他待办不受影响。
  reviewProjectChanges({ project: "files", changes: [all.changes[0]] });
  assert.equal(readMemory(name).revision, memoryRevision);
  assert.equal(readMemory(name).sources[0].status, "changed");
  reviewProjectChanges({ project: "files", changes: queue("files").changes });
  assert.equal(queue("files").total, 0);
  write(root, "shared.js", "updated again");
  assert.equal(queue("files").changes[0].kind, "modified");
});

test("核对期间再次修改会拒绝整批推进，路径越界不能读取或完成", () => {
  const root = fixture("conflict");
  queue("conflict");
  write(root, "a.js", "one");
  write(root, "b.js", "two");
  const pending = queue("conflict").changes;
  write(root, "b.js", "three");
  assert.throws(() => reviewProjectChanges({ project: "conflict", changes: pending }), { code: "CHANGE_CONFLICT" });
  assert.equal(queue("conflict").total, 2);
  assert.throws(() => reviewProjectChanges({ project: "conflict", changes: [{ path: "../outside.js", revision: pending[0].revision }] }), /超出登记项目/);
  assert.equal(queue("conflict").total, 2);
});

test("首次扫描保留已登记来源的过期提示，忽略产物但继续核对显式来源", () => {
  const root = fixture("sources");
  fs.mkdirSync(path.join(root, "dist"));
  write(root, "known.js", "one");
  write(root, "missing.js", "one");
  write(root, "dist/explicit.js", "one");
  write(root, "dist/generated.js", "one");
  saveEntity({ name: "sources::Feature-Known", project: "sources", type: "Feature", keywords: ["known"], content: "Known", metadata: { files: ["known.js", "missing.js", "dist/explicit.js"] }, refreshSources: true });
  write(root, "known.js", "two");
  fs.unlinkSync(path.join(root, "missing.js"));
  assert.deepEqual(queue("sources").changes.map(item => [item.path, item.kind]), [["known.js", "modified"], ["missing.js", "deleted"]]);
  write(root, "dist/generated.js", "two");
  write(root, "dist/explicit.js", "two");
  assert.equal(queue("sources").total, 3);
  assert.ok(queue("sources").changes.some(item => item.path === "dist/explicit.js"));
});

test("未登记、根目录不可用或基线损坏时仍能召回记忆且不静默重置", () => {
  assert.equal(queue("unknown").status, "not_registered");
  const root = fixture("broken");
  queue("broken");
  write(root, "pending.js", "pending");
  const baseline = path.join(process.env.MEMORY_MANAGER_DIR, ".project-baselines", `${revisionOf(JSON.stringify(["broken", fs.realpathSync(root)]))}.json`);
  fs.writeFileSync(baseline, "invalid json");
  const result = buildMemoryContext({ project: "broken" });
  assert.equal(result.reviewQueue.status, "unavailable");
  assert.equal(result.entries[0].role, "overview");
  assert.equal(fs.readFileSync(baseline, "utf8"), "invalid json");
  const unavailable = fixture("unavailable");
  fs.rmdirSync(unavailable);
  assert.equal(queue("unavailable").status, "unavailable");
});

function git(root, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return execFileSync("git", ["-c", "core.hooksPath=", "-c", "commit.gpgSign=false", "-c", "core.autocrlf=false", "-c", "user.name=Memory Test", "-c", "user.email=memory-test@example.invalid", ...args], {
    cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: gitConfig },
  });
}

test("Git 首次脏文件、后续已提交变动及子目录范围都能正确识别", () => {
  const repo = path.join(sandbox, "git-repo");
  fs.mkdirSync(repo);
  git(repo, ["init", "-q", "--template="]);
  fs.mkdirSync(path.join(repo, "app"));
  write(repo, ".gitignore", "ignored.js\n");
  write(repo, "app/known.js", "one");
  write(repo, "app/deleted.js", "one");
  write(repo, "outside.js", "one");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "initial"]);
  saveEntity({ name: "git::Architecture-Overview", project: "git", type: "Architecture", keywords: ["git"], content: "Git project", metadata: { role: "overview", projectRoot: path.join(repo, "app") } });
  write(repo, "app/known.js", "two");
  write(repo, "app/new file.js", "new");
  write(repo, "app/ignored.js", "ignored");
  write(repo, "outside.js", "two");
  fs.unlinkSync(path.join(repo, "app/deleted.js"));
  const first = queue("git");
  assert.equal(first.mode, "git");
  assert.equal(first.status, "ready");
  assert.deepEqual(first.changes.map(item => [item.path, item.kind]), [["deleted.js", "deleted"], ["known.js", "modified"], ["new file.js", "added"]]);
  reviewProjectChanges({ project: "git", changes: first.changes });
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "reviewed work"]);
  assert.equal(queue("git").total, 0);
  write(repo, "app/known.js", "committed without review");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "later work"]);
  assert.equal(git(repo, ["status", "--porcelain"]).trim(), "");
  assert.deepEqual(queue("git").changes.map(item => [item.path, item.kind]), [["known.js", "modified"]]);
});
