'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { Engine, findRoot } = require('./engine');
const hooks = require('./hooks');

const SCHEME = 'claude-review';

class Review {
  constructor(context) {
    this.files = new Map();
    this.info = { files: [], turns: [], running: false };
    this.context = {};
    this.served = new Map(); // "before" side of each open diff -> the version it shows
    this.dirty = new WeakMap();
    this.acting = Promise.resolve();
    this.busy = 0;
    this.changed = new vscode.EventEmitter(); // change buttons in the editor
    this.treeChanged = new vscode.EventEmitter();
    this.contentChanged = new vscode.EventEmitter();
    this.folder = vscode.workspace.workspaceFolders[0].uri.fsPath;
    this.setRoot();

    this.added = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
      overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
    });
    this.removed = vscode.window.createTextEditorDecorationType({
      after: { color: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'), margin: '0 0 0 2em' },
    });
    this.bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    this.bar.command = 'claudeReview.review';
    this.acceptBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49.9);
    this.acceptBar.text = '$(check-all) Accept All';
    this.acceptBar.tooltip = "Accept all of Claude's changes";
    this.acceptBar.command = 'claudeReview.keepAll';
    this.rejectBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49.8);
    this.rejectBar.text = '$(close-all) Reject All';
    this.rejectBar.tooltip = "Reject all of Claude's changes (you can undo this)";
    this.rejectBar.command = 'claudeReview.undoAll';

    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(this.engine.root), '**/*'));
    // Our own writes are already on screen, so they only need a late double check.
    const touched = (uri) => { if (!/[\\/](\.git|node_modules|\.venv|venv|__pycache__)[\\/]/.test(uri.fsPath)) this.schedule(this.busy || Date.now() - this.actedAt < 1000 ? 1000 : 300); };
    const poll = setInterval(() => this.checkEvents(), 700);
    context.subscriptions.push(
      this.added, this.removed, this.bar, this.acceptBar, this.rejectBar, this.changed, this.treeChanged, this.contentChanged, watcher, { dispose: () => { clearInterval(poll); clearTimeout(this.timer); } },
      watcher.onDidChange(touched), watcher.onDidCreate(touched), watcher.onDidDelete(touched),
      vscode.workspace.onDidSaveTextDocument((d) => this.saved(d)),
      vscode.workspace.onDidChangeTextDocument((e) => this.edited(e.document)),
      vscode.window.onDidChangeVisibleTextEditors(() => this.decorate()),
      vscode.window.onDidChangeActiveTextEditor(() => this.updateActive()),
      vscode.window.tabGroups.onDidChangeTabs(() => { this.decorate(); this.updateActive(); }),
      vscode.workspace.onDidCloseTextDocument((d) => { if (d.uri.scheme === SCHEME) this.served.delete(d.uri.toString()); }),
      vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
        onDidChange: this.contentChanged.event,
        provideTextDocumentContent: async (uri) => {
          const entry = await this.before(uri);
          this.served.set(uri.toString(), entry ? entry.sha : '');
          return (await this.engine.read(entry)).toString('utf8');
        },
      }),
      vscode.languages.registerCodeLensProvider({ scheme: 'file' }, {
        onDidChangeCodeLenses: this.changed.event,
        provideCodeLenses: (doc) => this.lenses(doc),
      }),
    );
    this.registerViews(context);
  }

  setRoot() {
    this.engine = new Engine(findRoot(this.folder));
    this.eventsFile = path.join(this.engine.store, 'events.log');
    this.eventsSize = this.sizeOfEvents();
  }

  sizeOfEvents() {
    try { return fs.statSync(this.eventsFile).size; } catch { return 0; }
  }

  // ---- keeping up to date ----
  checkEvents() {
    const size = this.sizeOfEvents();
    if (size === this.eventsSize) {
      // The first prompt may come from a session started in a parent folder.
      if (!size && this.engine.root !== findRoot(this.folder)) { this.setRoot(); this.schedule(0); }
      return;
    }
    this.eventsSize = size;
    this.schedule(0);
  }

  schedule(delay = 300) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.refresh().catch((e) => this.fail(e, true)), delay);
  }

  // Runs one refresh at a time; calls made meanwhile share a single follow-up.
  // `fast` follows our own action: everything it changed is already known.
  refresh(fast = false) {
    if (this.refreshing) {
      this.nextFast = this.next ? this.nextFast && fast : fast;
      return (this.next = this.next || this.refreshing.catch(() => {}).then(() => { this.next = null; return this.refresh(this.nextFast); }));
    }
    this.refreshing = this.doRefresh(fast).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async doRefresh(fast) {
    const wasRunning = this.info.running;
    // Before the first prompt there is nothing to compare, so don't snapshot.
    const info = this.sizeOfEvents() ? await this.engine.status({ fast }) : { files: [], turns: [], running: false };
    const files = new Map();
    const todo = [];
    for (const f of info.files) {
      const old = this.files.get(f.path);
      if (old && JSON.stringify([old.a, old.b]) === JSON.stringify([f.a, f.b])) { files.set(f.path, old); continue; }
      // `from` lets a click made on the previous version still find its change.
      const made = { ...f, from: fast ? old : undefined };
      files.set(f.path, made);
      todo.push(made);
    }
    for (let i = 0; i < todo.length; i += 8) {
      await Promise.all(todo.slice(i, i + 8).map(async (f) => { f.hunks = await this.engine.hunks(f.a, f.b); }));
    }
    this.info = info;
    this.files = files;
    const n = files.size;
    this.setContext('connected', hooks.installed());
    this.setContext('pending', n > 0);
    this.setContext('canUndo', !!info.canUndo);
    this.setContext('canRedo', !!info.canRedo);
    this.bar.text = info.running ? `$(sync~spin) Claude working${n ? ` · ${n} changed` : ''}` : `$(diff) Review ${n} file${n === 1 ? '' : 's'}`;
    this.bar.tooltip = undefined;
    if (n || info.running) this.bar.show(); else this.bar.hide();
    for (const item of [this.acceptBar, this.rejectBar]) if (n) item.show(); else item.hide();
    // Redraw only when something is different, so the panel and buttons don't flicker.
    const shown = JSON.stringify([info.files, info.turns]);
    if (shown !== this.shown) {
      this.shown = shown;
      this.view.badge = n ? { value: n, tooltip: `${n} file${n === 1 ? '' : 's'} to review` } : undefined;
      this.changed.fire();
      this.treeChanged.fire();
    }
    await this.updateBefore();
    this.decorate();
    this.updateActive();
    if (wasRunning && !info.running && n && vscode.workspace.getConfiguration('claudeReview').get('openWhenDone')) {
      const active = this.activeReview();
      if (!active || !files.has(active.file)) await this.open([...files.keys()][0], true);
    }
  }

  setContext(key, value) {
    if (this.context[key] === value) return;
    this.context[key] = value;
    vscode.commands.executeCommand('setContext', `claudeReview.${key}`, value);
  }

  // Shows Accept/Reject in the editor title only where there is something to review.
  updateActive() {
    const editor = vscode.window.activeTextEditor;
    const active = this.activeReview();
    this.setContext('activeFile', !!(active ? this.files.has(active.file) : editor && this.fileOf(editor.document.uri)));
  }

  // The approved version of a file, shown on the "before" side of a diff.
  async before(uri) {
    if (uri.query === 'empty' || !this.info.base) return null;
    const file = uri.path.slice(1);
    const f = this.files.get(file);
    return f ? f.a : this.engine.entry(this.info.base, file);
  }

  // Updates open diffs in place when the approved version moves on.
  async updateBefore() {
    if (this.info.base === this.servedBase) return;
    this.servedBase = this.info.base;
    for (const [key, sha] of [...this.served]) {
      const uri = vscode.Uri.parse(key);
      const entry = await this.before(uri);
      if ((entry ? entry.sha : '') !== sha) this.contentChanged.fire(uri);
    }
  }

  edited(doc) {
    // During our own action the change list is about to be replaced anyway.
    if (this.busy || !this.fileOf(doc.uri)) return;
    if (!!this.dirty.get(doc) !== doc.isDirty) { this.dirty.set(doc, doc.isDirty); this.changed.fire(); }
    this.decorate();
  }

  async saved(doc) {
    const file = this.relative(doc.uri);
    if (!file || !this.sizeOfEvents()) return;
    try { await this.engine.userSaved(file); await this.refresh(); this.changed.fire(); } catch (e) { this.fail(e, true); }
  }

  fail(e, quiet) {
    console.error('Claude Turn Review:', e);
    if (!quiet) vscode.window.showWarningMessage(e.message);
    else { this.bar.text = '$(warning) Claude review error'; this.bar.tooltip = e.message; this.bar.show(); }
  }

  // ---- finding files and changes ----
  uri(file) { return vscode.Uri.file(path.join(this.engine.root, file)); }

  relative(uri) {
    if (uri.scheme !== 'file') return null;
    let full = uri.fsPath;
    try { full = path.join(fs.realpathSync.native(path.dirname(full)), path.basename(full)); } catch { /* deleted folder */ }
    const rel = path.relative(this.engine.root, full);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : null;
  }

  fileOf(uri) {
    const rel = this.files.size ? this.relative(uri) : null;
    return rel ? this.files.get(rel) : undefined;
  }

  lenses(doc) {
    const f = this.fileOf(doc.uri);
    if (!f) return [];
    const lens = (line, title, command, ...args) => new vscode.CodeLens(new vscode.Range(line, 0, line, 0), { title, command, arguments: args });
    if (doc.isDirty) return [lens(0, 'Save to continue reviewing', 'workbench.action.files.save')];
    const top = [lens(0, '$(check) Accept file', 'claudeReview.keepFile', f.path), lens(0, '$(discard) Reject file', 'claudeReview.undoFile', f.path)];
    const n = this.files.size;
    if (n > 1) top.push(lens(0, `$(check-all) Accept all ${n} files`, 'claudeReview.keepAll'), lens(0, `$(close-all) Reject all ${n} files`, 'claudeReview.undoAll'));
    for (const h of f.hunks || []) {
      const line = Math.min(h.bStart, doc.lineCount - 1);
      top.push(lens(line, '$(check) Accept', 'claudeReview.keepHunk', f, h), lens(line, '$(discard) Reject', 'claudeReview.undoHunk', f, h));
    }
    return top;
  }

  decorate() {
    // The diff editor already colours its lines.
    const inDiff = new Set();
    for (const g of vscode.window.tabGroups.all) {
      const input = g.activeTab && g.activeTab.input;
      if (input instanceof vscode.TabInputTextDiff) inDiff.add(`${g.viewColumn} ${input.modified.fsPath}`);
    }
    for (const editor of vscode.window.visibleTextEditors) {
      const doc = editor.document;
      const f = this.fileOf(doc.uri);
      // VS Code reports no column for an editor inside a diff.
      const show = f && f.b && !doc.isDirty && editor.viewColumn !== undefined && !inDiff.has(`${editor.viewColumn} ${doc.uri.fsPath}`);
      const all = [{ bStart: 0, bCount: doc.lineCount, aCount: 0 }];
      const hunks = show ? f.hunks || (f.a ? [] : all) : [];
      const last = doc.lineCount - 1;
      editor.setDecorations(this.added, hunks.filter((h) => h.bCount).map((h) => new vscode.Range(Math.min(h.bStart, last), 0, Math.min(h.bStart + h.bCount - 1, last), 0)));
      editor.setDecorations(this.removed, hunks.filter((h) => h.aCount).map((h) => {
        const end = doc.lineAt(Math.min(h.bStart, last)).range.end;
        return { range: new vscode.Range(end, end), renderOptions: { after: { contentText: `− ${h.aCount} old line${h.aCount === 1 ? '' : 's'}` } } };
      }));
    }
  }

  async open(file, preserveFocus = false) {
    const f = this.files.get(file);
    if (!f) return;
    // The address stays the same as you review, so the diff updates in place instead of reopening.
    const side = (query) => vscode.Uri.from({ scheme: SCHEME, path: '/' + file, query });
    const first = f.hunks && f.hunks[0];
    const selection = first ? new vscode.Range(first.bStart, 0, first.bStart, 0) : undefined;
    await vscode.commands.executeCommand('vscode.diff', side(''), f.b ? this.uri(file) : side('empty'), `${path.basename(file)} (Claude)`, { preserveFocus, preview: true, selection });
  }

  // ---- actions ----
  // Runs actions in the order they were clicked. `plan` picks the target once earlier actions are done:
  // it returns { run, files }, where unsaved edits in `files` block the action, or nothing to do nothing.
  act(plan) {
    this.busy++;
    const result = this.acting.then(async () => {
      try {
        const job = plan();
        if (!job) return undefined;
        const dirty = vscode.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === 'file');
        const blocked = dirty.map((d) => this.relative(d.uri)).filter((p) => p && (!job.files || job.files.includes(p)));
        if (blocked.length) throw new Error(`Save ${blocked.join(', ')} first, so your unsaved edits aren't lost.`);
        const active = this.activeReview();
        const order = [...this.files.keys()];
        this.actedAt = Date.now();
        const value = await job.run();
        this.actedAt = Date.now();
        await this.settle();
        await this.refresh(true);
        await this.follow(active, order);
        if (job.then) job.then(value);
        return value;
      } catch (e) {
        this.fail(e);
        await this.refresh().catch((err) => this.fail(err, true));
        return undefined;
      }
    }).finally(() => { this.busy--; });
    this.acting = result;
    return result;
  }

  // Waits until open editors have picked up what we wrote to disk, so buttons never sit on old lines.
  async settle() {
    const stale = () => vscode.workspace.textDocuments.some((d) => {
      if (d.isDirty || !this.fileOf(d.uri)) return false;
      const plain = (text) => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
      try { return plain(fs.readFileSync(d.uri.fsPath, 'utf8')) !== plain(d.getText()); } catch { return false; }
    });
    for (const start = Date.now(); Date.now() - start < 400 && stale();) await new Promise((r) => setTimeout(r, 15));
  }

  activeReview() {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const input = tab && tab.input;
    return input instanceof vscode.TabInputTextDiff && input.original.scheme === SCHEME ? { tab, file: input.original.path.slice(1) } : null;
  }

  // When the file on screen is done, move on to the next one and close finished diffs.
  async follow(active, order) {
    if (active && !this.files.has(active.file)) {
      const at = order.indexOf(active.file);
      const next = [...order.slice(at + 1), ...order.slice(0, at + 1)].find((p) => this.files.has(p));
      if (next) await this.open(next);
    }
    const done = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputTextDiff
      && t.input.original.scheme === SCHEME && !t.isDirty && !this.files.has(t.input.original.path.slice(1)));
    if (done.length) await vscode.window.tabGroups.close(done, true);
  }

  // Finds a clicked change in the current version of its file, after earlier actions moved it.
  // Returns undefined if one of those actions already dealt with it.
  current(f, h) {
    const steps = [];
    let now = this.files.get(f.path);
    for (; now && now !== f; now = now.from) steps.unshift(now);
    if (!now) return this.files.has(f.path) ? { f, h } : undefined; // changed by someone else: the engine will say so
    for (const step of steps) {
      const sameA = step.a && f.a && step.a.sha === f.a.sha;
      h = (step.hunks || []).find((x) => x.aCount === h.aCount && x.bCount === h.bCount && (sameA ? x.aStart === h.aStart : x.bStart === h.bStart));
      if (!h) return undefined;
      f = step;
    }
    return { f, h };
  }

  hunk(action, clicked, change) {
    return this.act(() => {
      let f = clicked;
      let h = change;
      if (f) {
        const found = this.current(f, h);
        if (!found) return null;
        ({ f, h } = found);
      } else {
        const editor = vscode.window.activeTextEditor;
        f = editor && this.fileOf(editor.document.uri);
        if (!f) return null;
        if (!f.hunks) return this.filePlan(action, f.path);
        const line = editor.selection.active.line;
        h = f.hunks.find((x) => line <= x.bStart + Math.max(x.bCount - 1, 0)) || f.hunks[f.hunks.length - 1];
      }
      return { files: [f.path], run: () => this.engine.resolveHunk(action, f.path, f.a, f.b, h), then: () => this.advance(f.path, h.bStart) };
    });
  }

  // Puts the cursor on the next change, so the shortcuts can be pressed repeatedly.
  advance(file, line) {
    const f = this.files.get(file);
    const editor = vscode.window.activeTextEditor;
    if (!f || !f.hunks || !editor || this.fileOf(editor.document.uri) !== f) return;
    const next = f.hunks.find((x) => x.bStart >= line) || f.hunks[0];
    const at = new vscode.Position(Math.min(next.bStart, editor.document.lineCount - 1), 0);
    editor.selection = new vscode.Selection(at, at);
    editor.revealRange(new vscode.Range(at, at), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  filePlan(action, file) {
    return { files: [file], run: () => this.engine.resolveFiles(action, [file]) };
  }

  file(action, target) {
    return this.act(() => {
      let file = typeof target === 'string' ? target : target && target.file;
      if (!file) {
        const active = this.activeReview();
        const editor = vscode.window.activeTextEditor;
        file = active ? active.file : editor && (this.fileOf(editor.document.uri) || {}).path;
      }
      return file ? this.filePlan(action, file) : null;
    });
  }

  // Accept or reject everything. No confirmation, because one click brings it all back.
  all(action) {
    return this.act(() => ({
      files: [...this.files.keys()],
      run: () => this.engine.resolveFiles(action),
      then: (done) => { if (done) this.offerUndo(action, done); },
    }));
  }

  async offerUndo(action, { count, id }) {
    const text = `${action === 'keep' ? 'Accepted' : 'Rejected'} all changes in ${count} file${count === 1 ? '' : 's'}.`;
    if (await vscode.window.showInformationMessage(text, 'Undo') !== 'Undo') return;
    if (this.info.undoId !== id) { vscode.window.showInformationMessage('You have reviewed more since then. Use the undo arrow in the Claude Review panel to step back.'); return; }
    await this.history('undo');
    if (this.files.size && !this.activeReview()) await this.open([...this.files.keys()][0]);
  }

  async history(which) {
    const label = await this.act(() => ({ run: () => this.engine[which]() }));
    if (label) vscode.window.setStatusBarMessage(`${which === 'undo' ? 'Undid' : 'Redid'}: ${label}`, 3000);
  }

  async connect() {
    const ok = await vscode.window.showInformationMessage('Connect to Claude Code?', {
      modal: true,
      detail: `This adds three hooks to ${hooks.settingsFile()} (a backup is kept). Before and after each Claude turn, they save a private copy of the project's files in ~/.claude-review. This applies to every project you use Claude Code in. Nothing leaves your computer.`,
    }, 'Connect');
    if (!ok) return;
    try {
      hooks.install();
      await this.refresh();
      vscode.window.showInformationMessage('Connected. Start a new Claude session, and its changes will show up here.');
    } catch (e) { this.fail(e); }
  }

  registerViews(context) {
    const tree = (id, children, item) => vscode.window.createTreeView(id, {
      treeDataProvider: { onDidChangeTreeData: this.treeChanged.event, getChildren: (x) => (x ? [] : children()), getTreeItem: item },
    });
    this.view = tree('claudeReview.files', () => [...this.files.values()].map((f) => ({ file: f.path })), ({ file }) => {
      const f = this.files.get(file) || {};
      const item = new vscode.TreeItem(this.uri(file));
      const kind = !f.a ? 'new' : !f.b ? 'deleted' : f.hunks ? `${f.hunks.length} change${f.hunks.length === 1 ? '' : 's'}` : 'changed';
      const dir = path.dirname(file);
      item.description = dir === '.' ? kind : `${kind} · ${dir}`;
      item.id = file;
      item.contextValue = 'reviewFile';
      item.command = { command: 'claudeReview.open', title: 'Open', arguments: [file] };
      return item;
    });
    const turns = tree('claudeReview.turns', () => this.info.turns, (t) => {
      const item = new vscode.TreeItem(t.prompt.split('\n')[0] || 'Claude turn');
      item.description = t.end ? new Date(t.ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'working';
      item.id = t.id;
      item.tooltip = t.prompt;
      if (t.end) item.contextValue = 'reviewTurn';
      return item;
    });
    const commands = {
      connect: () => this.connect(),
      disconnect: () => {
        try { hooks.uninstall(); vscode.window.showInformationMessage('Disconnected from Claude Code.'); return this.refresh(); } catch (e) { return this.fail(e); }
      },
      review: () => (this.files.size ? this.open([...this.files.keys()][0]) : vscode.commands.executeCommand('claudeReview.files.focus')),
      open: (file) => this.open(file),
      keepHunk: (f, h) => this.hunk('keep', f, h),
      undoHunk: (f, h) => this.hunk('undo', f, h),
      keepFile: (x) => this.file('keep', x),
      undoFile: (x) => this.file('undo', x),
      keepAll: () => this.all('keep'),
      undoAll: () => this.all('undo'),
      undo: () => this.history('undo'),
      redo: () => this.history('redo'),
      undoTurn: (t) => this.act(() => ({ run: () => this.engine.undoTurn(t.id) })),
    };
    for (const [name, fn] of Object.entries(commands)) context.subscriptions.push(vscode.commands.registerCommand(`claudeReview.${name}`, fn));
    context.subscriptions.push(this.view, turns);
  }
}

async function activate(context) {
  const folder = (vscode.workspace.workspaceFolders || [])[0];
  if (!folder || folder.uri.scheme !== 'file') return undefined;
  if (hooks.installed()) hooks.copyScript();
  const review = new Review(context);
  await review.refresh().catch((e) => review.fail(e, true));
  return review;
}

module.exports = { activate, deactivate() {} };
