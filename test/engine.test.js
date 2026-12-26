'use strict';
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-test-')));
process.env.CLAUDE_REVIEW_HOME = path.join(tmp, 'store');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'config');
const { Engine, SCRIPT } = require('../src/engine');
const hooks = require('../src/hooks');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

let root, e, n = 0;
const p = (f) => path.join(root, f);
const put = (f, s) => { fs.mkdirSync(path.dirname(p(f)), { recursive: true }); fs.writeFileSync(p(f), s); };
const get = (f) => fs.readFileSync(p(f), 'utf8');
const lines = (...change) => { const a = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`); for (const [i, v] of change) a[i - 1] = v; return a.join('\n') + '\n'; };
function hook(kind, prompt = 'do it', sid = 's1') {
  const r = spawnSync('/bin/sh', [SCRIPT, kind], { input: JSON.stringify({ session_id: sid, prompt }), env: { ...process.env, CLAUDE_PROJECT_DIR: root } });
  assert.equal(r.status, 0);
  assert.equal(String(r.stdout), '', 'hooks must be silent');
  assert.equal(String(r.stderr), '');
}
const files = async () => (await e.status()).files.map((f) => f.path);
async function hunk(action, file, i) {
  const f = (await e.status()).files.find((x) => x.path === file);
  await e.resolveHunk(action, file, f.a, f.b, (await e.hunks(f.a, f.b))[i]);
}

beforeEach(() => {
  root = path.join(tmp, `project ${n++}`);
  fs.mkdirSync(root);
  put('a.txt', lines());
  e = new Engine(root);
});

test('keep and undo single changes, then undo and redo the decisions', async () => {
  hook('begin');
  put('a.txt', lines([2, 'TWO'], [15, 'FIFTEEN'], [28, 'TWENTY-EIGHT']));
  hook('end');
  await hunk('undo', 'a.txt', 1);
  assert.equal(get('a.txt'), lines([2, 'TWO'], [28, 'TWENTY-EIGHT']));
  await hunk('keep', 'a.txt', 0);
  await hunk('keep', 'a.txt', 0);
  assert.deepEqual(await files(), []);
  await e.undo(); await e.undo(); await e.undo();
  assert.equal(get('a.txt'), lines([2, 'TWO'], [15, 'FIFTEEN'], [28, 'TWENTY-EIGHT']));
  assert.deepEqual(await files(), ['a.txt']);
  await e.redo(); await e.redo(); await e.redo();
  assert.equal(get('a.txt'), lines([2, 'TWO'], [28, 'TWENTY-EIGHT']));
  assert.deepEqual(await files(), []);
  assert.equal(await e.redo(), null);
});

test('created, deleted, binary, executable and oddly named files', async () => {
  put('gone.txt', 'bye\n'); put('bin', Buffer.from([0, 1, 2, 255])); put('run.sh', '#!/bin/sh\n');
  fs.symlinkSync('a.txt', p('link'));
  hook('begin');
  fs.rmSync(p('gone.txt')); put('new/ünï [x] *.txt', 'hi'); put('bin', Buffer.from([0, 9, 200]));
  fs.chmodSync(p('run.sh'), 0o755); fs.rmSync(p('link')); fs.symlinkSync('gone.txt', p('link'));
  hook('end');
  assert.equal((await files()).length, 5);
  await e.resolveFiles('undo');
  assert.equal(get('gone.txt'), 'bye\n');
  assert.ok(!fs.existsSync(p('new/ünï [x] *.txt')));
  assert.deepEqual([...fs.readFileSync(p('bin'))], [0, 1, 2, 255]);
  assert.equal(fs.statSync(p('run.sh')).mode & 0o111, 0);
  assert.equal(fs.readlinkSync(p('link')), 'a.txt');
  await e.undo();
  assert.equal(get('new/ünï [x] *.txt'), 'hi');
  assert.ok(!fs.existsSync(p('gone.txt')));
  assert.ok(fs.statSync(p('run.sh')).mode & 0o100);
});

test('bytes, CRLF and missing final newlines survive', async () => {
  const before = Buffer.concat([Buffer.from('a\r\nb\r\nc\r\n'), Buffer.from([0xe9, 0x0a]), Buffer.from('end')]);
  const after = Buffer.concat([Buffer.from('a\r\nB\r\nc\r\n'), Buffer.from([0xe9, 0x0a]), Buffer.from('END')]);
  put('x', before); hook('begin'); put('x', after); hook('end');
  await hunk('undo', 'x', 1); await hunk('undo', 'x', 0);
  assert.deepEqual(fs.readFileSync(p('x')), before);
});

test('your edits between turns are not up for review', async () => {
  hook('begin'); put('a.txt', lines([2, 'CLAUDE'])); hook('end');
  put('a.txt', lines([2, 'CLAUDE'], [20, 'MINE'])); put('mine.txt', 'x');
  await e.userSaved('a.txt');
  let f = (await e.status()).files.find((x) => x.path === 'a.txt');
  assert.equal((await e.hunks(f.a, f.b)).length, 1);
  hook('begin', 'next');
  assert.deepEqual(await files(), ['a.txt']);
  await e.resolveFiles('undo');
  assert.equal(get('a.txt'), lines([20, 'MINE']));
});

test('undo a whole earlier turn, then redo it', async () => {
  hook('begin', 'first'); put('a.txt', lines([2, 'ONE'])); put('n.txt', '1'); hook('end');
  hook('begin', 'second'); put('a.txt', lines([2, 'ONE'], [25, 'SECOND'])); hook('end');
  await e.resolveFiles('keep');
  const first = (await e.status()).turns.find((t) => t.prompt === 'first');
  await e.undoTurn(first.id);
  assert.equal(get('a.txt'), lines([25, 'SECOND']));
  assert.ok(!fs.existsSync(p('n.txt')));
  assert.deepEqual(await files(), []);
  await e.undo();
  assert.equal(get('a.txt'), lines([2, 'ONE'], [25, 'SECOND']));
  assert.equal(get('n.txt'), '1');
});

test('overlapping later edits stop an undo without changing anything', async () => {
  hook('begin', 'first'); put('a.txt', lines([2, 'ONE'])); put('n.txt', '1'); hook('end');
  hook('begin', 'second'); put('a.txt', lines([2, 'TWO'])); hook('end');
  const first = (await e.status()).turns.find((t) => t.prompt === 'first');
  await assert.rejects(e.undoTurn(first.id), /overlap/);
  assert.equal(get('n.txt'), '1');
  assert.equal(get('a.txt'), lines([2, 'TWO']));
});

test('an interrupted turn stays up for review', async () => {
  hook('begin'); put('a.txt', lines([2, 'CLAUDE']));
  hook('begin', 'after interrupt'); hook('end');
  assert.deepEqual(await files(), ['a.txt']);
});

test('a stale screen cannot overwrite newer content', async () => {
  hook('begin'); put('a.txt', lines([2, 'X'])); hook('end');
  const f = (await e.status()).files[0];
  const h = (await e.hunks(f.a, f.b))[0];
  put('a.txt', lines([2, 'X'], [3, 'NEW']));
  await assert.rejects(e.resolveHunk('undo', 'a.txt', f.a, f.b, h), /changed since/);
  assert.equal(get('a.txt'), lines([2, 'X'], [3, 'NEW']));
});

test('same-size edits made in the same second are noticed', async () => {
  for (let i = 0; i < 8; i++) {
    put('q.txt', `v${i}\n`); hook('begin');
    put('q.txt', `w${i}\n`); hook('end');
    assert.deepEqual(await files(), ['q.txt']);
    await e.resolveFiles('keep');
  }
});

test('leaves the project Git repo alone; skips ignored, secret, nested and huge files', async () => {
  const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
  git('init', '-q'); put('.gitignore', 'ignored\n'); git('add', 'a.txt');
  const before = git('status', '--porcelain=v2') + git('ls-files', '-s') + fs.readdirSync(p('.git')).sort();
  hook('begin');
  put('ignored', '1'); put('.env', 'K=1'); put('node_modules/m/i.js', '1'); put('big', Buffer.alloc(11 << 20));
  put('nested/f', '1'); execFileSync('git', ['init', '-q'], { cwd: p('nested') });
  hook('end');
  assert.deepEqual(await files(), []);
  for (const f of ['ignored', '.env', 'node_modules', 'big', 'nested']) fs.rmSync(p(f), { recursive: true });
  assert.equal(git('status', '--porcelain=v2') + git('ls-files', '-s') + fs.readdirSync(p('.git')).sort(), before);
});

test('will not write through a folder symlink that leaves the project', async () => {
  put('d/f', 'old'); hook('begin'); put('d/f', 'new'); hook('end');
  const outside = path.join(tmp, 'outside' + n); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'f'), 'safe');
  fs.rmSync(p('d'), { recursive: true }); fs.symlinkSync(outside, p('d'));
  await assert.rejects(e.resolveFiles('undo', ['d/f']), /outside/);
  assert.equal(fs.readFileSync(path.join(outside, 'f'), 'utf8'), 'safe');
});

test('hook install keeps other settings and uninstall restores them', () => {
  const original = { attribution: { commit: '' }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } };
  fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(hooks.settingsFile(), JSON.stringify(original));
  hooks.install(); hooks.install();
  const now = JSON.parse(fs.readFileSync(hooks.settingsFile()));
  assert.equal(now.hooks.Stop.length, 2);
  assert.equal(now.hooks.UserPromptSubmit.length, 1);
  assert.ok(hooks.installed());
  hooks.uninstall();
  assert.deepEqual(JSON.parse(fs.readFileSync(hooks.settingsFile())), original);
});

test('fast status matches a full one after our own actions, and all actions can be undone', async () => {
  hook('begin');
  put('a.txt', lines([2, 'TWO'], [15, 'FIFTEEN'])); put('b.txt', 'new\n');
  hook('end');
  const same = async () => assert.deepEqual((await e.status({ fast: true })).files, (await e.status()).files);
  const act = async (action) => { const f = (await e.status({ fast: true })).files[0]; await e.resolveHunk(action, f.path, f.a, f.b, (await e.hunks(f.a, f.b))[0]); };
  await act('keep'); await same();
  await act('undo'); await same();
  const done = await e.resolveFiles('undo');
  assert.equal(done.count, 1);
  assert.equal((await e.status({ fast: true })).undoId, done.id);
  await same();
  assert.ok(!fs.existsSync(p('b.txt')));
  await e.undo(); await same();
  assert.equal(get('b.txt'), 'new\n');
});

test('a single change is refused if the file moved on since the last snapshot', async () => {
  hook('begin'); put('a.txt', lines([2, 'TWO'])); hook('end');
  const f = (await e.status()).files[0];
  const h = (await e.hunks(f.a, f.b))[0];
  put('a.txt', lines([2, 'TWO'], [9, 'newer']));
  await assert.rejects(e.resolveHunk('undo', 'a.txt', f.a, f.b, h), /changed since/);
  assert.equal(get('a.txt'), lines([2, 'TWO'], [9, 'newer']));
});
