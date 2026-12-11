---
name: strata-cluster
description: Delegate work to specialist AI computers in the shared Strata cluster (clusterDelegate, clusterDelegateMany). Use when a task can be split across machines, when the user mentions the Strata cluster, cluster roles, or wants parallel research/review/writing.
---

Use this skill when work can be handed to other computers in the Strata cluster instead of (or alongside) doing it locally.

Choosing a delegation shape:
- One self-contained subtask -> `strata_clusterDelegate` with a role named after the task ('fact checker', 'code reviewer', 'researcher', 'writer', ...).
- Two or more independent subtasks -> ONE `strata_clusterDelegateMany` call with one task per subtask; they run at the same time and answers come back in input order. Never send the same independent tasks as separate `strata_clusterDelegate` calls.
- A whole project view or a task that spans roles -> the `Cluster: All` agent model, or several roles in one fan-out.

Writing a good task prompt (the other computer sees ONLY this text):
- Make it self-contained: paste or describe the relevant context, files, and constraints.
- Name exactly what the answer must contain and in what format.
- Set `maxTokens` only when the answer has an obvious size limit.

Rules:
- Do not delegate work you can finish in a few direct tool calls.
- Do not delegate anything that needs secrets, credentials or files outside the workspace.
- If a delegation is rejected (bad role, empty prompt, budget), fix the task as the result says and resend once - do not retry blindly.
- Cluster computers answer from the text you send; with `strata.clusterWorkerTools` on, they can also read the open workspace read-only.