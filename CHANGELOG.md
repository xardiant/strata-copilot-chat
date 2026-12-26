# Changelog

## 0.6.4

### Added
- Three workspace tools, so Strata covers what the M365 Copilot tool set offers: **Strata: web
  search** (DuckDuckGo, confirmed per query), **Strata: search project** (ranked search, runs
  locally) and **Strata: edit file** (exact text replacements, behind `strata.workspaceTools`).

### Fixed
- **Strata no longer gives up on slow answers.** The extension cut a request off after 60 s without
  response headers, 120 s of silence, or 180 s for a cluster worker. It now sets no limit unless
  you set `strata.requestTimeoutSeconds`, and cluster workers stream, so long answers arrive.
  VS Code's own 10-minute limit ("Native model HTTP stream timed out") is separate; see
  Troubleshooting.
- **Auto-detected context windows stay automatic.** The detected number is no longer written into
  `strata.contextWindow`, where it looked like a manual value; a number written earlier is removed.
  `0` means auto, anything else is yours. Reloading the same model with another window now
  refreshes the model list, and the command's auto-detect button no longer pins the number.
- The cluster tools' progress lines start with "Strata:", like the workspace tools'.
- The Troubleshooting example for the 128-tool warning used a model key and tool patterns that
  VS Code does not match.
- **Long chats are compacted again instead of hitting the context window**
  ([#4](https://github.com/xardiant/strata-copilot-chat/issues/4)). The server's token counts were
  never passed on to VS Code, so the context meter stayed at 0% and auto-compaction never started.
  Chat requests now ask for usage (`stream_options.include_usage`) and report it back.
- Token counting now includes tool calls and tool results, which are most of an agent chat and
  counted as nothing before.
- The `generate image` tool now returns a valid image data part (its arguments were swapped).

A chat that is already too full to compact cannot be rescued by this: start a new chat, or load the
model with a larger context and continue.

### Changed
- **Five fewer tools toward VS Code's 128-tool cap by default.** `edit file`, `write file`, `propose edit`,
  `run in terminal` and `git commit` refuse to run unless `strata.workspaceTools` is on (default
  off), yet they were still listed and counted, which pushed some chats over the "The model only
  supports 128 tools, N tools were not provided" limit. They now carry a
  `when: config.strata.workspaceTools` condition, so they are only offered while the setting is on.
  The Troubleshooting entry explains how the 18 Strata tools count and how to trim the rest.

## 0.6.3

### Fixed
- **The context window follows a newly loaded model again.** The auto-fill wrote the detected window
  (e.g. 1M) into `strata.contextWindow`, and from then on that number looked like a manual override:
  after loading a model with a different window (e.g. 512K) the conversation context and the detected
  value stayed on the old model's number. A value equal to the one the extension last wrote itself
  now counts as auto, so it is replaced when the model changes. A number you type yourself is still
  manual and is never overwritten.

## 0.6.2

### Added
- **Remote and web setups are documented and supported.** `extensionKind` now includes
  `workspace` next to `ui`, so the extension can be installed on the remote/chat host in
  Remote-SSH sessions and on code-server / VS Code for the Web (universal package, no native
  dependencies). The READMEs gained a "Remote servers, code-server and VS Code for the Web"
  section and Troubleshooting entries for the *"The selected model 'strata/...' is not
  available"* error (extension missing from the remote chat host) and the *"Not allowed
  (never contacted)"* picker row (`strata.allowedEndpoints`). Refs #2, #3.

## 0.6.1

### Added
- **The detected context window is visible and toggleable.** While `strata.contextWindow` is on
  `0` (auto), the value Strata detects for the main computer (model metadata, the `/models` list
  or llama.cpp's `n_ctx` — the 32768 fallback is never written) is written back into the setting
  once per detected value, so it shows up in settings.json and can be replaced by a manual number
  without probing the server. A manual value is never overwritten; putting `0` back hands control
  to the next auto-detect, and switching to a model with a different window updates it again.
- **`Strata: Show Detected Context Window`** command — probes the main computer on demand and
  offers to write the detected value into `strata.contextWindow`, keep auto-detect, or type a
  manual number (`0` restores auto). Works while the setting is manual too, to show what would be
  detected.

### Security
- **`strata.allowedEndpoints`: computers are used only with your approval.** Everything sent to a
  Strata computer (the conversation, tool results, images, the API key) now goes only to
  endpoints on this machine-scoped list. The default covers this computer
  (`http://127.0.0.1:47831`, `http://localhost:47831`). A computer from `strata.endpointUrls`,
  `strata.endpoints` or a cluster role that is not listed is never contacted; a notification offers
  **Use this endpoint** (this session) or **Add to allowed endpoints**. Matching uses the parsed
  host and port, so `127.0.0.1:47831@other-host` cannot pass as local; a mistyped value counts as an
  empty list. A cluster role whose own computer is blocked waits instead of running elsewhere.
  **If you already use other computers you will be asked once after updating.** (Suggested in
  issue #1.)
- **New command `Strata: Review Blocked Endpoints`**; **Show Connected Servers** lists blocked
  computers as `BLOCKED`.
- **Plain-`http` key warning.** The approval notification and **Show Connected Servers** say when
  an API key would travel unencrypted to a non-local `http` address.
- **The picker explains an empty list.** The "No Strata models loaded" row now says whether a
  computer is not allowed or why it could not be reached, instead of a silent console warning.
- **Only offered tools can be called.** A streamed reply that names a tool this request never
  offered is dropped with a visible note instead of being forwarded to Copilot, so the endpoint
  can no longer pick tools the user was never shown (reported in issue #1).
- **Late tool fragments are ignored.** After `finish_reason` the tool calls are closed; a stray
  fragment can no longer re-open a call and be re-emitted or reported as "cut off".
- **Unique fallback call ids.** Calls a server never gave an id get ids that stay unique across
  turns, so tool results cannot be matched to the wrong call.

## 0.6.0

The full workspace tool set: everything LM Studio for Copilot Chat gives its models, plus the
workspace half of the M365 Copilot tool set (propose edits, diagnostics, read-only git, commit
message, confirmed commit, last terminal command). Hardened after an external security review
(opus 5.5 via copilot.cloud.microsoft, temporary chat): lexical path containment before any
filesystem call, symlink-escape refusal, Windows stream/device-name guards, a wider secret
tripwire, scrubbed child environments, mask-before-clip output, and confirmation dialogs that
show the full command.

### Added (0.6.0)
- **Thirteen workspace tools** (`workspace-tools.js`), registered for any Strata chat model:
  - Read-only, work with a workspace open: `strata_workspaceReadFile`, `strata_workspaceListDirectory`,
    `strata_workspaceSearchFiles`, `strata_workspaceCodebaseIndex`, `strata_workspaceDiagnostics`,
    `strata_workspaceGit` (read-only subcommands only), `strata_workspaceLastTerminalCommand`,
    `strata_workspaceCommitMessage` (proposes only, never commits).
  - Gated by `strata.workspaceTools` and confirmed per call: `strata_workspaceWriteFile`,
    `strata_workspaceProposeEdit` (stages a diff, the user applies it), `strata_workspaceRunInTerminal`,
    `strata_workspaceGitCommit` (commits what is staged with the confirmed message).
  - `strata_workspaceGenerateImage`: generates a PNG via a Strata image model, saves it and
    returns the path plus the bytes as a data part.
- **Security hardening from the external review:**
  - Paths are checked LEXICALLY before any filesystem call; a missing file can no longer escape
    the workspace, and a symlinked folder pointing outside is refused (was: writable escapes).
  - Windows guards: trailing dots/spaces, alternate data streams (`::$DATA`) and device names
    (CON, NUL, COM1, ...) are refused; the shell and taskkill run from absolute System32 paths
    so a planted `cmd.exe` in the workspace cannot be hijacked.
  - Terminal: `windowsVerbatimArguments` quoting (quoted paths with spaces work), `chcp 65001`
    for EU characters, stdin closed at once, tree-kill BEFORE the grace period, control
    characters and overlong commands refused, the confirmation dialog shows the FULL command.
  - Secret tripwire widened (Stripe, GitHub oauth, AWS ASIA, Google, npm, HF, JWT, real PEM
    blocks) and the child process environment is scrubbed of tokens.
  - Output is masked BEFORE it is clipped, so a secret at the truncation boundary cannot leak.
  - `strata.workspaceTools` and `strata.clusterWorkerTools` are application-scoped: a cloned
    repo's `.vscode/settings.json` can no longer switch the dangerous tools on.
  - Settings, tasks, launch and package.json are never written or proposed by a tool.
- **`strata.imageModel`** (machine) - optional explicit image model id; empty auto-detects.

## 0.5.0

The workspace tool set other local-model extensions ship (LM Studio for Copilot Chat and
friends): Strata chat models can now work on the open project directly, plus two new Strata
skills.

### Added (0.5.0)
- **Seven workspace tools** (`workspace-tools.js`), registered for any Strata chat model:
  - `strata_workspaceRunInTerminal` - runs a shell command in the workspace, returns stdout/stderr
    and the exit code (60 s cap, output capped, tree-killed on timeout).
  - `strata_workspaceReadFile` - reads a text file with line numbers, pages long files.
  - `strata_workspaceWriteFile` - writes a whole file, creating parents as needed.
  - `strata_workspaceListDirectory` - lists a folder (dependency/build/VCS folders hidden).
  - `strata_workspaceSearchFiles` - regex search across workspace text files, `file:line:` hits.
  - `strata_workspaceCodebaseIndex` - every source file with its size and top-level declarations.
  - `strata_workspaceGenerateImage` - generates a PNG from a prompt via a Strata image model
    (`/images/generations`, b64), auto-detecting a loaded Flux/SDXL/... model.
- **`strata.workspaceTools`** (window, default off). Read tools work with a workspace open either
  way; write and terminal additionally require this setting and ask for confirmation on every
  call. Secret-shaped content/commands (`sk-...`, `ghp_...`, private keys, ...) are refused
  outright, and every answer passes the same secret masker the cluster tools use. Paths resolve
  inside the open workspace folders only; `node_modules`, `.git` and secret files stay refused.
- **`strata.imageModel`** (machine) - optional explicit image model id for the generate-image
  tool; empty means auto-detect on any configured computer.
- **Two new skills**: `strata-workspace-tools` (how to explore/edit/build with the new tools)
  and `strata-cluster` (when and how to delegate to cluster roles).

## 0.4.5

Rolls up everything since the 0.4.2 build (the entries under 0.4.2 below that were added after it
shipped are part of this release): `Cluster: All` as an agent with per-computer delegation,
`strata.clusterWorkerTools`, `strata.clusterTurnBudget`, per-computer models, the renamed
`strata_clusterDelegate` / `strata_clusterDelegateMany` tools and the picker fixes.

- **`Cluster: All` stays on your own computers.** New `strata.blockHostedAgents` (on by default)
  withholds the host's subagent tools (`runSubagent`, `search_subagent`, `task`) from every Strata
  model, so a self-hosted chat can no longer start a hosted GitHub Copilot subagent (which spends
  Copilot quota and sends code to GitHub's cloud) without you knowing. Use the cluster tools to
  delegate locally. Browser, terminal and MCP tools are not affected.

### Fixed (0.4.5)
- **Delegated replies are no longer cut off at the token limit.** When a computer's answer stopped
  at `max_tokens`, the lead got half a job with a "[reply cut]" note. The same computer is now
  asked to continue from where it stopped (up to 4 times, while its context window has room) and the
  pieces are joined into one reply. Only a reply that still cannot finish is flagged.
- **Reply size follows each computer.** With no budget asked for, a delegated task's reply limit is
  now sized from the answering computer's own context window (30% of it, 4096-32768 tokens) instead
  of a fixed 8192, so a big-window computer is not cut short and a small one is not overrun.
- **`Cluster: All` kept using only the first computer.** A lead model that gave a task an invented
  job name (`gdscript-critic`, `writer` …) instead of `pc1`/`pc2` made it a pooled role, and every
  pooled task started on the first computer, so PC2 sat idle. Pooled tasks now start on a different
  computer each time (the rest stay the failover order), a task addressed to `pc1`/`pc2` stays on
  that machine, and the lead is told to use the computer roles as listed or to alternate.
- **"Empty prompt" on a fan-out.** A lead model that put the task text under another key (`task`,
  `instructions`, `text` …) instead of `prompt` had both tasks refused. Those spellings are now
  accepted, and a genuinely empty task names the keys it did send and shows the right shape.

### Documentation
- README is now a short install page; the complete reference moved to `README_Full.md` (GitHub only,
  not shipped in the extension). Corrected outdated details in it: `strata.clusterAuto` default is
  `auto`, settings table now lists `clusterAdHoc`, `clusterTurnBudget` and `clusterWorkerTools`,
  and the old tool name `cluster_delegate` is `strata_clusterDelegate`.
- README: how to trigger `clusterDelegateMany` from a short prompt in `Cluster: All` (agent mode),
  e.g. `Use /clusterDelegateMany, for this task.`

## 0.4.2

> **Cluster is Beta.** The picker rows are labelled `(Beta)`. New defaults: `strata.clusterAuto` is
> `auto` (it was `suggest` in the settings file although the code already assumed `auto`),
> `strata.clusterTurnBudget` is 12, and `strata.clusterWorkerTools` stays off.

### Added
- **`strata.clusterWorkerTools`** (off by default) — turns the computers `Cluster: All` delegates to
  into subagents: read-only list/read/search tools that run on your machine inside the open
  workspace (no edits, no commands; secret files refused, output masked). Off keeps today's behaviour.
- **`strata.clusterTurnBudget`** — how many tasks one answer may delegate in total (default 6, up to
  64), so a big project can be split into many parts. The `Cluster: All` lead is also told to plan,
  split by module, work in waves and collect short answers.
- **`Cluster: All` is now an agent.** With tools on (agent mode) one computer leads and keeps every
  editor tool, and the cluster tools are aimed at each computer by name (`pc1`, `pc2`, from
  `strata.endpointLabels`) with no `strata.clusterRoles` setup, so a job is split across all of
  them. Without tools (ask mode) it still answers once per computer. It ignores
  `strata.clusterAuto: "off"`; picking the row is the opt-in.
- **A computer's name is a delegation target.** A task for `PC2` runs on that machine only, with no
  failover onto another one.
- **`Cluster: <role>` rows list the computers that have a model.** A role built from several rows is
  named after the loaded computers' labels instead of the first row's.
- **`Cluster: All`** — one task goes to every computer in the cluster at the same time and the
  answers come back as one section per machine (`--- PC2 (model) ---`). Also available as the
  `all` role for `strata_clusterDelegate` and as a model in the picker. In ask mode the computers
  then work together: the first one that answered combines all answers into one final reply.
- **`strata.endpointLabels`** — friendly names (`PC1`, `PC2`) for computers in the model picker,
  cluster status and broadcast answers.
- **`strata.allFanOut`** — how many computers `Cluster: All` may ask at once.
- Context windows are learned per computer from `/models` and `/props?model=` and the picker row
  advertises the smallest one, naming the computer that sets the limit.

### Fixed
- **Renaming a computer in settings updates the picker immediately.** The `Cluster: All` row is
  built from a 12-second probe cache that kept the old computer names; any `strata.*` settings
  change now clears it.
- **Every computer may run a different model.** A role task or role chat that failed over from one
  computer to the next used to send the first computer's model id to the second one, and Strata
  answers `HTTP 409 That model ID is not loaded` to a model it doesn't have. Each computer is now
  asked for the model it has loaded (a pinned role model still wins everywhere), and the log and
  tool result name the model that really answered.
- `strata.contextWindow` only overrides the main (local) computer. Other computers' picker rows use
  the window their own server reports (`/api/native`, then `/models`, then `/props`), and a
  `Cluster: <role>` row advertises the smallest window of its computers and lists each computer's
  model in its tooltip.
- **Cluster tools are registered again.** VS Code only accepts tool ids made of letters, digits,
  `_` and `-`; the dotted ids `strata.clusterDelegate` / `strata.clusterDelegateMany` were rejected
  at every start (`Tool "strata.clusterDelegate" was not contributed`), so the chat host could
  never run them and delegation never happened on its own. They are now `strata_clusterDelegate`
  and `strata_clusterDelegateMany` (also valid as model function names). If you referenced the old
  ids in a prompt or a tool-enablement list, use the new ones.
- **Picker listing:** a version update no longer lists an extra `(older id)` copy of your local
  model for a week. That window now only opens when you update from before the current id scheme
  (older than 0.3.13), never on a fresh install, and a leftover window from an earlier 0.4.x build
  is cleared once. Two named computers now read as `iq3_s (PC1)`, `iq3_s (PC2)`, the cluster role
  rows and `Cluster: All`.
- The model picker no longer lists a model once per address; legacy alias rows are labelled.
- A context-overflow refusal marks a computer's cached window stale instead of erasing it, so a
  chat turn never re-prices a measured computer at the 32768 fallback.
- Broadcast sections cannot be forged by an answer that contains its own `--- name ---` lines.
- Chat, `/tokenize`, `/props` and `/api/native` requests no longer follow HTTP redirects, so a
  redirected POST can never re-send your prompt to another host.
- A cancelled chat no longer fails the token-ban probe another chat is waiting on, and the probe
  always has a timeout.
- Streaming replies release and cancel the response reader on every exit path (errors and
  `[DONE]` included), so the server stops generating into a closed chat.
- The three bundled chat skills (`skills/`) are shipped again; the manifest pointed at files that
  had been deleted.
- The release workflow uses `@vscode/vsce` (the old `vsce` package has no `--oidc`) and runs the
  tests before publishing.

## 0.4.1

- Cluster dogfood kit (`cluster-test/`) and cluster-mode checklist.
