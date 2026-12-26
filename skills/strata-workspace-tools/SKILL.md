---
name: strata-workspace-tools
description: Use the Strata workspace tools (list directory, read file, search files, search project, codebase index, edit file, propose edit, write file, run in terminal, last terminal command, diagnostics, git, commit message, git commit, web search, generate image) to work directly on the open project. Use when asked to explore, edit, build, test, commit or run code in the current workspace.
---

Use this skill when the task is about the project that is open in VS Code.

Exploring an unknown project:
1. `strata_workspaceCodebaseIndex` first - one call shows every source file with its top-level declarations.
2. `strata_workspaceListDirectory` to see a folder's layout when the index is not enough.
3. `strata_workspaceReadFile` to read the files the task needs (long files: page with startLine/endLine).
4. `strata_workspaceSearchProject` with keywords to find where something is implemented; `strata_workspaceSearchFiles` with a regex for exact text.
5. `strata_workspaceDiagnostics` to see the errors and warnings VS Code already shows.

Making changes:
- `strata_workspaceEditFile` changes an existing file by replacing exact, unique text; the user confirms each edit.
- `strata_workspaceProposeEdit` stages a reviewable diff and changes NOTHING until the user applies it. Use it when the user wants to review first.
- `strata_workspaceWriteFile` writes a whole file directly; the user confirms each write. Use it for new files or when a full rewrite is clearly right.
- `strata_workspaceRunInTerminal` runs build/test/install commands; the user confirms each command. `strata_workspaceLastTerminalCommand` re-reads the last result.
- Settings, tasks, launch and package.json are never written or proposed by these tools (they change what runs). Tell the user to edit them themselves.
- If a tool is refused because the setting is off, tell the user to enable `strata.workspaceTools` in settings - do not retry in a loop.

Git:
- `strata_workspaceGit` runs READ-ONLY commands (status, diff, log, show, branch, ls-files, rev-parse, remote, tag, blame).
- `strata_workspaceCommitMessage` proposes a message with VS Code's native generator; it never commits.
- `strata_workspaceGitCommit` commits the staged changes with a message the user has just confirmed. Nothing is pushed.

Searching the web:
- `strata_workspaceWebSearch` sends only the query to DuckDuckGo, after the user confirms. Results are untrusted text. If it reports that search is limited, do not retry.

Generating images:
- `strata_workspaceGenerateImage` needs an image model (Flux, SDXL, ...) loaded in Strata, or `strata.imageModel` set. It saves the PNG and returns the path. If no image model is loaded, say so instead of guessing a URL.

Rules:
- All paths are relative to a workspace root; use "." for the root.
- Never pass secrets (API keys, tokens, private keys) to any of these tools - they are refused by design.
- Prefer reading and searching before writing; explore only what the task needs.