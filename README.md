# Strata for Copilot Chat

Use models served by Strata directly inside GitHub Copilot Chat.

![Strata for Copilot Chat](icon.png)

## Requirements

- VS Code 1.109 or newer and GitHub Copilot Chat
- Strata running with at least one loaded model (a vision-capable model for image input)

## Quick start

1. Install the extension.
2. Start Strata and load a model.
3. Open Copilot Chat, open the model picker and enable **Strata**.
4. Select a Strata model and start chatting.

The default endpoint is `http://127.0.0.1:47831/v1`. Models appear automatically and reappear when Strata restarts; **Strata: Refresh Models** reloads the list by hand.

## Remote servers, code-server and VS Code for the Web

Copilot Chat runs in a separate extension host, so the extension must be installed **where chat runs**, not where the window runs:

- **Remote-SSH:** use **Install in SSH: &lt;host&gt;** in the Extensions view, then set `strata.baseUrl` (and the API key) **on the remote side** — settings are machine-scoped and don't travel with your local VS Code. If Strata is not on the remote machine, add its address to `strata.allowedEndpoints` (only `127.0.0.1`/`localhost` are allowed by default).
- **code-server / VS Code for the Web:** install the extension there too. It's a universal package with no native dependencies, so it installs on any server. If the registry lookup says it is not available, install the `.vsix` from the [releases page](https://github.com/xardiant/strata-copilot-chat/releases) with **Extensions ▸ … ▸ Install from VSIX**.

Symptom of a missing remote install: chat keeps a selected model like `strata/...` but answers *"The selected model ... is not available"* with a `Could not find model ... in local cache` warning — the local install can't serve the remote chat host.

## What you get

- Text chat, tool calling and image input
- Automatic model discovery, context window detection and output token budgeting — on auto (`strata.contextWindow: 0`) the window follows the loaded model, and **Strata: Show Detected Context Window** shows it and switches to a manual number
- **Several computers:** use the models of every Strata computer on your network from one chat
- **Cluster (Beta):** let your computers work on one job together
- **Workspace tools:** read, search, git, diagnostics and web search (asks first). Writing, editing and running commands stay off until you turn on `strata.workspaceTools`

## More than one computer

1. On each computer start Strata with LAN access (e.g. **Bind LAN**) and note its API URL.
2. On the computer running VS Code open Settings, search **Strata ▸ Endpoint Urls**, click **Add Item** and type each address, e.g. `http://192.168.1.21:47831/v1`.
3. Open the model picker: every computer's models are listed. **Strata: Show Connected Servers** shows which are reachable.

The first time, Strata asks whether to trust each new computer (**Use this endpoint** for this session, or **Add to allowed endpoints**, `strata.allowedEndpoints`). Until you answer, nothing is sent to it. **Strata: Review Blocked Endpoints** asks again.

Give them friendly names with `strata.endpointLabels`, e.g. `{ "http://192.168.1.21:47831/v1": "PC2" }`. If a computer is offline the request fails over to the next one (`strata.failover`).

## Cluster: All (Beta)

Pick the **Cluster: All** model (shown once two or more computers have a model loaded):

- **Agent mode:** one computer leads and keeps your editor tools; it hands independent parts of the job to `pc1`, `pc2` … at the same time.
- **Ask mode:** every computer answers, then one combines the answers into a single reply.

Short prompt for agent mode: `Use /clusterDelegateMany, for this task.` The model then sends the parts out in parallel. Each part has to be self-contained, because the other computers cannot see your files or the chat.

Roles (`strata.clusterRoles`), subagent file access (`strata.clusterWorkerTools`, off by default) and everything else about the cluster are in the **[full documentation](https://github.com/xardiant/strata-copilot-chat/blob/main/README_Full.md)**.

## Common settings

| Setting | Default |
| --- | --- |
| `strata.baseUrl` | `http://127.0.0.1:47831/v1` |
| `strata.endpointUrls` | `[]` (other computers) |
| `strata.allowedEndpoints` | `["http://127.0.0.1:47831", "http://localhost:47831"]` (computers used without asking) |
| `strata.endpointLabels` | `{}` (friendly names) |
| `strata.failover` | `true` |
| `strata.clusterAuto` | `auto` (`suggest` asks before each delegation) |
| `strata.blockHostedAgents` | `true` (hosted GitHub subagents are never offered to Strata models) |
| `strata.requestTimeoutSeconds` | `0` (never gives up on a slow computer) |
| `strata.workspaceTools` | `false` (lets the model write files and run commands, asking each time) |
| `strata.reasoningEffort` | `default` |

All settings, API keys, the 128-tool warning and other troubleshooting: [full documentation](https://github.com/xardiant/strata-copilot-chat/blob/main/README_Full.md).

## Support

- GitHub: https://github.com/xardiant/strata-copilot-chat
- Buy me a BUG for my Lizard: https://buymeacoffee.com/xardiant
- Buy me a BUG for my Lizard (Paypal): https://paypal.com/paypalme/Xardiant
