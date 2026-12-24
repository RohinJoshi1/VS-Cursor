'use strict';
// Adds or removes our entries in Claude Code's user settings, leaving everything else alone.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SCRIPT, reviewHome } = require('./engine');

const EVENTS = { UserPromptSubmit: 'begin', Stop: 'end', SessionEnd: 'close' };
const MARK = '.claude-review/snapshot.sh';

function settingsFile() {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
}

function read() {
  try {
    return JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error(`Could not read ${settingsFile()}: ${e.message}`);
  }
}

function strip(settings) {
  const hooks = settings.hooks || {};
  for (const event of Object.keys(EVENTS)) {
    if (!hooks[event]) continue;
    hooks[event] = hooks[event]
      .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !(h.command || '').includes(MARK)) }))
      .filter((g) => g.hooks.length);
    if (!hooks[event].length) delete hooks[event];
  }
  if (settings.hooks && !Object.keys(hooks).length) delete settings.hooks;
  return settings;
}

function write(settings) {
  const file = settingsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.claude-review-backup');
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
}

function installed() {
  try { return JSON.stringify(read().hooks || {}).includes(MARK); } catch { return false; }
}

// The hook runs from a fixed place, so updating the extension doesn't break it.
function copyScript() {
  fs.mkdirSync(reviewHome(), { recursive: true, mode: 0o700 });
  const target = path.join(reviewHome(), 'snapshot.sh');
  fs.copyFileSync(SCRIPT, target + '.tmp');
  fs.renameSync(target + '.tmp', target);
}

function install() {
  const settings = strip(read());
  copyScript();
  settings.hooks = settings.hooks || {};
  for (const [event, arg] of Object.entries(EVENTS)) {
    (settings.hooks[event] = settings.hooks[event] || []).push({
      hooks: [{ type: 'command', command: `sh "$HOME/${MARK}" ${arg}`, timeout: 60 }],
    });
  }
  write(settings);
}

function uninstall() { write(strip(read())); }

module.exports = { install, uninstall, installed, copyScript, settingsFile };
