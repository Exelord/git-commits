const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');

// The VS Code host provides vscode at runtime. Stub only its URI factory
// while loading the compiled manager; the repository operations below use Git.
const file = (fsPath) => ({ fsPath, path: fsPath.replaceAll(path.sep, '/') });
const load = Module._load;
let GitManager;
try {
  Module._load = function (request, ...args) {
    if (request === 'vscode') {
      return { Uri: { file } };
    }
    return load.call(this, request, ...args);
  };
  ({ GitManager } = require('../out/test/git-manager'));
} finally {
  Module._load = load;
}

function managerFor(dir) {
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  const repository = {
    rootUri: file(dir),
    async diffBetween(from, to) {
      const fields = git('diff', '--name-status', '-z', from, to).split('\0');
      fields.pop();
      const changes = [];
      for (let i = 0; i < fields.length; i += 2) {
        const uri = file(path.join(dir, fields[i + 1]));
        const status = { A: 1, M: 5 }[fields[i]];
        changes.push({ uri, originalUri: uri, renameUri: uri, status });
      }
      return changes;
    },
  };
  const gitApi = {
    git: { path: 'git' },
    toGitUri: (uri, ref) => ({ ...uri, ref }),
  };
  return { dir, git, manager: new GitManager(gitApi, repository) };
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-commits-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = managerFor(dir);
  result.git('init', '-q', '--object-format=sha1');
  result.git('config', 'user.name', 'Test');
  result.git('config', 'user.email', 'test@example.invalid');
  result.git('config', 'commit.gpgsign', 'false');
  return result;
}

test('lists all files added by the initial commit', async (t) => {
  const { dir, git, manager } = fixture(t);
  fs.writeFileSync(path.join(dir, 'README.md'), 'initial');
  fs.mkdirSync(path.join(dir, 'nested'));
  fs.writeFileSync(path.join(dir, 'nested', 'file.txt'), 'content');
  git('add', '.');
  git('commit', '-qm', 'Initial commit');

  const [root] = await manager.fetchCommits(10);
  const changes = await manager.fetchCommitChanges(root);

  assert.deepEqual(
    changes.map(c => path.relative(dir, c.uri.fsPath)).sort(),
    ['README.md', path.join('nested', 'file.txt')].sort()
  );
  assert.ok(changes.every(c => c.status === 1 && c.uri.ref === root.hash));
});

test('later commits still compare against their real first parent', async (t) => {
  const { dir, git, manager } = fixture(t);
  const first = path.join(dir, 'file.txt');
  fs.writeFileSync(first, 'before');
  git('add', '.');
  git('commit', '-qm', 'Initial commit');
  fs.writeFileSync(first, 'after');
  git('add', '.');
  git('commit', '-qm', 'Update');

  const [latest, root] = await manager.fetchCommits(10);
  const changes = await manager.fetchCommitChanges(latest);
  assert.equal(latest.parentHash, root.hash);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].status, 5);
  assert.equal(changes[0].originalUri.ref, root.hash);
  assert.equal(changes[0].uri.ref, latest.hash);
});

test('an empty initial commit has no changed files', async (t) => {
  const { git, manager } = fixture(t);
  git('commit', '-qm', 'Empty root', '--allow-empty');
  const [root] = await manager.fetchCommits(10);
  assert.deepEqual(await manager.fetchCommitChanges(root), []);
});


test('a shallow history boundary is not mistaken for an initial commit', async (t) => {
  const { dir, git } = fixture(t);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'before');
  git('add', '.');
  git('commit', '-qm', 'Initial commit');
  fs.writeFileSync(path.join(dir, 'file.txt'), 'after');
  git('add', '.');
  git('commit', '-qm', 'Update');
  const shallowDir = path.join(dir, 'shallow');
  git('clone', '-q', '--depth=1', pathToFileURL(dir).href, shallowDir);

  const { manager } = managerFor(shallowDir);
  const [commit] = await manager.fetchCommits(10);
  assert.equal(commit.parentHash, commit.hash);
  assert.deepEqual(await manager.fetchCommitChanges(commit), []);
});
