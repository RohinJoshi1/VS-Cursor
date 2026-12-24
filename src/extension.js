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
    this.changed = new vscode.EventEmitter();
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

    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(this.engine.root), '**/*'));
    const touched = (uri) => { if (!uri.fsPath.includes(`${path.sep}.git${path.sep}`)) this.schedule(); };
    const poll = setInterval(() => this.checkEvents(), 700);
    context.subscriptions.push(
      this.added, this.removed, this.bar, watcher, { dispose: () => { clearInterval(poll); clearTimeout(this.timer); } },
      watcher.onDidChange(touched), watcher.onDidCreate(touched), watcher.onDidDelete(touched),
      vscode.workspace.onDidSaveTextDocument((d) => this.saved(d)),
      vscode.workspace.onDidChangeTextDocument((e) => { if (this.fileOf(e.document.uri)) { this.changed.fire(); this.decorate(); } }),
      vscode.window.onDidChangeVisibleTextEditors(() => this.decorate()),
      vscode.window.tabGroups.onDidChangeTabs(() => this.decorate()),
      vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
        onDidChange: this.contentChanged.event,
        provideTextDocumentContent: async (uri) => {
          const sha = uri.query;
          return sha ? (await this.engine.read({ sha })).toString('utf8') : '';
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
  refresh() {
    if (this.refreshing) return (this.next = this.next || this.refreshing.catch(() => {}).then(() => { this.next = null; return this.refresh(); }));
    this.refreshing = this.doRefresh().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async doRefresh() {
    const wasRunning = this.info.running;
    // Before the first prompt there is nothing to compare, so don't snapshot.
    const info = this.sizeOfEvents() ? await this.engine.status() : { files: [], turns: [], running: false };
    const files = new Map();
    for (const f of info.files) {
      const old = this.files.get(f.path);
      const fresh = old && JSON.stringify([old.a, old.b]) === JSON.stringify([f.a, f.b]);
      files.set(f.path, { ...f, hunks: fresh ? old.hunks : await this.engine.hunks(f.a, f.b) });
    }
    this.info = info;
    this.files = files;
    const n = files.size;
    const set = (k, v) => vscode.commands.executeCommand('setContext', `claudeReview.${k}`, v);
    set('connected', hooks.installed());
    set('pending', n > 0);
    set('canUndo', !!info.canUndo);
    set('canRedo', !!info.canRedo);
    this.view.badge = n ? { value: n, tooltip: `${n} files to review` } : undefined;
    this.bar.text = info.running ? `$(sync~spin) Claude working${n ? ` · ${n} changed` : ''}` : `$(diff) Review ${n} file${n === 1 ? '' : 's'}`;
    if (n || info.running) this.bar.show(); else this.bar.hide();
    this.changed.fire();
    this.decorate();
    if (wasRunning && !info.running && n && vscode.workspace.getConfiguration('claudeReview').get('openWhenDone')) await this.open([...files.keys()][0], true);
  }

  async saved(doc) {
    const file = this.relative(doc.uri);
    if (!file || !this.sizeOfEvents()) return;
    try { await this.engine.userSaved(file); await this.refresh(); } catch (e) { this.fail(e, true); }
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
    const top = [lens(0, '$(check-all) Keep file', 'claudeReview.keepFile', f.path), lens(0, '$(discard) Undo file', 'claudeReview.undoFile', f.path)];
    for (const h of f.hunks || []) {
      const line = Math.min(h.bStart, doc.lineCount - 1);
      top.push(lens(line, '$(check) Keep', 'claudeReview.keepHunk', f, h), lens(line, '$(discard) Undo', 'claudeReview.undoHunk', f, h));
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
    const side = (entry) => vscode.Uri.from({ scheme: SCHEME, path: '/' + file, query: entry ? entry.sha : '' });
    await vscode.commands.executeCommand('vscode.diff', side(f.a), f.b ? this.uri(file) : side(null), `${path.basename(file)} (Claude)`, { preserveFocus, preview: true });
  }

  // ---- actions ----
  async act(fn, files) {
    try {
      const dirty = vscode.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === 'file');
      const blocked = dirty.map((d) => this.relative(d.uri)).filter((p) => p && (!files || files.includes(p)));
      if (blocked.length) throw new Error(`Save ${blocked.join(', ')} first, so your unsaved edits aren't lost.`);
      const active = this.activeReview();
      const result = await fn();
      await this.refresh();
      await this.follow(active);
      return result;
    } catch (e) {
      this.fail(e);
      await this.refresh().catch((err) => this.fail(err, true));
    }
  }

  activeReview() {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const input = tab && tab.input;
    return input instanceof vscode.TabInputTextDiff && input.original.scheme === SCHEME ? { tab, file: input.original.path.slice(1), sha: input.original.query } : null;
  }

  // After an action in a diff: show its new "before" side, or move on to the next file.
  async follow(active) {
    if (!active) return;
    const f = this.files.get(active.file);
    if (f && (f.a ? f.a.sha : '') === active.sha) return;
    const next = f ? active.file : [...this.files.keys()][0];
    const viewed = vscode.window.activeTextEditor && vscode.window.activeTextEditor.selection;
    if (next) await this.open(next);
    if (f && viewed && vscode.window.activeTextEditor) {
      vscode.window.activeTextEditor.selection = viewed;
      vscode.window.activeTextEditor.revealRange(viewed, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
    const old = vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.input instanceof vscode.TabInputTextDiff
      && t.input.original.scheme === SCHEME && t.input.original.path === '/' + active.file && t.input.original.query === active.sha);
    if (old && !old.isDirty) await vscode.window.tabGroups.close(old, true);
  }

  hunk(action, f, h) {
    if (!f) {
      const editor = vscode.window.activeTextEditor;
      f = editor && this.fileOf(editor.document.uri);
      if (!f) return undefined;
      if (!f.hunks) return this.file(action, f.path);
      const line = editor.selection.active.line;
      h = f.hunks.find((x) => line <= x.bStart + Math.max(x.bCount - 1, 0)) || f.hunks[f.hunks.length - 1];
    }
    return this.act(() => this.engine.resolveHunk(action, f.path, f.a, f.b, h), [f.path]);
  }

  file(action, target) {
    let file = typeof target === 'string' ? target : target && target.file;
    if (!file) {
      const active = this.activeReview();
      const editor = vscode.window.activeTextEditor;
      file = active ? active.file : editor && (this.fileOf(editor.document.uri) || {}).path;
    }
    return file ? this.act(() => this.engine.resolveFiles(action, [file]), [file]) : undefined;
  }

  async history(which) {
    const label = await this.act(() => this.engine[which]());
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
      treeDataProvider: { onDidChangeTreeData: this.changed.event, getChildren: (x) => (x ? [] : children()), getTreeItem: item },
    });
    this.view = tree('claudeReview.files', () => [...this.files.values()].map((f) => ({ file: f.path })), ({ file }) => {
      const f = this.files.get(file) || {};
      const item = new vscode.TreeItem(this.uri(file));
      const kind = !f.a ? 'new' : !f.b ? 'deleted' : f.hunks ? `${f.hunks.length} change${f.hunks.length === 1 ? '' : 's'}` : 'changed';
      const dir = path.dirname(file);
      item.description = dir === '.' ? kind : `${kind} · ${dir}`;
      item.contextValue = 'reviewFile';
      item.command = { command: 'claudeReview.open', title: 'Open', arguments: [file] };
      return item;
    });
    const turns = tree('claudeReview.turns', () => this.info.turns, (t) => {
      const item = new vscode.TreeItem(t.prompt.split('\n')[0] || 'Claude turn');
      item.description = t.end ? new Date(t.ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'working';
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
      keepAll: () => this.act(() => this.engine.resolveFiles('keep')),
      undoAll: () => this.act(() => this.engine.resolveFiles('undo')),
      undo: () => this.history('undo'),
      redo: () => this.history('redo'),
      undoTurn: (t) => this.act(() => this.engine.undoTurn(t.id)),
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
