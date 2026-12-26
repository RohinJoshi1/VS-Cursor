'use strict';
// Review engine. No VS Code dependency, so it can be tested on its own.
//
//   base  = what you have approved        live = the files on disk
//   pending changes = base -> live
//   Keep moves a change into base. Undo moves the file back towards base.
const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPT = path.join(__dirname, '..', 'hooks', 'snapshot.sh');
const STALE_SESSION_SECONDS = 6 * 3600;
const same = (a, b) => (a ? a.sha + a.mode : '') === (b ? b.sha + b.mode : '');

function reviewHome() {
  return process.env.CLAUDE_REVIEW_HOME || path.join(os.homedir(), '.claude-review');
}

function storeFor(root) {
  const bytes = Buffer.from(root);
  const key = crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  return path.join(reviewHome(), key);
}

// Claude may have been started in a parent of the folder that is open.
function findRoot(folder) {
  const start = fs.realpathSync.native(folder);
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(storeFor(dir), 'events.log'))) return dir;
    if (dir === path.dirname(dir)) return start;
  }
}

function cleanEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_') && !(extra && k in extra)) delete env[k];
  return env;
}

function run(cmd, args, { input, env, cwd, okCodes = [0] } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { env, cwd, encoding: 'buffer', maxBuffer: 1 << 30 }, (err, stdout, stderr) => {
      const code = err ? err.code : 0;
      if (okCodes.includes(code)) resolve({ code, stdout });
      else reject(new Error(`${path.basename(cmd)} ${args[0]} failed: ${String(stderr).trim() || (err && err.message)}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

class Engine {
  constructor(root) {
    this.root = fs.realpathSync.native(root);
    this.store = storeFor(this.root);
    this.queue = Promise.resolve();
  }

  // Runs one operation at a time, always starting from the saved state and newest hook events.
  exclusive(fn) {
    const result = this.queue.then(async () => {
      this.load();
      await this.processEvents();
      return fn();
    });
    this.queue = result.catch(() => {});
    return result;
  }

  load() {
    try {
      this.state = JSON.parse(fs.readFileSync(path.join(this.store, 'state.json'), 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      this.state = { base: null, known: null, offset: 0, running: {}, turns: [], undo: [], redo: [] };
    }
  }

  save() {
    const file = path.join(this.store, 'state.json');
    fs.writeFileSync(file + '.tmp', JSON.stringify(this.state), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  }

  async git(args, opts = {}) {
    const env = cleanEnv({ GIT_DIR: path.join(this.store, 'git'), ...opts.env });
    return run('git', args, { cwd: this.store, ...opts, env });
  }

  // ---- content ----
  async liveTree() {
    const { stdout } = await run('/bin/sh', [SCRIPT, 'tree', this.root], { env: cleanEnv() });
    return (this.live = stdout.toString().trim());
  }

  // One file straight from disk, without snapshotting the whole project.
  async diskEntry(file) {
    const target = this.safePath(file);
    let stat;
    try { stat = fs.lstatSync(target); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    if (!stat.isFile()) return null;
    return { mode: stat.mode & 0o100 ? '100755' : '100644', sha: await this.write(fs.readFileSync(target)) };
  }

  async read(entry) {
    return entry ? (await this.git(['cat-file', 'blob', entry.sha])).stdout : Buffer.alloc(0);
  }

  async write(buffer) {
    return (await this.git(['hash-object', '-w', '--stdin'], { input: buffer })).stdout.toString().trim();
  }

  async entry(tree, file) {
    const { stdout } = await this.git(['--literal-pathspecs', 'ls-tree', '-z', tree, '--', file]);
    const m = /^(\d+) \w+ ([0-9a-f]+)\t/.exec(stdout.toString());
    return m ? { mode: m[1], sha: m[2] } : null;
  }

  async diffTrees(a, b) {
    if (a === b) return [];
    const { stdout } = await this.git(['diff-tree', '-r', '-z', '--no-renames', a, b]);
    const parts = stdout.toString().split('\0');
    const out = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [am, bm, as, bs] = parts[i].slice(1).split(' ');
      const make = (mode, sha) => (mode === '000000' ? null : { mode, sha });
      out.push({ path: parts[i + 1], a: make(am, as), b: make(bm, bs) });
    }
    return out;
  }

  async patchTree(tree, updates) {
    if (!updates.length) return tree;
    const index = path.join(this.store, `index.patch.${process.pid}`);
    const env = { GIT_INDEX_FILE: index };
    try {
      await this.git(['read-tree', tree], { env });
      const zero = '0'.repeat(40);
      // Removals first, so a file can take the place of a folder.
      const ordered = [...updates].sort((x, y) => (x.entry ? 1 : 0) - (y.entry ? 1 : 0));
      const input = ordered.map((u) => (u.entry ? `${u.entry.mode} ${u.entry.sha}\t${u.path}\0` : `0 ${zero}\t${u.path}\0`)).join('');
      await this.git(['update-index', '-z', '--index-info'], { env, input });
      return (await this.git(['write-tree'], { env })).stdout.toString().trim();
    } finally {
      fs.rmSync(index, { force: true });
    }
  }

  // Applies the change ancestor -> theirs on top of ours. Returns undefined on conflict.
  async merge(ours, ancestor, theirs) {
    if (same(ours, ancestor)) return theirs;
    if (same(theirs, ancestor) || same(ours, theirs)) return ours;
    if (!ours || !ancestor || !theirs) return undefined;
    if ([ours, ancestor, theirs].some((e) => !e.mode.startsWith('100'))) return undefined;
    const dir = fs.mkdtempSync(path.join(this.store, 'merge-'));
    try {
      const files = ['ours', 'ancestor', 'theirs'].map((n) => path.join(dir, n));
      const entries = [ours, ancestor, theirs];
      for (let i = 0; i < 3; i++) fs.writeFileSync(files[i], await this.read(entries[i]));
      const codes = Array.from({ length: 256 }, (_, i) => i);
      const { code, stdout } = await this.git(['merge-file', '-p', ...files], { okCodes: codes });
      if (code !== 0) return undefined;
      return { mode: theirs.mode === ancestor.mode ? ours.mode : theirs.mode, sha: await this.write(stdout) };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- hook events ----
  async processEvents() {
    let log;
    try {
      log = fs.readFileSync(path.join(this.store, 'events.log'));
    } catch (e) {
      if (e.code === 'ENOENT') return;
      throw e;
    }
    const s = this.state;
    const end = log.lastIndexOf(10) + 1;
    if (end <= s.offset) return;
    for (const line of log.subarray(s.offset, end).toString().split('\n').filter(Boolean)) {
      const [kind, tree, ts, payload] = line.split(' ');
      let info = {};
      try { info = JSON.parse(Buffer.from(payload || '', 'base64').toString()); } catch { /* keep the snapshot anyway */ }
      const sid = info.session_id || 'unknown';
      if (kind === 'begin') await this.onBegin(sid, tree, Number(ts), info.prompt || '');
      else if (kind === 'end') this.onEnd(sid, tree);
      else delete s.running[sid];
    }
    s.offset = end;
    this.save();
  }

  async onBegin(sid, tree, ts, prompt) {
    const s = this.state;
    for (const k of Object.keys(s.running)) if (ts - s.running[k] > STALE_SESSION_SECONDS) delete s.running[k];
    if (!s.base) s.base = tree;
    // Edits made while Claude was idle are yours, so they are not up for review.
    // If a session is still marked running (interrupted, or in parallel), they may be Claude's.
    else if (!Object.keys(s.running).length) await this.absorb(await this.diffTrees(s.known, tree));
    const open = s.turns.find((t) => t.sid === sid && !t.end);
    if (open) open.end = tree;
    s.running[sid] = ts;
    s.known = tree;
    s.turns.push({ id: crypto.randomUUID(), sid, ts, prompt: prompt.trim().slice(0, 200), begin: tree, end: null });
    s.turns = s.turns.filter((t) => t.begin !== t.end).slice(-50);
  }

  onEnd(sid, tree) {
    const s = this.state;
    delete s.running[sid];
    if (!s.base) s.base = tree;
    s.known = tree;
    // Claude can stop more than once per prompt; the last one wins.
    const turn = s.turns.filter((t) => t.sid === sid).pop();
    if (turn) turn.end = tree;
    s.turns = s.turns.filter((t) => t.begin !== t.end);
  }

  async absorb(changes) {
    const updates = [];
    for (const c of changes) {
      const merged = await this.merge(await this.entry(this.state.base, c.path), c.a, c.b);
      if (merged !== undefined) updates.push({ path: c.path, entry: merged });
    }
    this.state.base = await this.patchTree(this.state.base, updates);
  }

  // ---- public API ----
  // With `fast`, reuses the last snapshot plus our own writes instead of scanning the project again.
  status({ fast = false } = {}) {
    return this.exclusive(async () => {
      const s = this.state;
      if (!s.base) return { ready: false, files: [], turns: [], running: false, canUndo: null, canRedo: null, undoId: null };
      const live = (fast && this.live) || await this.liveTree();
      const label = (list) => (list.length ? list[list.length - 1].label : null);
      return {
        ready: true,
        base: s.base,
        files: await this.diffTrees(s.base, live),
        turns: [...s.turns].reverse(),
        running: Object.keys(s.running).length > 0,
        canUndo: label(s.undo),
        canRedo: label(s.redo),
        undoId: s.undo.length ? s.undo[s.undo.length - 1].id : null,
      };
    });
  }

  // Changes between two versions of a file, as zero-based line ranges.
  // Returns null when it can only be reviewed as a whole file.
  async hunks(a, b) {
    if (!a || !b || a.sha === b.sha || !a.mode.startsWith('100') || !b.mode.startsWith('100')) return null;
    const { stdout } = await this.git(['diff', '-U0', '--inter-hunk-context=0', '--no-color', '--no-ext-diff', '--no-textconv', a.sha, b.sha]);
    const out = [];
    for (const line of stdout.toString('latin1').split('\n')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      const aCount = m[2] === undefined ? 1 : +m[2];
      const bCount = m[4] === undefined ? 1 : +m[4];
      out.push({ aStart: aCount ? +m[1] - 1 : +m[1], aCount, bStart: bCount ? +m[3] - 1 : +m[3], bCount });
    }
    return out.length ? out : null;
  }

  // The user saved a file in the editor. Outside a turn, that edit is theirs.
  userSaved(file) {
    return this.exclusive(async () => {
      const s = this.state;
      if (!s.base || Object.keys(s.running).length) return;
      const live = await this.entry(await this.liveTree(), file);
      const known = await this.entry(s.known, file);
      if (same(live, known)) return;
      await this.absorb([{ path: file, a: known, b: live }]);
      s.known = await this.patchTree(s.known, [{ path: file, entry: live }]);
      this.save();
    });
  }

  resolveHunk(action, file, a, b, hunk) {
    return this.exclusive(async () => {
      if (!this.live) await this.liveTree();
      const live = await this.diskEntry(file);
      const base = await this.entry(this.state.base, file);
      if (!same(a, base) || !same(b, live)) throw new Error('This file changed since it was shown. Check it and try again.');
      // latin1 maps bytes one to one, so untouched bytes survive in any encoding.
      const split = (buf) => buf.toString('latin1').split(/(?<=\n)/);
      const aLines = split(await this.read(base));
      const bLines = split(await this.read(live));
      const oldPart = aLines.slice(hunk.aStart, hunk.aStart + hunk.aCount);
      const newPart = bLines.slice(hunk.bStart, hunk.bStart + hunk.bCount);
      const keep = action === 'keep';
      if (keep) aLines.splice(hunk.aStart, hunk.aCount, ...newPart);
      else bLines.splice(hunk.bStart, hunk.bCount, ...oldPart);
      const from = keep ? base : live;
      const sha = await this.write(Buffer.from((keep ? aLines : bLines).join(''), 'latin1'));
      const label = `${keep ? 'Accept' : 'Reject'} change in ${path.basename(file)}`;
      await this.commit(label, [{ path: file, side: keep ? 'base' : 'live', before: from, after: { mode: from.mode, sha } }]);
    });
  }

  resolveFiles(action, files) {
    return this.exclusive(async () => {
      const all = await this.diffTrees(this.state.base, await this.liveTree());
      const chosen = files ? all.filter((f) => files.includes(f.path)) : all;
      if (!chosen.length) return null;
      const keep = action === 'keep';
      const what = chosen.length === 1 ? path.basename(chosen[0].path) : `${chosen.length} files`;
      await this.commit(`${keep ? 'Accept' : 'Reject'} ${what}`, chosen.map((f) => (keep
        ? { path: f.path, side: 'base', before: f.a, after: f.b }
        : { path: f.path, side: 'live', before: f.b, after: f.a })));
      return { count: chosen.length, id: this.state.undo[this.state.undo.length - 1].id };
    });
  }

  undoTurn(id) {
    return this.exclusive(async () => {
      const turn = this.state.turns.find((t) => t.id === id);
      if (!turn) throw new Error('That turn is no longer in the history.');
      const live = await this.liveTree();
      const changes = [];
      const conflicts = [];
      for (const c of await this.diffTrees(turn.begin, turn.end || live)) {
        const now = await this.entry(live, c.path);
        const target = await this.merge(now, c.b, c.a);
        if (target === undefined) { conflicts.push(c.path); continue; }
        if (!same(now, target)) changes.push({ path: c.path, side: 'live', before: now, after: target });
        const base = await this.entry(this.state.base, c.path);
        const newBase = await this.merge(base, c.b, c.a);
        if (newBase !== undefined && !same(base, newBase)) changes.push({ path: c.path, side: 'base', before: base, after: newBase });
      }
      if (conflicts.length) throw new Error(`Later edits overlap this turn in ${conflicts.join(', ')}. Nothing was changed.`);
      if (!changes.length) throw new Error('This turn is already undone.');
      await this.commit(`Undo turn "${turn.prompt.slice(0, 40)}"`, changes);
    });
  }

  undo() { return this.exclusive(() => this.step('undo', 'redo')); }
  redo() { return this.exclusive(() => this.step('redo', 'undo')); }

  // Reverses the last entry of one stack and records exactly what it did on the other.
  async step(fromName, toName) {
    const s = this.state;
    const entry = s[fromName][s[fromName].length - 1];
    if (!entry) return null;
    const live = await this.liveTree();
    const changes = [];
    for (const c of entry.changes) {
      const now = await this.entry(c.side === 'live' ? live : s.base, c.path);
      const target = await this.merge(now, c.after, c.before);
      if (target === undefined) throw new Error(`${c.path} has newer edits in the same place, so "${entry.label}" can't be reversed. Nothing was changed.`);
      if (!same(now, target)) changes.push({ ...c, before: now, after: target });
    }
    await this.apply(changes);
    s[fromName].pop();
    s[toName].push({ id: entry.id, label: entry.label, changes });
    this.save();
    return entry.label;
  }

  async commit(label, changes) {
    await this.apply(changes);
    this.state.undo.push({ id: crypto.randomUUID(), label, changes });
    this.state.undo = this.state.undo.slice(-200);
    this.state.redo = [];
    this.save();
  }

  async apply(changes) {
    const s = this.state;
    const live = changes.filter((c) => c.side === 'live');
    // Read everything first, so a failure can't leave half of the files written.
    const work = [];
    for (const c of live) work.push({ ...c, target: this.safePath(c.path), data: await this.read(c.after) });
    const updates = (list) => list.map((c) => ({ path: c.path, entry: c.after }));
    const base = await this.patchTree(s.base, updates(changes.filter((c) => c.side === 'base')));
    const known = await this.patchTree(s.known, updates(live));
    for (const w of work.filter((x) => !x.after)) fs.rmSync(w.target, { force: true });
    for (const w of work.filter((x) => x.after)) {
      fs.mkdirSync(path.dirname(w.target), { recursive: true });
      const link = w.after.mode === '120000';
      if (link || (w.before && w.before.mode === '120000')) fs.rmSync(w.target, { force: true });
      if (link) { fs.symlinkSync(w.data.toString(), w.target); continue; }
      fs.writeFileSync(w.target, w.data);
      if (!w.before || w.before.mode !== w.after.mode) {
        const mode = fs.statSync(w.target).mode & 0o777;
        fs.chmodSync(w.target, w.after.mode === '100755' ? mode | 0o111 : mode & ~0o111);
      }
    }
    if (this.live) this.live = await this.patchTree(this.live, updates(live));
    s.base = base;
    s.known = known;
  }

  // Never write through a symlinked folder that leads out of the project.
  safePath(file) {
    const target = path.join(this.root, file);
    let dir = path.dirname(target);
    while (!fs.existsSync(dir)) dir = path.dirname(dir);
    const rel = path.relative(this.root, fs.realpathSync.native(dir));
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error(`${file} is outside the project.`);
    return target;
  }
}

module.exports = { Engine, findRoot, reviewHome, SCRIPT };
