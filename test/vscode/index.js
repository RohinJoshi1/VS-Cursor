'use strict';
// Runs inside a real VS Code window, with a throwaway profile and project.
const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn) {
  for (let i = 0; i < 100; i++) { if (await fn()) return; await sleep(100); }
  throw new Error(`Timed out: ${what}`);
}

async function check(log) {
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const file = path.join(root, 'app.js');
  const uri = vscode.Uri.file(file);
  const text = (c = {}) => Array.from({ length: 30 }, (_, i) => c[i + 1] || `const v${i + 1} = ${i + 1};`).join('\n') + '\n';
  const read = () => fs.readFileSync(file, 'utf8');
  const hook = (kind, prompt) => spawnSync('/bin/sh', [path.join(__dirname, '../../hooks/snapshot.sh'), kind], { input: JSON.stringify({ session_id: 's', prompt }), env: { ...process.env, CLAUDE_PROJECT_DIR: root } });
  const cmd = (name, ...args) => vscode.commands.executeCommand(`claudeReview.${name}`, ...args);
  const lenses = async () => (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', uri, 100)).filter((l) => l.command && l.command.command.startsWith('claudeReview'));
  const review = await vscode.extensions.getExtension('local.claude-turn-review').activate();

  hook('begin', 'Change some values');
  await until('running', () => review.info.running);
  const edited = { 3: 'const v3 = "changed";', 15: 'const v15 = "changed";', 27: 'const v27 = "changed";' };
  fs.writeFileSync(file, text(edited));
  fs.writeFileSync(path.join(root, 'new.js'), 'hello\n');
  await until('live changes while running', () => review.files.size === 2);
  hook('end');
  await until('diff opens by itself', () => { const a = review.activeReview(); return a && a.file === 'app.js'; });
  await until('file loads', () => vscode.workspace.textDocuments.some((d) => d.uri.fsPath === uri.fsPath));
  log('ok  diff opens when the turn ends');

  assert.equal(vscode.workspace.getConfiguration('diffEditor').get('codeLens'), true);
  assert.equal(vscode.workspace.getConfiguration('diffEditor').get('renderSideBySide'), false);
  let l = await lenses();
  assert.equal(l.length, 10);
  assert.equal(l.filter((x) => /(keep|undo)All$/.test(x.command.command)).length, 2);
  assert.deepEqual([...new Set(l.map((x) => x.range.start.line))], [0, 2, 14, 26]);
  log('ok  Accept/Reject shown on each change');
  if (process.env.REVIEW_HOLD) await sleep(+process.env.REVIEW_HOLD);

  const undo = l.find((x) => x.range.start.line === 14 && x.command.command.endsWith('undoHunk'));
  await vscode.commands.executeCommand(undo.command.command, ...undo.command.arguments);
  assert.equal(read(), text({ 3: edited[3], 27: edited[27] }));
  await until('editor reloads', () => vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath).getText() === read());
  log('ok  Undo on one change');

  l = await lenses();
  const keep = l.find((x) => x.range.start.line === 2 && x.command.command.endsWith('keepHunk'));
  await vscode.commands.executeCommand(keep.command.command, ...keep.command.arguments);
  assert.equal(review.files.get('app.js').hunks.length, 1);
  assert.equal(review.activeReview().file, 'app.js');
  const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputTextDiff);
  assert.equal(tabs.length, 1, 'no leftover diff tabs');
  log('ok  Keep on one change');

  await cmd('undo'); await cmd('undo');
  assert.equal(read(), text(edited));
  assert.equal(review.files.get('app.js').hunks.length, 3);
  await cmd('redo'); await cmd('redo');
  assert.equal(read(), text({ 3: edited[3], 27: edited[27] }));
  log('ok  undo and redo');

  await until('editor in sync', () => vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath).getText() === read());
  const editor = await vscode.window.showTextDocument(uri, { preview: false });
  await editor.edit((b) => b.replace(editor.document.lineAt(9).range, '// my own edit'));
  const unsaved = read();
  await Promise.race([cmd('undoFile', 'app.js'), sleep(1500)]);
  assert.equal(read(), unsaved, 'unsaved edits block an undo');
  await editor.document.save();
  await until('my edit is not up for review', () => review.files.get('app.js') && review.files.get('app.js').hunks.length === 1);
  log('ok  your own edits are left alone');

  await cmd('undoAll');
  assert.equal(review.files.size, 0);
  assert.ok(!fs.existsSync(path.join(root, 'new.js')));
  assert.equal(read(), text({ 3: edited[3], 10: '// my own edit' }));
  await cmd('undo');
  await cmd('undoTurn', review.info.turns[0]);
  assert.equal(read(), text({ 10: '// my own edit' }));
  assert.equal(review.files.size, 0);
  log('ok  reject all and undo turn');

  // Accept all, with both files on review, closes the diffs; undo brings the review back.
  const again = { ...edited, 10: '// my own edit' };
  hook('begin', 'Again');
  await until('running again', () => review.info.running);
  fs.writeFileSync(file, text(again));
  fs.writeFileSync(path.join(root, 'new.js'), 'hello\n');
  hook('end');
  await until('diff opens again', () => { const a = review.activeReview(); return a && a.file === 'app.js'; });
  const diffs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputTextDiff);
  await cmd('keepAll');
  assert.equal(review.files.size, 0);
  assert.equal(diffs().length, 0);
  assert.equal(read(), text(again));
  await cmd('undo');
  assert.equal(review.files.size, 2);
  log('ok  accept all and undo it');

  // Quick clicks: a double click counts once, and clicks on out-of-date buttons still hit their change.
  await cmd('open', 'app.js');
  await until('editor active', () => vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri.fsPath === uri.fsPath);
  const tab = review.activeReview().tab;
  const beforeDoc = () => vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'claude-review' && d.uri.path === '/app.js' && !d.uri.query);
  const f = review.files.get('app.js');
  const start = Date.now();
  await Promise.all([cmd('keepHunk', f, f.hunks[0]), cmd('keepHunk', f, f.hunks[0]), cmd('undoHunk', f, f.hunks[1])]);
  log(`    three quick clicks took ${Date.now() - start} ms`);
  assert.equal(read(), text({ 3: edited[3], 10: again[10], 27: edited[27] }));
  assert.equal(review.files.get('app.js').hunks.length, 1);
  assert.equal(vscode.window.activeTextEditor.selection.active.line, 26, 'cursor is on the next change');
  assert.equal(diffs().length, 1);
  assert.equal(review.activeReview().tab.input.original.toString(), tab.input.original.toString(), 'same diff, updated in place');
  await until('before side updates in place', () => beforeDoc() && beforeDoc().getText().includes(edited[3]));
  await cmd('keepHunk');
  assert.equal(review.activeReview().file, 'new.js', 'moves on to the next file');
  assert.equal(diffs().length, 1);
  await cmd('undoAll');
  assert.equal(review.files.size, 0);
  assert.ok(!fs.existsSync(path.join(root, 'new.js')));
  assert.equal(diffs().length, 0);
  log('ok  quick clicks, in-place diff, next change and next file');
}

exports.run = async () => {
  const out = process.env.REVIEW_LOG;
  const log = (s) => fs.appendFileSync(out, s + '\n');
  try { await check(log); log('PASS'); } catch (e) { log('FAIL ' + e.stack); throw e; }
};
