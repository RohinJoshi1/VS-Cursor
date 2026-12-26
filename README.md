# Claude Turn Review

Let Claude Code run freely in VS Code, then review what it did: accept or reject each change, or everything at once, with real undo and redo. No commits needed, and the project doesn't have to be a Git repo.

## Set up

1. Install the packaged extension: `code --install-extension claude-turn-review-0.2.0.vsix`
2. Turn off other extensions that review Claude's edits (such as Claude Diff Review), because they also rewrite open files.
3. In VS Code, open **Claude Review** in the activity bar and click **Connect**. This adds three hooks to `~/.claude/settings.json` and keeps a backup next to it.
4. Start a new Claude session in the project.

## Use

When Claude finishes, the first changed file opens as an inline diff.

| Action | Where | Mac shortcut |
|---|---|---|
| Accept one change | Above the change | Cmd+Option+Y |
| Reject one change | Above the change | Cmd+Option+N |
| Undo your last review action | Panel arrows | Cmd+Option+Z |
| Redo | Panel arrows | Cmd+Option+Shift+Z |
| Accept everything | Status bar, editor title, top of the file, or panel | Cmd+Option+Shift+Y |
| Reject everything | Same places | Cmd+Option+Shift+N |
| Accept or reject a file | Top of the file, or panel | |
| Undo a whole Claude turn | Turns list | |

After each action the cursor moves to the next change, and a finished file gives way to the next one. Accept All and Reject All act at once, without asking first; the message that follows has an **Undo** button.

On Windows and Linux the shortcuts use Ctrl+Alt. The hooks need `sh` and Git; only macOS has been tested.

Set `claudeReview.openWhenDone` to `false` to stop diffs opening by themselves. The extension also makes VS Code's diffs inline by default; set `diffEditor.renderSideBySide` to `true` to change that back.

## How it works

Hooks save a snapshot when you send a prompt and when Claude stops. Snapshots live in a private Git store in `~/.claude-review`, separate from your project's own Git history. Comparing files, rather than listening to Claude's tools, means changes made by shell commands and subagents are caught too.

Accept marks a change as approved. Reject puts the old lines back in the file. If a newer edit overlaps, the action stops and changes nothing.

## Limits

- Edits you make **while Claude is working** show up as changes to review. So do edits after you interrupt Claude, until its next turn finishes. Edits you save at other times are treated as yours.
- Files changed by background tasks after Claude stops show up at first, but count as yours once you send the next prompt.
- Not tracked: files ignored by Git, `.env` files, `node_modules`, virtual environments, nested Git repos, and files over 10 MB.
- Only the first folder of a multi-folder workspace is watched.
- Snapshots contain copies of your files and prompts, and are never cleaned up automatically. Delete `~/.claude-review` to clear them, then reconnect.

## Develop

`npm test` tests the engine. `npm run test:vscode` tests the extension in a separate VS Code window. `npm run package` builds the `.vsix`.
