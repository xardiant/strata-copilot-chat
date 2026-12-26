# Strata for Copilot Chat (full documentation)

> This is the complete reference. The short install page is [README.md](README.md).

Use models served by Strata directly inside GitHub Copilot Chat.

![Strata for Copilot Chat](icon.png)

## Requirements

- VS Code 1.109 or newer
- GitHub Copilot Chat
- Strata running with at least one loaded model
- A vision-capable model if you want image input

## Setup

1. Install the extension.
2. Start Strata and load a model.
3. Open Copilot Chat.
4. Open the model picker and enable **Strata**.
5. Select a Strata model and start chatting.

The default endpoint is `http://127.0.0.1:47831/v1`.

## Remote servers, code-server and VS Code for the Web

Copilot Chat runs in a separate extension host from your editor window, so the extension has to be installed **where chat runs**, not only where the window runs. This is the single most common cause of the *"The selected model 'strata/...' is not available"* error.

### Remote-SSH

1. Connect to the server, open the Extensions view and use **Install in SSH: &lt;host&gt;** for *Strata for Copilot Chat*. A plain local install does not register the `strata` vendor in the remote chat host, so the model picker there never sees your models — and a model selected earlier is then refused with `Could not find model ... in local cache`.
2. Configure the settings **on the remote side**: `strata.baseUrl`, `strata.apiKey` and friends are machine-scoped and do not travel with your local VS Code settings.
3. If Strata is not running on the same machine as the remote host, add its address to `strata.allowedEndpoints` (the default list only contains `127.0.0.1` and `localhost`), or accept the *Add to allowed endpoints* prompt when it appears.

### code-server and VS Code for the Web (vscode.dev)

The extension declares both `ui` and `workspace` extension kinds and has no native dependencies, so it can run in code-server and VS Code for the Web as well. If the marketplace lookup inside code-server reports that the extension is not available (some builds only query a marketplace that has no entry for it), install the `.vsix` from the [releases page](https://github.com/xardiant/strata-copilot-chat/releases) with **Extensions ▸ … ▸ Install from VSIX...** (or `code-server --install-extension strata-copilot-chat-<version>.vsix`). The same rules as above apply: the `strata.*` settings are configured per machine, and any Strata server that is not the local one must be on `strata.allowedEndpoints`.

## Features

- Text chat through Strata
- Tool calling
- Image input support
- Automatic model discovery
- Automatic context window detection — while `strata.contextWindow` is on `0` (auto) the window follows the loaded model, and **Strata: Show Detected Context Window** shows it and lets you switch to a manual number (`0` restores auto)
- Automatic output token budgeting
- Automatic reconnect: models reappear when Strata restarts or a model finishes loading
- Manual model refresh with **Strata: Refresh Models**
- **Work with more than one computer:** add the Strata servers of other computers on your network to `strata.endpoints` and all of them show their loaded models in the model picker at the same time. If one computer is offline or busy, the request can fail over to the next one (`strata.failover`), and **Strata: Show Connected Servers** tells you which are reachable.
- **Split the work across computers (Shared Workspace Cluster):** with `strata.clusterRoles` each machine gets a job (PC1 main reasoning, PC2 research, PC3 code review, PC4 writing). The chat model hands a task to another computer with the **Strata: delegate to cluster role** tool, runs several independent tasks at once with **Strata: run several cluster tasks at once**, or you pin a chat to one role with its ``Cluster: <role>`` model. See **Shared Workspace Cluster**.
- **Use all your computers on one job (`Cluster: All`):** pick the **Cluster: All** model and every computer with a loaded model works for you, with no roles to set up. In **Agent** mode one computer leads, keeps every editor tool (read, edit, terminal) and hands independent parts of the job to PC1, PC2 … at the same time. In **Ask** mode (no tools) every computer answers the same question and then one of them combines the answers into a single reply, so they work together. Pick a single computer's model instead and only that computer is used. It appears once two or more computers are reachable. See **Shared Workspace Cluster**.
- **Name your computers:** `strata.endpointLabels` gives each address a friendly name (e.g. `PC1`, `PC2`) that shows up in the model picker, **Strata: Show Connected Servers**, delegation confirmations and `Cluster: All` answers. Display only — model ids keep the address, so renaming never strands a chat.
- **Work on the open project directly (workspace tools):** Strata chat models get a full local-model tool set: **read file**, **list directory**, **search files**, **search project** (ranked), **codebase index**, **diagnostics**, **read-only git**, **last terminal command**, **generate commit message**, **web search** (DuckDuckGo, confirmed per query) — plus, with `strata.workspaceTools` on and your confirmation on every call: **edit file**, **write file**, **propose edit** (a reviewable diff you apply yourself), **run in terminal**, **git commit**, and **generate image** (via a Flux/SDXL model loaded in Strata, or `strata.imageModel`). Paths stay inside the workspace (lexical containment, symlink escapes refused, Windows stream/device guards), `node_modules`/`.git`/secret files are refused, secret-shaped content is never written or run, the child environment is scrubbed, and settings/tasks/package.json are never touched by a tool.

## Multiple computers (LAN)

Run Strata on two or more computers and use them all from one Copilot Chat:

1. On each computer: start Strata and allow LAN access (e.g. **Bind LAN** or `--host 0.0.0.0`), note the API base URL shown in the app.
2. On the computer running VS Code, add the other computers to settings. Easiest: open Settings, search **Strata ▸ Endpoint Urls**, click **Add Item** and type each address in the text box. (Or edit settings.json:)

   ```json
   {
     "strata.baseUrl": "http://127.0.0.1:47831/v1",
     "strata.endpointUrls": [
       "http://192.168.1.21:47831/v1",
       "http://192.168.1.22:47831/v1"
     ],
     "strata.failover": true
   }
   ```

3. Open the model picker: every computer's loaded models appear. With more than one server, a model that exists on several computers is listed once per computer (the picker shows the computer in the model detail, e.g. `Strata (192.168.1.21:47831)`), so you can pick which machine answers.
4. Use **Strata: Show Connected Servers** to check which computers are reachable and how many models each has loaded.

Notes:
- Model ids stay stable: your own computer's models keep the plain id (`strata/<model>`), only the other computers get a computer name in front (`strata/<host>:<port>::<model>`). The picker shows the plain name for your own PC and the computer in brackets for the others (e.g. `iq3_s (192.168.0.31:47832)`), so you can see which machine answers.
- Old chats keep opening. A chat remembers the exact id it was started with, so the extension re-offers an id from an older scheme only when it is actually needed: never used, or used within **Strata ▸ Legacy Model Id Days** (`strata.legacyModelIdDays`, default 45), or pinned by you. Such rows are marked `(older id)`. Updating from a version that used the older id scheme (before 0.3.13) also re-offers them for a week, so that update never locks you out of a chat; updates between versions that share the current scheme do not.
- Locked out anyway? Run **Strata: Restore Old Model Id**, pick the id (or type one). That pins it: the row stays in the picker as long as any reachable computer can still answer for that model, no matter which machine the id names. Unpin with the same command. To change the rule instead, set **Strata ▸ Legacy Model Ids** (`strata.legacyModelIds`) to `always` (list every id we have ever offered) or `never` (never list an old id).
- The **“No Strata models loaded”** row only appears when nothing else does — it never sits above usable models.
- **Too many rows in the picker?** Three things can widen the list: a model loaded on several computers is listed once per computer (use `strata.endpointLabels` to tell them apart); rows marked `(older id)` are re-offered old ids for old chats — set **Strata ▸ Legacy Model Ids** to `never` to hide them (old chats then cannot be resumed); and duplicate-looking **Cluster: …** rows are often the same role name on two rows, which merge into one role (see **Shared Workspace Cluster**).
- The local `strata.baseUrl` is always included; endpoints are normalized and duplicates dropped.
- **Strata ▸ Endpoint Urls** (`strata.endpointUrls`) is the simple version: one plain text box per computer, just type the URL.
- **Friendly names for the computers** (`strata.endpointLabels`): key by endpoint URL, e.g. `{ "http://192.168.0.31:47832/v1": "PC2", "http://127.0.0.1:47831/v1": "PC1" }`. The name is used in the picker detail, **Strata: Show Connected Servers**, cluster confirmations and `Cluster: All` answer headers. It is display-only: ids, keys and stored chats still use the address, so renaming is always safe. Keys match endpoints the same way the endpoints are matched, so a `localhost` label also names `127.0.0.1`.
- `strata.endpoints` entries may be plain URLs or `{ "baseUrl": "http://...", "apiKey": "..." }` when a server uses its own key.
- API keys never sync through Settings Sync: `strata.baseUrl`, `strata.apiKey`, `strata.endpoints` and `strata.endpointUrls` are machine-scoped. For a key you do not want in a settings file at all, run **Strata: Set Server API Key** - it stores the key per server in VS Code's SecretStorage (**Strata: Clear Server API Key** removes it). Precedence: an inline `apiKey` on the endpoint entry wins, then the SecretStorage key for that server, then `strata.apiKey`.
- **Allowed endpoints (`strata.allowedEndpoints`, machine-scoped).** Everything you chat, every tool result and image, and your API key go to your Strata computers, so a computer that is **not** on this list is never contacted until you approve it. The default covers this computer (`http://127.0.0.1:47831`, `http://localhost:47831`). The first time a computer from `strata.endpointUrls`, `strata.endpoints` or a cluster role is not on the list, a notification asks: **Use this endpoint** (this session only) or **Add to allowed endpoints** (writes the setting). Dismissed it? Run **Strata: Review Blocked Endpoints** to be asked again; **Strata: Show Connected Servers** lists blocked computers as `BLOCKED`. Entries are a host (`192.168.1.20`, any port), `host:port` or a full prefix (`http://192.168.1.20:47831`, which also pins the scheme). Matching uses the parsed host and port, never the raw text, so an address like `127.0.0.1:47831@other-host` cannot pass as local. A role whose own computer is blocked waits for approval; it never runs on another machine instead. If you upgrade with computers already configured, you are asked once.
- **Plain `http` and your API key.** Over `http` to another machine the key travels unencrypted. The approval notification and **Strata: Show Connected Servers** say so whenever a key would go to a non-local `http` address; use `https` (for example behind a reverse proxy) when you can.
- When nothing can be listed, the picker row says why: a computer that is not allowed, or the reason a computer could not be reached.
- Failover only kicks in before any output has streamed, so a half-delivered reply is never duplicated.
- Each chat reply runs on one computer (the one whose model you picked); the computers share the project like coworkers, not one shared memory.

## Shared Workspace Cluster (Beta)

> **Beta.** The cluster features (`Cluster: All`, cluster roles, the delegation tools and subagent mode) are new and still being tested on real multi-computer setups. They work offline-verified and in manual tests, but expect rough edges, and report anything odd. Defaults are chosen to be useful and safe: automatic delegation is **on** (`strata.clusterAuto` = `auto`), one answer may delegate up to **12** tasks (`strata.clusterTurnBudget`), and subagent file access is **off** (`strata.clusterWorkerTools`) because it sends workspace file contents to the other computers.

This is the subagent pattern spread over several physical machines: the model answering your chat keeps the big picture and delegates subtasks to specialist computers, and each answer comes back as a tool result it merges into the final reply. VS Code has no extension API for registering subagents (the ones Copilot Chat ships are internal), so this is built the ordinary way: two language-model tools, **Strata: delegate to cluster role** (`strata_clusterDelegate`, one task) and **Strata: run several cluster tasks at once** (`strata_clusterDelegateMany`, several independent tasks at the same time).

**Strata tells the answering model the cluster exists.** Copilot Chat does not reliably hand an extension's tools to a bring-your-own-key model, so a model that never sees the tools never delegates. When roles are configured, Strata adds them to its own request (as long as the request still fits VS Code's 128-tool cap) and puts one extra system line in front of your message listing the roles by name, telling the model to hand off self-contained subtasks and to fan out independent ones across computers instead of doing everything on one machine. Set **Strata ▸ Cluster Auto** (`strata.clusterAuto`) to change that:

| Value | What happens |
| --- | --- |
| `auto` (default) | Roles and both tools are offered, the model is told to use them, and delegations run without asking you first. |
| `suggest` | Same, but the model only delegates once you agree, and each delegation asks for confirmation. |
| `off` | No extra system line, no injected tools. Roles only work if you pick a `Cluster: <role>` model or agree to a delegation. The **Cluster: All** model ignores `off` (picking it is the opt-in) and still gets its tools. |

Independent subtasks run in parallel: **Strata ▸ Cluster Parallel** (`strata.clusterParallel`, default 3, 1–8) is how many tasks one fan-out call may have running at the same time. Keep it at or below the number of computers you have loaded - going higher than the machines available just queues requests behind each other on the same server.

**Subagent mode (off by default, `strata.clusterWorkerTools`).** Normally the computers that `Cluster: All` hands a task to answer only from the text they are sent, exactly as described above. Turn **Strata ▸ Cluster Worker Tools** on and they work like subagents instead: each gets three **read-only** tools (list a folder, read a file, search text) and keeps looking until it can answer, up to 8 rounds. The tools run on **your** machine inside the open workspace folder, so the other computer never gets disk access: paths are confined to the workspace (symlinks included), secret-looking files (`.env`, keys, tokens) and `node_modules`/`.git`/build folders are refused, everything read is passed through the secret masker, and nothing can be edited or run. The lead is then told it may name folders and files in a task instead of pasting them. It applies only to a computer addressed by name from `Cluster: All` (`pc1`, `pc2`), never to roles you configured. Without an open folder it does nothing.

**Giant project?** One answer may delegate at most **12** tasks by default (**Strata ▸ Cluster Turn Budget**, `strata.clusterTurnBudget`, 1–64). Raise it (e.g. `24`) when a big job has to be split into many parts. The **Cluster: All** lead is told to plan first, split the work by module, read the files itself and paste only the relevant excerpts into each task (or, with subagent mode on, name the files for the other computer to read), send the parts out in waves, ask for short answers so they fit its own context, and do the integration and edits itself. With subagent mode off the other computers never see your files, so each part has to fit in one computer's context window.

A delegation only ever sends text from this chat to a Strata computer you configured - it runs no commands and opens nothing on the other machines. The guidance line is only written when the cluster tools really fit into the request, so the model is never told to use a tool it was not given (see **Troubleshooting** on the 128-tool cap). Pick `suggest` if you would rather approve each hand-off yourself.

A role is only a name bound to a Strata URL, so roles and machines are free to mix: one computer can host several roles, one role can fall back to several computers, and your own PC can host roles too. Example layout:

| Role id | Strata computer | Job |
| --- | --- | --- |
| *(none – main chat)* | PC1 (your PC, `strata.baseUrl`) | main reasoning, the chat you type in |
| `research` | PC2 | API, dependency and source research |
| `review` | PC3 | code review and edge-case hunting |
| `writing` | PC2 (same machine as `research`) | docs, changelogs and release notes |

The **Job** column is what you write in the label field. Leave the label out and a built-in preset names the role instead: `research` becomes **Researcher**, `review` becomes **Reviewer** and `writing` becomes **Writer**, so the model picker would show `Cluster: Researcher`, `Cluster: Reviewer` and `Cluster: Writer`. Write the label when you want the name in the table above.

1. Start Strata on each computer with LAN access and load the model you want there.
2. Define the roles in settings. Easiest: open Settings, search **Strata ▸ Cluster Role Lines**, click **Add Item** and fill one line per job in the text box, fields separated by `|`:

   ```
   research | Reference checks | http://192.168.1.21:47831/v1
   review | Code review | http://192.168.1.22:47831/v1
   writing | Docs and changelogs | http://192.168.1.23:47831/v1
   ```

   Add an optional 4th field to pin a model: `research | Reference checks | http://192.168.1.21:47831/v1 | my-research-model`. Leave the label out (a two-field row `role | url`) and a built-in preset names the role instead, e.g. `research | http://192.168.1.21:47831/v1` gives you **Researcher**. Lines starting with `#` are ignored.

   Or use the full structured setting in settings.json for personas and descriptions:

   ```json
   {
     "strata.baseUrl": "http://127.0.0.1:47831/v1",
     "strata.endpointUrls": [
       "http://192.168.1.21:47831/v1",
       "http://192.168.1.22:47831/v1",
       "http://192.168.1.23:47831/v1"
     ],
     "strata.clusterRoles": [
       { "role": "research", "label": "Reference checks", "description": "Checks APIs, dependencies, docs and sources", "baseUrl": "http://192.168.1.21:47831/v1" },
       { "role": "review",   "label": "Code review",      "description": "Reviews code for bugs and edge cases",        "baseUrl": "http://192.168.1.22:47831/v1" },
       { "role": "writing",  "label": "Docs and changelogs", "description": "Writes docs, guides and release notes",    "baseUrl": "http://192.168.1.23:47831/v1", "systemPrompt": "You write clear, tight documentation." }
     ]
   }
   ```

3. In Copilot Chat use **Agent** mode (language-model tools are only offered to the model in agent mode, so Ask mode never delegates). Ask something like *“have the research computer verify the API claims in this draft, then rewrite the docs section”* — the model calls **Strata: delegate to cluster role** with `{ "role": "research", "prompt": "..." }`. With **Strata ▸ Cluster Auto** at its default (`auto`) the model hands off straight away; set it to `suggest` and every delegation asks for confirmation first (**Always Allow** stops the prompts). You can also reference the tools directly in a prompt with `/clusterDelegate` or `/clusterDelegateMany`.
4. Several independent subtasks? The model can call **Strata: run several cluster tasks at once** with `{ "tasks": [ { "role": "research", "prompt": "..." }, { "role": "review", "prompt": "..." } ] }`. The tasks go out at the same time (up to `strata.clusterParallel` at once), each on its own computer where possible, and come back as one result in the order you sent them. One failing task never loses the others - its slot says what went wrong.
5. **Just want all your computers to work on a job, with no roles?** Pick the **Cluster: All** model. Each computer with a chat model loaded gets an automatic name from `strata.endpointLabels` (`PC1` is `pc1`, `PC2` is `pc2`; without a label the address is used), and a task addressed to that name runs on **that computer only**, with no failover to another one.
   - **Agent mode:** one computer leads (the first one that has a model; the others take over if it fails, each asked for its own model). The lead keeps every tool VS Code gives it and is told to split the job into independent parts and send them out, one task per computer, with **Strata: run several cluster tasks at once**. It does the file, edit and terminal work itself, because the other computers cannot see your files or the chat. Roles you configured are offered too.
   - **Ask mode (no tools):** the whole conversation goes to every computer at the same time and the answers come back as one section per machine (`--- PC2 (model) ---`). If two or more computers answered, the first of them then reads all the answers and writes one **combined answer** (`--- Combined answer (PC1) ---`) that keeps what is right in each and settles disagreements. If the combining step fails, the separate answers still stand and the reply says so.
   - **Same question to every computer:** ask for the role `all` (or just phrase it that way in agent mode). The task goes to all computers simultaneously and comes back as one result with one clearly headed section per machine.
   - **Fan out with a short prompt (`clusterDelegateMany`):** in **Agent** mode with **Cluster: All** selected, name the tool and the computers and the lead sends the parts out at the same time. Short prompts that work:
     - `Use /clusterDelegateMany` (shortest form: the lead splits the task into independent parts itself)
     - `/clusterDelegateMany pc1: summarize src/api.js; pc2: summarize src/ui.js`
     - `Use clusterDelegateMany: pc1 reviews the tests, pc2 writes the docs.`
     - `Split this across all computers with clusterDelegateMany, then combine the results.`

     Each part must be self-contained, because the other computers cannot see your files or the chat (unless subagent mode is on): paste the text they need, or name the files with **Strata ▸ Cluster Worker Tools** enabled. Behind the scenes the model calls the tool with `{ "tasks": [ { "role": "pc1", "prompt": "..." }, { "role": "pc2", "prompt": "..." } ] }`; the answers come back in the order sent, and one failing computer never loses the others.

   The row is only offered when two or more computers are reachable **with a chat model loaded** (a computer whose model list is empty is skipped and named). **Every computer may run a different model:** each machine is asked for the model it has loaded, each answer section names it, and a computer's context window is read from that computer, so the **Cluster: All** row advertises the smallest one. A computer that fails or stays silent is listed as skipped instead of losing the answers that did arrive. **Strata ▸ All Fan Out** (`strata.allFanOut`, default 8, 1–8) caps how many machines the broadcast asks at once. A role you configured yourself and named `all` wins over the built-in broadcast everywhere.
6. Prefer one machine for a whole chat? Pick that computer's own model in the picker. Or, with roles configured, pick a **Cluster: Code review** model (`strata.clusterRoleModels` adds it) — the entire conversation then runs on that role's computer with its persona. A role row is only listed while one of its computers has a model loaded, and it is named after the computers that do.
7. **Strata: Show Connected Servers** lists each computer (under its `strata.endpointLabels` name when you set one) plus every role and the machines it can use.

Notes:
- **Copilot Chat names the roles.** The tool description tells the model to name each job after what it needs to do ("fact checker", "asset scout", "code reviewer"). The extension first matches that name against your configured roles (by name, label or description), then falls back to a built-in preset, and finally just names the role from the task — so the model can delegate any job, not only the ones in settings.
- **Built-in preset names** give a good name and persona when settings leave the label empty. The names are plain job words, so they fit any kind of project:

  | Example role slugs | Name | Job |
  | --- | --- | --- |
  | `facts`, `fact-check`, `verify` | Fact Checker | claims, sources and consistency |
  | `persona`, `profile`, `avatar` | Persona Builder | personas and profiles |
  | `copy`, `text`, `summary` | Copywriter | concise text, taglines and blurbs |
  | `asset`, `files`, `media` | Asset Scout | ready-made assets, files and licenses |
  | `research`, `reference`, `web` | Researcher | references and sources |
  | `code`, `dev`, `debug` | Engineer | writes and reviews code |
  | `review`, `qa`, `test` | Reviewer | bugs, gaps and weak points |
  | `writer`, `docs`, `translate` | Writer | prose, docs and descriptions |
  | `brainstorm`, `ideas` | Brainstormer | ideas and variations |
  | `planner`, `roadmap` | Planner | breaks work into steps |

  Anything written in `strata.clusterRoles`/`strata.clusterRoleLines` (label, description, systemPrompt) overrides the preset.
- A role's task must be **self-contained**: the other computer does not see your conversation, so the delegating model restates what is needed.
- **Secrets are masked on the way out, and the check fails closed.** Before a task leaves your machine, Strata scans its text for common key shapes (OpenAI/Anthropic/Stripe `sk-…`/`sk_live_…`, AWS `AKIA…`/`ASIA…`, GitHub `ghp_…`, Slack `xox…`, Google `AIza…`, Hugging Face `hf_…` and npm `npm_…` tokens, JWTs and `Authorization: Bearer …`, URL credentials (`scheme://user:pw…@host`), PEM private keys, and `api_key = "…"`/`"password": "…"`-style assignments) and replaces each hit with a `[REDACTED:…]` tag on the copy that travels. Publishable keys (`pk_live_…`) are deliberately **not** masked - they are public by design. The `suggest` confirmation previews the **masked** copy and says how many strings were masked there, and the tool result reports the count with "do not paste them again"; neither surface ever shows the secret itself. If the scan itself fails, the task is **not sent** at all - a broken guard never lets text travel unmasked. The same scan also runs over error text before it is written to the delegation log (a failed call's message can echo part of the request), so a logged failure never carries a key either. This is still a guard, not a guarantee: the patterns are deliberately conservative and will miss secrets they don't recognise (passwords in prose, truncated PEM blocks without an `END` line, obfuscated keys), and the remote computer still sees everything else in the task - so do not delegate tasks whose point is a secret, and treat pooled or remote endpoints as machines you trust. Your chat transcript keeps the original text; only what the cluster computer receives is masked.
- If a role's computer is offline, the job falls back to the other computers (`strata.failover`, `strata.endpoints`/`strata.endpointUrls`, optional `failoverBaseUrl`), and a failed attempt never mixes its partial answer with the fallback's.
- Role names are matched loosely: `research` finds the role `Reference checks`, and `bug hunt in the diff` finds a role described as reviewing code.
- `strata.clusterRoles` (structured) and `strata.clusterRoleLines` (text boxes) are merged; if the same role name appears in both, the structured entry wins.
- Two rows with the **same role name** merge into one role that can use both computers, e.g. `code | Code helper (PC2) | http://192.168.0.31:47832/v1` plus `code | Code helper (PC1) | http://127.0.0.1:47831/v1` is one **code** role over two machines, named after whichever of them has a model loaded. If you only want to use the computers themselves, leave **Cluster Role Lines** empty: **Cluster: All** and the per-computer model rows need no roles.
- The name **`all`** is the broadcast (see step 5 above). It is advertised to the model only when two or more computers are reachable — but a role you configured yourself and called `all` (name or label) always stays yours, and the broadcast never shadows it.
- **`Cluster: All` validation status (0.4.5):** routing, per-computer names, the lead's tools, per-host keys, partial failure and cancellation are covered by offline tests. The path still has to be exercised against two real computers: the kit in `cluster-all-test/PROMPT.md` (in the repository, not in the installed extension) walks through it. Whether a small lead model actually chooses to delegate depends on the model, and the wording that nudges it has not been measured by the delegation eval.
- Each computer's answer in a broadcast is checked on its own, and only that machine's section header carries its name (`--- PC2 (iq3_s) ---`), so a `strata.endpointLabels` name makes the sections readable.
- Delegation answers are buffered (not streamed) because a half answer is useless to the merging model.
- The tools Strata adds itself count towards VS Code's 128-tool limit (see **Troubleshooting**). If the conversation is already at the limit, Strata adds nothing at all - no cluster tools, no guidance line - because telling the model about tools it cannot call only causes failed calls. Trim tools with **Configure Tools** to get the cluster back.
- **Strata: Reset Cluster Health** clears the record of computers that recently failed, so every computer is tried again at once.
- **Hosted subagents are blocked (`strata.blockHostedAgents`, default on).** VS Code's subagent tools (`runSubagent`, `search_subagent`, `task`) start an agent on a hosted GitHub Copilot model, which uses your Copilot quota and sends code to GitHub's cloud. Strata does not offer them to your self-hosted models, so `Cluster: All` stays on your computers. Browser, terminal and MCP tools are still offered; trim those with **Configure Tools**.- **Unknown role names:** `strata.clusterAdHoc` decides what happens when the model asks for a role you never configured: `preset` (default) also runs the built-in personas, `any` runs any unknown name as a generic specialist, `off` allows only configured roles and their aliases. Unconfigured roles run on the pooled computers (`strata.endpointUrls` / `strata.endpoints`).

## Bundled Agent Skills

The extension ships five [Agent Skills](https://code.visualstudio.com/docs/agent-customization/agent-skills) that Copilot Chat picks up automatically once the extension is installed (contributed via `chatSkills`). Three cover image/asset work - useful when your project deals with sprites, icons or marketing images - and two cover how Strata itself works, so they are easy to ignore otherwise:

| Skill | What it teaches Copilot |
| --- | --- |
| `/pixel-art-image-generation` | Generate pixel-art assets with consistent specs: sprites, portraits, icons, tilesets (16/32/64 sprites, 128px portraits, limited palette). |
| `/itch-asset-research` | Evaluate third-party asset packs: quality, consistency, licensing, fit for your project. |
| `/sprite-sheet-analysis` | Analyze PNG sheets: tile size, animation rows, frame counts - e.g. before writing loader or renderer code. |
| `/strata-workspace-tools` | Work on the open project with the workspace tools: index before reading, page long files, confirm writes and commands, never pass secrets. |
| `/strata-cluster` | When and how to delegate: one task to one role, independent tasks in a single fan-out, self-contained prompts. |

The chat sees them in two ways: they appear as `/name` slash commands in the chat menu, and the model loads them automatically when a request matches their description. They are plain `SKILL.md` files, so replace or extend them with skills for your own stack (a repo-conventions skill, a release-notes skill) and combine them with the cluster: a role like **Asset Scout** can run on the image-capable machine while a skill guides the style.

## Settings

Machine-scoped settings (marked below) never travel through Settings Sync, because endpoints and keys belong to the machine you sit at.

| Setting | Default |
| --- | --- |
| `strata.baseUrl` (machine) | `http://127.0.0.1:47831/v1` |
| `strata.apiKey` (machine) | empty |
| `strata.endpoints` (machine) | `[]` |
| `strata.endpointUrls` (machine) | `[]` |
| `strata.allowedEndpoints` (machine) | `["http://127.0.0.1:47831", "http://localhost:47831"]` |
| `strata.endpointLabels` (machine) | `{}` |
| `strata.failover` | `true` |
| `strata.clusterRoles` (machine) | `[]` |
| `strata.clusterRoleLines` (machine) | `[]` |
| `strata.clusterRoleModels` | `true` |
| `strata.clusterAuto` | `auto` |
| `strata.clusterAdHoc` | `preset` |
| `strata.clusterParallel` | `3` |
| `strata.clusterTurnBudget` | `12` |
| `strata.clusterWorkerTools` | `false` (application) |
| `strata.workspaceTools` | `false` (application) |
| `strata.imageModel` (machine) | empty (auto-detect) |
| `strata.blockHostedAgents` | `true` |
| `strata.allFanOut` | `8` |
| `strata.legacyModelIds` (machine) | `auto` |
| `strata.legacyModelIdDays` (machine) | `45` |
| `strata.maxOutputTokens` | `0` (auto) |
| `strata.contextWindow` | `0` (auto) |
| `strata.requestTimeoutSeconds` | `0` (never) |
| `strata.reasoningEffort` | `default` |
| `strata.reasoningBudgetTokens` | `0` |
| `strata.fitMaxTokens` | `false` |
| `strata.temperature` | Strata default |
| `strata.topP` | Strata default |
| `strata.presencePenalty` | Strata default |
| `strata.frequencyPenalty` | Strata default |
| `strata.seed` | Strata default |
| `strata.stop` | `[]` |

## Troubleshooting

**"The selected model 'strata/...' is not available. Select a different model and try again."** (with `Could not find model ... in local cache` in the log)

The extension is not installed in the extension host where Copilot Chat runs. With Remote-SSH, code-server or VS Code for the Web, chat runs in a separate host: install the extension there (**Install in SSH: &lt;host&gt;**, or **Install from VSIX** in code-server) and set `strata.baseUrl` and the API key on that machine — the settings are machine-scoped. See [Remote servers, code-server and VS Code for the Web](#remote-servers-code-server-and-vs-code-for-the-web).

**"Not allowed (never contacted): ..." in the model picker**

The Strata address is not on `strata.allowedEndpoints` (the default only allows `127.0.0.1` and `localhost`). Add the host there or run **Strata: Review Blocked Endpoints**.

**"The model only supports 128 tools, N tools were not provided to the model."**

This is a warning, not a failure - the reply still comes back, using the 128 tools Copilot kept.

VS Code caps every bring-your-own-key request at 128 tools. The cap is hard-coded in VS Code's own agent host (it trims the request before the provider ever sees it), so no extension setting can raise it - declaring a number in the provider's `capabilities.toolCalling` is ignored on this path. The classic Chat view has the same 128-tool ceiling and reports it as `Tool limit exceeded (N/128)`. Copilot keeps the tools the conversation already called, fills the remaining slots in its own order, and silently drops the rest. Ways to get under the limit:

- Click **Configure Tools** in the warning and turn off the tools and MCP servers you don't need for this chat.
- Trim per model in `settings.json` instead of globally:

```json
"chat.agentHost.copilot.modelCapabilityOverrides": {
    "strata/cluster::all": {
        "excludedTools": ["custom:installDotNetSdk", "custom:listDotNetVersions", "mcp:pylance-mcp-server-pylanceLSP", "image_generation"]
    }
}
```

The key is `strata/` followed by the model id (`strata/cluster::all`, `strata/nemochonk-ultra`); `"*"` applies to every model, including the hosted ones. `availableTools` works the same way as an allow-list; `excludedTools` takes precedence. Pattern prefixes are `builtin:` (Copilot runtime tools), `mcp:` (one MCP tool, as `server-tool`) and `custom:` (tools VS Code registers, by their reference name). There is no partial wildcard, so `custom:m365*` does not work: list each tool, and avoid a bare `custom:*`. The setting applies to chats started after the change.

Strata's own tools count too: the extension contributes 18 (two cluster tools and sixteen workspace tools). The five that need `strata.workspaceTools` (edit file, write file, propose edit, run in terminal, git commit) are only offered while that setting is on, so with the default (off) they take no slot. If you still run over, the usual culprits are MCP servers: each one brings many tools, so turn off the ones this chat doesn't need first. The Strata workspace tools overlap with Copilot's own read, search and terminal tools, so you can also switch off the Strata ones you don't use in **Configure Tools**.

**"Native model HTTP stream timed out"**

This comes from VS Code's agent, not from Strata or this extension: it gives up after 10 minutes without a byte, then retries, which queues the same work again in Strata. A long prompt on a slow computer easily needs longer. Raise the limit with the user environment variable `COPILOT_NATIVE_HTTP_TIMEOUT_MS`, then **quit VS Code completely** and start it again. On Windows (PowerShell), for about 24 days:

```powershell
[Environment]::SetEnvironmentVariable('COPILOT_NATIVE_HTTP_TIMEOUT_MS', '2147483647', 'User')
```

The variable applies to every model in VS Code's agent. Lowering `strata.contextWindow` also helps: chats are then compacted earlier, so there is less prompt to read.

**A cluster role answers with `<tool_call>` / `<function=...>` text instead of an answer.**

Tool-trained models sometimes write their tool-call markup into the answer itself when the conversation carries no tools - which is exactly the case for a chat pinned to a cluster role, and for every job delegated with `strata_clusterDelegate`. Strata defends against that on three levels:

- The role's system prompt states that the conversation has no tools.
- The request sends the closed markers as `stop` sequences (sharing llama.cpp's four-sequence budget with your own `strata.stop`) and, when the server exposes a working `/tokenize` route, bans the marker tokens through `logit_bias`. Only a marker that is a single whole token in that model's vocabulary is banned, so ordinary words are never silenced.
- A client-side guard watches the streamed answer and cuts it at the first marker, including a marker split across chunks. Cut text is never shown, never stored in history, and therefore cannot prime the model to keep doing it. If the entire reply was markup, you get a note saying so instead of an empty response.

If this happens often for a role, the model behind it simply expects tools: pick a model with tool support for that role, or run the role with the cluster tools offered to it instead of a pinned toolless chat. On llama.cpp-based servers (Strata's engine) that usually means serving the model with the `--jinja` flag, so llama.cpp applies the model's chat template and its native tool-calling format instead of the plain completion route.

## Support

- GitHub: https://github.com/xardiant/strata-copilot-chat
- Buy me a BUG for my Lizard: https://buymeacoffee.com/xardiant
- Buy me a BUG for my Lizard (Paypal): https://paypal.com/paypalme/Xardiant