'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vscode = require('vscode');

const VENDOR = 'strata';

// What a contributed tool's invoke() must return: one text part for the model to read.
// Both cluster tools answer with this, including their "can't do it" messages.
function toolText(text) {
    return { content: [new vscode.LanguageModelTextPart(String(text ?? ''))] };
}

// Per-server API keys saved by "Strata: Set Server API Key" live in SecretStorage, never in a
// settings file. Only the host list is remembered in globalState (SecretStorage cannot be listed).
// A key written inline in strata.endpoints/clusterRoles still wins for that server; the stored
// secret fills in servers that have no key anywhere else.
const secretApiKeys = new Map();
const SECRET_KEY_HOSTS = 'strata.secretApiKeyHosts';

function secretKeyFor(url) {
    try {
        return secretApiKeys.get(new URL(url).host) || '';
    } catch {
        return '';
    }
}

async function loadSecretApiKeys(secrets, hosts) {
    secretApiKeys.clear();
    for (const host of hosts || []) {
        const key = await secrets.get(`strata.apiKey:${host}`);
        if (key)
            secretApiKeys.set(host, key);
    }
    return secretApiKeys;
}

async function storeSecretApiKey(context, host, key) {
    const hosts = new Set(context.globalState.get(SECRET_KEY_HOSTS) || []);
    if (key) {
        await context.secrets.store(`strata.apiKey:${host}`, key);
        secretApiKeys.set(host, key);
        hosts.add(host);
    } else {
        await context.secrets.delete(`strata.apiKey:${host}`);
        secretApiKeys.delete(host);
        hosts.delete(host);
    }
    await context.globalState.update(SECRET_KEY_HOSTS, [...hosts]);
}

function getSettings() {
    const cfg = vscode.workspace.getConfiguration('strata');
    return {
        baseUrl: (cfg.get('baseUrl') || 'http://127.0.0.1:47831/v1').replace(/\/+$/, ''),
        // `strata.apiKey` is machine-scoped in the manifest: a workspace folder can never set or
        // read it, so opening an untrusted repo cannot exfiltrate the key.
        apiKey: cfg.get('apiKey') || '',
        // Strata on other computers: these API base URLs are used together with the local one.
        endpoints: cfg.get('endpoints') || [],
        // Same list as plain text boxes: one URL per row, merged into `endpoints`.
        endpointUrls: cfg.get('endpointUrls') || [],
        failover: cfg.get('failover') !== false,
        // Shared Workspace Cluster: named roles (research, review, writing...) on specific computers.
        clusterRoles: cfg.get('clusterRoles') || [],
        // Same list as plain text boxes: one "role | label | url | model" line per row.
        clusterRoleLines: cfg.get('clusterRoleLines') || [],
        // Adds a "Cluster: <role>" model per role to the picker so a chat can be pinned to one computer.
        clusterRoleModels: cfg.get('clusterRoleModels') !== false,
        // How hard the extension pushes the answering model to hand subtasks to other computers.
        clusterAuto: cfg.get('clusterAuto') || 'auto',
        // What a role name that is not configured may still run as ('off' | 'preset' | 'any').
        clusterAdHoc: cfg.get('clusterAdHoc') || 'preset',
        // How many cluster tasks may run at the same time.
        clusterParallel: cfg.get('clusterParallel') || 3,
        // Old "host::model" ids for the local computer: 'auto' offers them only while they are still
        // needed by an existing chat, 'always' keeps them in the picker, 'never' hides them completely.
        legacyModelIds: cfg.get('legacyModelIds') || 'auto',
        // How long an old id stays in the picker after its last real use (in 'auto' mode).
        legacyModelIdDays: cfg.get('legacyModelIdDays') || 45,
        // 0 means "detect from Strata"; a positive value is an explicit override.
        maxOutputTokens: cfg.get('maxOutputTokens') || 0,
        contextWindow: cfg.get('contextWindow') || 0,
        reasoningEffort: cfg.get('reasoningEffort') || 'default',
        reasoningBudgetTokens: cfg.get('reasoningBudgetTokens') || 0,
        fitMaxTokens: cfg.get('fitMaxTokens') === true,
        temperature: cfg.get('temperature'),
        topP: cfg.get('topP'),
        presencePenalty: cfg.get('presencePenalty'),
        frequencyPenalty: cfg.get('frequencyPenalty'),
        seed: cfg.get('seed'),
        stop: cfg.get('stop') || [],
    };
}

// Turn what a user typed into a URL we can fetch. A missing scheme is the most common slip
// ("192.168.0.31:8080/v1" in a settings box), and without a scheme every later URL.parse() and
// fetch() fails with a confusing message. Only a real host:port gets http:// - anything else is
// returned untouched so a half-written value is simply ignored, not silently "fixed".
function normalizeEndpointUrl(raw) {
    let url = String(raw ?? '').trim().replace(/\/+$/, '');
    if (!url)
        return '';
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
        // host:port with a plain/IPv4 host, or a bracketed IPv6 literal like "[::1]:47831".
        if (/^\[?[a-z0-9][a-z0-9.-]*\]?:\d{1,5}(\/|$)/i.test(url)
            || /^\[[0-9a-f:.]+(?:%[^\]]+)?\]:\d{1,5}(\/|$)/i.test(url))
            url = 'http://' + url;
        else
            return '';
    }
    if (!/\/v1$/.test(url))
        url += '/v1';
    return url;
}

// Two spellings of this computer (localhost, 127.0.0.1, [::1]) are one server. Listing it twice
// doubles the /models probing and makes the picker show the same model twice.
function endpointDedupeKey(baseUrl) {
    try {
        const u = new URL(baseUrl);
        let host = u.hostname.toLowerCase();
        // An IPv6 hostname keeps its brackets in a WHATWG URL ("[::1]"); strip them so the
        // loopback forms compare equal.
        if (host.startsWith('[') && host.endsWith(']'))
            host = host.slice(1, -1);
        if (host === 'localhost' || host === '127.0.0.1' || host === '::1')
            host = 'this-host';
        return `${u.protocol}//${host}:${u.port}${u.pathname}`.toLowerCase();
    } catch {
        return baseUrl.toLowerCase();
    }
}

// All Strata servers to use: this computer's baseUrl first, then the other computers from strata.endpoints.
// An endpoint is a URL string or { baseUrl, apiKey }; URLs are normalized to end in /v1 and duplicates dropped.
function resolveEndpoints(settings) {
    const list = [];
    const seen = new Map();
    const add = (url, apiKey, explicit) => {
        url = normalizeEndpointUrl(url);
        if (!url)
            return;
        const key = endpointDedupeKey(url);
        const prev = seen.get(key);
        if (prev) {
            // An inline key written on a later entry beats whatever the first entry got -
            // a secret auto-filled in, or the global key that was only the last fallback.
            if (explicit && prev.apiKey !== apiKey)
                prev.apiKey = apiKey;
            return;
        }
        const entry = { baseUrl: url, apiKey: (explicit ? apiKey : '') || secretKeyFor(url) || apiKey || '' };
        seen.set(key, entry);
        list.push(entry);
    };
    // Documented precedence per server: an inline key written on that entry first, then the
    // SecretStorage secret, then the global strata.apiKey as last fallback. Only object entries
    // with their own apiKey are "inline"; plain URLs and the baseUrl row fall back to the global.
    add(settings.baseUrl, settings.apiKey, false);
    for (const ep of settings.endpoints || []) {
        if (typeof ep === 'string')
            add(ep, settings.apiKey, false);
        else if (ep && typeof ep.baseUrl === 'string')
            add(ep.baseUrl, ep.apiKey, ep.apiKey != null);
    }
    for (const url of settings.endpointUrls || [])
        add(url, settings.apiKey, false);
    return list;
}

function endpointLabel(baseUrl) {
    try {
        return new URL(baseUrl).host;
    } catch {
        return baseUrl;
    }
}

// With several servers the same model name can exist more than once: ids become "host::modelId".
function splitModelId(id) {
    const text = String(id ?? '');
    const i = text.lastIndexOf('::');
    return i > 0 ? { label: text.slice(0, i), modelId: text.slice(i + 2) } : { label: null, modelId: text };
}

// Copilot Chat remembers the exact model id a session was started with and refuses to resume when
// that id is no longer offered ("Model ... is not registered"). So the ids must survive changes to
// the endpoint list: the local computer always keeps the plain model id (the id used before
// multi-server support), and only the other computers get a "host::" prefix.
function modelIdFor(index, modelId, label, multi) {
    return (index === 0 || !multi) ? modelId : `${label}::${modelId}`;
}

// A second entry for the local computer under the older "host::model" id, so chats that were started
// while that id was in use can still be opened. Same model, same endpoint - only the id differs.
function aliasEntry(entry, id) {
    return {
        ...entry,
        id,
        detail: `${entry.detail} • same model, older id`,
        tooltip: `${entry.tooltip}\nSame model as "${entry.id}" - listed only so chats started with this id still open.`,
    };
}

// ---------------------------------------------------------------------------
// Old "host::model" ids must not clutter the picker forever. Which of them still matter is remembered
// in global storage: an id is offered while it has been used recently, or while the grace period that
// starts on install/upgrade is running (that window is when an old chat is first reopened). Once an id
// goes unused it stops being listed.
// ---------------------------------------------------------------------------
const LEGACY_STATE_KEY = 'strata.legacyModelIds.used';
const LEGACY_GRACE_KEY = 'strata.legacyModelIds.graceUntil';
const LEGACY_VERSION_KEY = 'strata.legacyModelIds.version';
const LEGACY_PIN_KEY = 'strata.legacyModelIds.pinned';

let stateStore = null;

function setStateStore(store) {
    stateStore = store;
}

function legacyUsage() {
    if (!stateStore)
        return {};
    const raw = stateStore.get(LEGACY_STATE_KEY);
    return raw && typeof raw === 'object' ? raw : {};
}

// Called with the model id of every real request, so an old id that is still in use stays available.
function rememberModelId(id) {
    if (!stateStore || typeof id !== 'string' || !id)
        return;
    const usage = legacyUsage();
    usage[id] = Date.now();
    stateStore.update(LEGACY_STATE_KEY, usage);
}

const legacyWindowMs = settings => Math.max(1, Number(settings.legacyModelIdDays) || 45) * 86400000;

// Should the older id for a model still be listed? True while the OLDER id itself has been used
// inside the window, or while the post-upgrade grace period is still running. Using the modern
// id does NOT keep the older alias alive: an active user would otherwise never lose the
// duplicate row the alias existed to protect.
function legacyIdVisible(modelId, aliasId, settings, now) {
    if (settings.legacyModelIds === 'never')
        return false;
    if (settings.legacyModelIds === 'always')
        return true;
    if (!stateStore)
        return false;
    if (pinnedModelIds().includes(aliasId))
        return true;
    const usage = legacyUsage();
    const last = Number(usage[aliasId]) || 0;
    if (last > 0 && now - last <= legacyWindowMs(settings))
        return true;
    return (Number(stateStore.get(LEGACY_GRACE_KEY)) || 0) > now;
}

// Prune ids that have gone unused, but never one that a listed model can still answer for. Those stay
// in the table so an older chat that has simply been idle for months can still be resumed; they cost
// nothing because visibility is decided per id against the window, not by presence in the table.
function pruneLegacyIds(settings, now, listed) {
    if (!stateStore)
        return;
    const usage = legacyUsage();
    const kept = {};
    let changed = false;
    for (const [id, ts] of Object.entries(usage)) {
        const idle = now - (Number(ts) || 0);
        if (idle <= legacyWindowMs(settings) || (listed && listed.has(id)))
            kept[id] = ts;
        else
            changed = true;
    }
    if (changed)
        stateStore.update(LEGACY_STATE_KEY, kept);
}

// A model id that was deliberately restored stays offered until it is cleared. It is routed by
// splitModelId/orderServersForModel, so it also works when the computer named in the id is long gone:
// the bare model name is used to find whoever has the model today.
function pinnedModelIds() {
    if (!stateStore)
        return [];
    const raw = stateStore.get(LEGACY_PIN_KEY);
    return Array.isArray(raw) ? raw.filter(id => typeof id === 'string' && id) : [];
}

// Pinned ids are kept only while a computer still has a model of that name. Routing looks the name up
// across the current endpoint list, so a pinned id survives its original host being removed from
// strata.endpointUrls - it just gets answered by whoever has the model today.
function pinModelId(id) {
    if (!stateStore || typeof id !== 'string' || !id)
        return;
    const list = pinnedModelIds();
    if (!list.includes(id))
        list.push(id);
    stateStore.update(LEGACY_PIN_KEY, list);
}

// A new extension version means the id scheme may just have changed, so give the old ids a short
// grace window: that is when existing chats get reopened for the first time. After it passes, an id
// that was never used stops being listed.
const LEGACY_GRACE_MS = 7 * 86400000;

function startLegacyGrace(settings, version) {
    if (!stateStore)
        return;
    if (stateStore.get(LEGACY_VERSION_KEY) === version)
        return;
    stateStore.update(LEGACY_VERSION_KEY, version);
    stateStore.update(LEGACY_GRACE_KEY, Date.now() + Math.min(LEGACY_GRACE_MS, legacyWindowMs(settings)));
}

// Work out which servers can answer for a requested model id. A stored id may name a computer that
// is gone (removed endpoint, new LAN IP, different port), so fall back to the bare model name and
// keep the plain (unprefixed) id working for sessions created before multi-server support.
async function orderServersForModel(modelId, endpoints, failover) {
    const { label, modelId: bare } = splitModelId(modelId);
    const preferred = endpoints.filter(e => endpointLabel(e.baseUrl) === label);
    const others = endpoints.filter(e => !preferred.includes(e));
    if (preferred.length)
        return failover ? [...preferred, ...others] : preferred;
    if (!label)
        return failover ? [...endpoints] : endpoints.slice(0, 1);
    // The id names a host that is no longer listed: ask the remaining computers who has the model.
    const probed = await Promise.all(endpoints.map(async ep => {
        try {
            return (await fetchLoadedModels(ep)).some(m => m.id === bare) ? ep : null;
        } catch {
            return null;
        }
    }));
    const known = probed.filter(Boolean);
    if (!known.length)
        return failover ? [...endpoints] : endpoints.slice(0, 1);
    const rest = endpoints.filter(e => !known.includes(e));
    return failover ? [...known, ...rest] : known;
}

// Shared Workspace Cluster: one Strata computer per job (PC1 reasoning, PC2 research, PC3 review, PC4 writing).
// The chat model delegates through this tool; "cluster::<role>" model ids pin a chat to one role instead.
const CLUSTER_TOOL = 'strata.clusterDelegate';
const CLUSTER_TOOL_MANY = 'strata.clusterDelegateMany';
const CLUSTER_PREFIX = 'cluster::';
const CLUSTER_TOOL_NAMES = new Set([CLUSTER_TOOL, CLUSTER_TOOL_MANY]);
// The reply budget a delegated job gets when nobody asked for one. 8K tokens is what the
// schema advertises too; the old 30%-of-window default (up to 32K) let one job fill a
// small llama.cpp window and get rejected outright.
const CLUSTER_MAX_REPLY = 8192;
// One task may burn at most this many computers before it gives up; a long failover chain
// only delays the answer the chat could have written itself.
const CLUSTER_MAX_ATTEMPTS = 3;
// A reply that died mid-stream is still worth keeping once it carries this many characters -
// more than a paragraph of real content beats re-running the whole job on another computer.
const CLUSTER_PARTIAL_MIN = 500;
// How many cluster units one answer may spend. A unit is one delegated task: strata.clusterDelegate
// costs 1, strata.clusterDelegateMany costs one per task. The budget is per user turn, not per
// provider request - the provider is called again for every tool round, so a counter kept on the
// provider instance would reset between rounds and let a runaway model run the cluster forever.
const CLUSTER_TURN_BUDGET = 6;
// More than two rejected tasks in one turn means the model is guessing at roles or writing
// placeholder prompts: delegation stops for the rest of the turn and it works locally instead.
const CLUSTER_TURN_REJECT_LIMIT = 3;
// Tool results the cluster returns when a task never reached a computer. The sentinel is matched
// when the turn is re-read (clusterTurnStats), so rejected tasks are refunded to the budget while
// tasks refused by the budget itself are not. Remote answers are scrubbed before they are wrapped,
// so another computer's text can never fake a refund.
const NOT_RUN_REJECTED = '[not run: rejected] ';
const NOT_RUN_BUDGET = '[not run: budget] ';
// A fan-out summary header counts the skipped tasks itself, which survives answer truncation - the
// per-task lines are the fallback. The regex anchors on the exact text the handler writes.
const MANY_HEADER_RE = /^(\d+) of (\d+) cluster answers \((\d+) rejected before running/;
const CLUSTER_TAG_ID_TTL_MS = 3600000; // an id-tag older than an hour is stale: fail open (a
// suggest-mode confirmation dialog can sit open for more than ten minutes, so "stale" has to mean
// "gone wrong")
// An input-keyed tag must expire much sooner: an identical call is a plausible repeat of a call the
// user cancelled, and a stale tag (possibly allow: 0) must not refuse the new one.
const CLUSTER_TAG_INPUT_TTL_MS = 600000;
// Tags are keyed by the provider's call id; when a host hands invoke() a different id, the tag is
// found again by the call's own name+input. Both routes share ONE tag object with a taken flag, so
// a call can never be counted (or allowed) twice through the two lookups.
const TAGS_BY_ID = new Map();
const TAGS_BY_INPUT = new Map();
let tagMisses = 0;

// Stable key for a tool input: recursive key sorting, so the same call written with its keys in a
// different order still matches.
function stable(value) {
    if (Array.isArray(value))
        return '[' + value.map(stable).join(',') + ']';
    if (value && typeof value === 'object')
        return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stable(value[k])).join(',') + '}';
    return JSON.stringify(value);
}

function budgetTagPrune() {
    const now = Date.now();
    for (const [id, tag] of TAGS_BY_ID) {
        if (!tag || now - tag.at > CLUSTER_TAG_ID_TTL_MS)
            TAGS_BY_ID.delete(id);
    }
    for (const [key, list] of TAGS_BY_INPUT) {
        if (!Array.isArray(list)) {
            TAGS_BY_INPUT.delete(key);
            continue;
        }
        for (let i = list.length - 1; i >= 0; i--) {
            if (!list[i] || now - list[i].at > CLUSTER_TAG_INPUT_TTL_MS)
                list.splice(i, 1);
        }
        if (!list.length)
            TAGS_BY_INPUT.delete(key);
    }
}

function addTag(callId, inputKey, tag) {
    if (callId)
        TAGS_BY_ID.set(callId, tag);
    if (inputKey) {
        // A model that retries the exact same call after a cancellation is common, so the input key
        // holds a short list; the newest untaken tag is the one that belongs to the newest call.
        const list = TAGS_BY_INPUT.get(inputKey);
        if (list)
            list.push(tag);
        else
            TAGS_BY_INPUT.set(inputKey, [tag]);
    }
    return tag;
}

// Take the tag for a call and delete it: each call gets exactly one budget decision. The tag object
// is shared by both maps and carries the taken flag, so the other lookup route sees the same
// decision instead of failing open a second time. For input keys (`newest`) the NEWEST untaken tag
// is taken: a repeat of a cancelled call should be judged by its own tag, never by the old refusal.
function takeTag(map, key, newest) {
    if (!key)
        return null;
    const hit = map.get(key);
    if (!hit)
        return null;
    if (newest) {
        for (let i = hit.length - 1; i >= 0; i--) {
            const tag = hit[i];
            if (!tag || tag.taken)
                continue;
            hit.splice(i, 1);
            if (!hit.length)
                map.delete(key);
            tag.taken = true;
            return tag;
        }
        return null;
    }
    map.delete(key);
    hit.taken = true;
    return hit;
}

// What a call would spend (a fan-out costs one unit per task).
function clusterCallUnits(name, input) {
    if (name !== CLUSTER_TOOL_MANY)
        return 1;
    const tasks = Array.isArray(input && input.tasks) ? input.tasks : [];
    return Math.max(1, tasks.length);
}

// What this turn already spent, and how many of its cluster tasks were rejected before running.
// Walk back to the last user message, then pair the assistant's cluster tool calls with the tool
// results that follow them: the transcript is the only thing that survives every tool round, and
// the results carry the "not run" sentinels that mark a refunded task.
function clusterTurnStats(messages) {
    const stats = { used: 0, rejected: 0 };
    if (!Array.isArray(messages) || !messages.length)
        return stats;
    let i = messages.length - 1;
    while (i >= 0 && messages[i].role !== 'user')
        i--;
    const results = new Map();
    for (let k = i + 1; k < messages.length; k++) {
        const m = messages[k];
        if (m && m.role === 'tool' && m.tool_call_id)
            results.set(m.tool_call_id, String(m.content == null ? '' : m.content));
    }
    for (i++; i < messages.length; i++) {
        const m = messages[i];
        if (!m || m.role !== 'assistant' || !Array.isArray(m.tool_calls))
            continue;
        for (const c of m.tool_calls) {
            if (!c || !c.function || !CLUSTER_TOOL_NAMES.has(c.function.name))
                continue;
            let n = 1;
            if (c.function.name === CLUSTER_TOOL_MANY) {
                try {
                    const parsed = JSON.parse(c.function.arguments || '{}');
                    n = Math.max(1, Array.isArray(parsed.tasks) ? parsed.tasks.length : 1);
                } catch { /* an unparsable call still costs one */ }
            }
            stats.used += n;
            // A fan-out reports each skipped task as "Task k: [not run: rejected] ...", a refused
            // single call or refused fan-out as one bare sentinel line. Rejections are counted back
            // (never more than the call cost), so the model is free to fix a wrong role instead of
            // being punished for it; tasks the budget itself refused keep the budget spent.
            const content = results.get(c.id);
            if (content) {
                let bad = 0;
                if (c.function.name === CLUSTER_TOOL_MANY) {
                    // The fan-out header counts skipped tasks itself, so it survives even when a long
                    // answer got truncated and dropped the per-task lines. Lines are the fallback.
                    const header = MANY_HEADER_RE.exec(content);
                    if (header)
                        bad = parseInt(header[3], 10) || 0;
                    else {
                        const lines = content.split('\n').filter(l => /^Task \d+: /.test(l));
                        bad = lines.filter(l => l.replace(/^Task \d+: /, '').startsWith(NOT_RUN_REJECTED)).length;
                    }
                }
                if (!bad && content.includes(NOT_RUN_REJECTED))
                    bad = 1;
                stats.rejected += Math.min(n, bad);
            }
        }
    }
    return stats;
}

// Decide how much of this call the budget allows, before the host confirms (and maybe runs) it.
// A refusal is reported to the model in the tool result, not by declining the host's confirmation.
// `stats` is what the turn has spent so far ({ used, rejected }, or a bare number for older
// callers); three rejected tasks end delegation for the turn even while units remain.
// Piece 10: the tag also carries the turn's `turnKey`, so invoke() - which never sees the
// transcript - can still log which turn a delegation belonged to. The `emit` event is written
// HERE, at the moment the model's call became visible: comparing what was emitted against what
// later ran is the clearest signal of what the guidance wording actually does.
function tagClusterCall(callId, name, input, stats, turnKey) {
    const s = (stats && typeof stats === 'object') ? stats : { used: stats || 0, rejected: 0 };
    budgetTagPrune();
    const units = clusterCallUnits(name, input);
    const left = (s.used >= CLUSTER_TURN_BUDGET || s.rejected >= CLUSTER_TURN_REJECT_LIMIT)
        ? 0
        : Math.max(0, CLUSTER_TURN_BUDGET - s.used);
    const allow = Math.min(units, left);
    if (turnKey) {
        // Prompt sizes only - never the text. A fan-out reports one length per task, in order.
        const prompts = name === CLUSTER_TOOL_MANY && Array.isArray(input && input.tasks)
            ? input.tasks.map(t => String(t && t.prompt || '').length)
            : [String(input && input.prompt || '').length];
        clusterLog({ ev: 'emit', turnKey, name, taskCount: units, allow, usedBefore: s.used, rejectedBefore: s.rejected, promptChars: prompts });
    }
    return addTag(callId, `${name} ${stable(input || {})}`, { allow, at: Date.now(), taken: false, turnKey: turnKey || '' });
}

// What invoke() may run for a call. The tag was written while streaming, where the transcript told
// us what the turn had already spent. If the host gave invoke() a different call id, fall back to
// matching the call's own name+input: the tag object is shared by both maps and carries the decision
// even after the id route consumed it. Only when neither route finds anything does this fail open -
// a host that mints its own ids would otherwise break every delegation.
let tagIdMisses = 0;    // the host's call id did not match the provider's
let tagOpenMisses = 0;  // neither the id nor the input matched: this call failed open
function budgetForCall(options, name, input) {
    const units = clusterCallUnits(name, input);
    const id = options && options.toolCallId;
    let hit = takeTag(TAGS_BY_ID, id);
    if (!hit && id) {
        tagIdMisses++;
        if (tagIdMisses === 1 || tagIdMisses % 20 === 0)
            console.warn(`Strata: the host's tool-call id did not match the id from the provider stream (misses so far: ${tagIdMisses}); matching this cluster call by its input instead.`);
        hit = takeTag(TAGS_BY_INPUT, `${name} ${stable(input || {})}`, true);
    }
    if (!hit) {
        tagOpenMisses++;
        return { allow: units, units, left: CLUSTER_TURN_BUDGET, turnKey: '' };
    }
    // Piece 10: the tag also carries the turn's key, so the tool handler - which never sees the
    // transcript - can still log which turn this delegation belonged to.
    return { allow: hit.allow, units, left: Math.max(0, CLUSTER_TURN_BUDGET), turnKey: hit.turnKey || '' };
}

const CLUSTER_BUDGET_TEXT = 'The cluster budget for this turn is used up. Finish the answer yourself with what you already have - do not call the cluster tools again this turn.';
// Text prompts carrying these phrases are near-certain placeholders: the other computer
// cannot see this conversation, so "the file pasted here" reaches it as nothing.
const CLUSTER_PLACEHOLDER_PATTERNS = [
    /\[\s*(the\s+)?(contents?|text|source|code)\s+of\b/i,
    /\bpasted\s+(here|below|above)\b/i,
    /\bas\s+(pasted|attached|provided)\s+above\b/i,
    /\bsee\s+(above|the\s+file|the\s+attached|the\s+snippet)\b/i,
    /\battached\s+file\b/i,
];

// A prompt that references material the other computer cannot see. Returns the reason, or
// null when the prompt looks self-contained. Deliberately narrow: a false rejection costs
// one delegation, so only obvious placeholders are refused.
function clusterPlaceholderError(prompt) {
    const text = String(prompt || '');
    for (const re of CLUSTER_PLACEHOLDER_PATTERNS) {
        if (re.test(text))
            return 'The prompt refers to material that stays in this chat (a placeholder like "[the file contents]" or "see above"). A computer in the cluster cannot see this conversation: paste the actual text into the prompt, or do the work yourself.';
    }
    // A Windows/Unix path with no code around it is another tell: "read C:\proj\a.ts and
    // summarise" cannot work when the other computer has no access to this disk. Anchored to
    // a word boundary so URLs ("http://host/x.ts") are not mistaken for local paths.
    if (/(?:^|[\s(=])[A-Za-z]:[\\/][^\s]+|(?:^|[\s(=])~?\/(?:[^\s/]+\/)+[^\s/]+\.(?:ts|js|py|cs|md|json|txt)\b/.test(text))
        return 'The prompt points at a file path. A computer in the cluster cannot read this workspace: paste the file contents into the prompt as literal text, or do the work yourself.';
    return null;
}


// Role names from settings are matched case-insensitively and punctuation-insensitively.
// Non-Latin letters keep their code points (NFKC first, so "ﬁx" and "ﬁ" fold to plain letters);
// only punctuation and spaces become separators. A role whose name is all punctuation still slugs
// to '' and is reported, not dropped in silence.
function roleSlug(name) {
    return String(name ?? '')
        .normalize('NFKC')
        .toLowerCase()
        .trim()
        .replace(/[^\p{L}\p{N}]+/gu, '-')
        .replace(/^-+|-+$/g, '');
}

// Built-in role presets: a good name, description and persona for common jobs, so a cluster
// member is more than "helper 1". The names are job words, not theme words, so they read the same
// in a game project, a docs project or a code base. Anything written in settings wins over a preset.
const PRESET_FACTS = {
    label: 'Fact Checker',
    description: 'Keeps facts, sources and continuity consistent',
    when: 'check pasted lore or claims for consistency; from memory, no web',
    systemPrompt: 'You are the Fact Checker: you keep stated facts, sources and continuity consistent. Check the request against what is already established, point out contradictions, and answer with what holds up. Be concise. You cannot browse or read files. Use only the text in the prompt, and say what is missing instead of inventing it.',
};
const PRESET_PERSONA = {
    label: 'Persona Builder',
    description: 'Invents personas and profiles: names, traits, motives, voice',
    when: 'write lines in one NPC\'s voice',
    systemPrompt: 'You are the Persona Builder: you invent compact, memorable personas - name, one-line personality, motive, and how they speak. Keep them consistent with each other and with the setting they belong to. You cannot browse or read files. Use only the text in the prompt, and say what is missing instead of inventing it.',
};
const PRESET_COPY = {
    label: 'Copywriter',
    description: 'Writes dialogue, taglines and tone-matched short text',
    when: 'short player-facing text: dialogue, blurbs',
    systemPrompt: 'You are the Copywriter: you write dialogue, taglines and short tone-matched text. Match the requested tone, keep lines short and speakable. You cannot browse or read files. Use only the text in the prompt, and say what is missing instead of inventing it.',
};
const PRESET_ASSET = {
    label: 'Asset Scout',
    description: 'Finds ready-made assets, files and packs and their licenses',
    when: 'name or organise assets listed in the prompt; cannot see files',
    systemPrompt: 'You are the Asset Scout: you find ready-made assets - images, sprites, audio, fonts, templates, libraries - and report what they are, where to get them (prefer free/permissively licensed sources) and what the license allows. You cannot browse or read files. Use only the text in the prompt, and say what is missing instead of inventing it.',
};
const PRESET_RESEARCH = {
    label: 'Researcher',
    description: 'Researches references, documentation and sources',
    when: 'background answers from memory; no web access',
    systemPrompt: 'You are the Researcher: you research references, documentation and sources, and report findings briefly with citations. You cannot browse or read files. Use only the text in the prompt, and say what is missing instead of inventing it.',
};
const PRESET_ENGINEER = {
    label: 'Engineer',
    description: 'Writes and reviews code, scripts and tools',
    when: 'write or fix ONE self-contained function; paste the code',
    systemPrompt: 'You are the Engineer: you write and review code, scripts and tools. Answer with working, minimal code and short notes. You cannot browse or read files. Use only the text in the prompt, and say what is missing instead of inventing it.',
};
const PRESET_REVIEWER = {
    label: 'Reviewer',
    description: 'Checks answers and code for bugs, gaps and weak points',
    when: 'independent bug or risk review of pasted code or text',
    systemPrompt: 'You are the Reviewer: you check answers and code for bugs, contradictions, missing edge cases and weak wording. List problems concretely and suggest fixes. You cannot browse or read files. Use only the text in the prompt, and say what is missing instead of inventing it.',
};
const PRESET_WRITER = {
    label: 'Writer',
    description: 'Writes prose, documentation and descriptions',
    when: 'long drafts, docs, summaries, translation',
    systemPrompt: 'You are the Writer: you write prose, documentation and descriptions - vivid but tight, no filler. You cannot browse or read files. Use only the text in the prompt, and say what is missing instead of inventing it.',
};
const PRESET_IDEAS = {
    label: 'Brainstormer',
    description: 'Generates ideas and variations to pick from',
    when: 'brainstorm options for breadth',
    systemPrompt: 'You are the Brainstormer: you generate many varied ideas and variations, one or two lines each, without self-censoring. You cannot browse or read files. Use only the text in the prompt, and say what is missing instead of inventing it.',
};
const PRESET_PLANNER = {
    label: 'Planner',
    description: 'Breaks big work into clear ordered steps',
    when: 'turn a goal into ordered, prioritised steps',
    systemPrompt: 'You are the Planner: you break big tasks into clear ordered steps and name the risks. You cannot browse or read files. Use only the text in the prompt, and say what is missing instead of inventing it.',
};
// Every key is a job word the chat model (or a settings row) might use. The quoted aliases keep
// the older themed names working, so a role called "loremaster" still gets the right persona.
const ROLE_PRESETS = {
    'lore': PRESET_FACTS, 'loremaster': PRESET_FACTS, 'canon': PRESET_FACTS, 'continuity': PRESET_FACTS,
    'fact': PRESET_FACTS, 'facts': PRESET_FACTS, 'fact-check': PRESET_FACTS, 'fact-checker': PRESET_FACTS,
    'verify': PRESET_FACTS, 'worldbuilding': PRESET_FACTS,
    'npc': PRESET_PERSONA, 'character': PRESET_PERSONA, 'characters': PRESET_PERSONA, 'character-smith': PRESET_PERSONA,
    'persona': PRESET_PERSONA, 'personas': PRESET_PERSONA, 'avatar': PRESET_PERSONA, 'profile': PRESET_PERSONA,
    'dialogue': PRESET_COPY, 'voice': PRESET_COPY, 'copy': PRESET_COPY, 'copywriter': PRESET_COPY, 'flavor': PRESET_COPY,
    'text': PRESET_COPY, 'tagline': PRESET_COPY, 'blurb': PRESET_COPY,
    'asset': PRESET_ASSET, 'assets': PRESET_ASSET, 'quartermaster': PRESET_ASSET, 'sprite': PRESET_ASSET,
    'sprites': PRESET_ASSET, 'scout': PRESET_ASSET, 'material': PRESET_ASSET, 'materials': PRESET_ASSET,
    'files': PRESET_ASSET, 'media': PRESET_ASSET,
    'research': PRESET_RESEARCH, 'archivist': PRESET_RESEARCH, 'researcher': PRESET_RESEARCH, 'reference': PRESET_RESEARCH,
    'references': PRESET_RESEARCH, 'source': PRESET_RESEARCH, 'sources': PRESET_RESEARCH, 'web': PRESET_RESEARCH,
    'code': PRESET_ENGINEER, 'artificer': PRESET_ENGINEER, 'engineer': PRESET_ENGINEER, 'developer': PRESET_ENGINEER,
    'dev': PRESET_ENGINEER, 'script': PRESET_ENGINEER, 'scripts': PRESET_ENGINEER, 'programming': PRESET_ENGINEER,
    'debug': PRESET_ENGINEER, 'bug': PRESET_ENGINEER, 'bugfix': PRESET_ENGINEER,
    'review': PRESET_REVIEWER, 'qa': PRESET_REVIEWER, 'critic': PRESET_REVIEWER, 'reviewer': PRESET_REVIEWER,
    'test': PRESET_REVIEWER, 'testing': PRESET_REVIEWER, 'audit': PRESET_REVIEWER, 'lint': PRESET_REVIEWER,
    'writer': PRESET_WRITER, 'scribe': PRESET_WRITER, 'author': PRESET_WRITER, 'writing': PRESET_WRITER,
    'content': PRESET_WRITER, 'docs': PRESET_WRITER, 'documentation': PRESET_WRITER, 'summary': PRESET_WRITER,
    'summarize': PRESET_WRITER, 'translate': PRESET_WRITER, 'translation': PRESET_WRITER, 'editor': PRESET_WRITER,
    'brainstorm': PRESET_IDEAS, 'dreamer': PRESET_IDEAS, 'ideas': PRESET_IDEAS, 'ideation': PRESET_IDEAS,
    'creative': PRESET_IDEAS, 'concept': PRESET_IDEAS, 'concepts': PRESET_IDEAS,
    'planner': PRESET_PLANNER, 'strategist': PRESET_PLANNER, 'plan': PRESET_PLANNER, 'roadmap': PRESET_PLANNER,
    'organize': PRESET_PLANNER, 'prioritize': PRESET_PLANNER,
};
// A role literally named "constructor" or "toString" must not resolve to Object.prototype.
// Object.assign copies the entries above into a prototype-less object; lookups stay unchanged.
Object.setPrototypeOf(ROLE_PRESETS, null);

// One strata.clusterRoleLines row like "research | Reference checks | http://192.168.1.21:47831/v1 | model-id"
// (the model part is optional). Returns a clusterRoles-style object, or null when unusable.
function parseClusterRoleLine(line) {
    const text = String(line ?? '').trim();
    if (!text || text.startsWith('#'))
        return null;
    const parts = text.split(/[|;]/).map(p => p.trim()).filter(Boolean);
    if (parts.length < 2)
        return null;
    // A URL with a scheme, or a bare "host:port" / "host:port/v1" (normaliseEndpointUrl fills in http://).
    const urlIndex = parts.findIndex((p, i) => i >= 1 && (/^[a-z][a-z0-9+.-]*:\/\//i.test(p) || normalizeEndpointUrl(p)));
    if (urlIndex < 1)
        return null;
    const role = parts[0];
    const label = urlIndex >= 2 ? parts.slice(1, urlIndex).join(' ') : '';
    return {
        role,
        label,
        baseUrl: normalizeEndpointUrl(parts[urlIndex]) || parts[urlIndex],
        model: parts.slice(urlIndex + 1).join(' '),
    };
}

// Turn strata.clusterRoles (structured) plus strata.clusterRoleLines (plain text rows) into routable
// roles: the role's own computer first, then the other computers from strata.endpoints when failover
// is on, so a machine going offline never stops a job. A repeated role name merges: the first row
// names the role, later rows add their computers to it.
function resolveRoles(settings, endpoints) {
    const entries = [];
    for (const r of settings.clusterRoles || []) {
        if (r && typeof r === 'object')
            entries.push(r);
    }
    for (const line of settings.clusterRoleLines || []) {
        const parsed = parseClusterRoleLine(line);
        if (parsed)
            entries.push(parsed);
    }
    // Pre-pass: fold duplicate rows (same slug) into the first row. The lead row keeps its
    // label/persona/model (first wins); each duplicate contributes its own computers.
    const leads = [];
    const leadIndex = new Map();
    for (const r of entries) {
        const role = roleSlug(r.role ?? r.name);
        if (!role)
            continue;
        if (!leadIndex.has(role)) {
            leadIndex.set(role, leads.length);
            leads.push({ entry: r, name: r.role ?? r.name, extra: [] });
            continue;
        }
        const lead = leads[leadIndex.get(role)];
        if (!lead.warned) {
            lead.warned = true;
            console.warn(`Strata cluster: duplicate role "${role}" - the extra row's computers are merged into the first role.`);
        }
        lead.extra.push(r);
    }
    const roles = [];
    for (const { entry: r, name, extra } of leads) {
        const role = roleSlug(r.role ?? r.name);
        const servers = [];
        // Same key precedence as resolveEndpoints: an inline apiKey on the role itself beats the
        // SecretStorage secret, which beats the global strata.apiKey. Pool entries arrive with
        // their key already resolved by resolveEndpoints, so they count as explicit here.
        // Provenance rank of each URL's stored key: 2 = inline (explicit), 1 = SecretStorage
        // secret auto-filled, 0 = the global strata.apiKey fallback. A duplicate add may only
        // replace the key when it brings a strictly better source, so inline > secret > global
        // holds whichever order the same server is added in.
        const keyRank = new Map();
        const add = (url, apiKey, explicit) => {
            url = String(url || '').trim().replace(/\/+$/, '');
            if (!url)
                return;
            if (!/\/v1$/.test(url))
                url += '/v1';
            const existing = servers.find(s => s.baseUrl === url);
            if (!existing) {
                const resolved = (explicit ? apiKey : '') || secretKeyFor(url) || apiKey || '';
                servers.push({ baseUrl: url, apiKey: resolved });
                keyRank.set(url, explicit && apiKey ? 2 : (resolved && resolved === secretKeyFor(url) ? 1 : 0));
                return;
            }
            // Same server added twice: the first add wins, unless this add brings a key from a
            // better source (a global fallback upgraded by a secret, or a secret overridden by
            // an inline key) - then the server keeps working instead of authenticating with the
            // wrong key.
            const rank = explicit && apiKey ? 2 : (apiKey && apiKey === secretKeyFor(url) ? 1 : 0);
            if (apiKey && rank > (keyRank.get(url) || 0)) {
                existing.apiKey = apiKey;
                keyRank.set(url, rank);
            }
        };
        add(r.baseUrl, r.apiKey ?? settings.apiKey, r.apiKey != null);
        // Extra rows with the same slug contribute computers to the same role.
        for (const x of extra) {
            add(x.baseUrl, x.apiKey ?? settings.apiKey, x.apiKey != null);
            if (settings.failover !== false)
                add(x.failoverBaseUrl, x.apiKey ?? settings.apiKey, x.apiKey != null);
        }
        // Failover off means a role WITH its own computer keeps the job there: the pooled servers
        // from strata.endpoints must not be appended, or the role job would fan out anyway.
        // A role without any computer of its own still uses the pool - that is its home, not failover.
        if (settings.failover !== false) {
            add(r.failoverBaseUrl, r.apiKey ?? settings.apiKey, r.apiKey != null);
            for (const ep of endpoints)
                add(ep.baseUrl, ep.apiKey, true);
        } else if (servers.length === 0) {
            for (const ep of endpoints)
                add(ep.baseUrl, ep.apiKey, true);
        }
        const model = typeof r.model === 'string' && r.model.trim() ? r.model.trim() : null;
        const preset = ROLE_PRESETS[role] || {};
        const label = (typeof r.label === 'string' && r.label.trim()) ? r.label.trim() : (preset.label || String(name).trim());
        const description = (typeof r.description === 'string' && r.description.trim()) ? r.description.trim() : (preset.description || '');
        const systemPrompt = (typeof r.systemPrompt === 'string' && r.systemPrompt.trim()) ? r.systemPrompt.trim() : (preset.systemPrompt || '');
        // `when` is the one-line "use me for this" hint the tool schema shows the chat model.
        const when = (typeof r.when === 'string' && r.when.trim()) ? r.when.trim() : (preset.when || '');
        roles.push({
            role,
            label,
            description,
            when,
            systemPrompt,
            model,
            maxOutputTokens: Number.isFinite(r.maxOutputTokens) && r.maxOutputTokens > 0 ? Math.floor(r.maxOutputTokens) : 0,
            servers,
        });
    }
    return roles;
}

function roleSystemPrompt(role) {
    // Every delegated run is toolless, so the "no tools here" sentence goes on the end of EVERY
    // prompt - the presets' and the user's own included. A persona written before the leak was
    // found says nothing about markup, and that is exactly where the leaks came from.
    const base = role.systemPrompt
        || `You are the "${role.label}" specialist of a Strata computer cluster. Answer the task directly and concisely; another model will merge your answer into the final reply. Do not mention that you are part of a cluster.`;
    if (/NO tools/i.test(base))
        return base;
    return `${base} This conversation has NO tools: never write tool-call markup such as a tool_call tag or a function tag, and never claim to have read files, searched the web or run commands - answer from the task text alone, in plain text.`;
}

// Tool-trained Strata models sometimes write tool-call markup ("<tool_call>..." and
// friends) as plain answer text when the conversation carries no tools - seen in chats
// pinned to a cluster role. This guard watches the streamed text and cuts at the first
// marker. A marker can arrive split across stream chunks, so a short tail is held back
// until it is known not to be the start of one.
//
// Every marker is kept in its OPEN form (no closing bracket) so the cut happens at the very
// first characters of a leaked block, before any of it is shown. "<｜tool" is DeepSeek's
// full-width-bar variant, written as an escape so the file stays plain ASCII.
const TOOL_MARKUP_MARKERS = [
    '<tool_call', '<|tool_call', '<tool_response', '<tool-response', '<tool_use', '<tool-use',
    '<function=', '<function_call', '<|python_tag', '<\uff5ctool',
];

const MAX_TOOL_MARKERS = Math.max.apply(Math, TOOL_MARKUP_MARKERS.map(m => m.length));

// When a stream ends while a possible marker is held back, a tail at least this long can pass for
// the body of a marker ("<tool", "<function", "<|python_"). Shorter tails ("<t", "<|", "a <") are a
// plain less-than in every case. How a long tail is judged is in toolMarkupGuard.flush.
const MIN_CUTOFF_MARKER_TAIL = 5;

// One case-insensitive regex for all markers. It is used with String.search, whose result is
// an index into the ORIGINAL text; comparing against s.toLowerCase() would be wrong, because
// lowercasing can change the UTF-16 length of a string ("İ" becomes two code units) and the
// cut would land in the wrong place.
function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const TOOL_MARKUP_RE = new RegExp(TOOL_MARKUP_MARKERS.map(escapeRegExp).join('|'), 'i');

// Index of the first tool-call marker in the original text, or -1 when there is none.
function findToolMarkup(text) {
    return text.search(TOOL_MARKUP_RE);
}

// Length of the longest tail that could still grow into a marker. Holding back only that
// (instead of MAX_TOOL_MARKERS - 1 characters for every chunk) keeps the reply streaming in
// real time instead of delaying it by a fixed window.
function markerTailLength(text) {
    for (let k = Math.min(text.length, MAX_TOOL_MARKERS - 1); k > 0; k--) {
        const tail = text.slice(text.length - k).toLowerCase();
        for (const m of TOOL_MARKUP_MARKERS) {
            if (m.startsWith(tail))
                return k;
        }
    }
    return 0;
}

function toolMarkupGuard() {
    let killed = false;
    let tail = '';
    // The tail never reaches MAX_TOOL_MARKERS characters, so remembering that many of the most
    // recent characters always leaves the one character in front of the tail available - even when
    // the tail began in an earlier chunk. Every marker starts with '<', so that character says
    // whether the '<' is glued to a word ("Array<func") or opens one ("Done. <tool").
    let recent = '';
    let before = '';
    return {
        // True once a marker was seen. The stream reader uses this to cancel the request
        // instead of letting the model generate to max_tokens behind a closed curtain.
        get killed() {
            return killed;
        },
        feed(text) {
            if (killed)
                return '';
            const s = tail + text;
            const hit = findToolMarkup(s);
            let out;
            if (hit >= 0) {
                killed = true;
                tail = '';
                recent = '';
                before = '';
                // trimEnd matches stripToolMarkupText. Text already handed to the user in an
                // earlier feed() call cannot be taken back, so this trims on a best-effort basis
                // only; the cut POSITION is what the two paths always agree on.
                out = s.slice(0, hit).trimEnd();
            } else {
                const keep = markerTailLength(s);
                tail = keep ? s.slice(s.length - keep) : '';
                out = keep ? s.slice(0, s.length - keep) : s;
            }
            // `before` is the character that sits directly in front of the held tail. It is taken
            // from this call's text when possible, otherwise from the window of characters already
            // released in earlier calls (the tail then started in an earlier chunk).
            before = tail ? (recent + s).slice(-(tail.length + 1), -(tail.length)) : '';
            recent = (recent + out).slice(-MAX_TOOL_MARKERS);
            return out;
        },
        // Show the held tail when the stream is over. `endedCleanly` is how the stream stopped:
        // true when the model finished normally (finish_reason "stop"), false when it was cut short
        // (max_tokens, a server stop, or no finish_reason at all) - the default, which is the safe
        // answer when the caller cannot tell.
        //
        // A held tail is text starting with '<' that could still have grown into a marker, and now
        // it never will. Short tails are always shown: "<t", "<|", "a <" are almost always a plain
        // less-than. A long one could be either, and finish_reason alone cannot settle it - a model
        // can emit EOS in the middle of a marker, and llama-server/Ollama release the text they
        // held back for a possible partial stop, so a reply can end on "<tool_ca" and still be
        // reported as a clean "stop". What does tell the two apart is the character in front of the
        // '<': tool-call markup opens a word, so it follows whitespace (or starts the answer), while
        // code such as "Array<function" or "a<b" is glued to what came before. A boundary tail is
        // hidden whatever happened; a glued one is only hidden when the stream was cut short, where
        // a truncated mid-token marker is the likelier reading.
        flush(endedCleanly) {
            const rest = killed ? '' : tail;
            const glued = before !== '' && !/\s/.test(before);
            tail = '';
            before = '';
            recent = '';
            if (rest.length < MIN_CUTOFF_MARKER_TAIL)
                return rest;
            if (glued && endedCleanly)
                return rest;
            return '';
        },
    };
}

// Same markers applied to a stored assistant message: cut it at the first marker so a
// leaked tool-call block does not prime the model to imitate it. User messages are left
// alone - a question such as "why does my model emit a tool_call tag?" must reach the model
// whole. toOpenAIMessages only calls this for assistant turns.
function stripToolMarkupText(text) {
    const hit = findToolMarkup(text);
    return hit >= 0 ? text.slice(0, hit).trimEnd() : text;
}

// The markers as stop strings. Only CLOSED forms (with the closing bracket) are sent: an open
// form such as "<tool_call" would also cut plain prose that merely starts with those letters.
// llama.cpp holds back a possible partial match while streaming, so a server that honours
// "stop" ends generation at the marker itself; the client-side guard covers the rest.
const TOOL_MARKUP_STOPS = ['<tool_call>', '<function=', '<tool_response>', '<tool_use>'];

// llama.cpp's OpenAI-compatible server keeps at most four stop sequences per slot and silently
// ignores the rest, so a user's own stops and the markup stops have to share those four places.
// The user's stops come first (they asked for them); the markers fill what is left and the client
// side guard covers the case where none of them fit.
const MAX_STOP_SEQUENCES = 4;

function mergeToolMarkupStops(existing) {
    const user = Array.isArray(existing) ? existing.slice() : (existing ? [existing] : []);
    const list = user.slice(0, MAX_STOP_SEQUENCES);
    for (const s of TOOL_MARKUP_STOPS) {
        if (list.length >= MAX_STOP_SEQUENCES)
            break;
        if (!list.includes(s))
            list.push(s);
    }
    return list;
}

// Stronger than stop strings: llama.cpp's OpenAI server honours logit_bias, so the tokens that
// open a tool-call block can be pushed off the distribution entirely. Token ids depend on the
// model's vocabulary, so we ask the server's /tokenize endpoint instead of hardcoding them
// (Qwen-family ChatML ids differ from Nova/Qwen tool ids). Only a marker that the server maps
// to exactly ONE token is banned - banning the first token of a multi-token split would silence
// ordinary text that merely starts with the same letters. The end-of-turn token is never banned
// so normal replies can still finish. Only CLOSED markers (closing bracket included) are probed:
// an open form such as "<tool_call" is split into several ordinary text tokens by the tokenizer,
// so probing it either bans nothing (length > 1) or silences plain text that starts the same way.
// Built by concatenation so the literal control tokens never sit in one piece in this file.
const CHATML_START = '<|' + 'im_start|>';
const TOOL_CALL_SPECIAL = '<|' + 'tool_call|>';

const BANNED_TOKEN_MARKERS = ['<tool_call>', '<function=', '<tool_use>', '<tool_response>',
    TOOL_CALL_SPECIAL, CHATML_START];

const bannedTokenCache = new Map(); // "baseUrl|modelId" -> { bias, expires }
const bannedTokenFlight = new Map(); // "baseUrl|modelId" -> in-flight probe

// One marker probe. llama.cpp serves /tokenize at the API root (baseUrl ends in /v1), while the
// Strata app answers unknown paths with its web UI using HTTP 200 + HTML, so the answer is only
// accepted when the server says it is JSON and it really is a token array.
function contentTypeIsJson(res) {
    try {
        const type = res && res.headers && typeof res.headers.get === 'function'
            ? res.headers.get('content-type')
            : null;
        // Servers (and test stubs) that send no content type are judged by their body instead.
        return !type || /json/i.test(type);
    } catch {
        return true;
    }
}

async function probeTokenIds(ep, modelId, marker, signal) {
    const url = /\/v1$/.test(ep.baseUrl) ? `${apiRoot(ep.baseUrl)}/tokenize` : `${ep.baseUrl}/tokenize`;
    const probe = signal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([signal, AbortSignal.timeout(2500)])
        : signal;
    const res = await fetch(url, {
        method: 'POST',
        headers: headers(ep),
        body: JSON.stringify({ model: modelId, prompt: marker, add_special: false, parse_special: true }),
        signal: probe,
    });
    if (!res.ok || !contentTypeIsJson(res))
        return null;
    const data = await res.json().catch(() => null); // HTML from the Strata UI parses as a failure
    if (!data || !Array.isArray(data.tokens))
        return null;
    return data.tokens;
}

// A computer with no usable /tokenize is remembered for a while so a chat is not held up by the
// same failing probe on every turn, but the answer expires so a restarting server is tried again.
const PROBE_FAIL_TTL_MS = 60000;
const bannedTokenMisses = new Map(); // "baseUrl|modelId" -> expiry timestamp

// Ask one computer for the token ids worth banning. Only a marker that this computer's
// vocabulary maps to exactly ONE token is banned - the first token of a multi-token split would
// silence ordinary text that starts with the same letters. Real bans are cached; a server that
// has no usable /tokenize route returns null so the caller can try another computer, and it is
// probed again once the miss expires (it may simply have been starting up).
// Banned ids come from the vocabulary of the model loaded right now, so a positive answer expires
// too: reload a different model into the same slot and the old token ids would ban the wrong words.
const BANNED_TTL_MS = 10 * 60000;

async function bannedToolTokensForEndpoint(ep, modelId, signal) {
    const key = `${ep.baseUrl}|${modelId}`;
    const cached = bannedTokenCache.get(key);
    if (cached) {
        if (cached.expires > Date.now())
            return cached.bias;
        bannedTokenCache.delete(key);
    }
    const miss = bannedTokenMisses.get(key);
    if (miss && miss > Date.now())
        return null;
    if (bannedTokenFlight.has(key))
        return bannedTokenFlight.get(key);
    const run = (async () => {
        let aborted = false;
        const found = await Promise.all(BANNED_TOKEN_MARKERS.map(async (marker) => {
            const tokens = await probeTokenIds(ep, modelId, marker, signal).catch(() => {
                if (signal && signal.aborted)
                    aborted = true;
                return null;
            });
            // One token only => safe to ban the whole marker without hiding plain text.
            return tokens && tokens.length === 1 ? tokens[0] : null;
        }));
        const bias = {};
        for (const id of found) {
            if (typeof id === 'number')
                bias[String(id)] = -100;
        }
        if (Object.keys(bias).length) {
            bannedTokenCache.set(key, { bias, expires: Date.now() + BANNED_TTL_MS });
            bannedTokenMisses.delete(key);
            return bias;
        }
        // The probes failed because the user cancelled THIS request, not because the server
        // has no /tokenize. Don't write the negative cache - a second chat joining the same
        // key must not be told for a minute that the route is dead.
        if (aborted)
            return null;
        bannedTokenMisses.set(key, Date.now() + PROBE_FAIL_TTL_MS);
        return null;
    })().finally(() => bannedTokenFlight.delete(key));
    bannedTokenFlight.set(key, run);
    return run;
}

async function bannedToolTokens(servers, modelId, signal) {
    for (const ep of servers) {
        const value = await bannedToolTokensForEndpoint(ep, modelId, signal);
        if (value)
            return value;
    }
    return null;
}

// Embedding and reranking models cannot hold a conversation; sending a chat request to one wastes
// the job. They are skipped when the extension has to choose a model for a role.
function looksLikeChatModel(m) {
    const id = String((m && m.id) || '').toLowerCase();
    const name = String((m && m.name) || '').toLowerCase();
    const caps = m && m.supported_modalities;
    if (Array.isArray(caps) && !caps.includes('text'))
        return false;
    if (/embed|rerank|bge-|e5-|mmproj|clip|whisper|tts|stt|audio|speech|embedding/.test(id + ' ' + name))
        return false;
    return true;
}

// Pick the model a role should answer with, and the computer that really has it loaded. An explicit
// strata.clusterRoles[].model is looked up on each of the role's computers so the request starts on
// the machine that has it - otherwise clusterRun would fail over to a machine that lacks that model
// and answer with something else. Returns null when no computer can serve the role.
async function pickRoleModel(role, signal) {
    if (role.model) {
        // Servers sorted for failover: ones that reported the pinned model first, then ones we could
        // not ask at all (offline /models - they might still serve it). Servers that answered
        // /models and do NOT have the pinned model are left out of the failover list entirely;
        // sending the job there would silently answer with a different model.
        const missing = [];
        for (const ep of role.servers) {
            if (signal && signal.aborted)
                return null;
            try {
                const models = await fetchLoadedModels(ep);
                if (models.some(m => m.id === role.model))
                    return { ep, modelId: role.model, contextWindow: modelWindow(models, role.model), servers: [ep, ...role.servers.filter(s => s !== ep && !missing.includes(s))] };
                missing.push(ep); // answered /models, but without the pinned model
            } catch {
                // Offline: unknown whether it could serve the model - kept as a failover candidate.
            }
        }
        // The named model was not reported anywhere. Only the computers we could not ask at all
        // (offline /models) might still serve it, so they are the candidates. If every computer
        // answered /models without the model, none can serve it - return null rather than send
        // the absent pinned model to servers that just confirmed they do not have it.
        const order = role.servers.filter(s => !missing.includes(s));
        return order[0] ? { ep: order[0], modelId: role.model, contextWindow: 0, servers: order } : null;
    }
    for (const ep of role.servers) {
        if (signal && signal.aborted)
            return null;
        try {
            const models = await fetchLoadedModels(ep);
            const chat = models.filter(looksLikeChatModel);
            if (chat.length)
                return { ep, modelId: chat[0].id, contextWindow: modelWindow(models, chat[0].id), servers: [ep, ...role.servers.filter(s => s !== ep)] };
        } catch {
            // Offline computer: try the role's next one.
        }
    }
    return null;
}

// A model's own window when /models reports it (0 when it does not).
function modelWindow(models, modelId) {
    const m = models.find(x => x && x.id === modelId);
    const c = m && (m.context_window || m.contextWindow || m.n_ctx);
    return Number.isFinite(c) && c > 0 ? Math.floor(c) : 0;
}

// Tool/model input names are matched loosely so "Reference checks" finds the role "research".
// The loose match works on whole slug segments only: "npc" finds "npc-generation", but a short
// role like "ai" must not match "maintain-docs" just because "ai" sits inside "maintain".
function slugSegmentMatch(a, b) {
    return a === b || a.startsWith(b + '-') || b.startsWith(a + '-');
}

function findRole(roles, wanted) {
    const key = roleSlug(wanted);
    if (!key)
        return null;
    return roles.find(r => r.role === key)
        || roles.find(r => slugSegmentMatch(r.role, key))
        || roles.find(r => roleSlug(r.label) === key)
        || roles.find(r => slugSegmentMatch(roleSlug(r.label), key))
        || null;
}

// Words that never identify a job on their own.
const ROUTER_STOPWORDS = new Set(['the', 'and', 'for', 'with', 'role', 'cluster', 'task', 'this']);

// Loose word match: "copy polish" still finds the role described as "Writes tone-matched short text".
function matchJobWords(needles, haystacks) {
    const words = haystacks
        .flatMap(h => String(h ?? '').toLowerCase().split(/[^a-z0-9]+/))
        .filter(w => w.length > 2 && !ROUTER_STOPWORDS.has(w));
    return needles.some(n => words.some(w => w === n
        || (n.length >= 5 && w.startsWith(n))
        || (w.length >= 5 && n.startsWith(w))));
}

// Which preset a configured role belongs to, by object identity - not by a word that happens
// to appear in its text. Two roles "own" the same preset when their slugs map to the same
// PRESET_* object, so "dev" (an ENGINEER alias) resolves to a configured role called "code".
function presetOf(role) {
    return ROLE_PRESETS[role.role] || null;
}

// One-line "use me for this" hint for the tool schema. Kept to ONE place (the schema's role
// description) so the guidance text stays byte-stable for prompt caches.
function roleHint(r) {
    const p = ROLE_PRESETS[r.role] || {};
    return String(r.when || p.when || r.description || p.description || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);
}

// Resolve a freely-named job to a configured role. Tiers, strictest first:
// 1. exact slug / slug-segment / label match (findRole).
// 2. preset identity: the wanted words all name preset job words and agree on ONE preset,
//    and exactly one configured role belongs to that preset. "test-writer" names REVIEWER and
//    WRITER at once, so it is ambiguous and does NOT resolve here.
// 3. last resort: word overlap against the role's own name/label/description text.
// Returns null when nothing fits.
function findRoleLoose(roles, wanted) {
    const exact = findRole(roles, wanted);
    if (exact)
        return exact;
    const slug = roleSlug(wanted);
    const words = slug.split('-').filter(w => w.length > 2 && !ROUTER_STOPWORDS.has(w));
    if (!words.length)
        return null;
    const preset = agreedPreset(slug, words);
    if (preset) {
        const owned = roles.filter(r => presetOf(r) === preset);
        if (owned.length === 1)
            return owned[0]; // two configured roles of the same preset: the pick is the user's, not ours
    }
    // Last resort: word overlap against the role's own NAME/label only. Free-text descriptions
    // share too much vocabulary to be trusted; and when two configured roles still match, the
    // pick is ambiguous and we refuse rather than guess a computer.
    const matches = roles.filter(r => matchJobWords(words, [r.role, r.label]));
    return matches.length === 1 ? matches[0] : null;
}

// The single preset every job word agrees on, or null when the words disagree (or name none).
// The whole slug counts first: "loremaster" is one FACTS word even though it never splits.
function agreedPreset(slug, words) {
    if (ROLE_PRESETS[slug])
        return ROLE_PRESETS[slug];
    let agreed = null;
    for (const w of words) {
        const p = ROLE_PRESETS[w];
        if (!p)
            continue;
        if (agreed && p !== agreed)
            return null;
        agreed = p;
    }
    return agreed;
}

// Trim a chat-model-supplied name for anything we echo back (labels, logs, reports): strip
// anything outside letters/digits/space/dot/dash and cap the length, so a hostile role name
// cannot smuggle markup or instructions into the report the model reads.
function clipName(s) {
    return String(s ?? '').replace(/[^\w .-]/g, '').trim().slice(0, 40);
}

// A role Copilot Chat names itself. Only a preset every job word agrees on may supply the
// label and persona - the model's own string never becomes a persona, and a name whose words
// disagree ("test-writer") gets the plain job title, not a head-noun guess that could land the
// code on the wrong computers. Any computer in the cluster can run it, so it is never refused
// for lack of a setting.
function adHocRole(settings, endpoints, wanted) {
    const slug = roleSlug(wanted) || 'specialist';
    const words = slug.split('-').filter(w => w.length > 2 && !ROUTER_STOPWORDS.has(w));
    const preset = agreedPreset(slug, words) || {};
    const title = clipName(slug.split('-').map(w => w ? w[0].toUpperCase() + w.slice(1) : w).join(' '));
    const servers = [];
    const add = (url, apiKey) => {
        url = String(url || '').trim().replace(/\/+$/, '');
        if (!url)
            return;
        if (!/\/v1$/.test(url))
            url += '/v1';
        if (!servers.some(s => s.baseUrl === url))
            servers.push({ baseUrl: url, apiKey: apiKey || '' });
    };
    for (const r of resolveRoles(settings, endpoints))
        for (const s of r.servers)
            add(s.baseUrl, s.apiKey);
    for (const ep of endpoints)
        add(ep.baseUrl, ep.apiKey);
    return {
        role: slug,
        label: preset.label || title,
        description: preset.description || `Ad-hoc job "${title}" named by the chat model`,
        when: preset.when || '',
        systemPrompt: preset.systemPrompt || '',
        model: null,
        maxOutputTokens: 0,
        servers,
        adHoc: true,
    };
}

// ---- strict role resolution for the two cluster tools -----------------------------------------
// Every built-in persona that a name could mean, by object identity, so "test-writer" (which names
// both REVIEWER and WRITER) can be reported as ambiguous instead of silently guessing one.
function presetHits(slug, words) {
    if (ROLE_PRESETS[slug])
        return [ROLE_PRESETS[slug]];
    const hits = [];
    for (const w of words) {
        const p = ROLE_PRESETS[w];
        if (p && !hits.includes(p))
            hits.push(p);
    }
    return hits;
}

// A persona the user never configured may still run - as a built-in preset, or (with
// strata.clusterAdHoc "any") as a generic specialist - but only on the POOLED computers
// (strata.endpointUrls / strata.endpoints). A configured role's own computers are never implied
// for a name that role does not answer to.
function poolServers(endpoints) {
    const list = [];
    for (const ep of (endpoints || [])) {
        const url = String(ep && ep.baseUrl || '').trim();
        if (url && !list.some(s => s.baseUrl === url))
            list.push({ baseUrl: url, apiKey: (ep && ep.apiKey) || '' });
    }
    return list;
}

// The persona for a made-up name under "any": neutral, self-contained, and told it cannot see
// the chat. Fixed text on purpose - the model's own string never becomes a system prompt.
const GENERIC_SPECIALIST_PROMPT = 'You are a focused specialist working inside a larger job. You cannot see the conversation that called you: work only from the task text you are given. Answer the task directly and completely, with no preamble. Never invent facts about people, projects, files, or code that the task text does not state.';

// One resolver for BOTH cluster tools, so the confirm step and the run step cannot disagree about
// what a role name means. Returns { role, how } or { error }. `how` labels the decision for the
// confirmation message and the result line: 'configured', 'preset-pool', 'generic-pool',
// 'preset-off', 'preset-nohost', 'ambiguous', 'unknown'.
function resolveRoleStrict(roles, wanted, settings, endpoints) {
    const name = String(wanted ?? '');
    // 1. A configured role answers to its slug, its exact name, or a preset alias of it.
    const direct = findRole(roles, name) || findRoleLoose(roles, name);
    if (direct)
        return { role: direct, how: 'configured' };
    const mode = (settings.clusterAdHoc === 'off' || settings.clusterAdHoc === 'any') ? settings.clusterAdHoc : 'preset';
    const slug = roleSlug(name);
    const words = slug.split('-').filter(w => w.length > 2 && !ROUTER_STOPWORDS.has(w));
    const hits = presetHits(slug, words);
    const valid = (roles || []).map(r => r.role).join(', ') || '(none configured)';
    if (hits.length > 1) {
        // 2. Several built-ins fit the name at once: the model has to choose one.
        return { error: `"${clipName(name) || '(empty)'}" fits several built-ins (${hits.map(p => p.label).join(' / ')}). Valid roles: ${valid}. Pick one of these or do the work yourself.`, how: 'ambiguous' };
    }
    if (hits.length === 1) {
        // 3. A built-in persona nobody configured.
        if (mode === 'off')
            return { error: `Role "${clipName(name) || '(empty)'}" is a built-in persona but is not configured, and strata.clusterAdHoc is "off". Valid roles: ${valid}.`, how: 'preset-off' };
        const pool = poolServers(endpoints);
        if (!pool.length)
            return { error: `The Strata cluster has no computers to run the built-in role "${clipName(name) || '(empty)'}" on. Configure strata.endpointUrls or strata.endpoints in settings.`, how: 'preset-nohost' };
        const p = hits[0];
        return {
            role: {
                role: slug || roleSlug(p.label) || 'preset',
                label: p.label,
                description: p.description || '',
                when: p.when || '',
                systemPrompt: p.systemPrompt || '',
                model: null,
                maxOutputTokens: 0,
                preset: p,
                adHoc: 'preset',
                servers: pool,
            },
            how: 'preset-pool',
        };
    }
    // 4. A name that matches no built-in at all: only "any" runs it, as a neutral specialist.
    if (mode === 'any') {
        const pool = poolServers(endpoints);
        if (!pool.length)
            return { error: 'The Strata cluster has no computers to delegate to. Configure strata.endpointUrls or strata.endpoints in settings.', how: 'preset-nohost' };
        return {
            role: {
                role: slug || 'specialist',
                label: 'Specialist',
                description: '',
                when: '',
                systemPrompt: GENERIC_SPECIALIST_PROMPT,
                model: null,
                maxOutputTokens: 0,
                adHoc: 'generic',
                servers: pool,
            },
            how: 'generic-pool',
        };
    }
    return { error: `Unknown role "${clipName(name) || '(empty)'}". Valid roles: ${valid}. Use one of these or do it yourself.`, how: 'unknown' };
}

// ---- cluster breaker: a computer that keeps dying is rested for a while -----------------------
// Keyed by host:port, held in the extension host (per window, cleared
// on reload, whenever the strata settings change, when the stored API key changes, or via the
// "Strata: Reset cluster health" command). Only 'down' failures count, and only two of them IN A
// ROW; 'busy' never counts. Network-level verdicts are split: an OS-level hard error
// (ECONNREFUSED etc.) is 'down2', which trips the breaker at once and stops the retry nudge, while
// a timeout is woken-probed first so a slow-but-alive computer is never rested on timing alone.
// 'endpoint' (401/403/404) parks that computer until the settings or the stored key change - or
// until a wake probe starts answering, which covers a model that was unloaded mid-request.
const HARD_NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH']);

function isHardNetworkError(err) {
    // undici puts the OS code on err.cause.code; a bare Error may carry it on .code
    const code = (err && err.cause && err.cause.code) || (err && err.code);
    return HARD_NETWORK_CODES.has(code);
}

const clusterHealth = new Map();
const BREAKER_COOLDOWNS_MS = [30000, 60000, 120000, 300000];
const BREAKER_PROBE_MS = 2000;
// A 'busy' verdict on a half-open trial: stop the trial, wait a few seconds, try again - the
// machine is alive, only the endpoint is occupied.
const BREAKER_BUSY_RETRY_MS = 5000;
// A computer that rejects the key or the path is parked long enough to matter, but not forever:
// a 404 can also mean the model was unloaded mid-request, and the wake probe or the next settings
// change lets it come back without a window reload.
const BREAKER_ENDPOINT_PARK_MS = 600000;

function clearClusterBreakers() {
    clusterHealth.clear();
    breakerScars.clear();
    flapRing.length = 0;
    flapGrace.clear();
    lastClusterSuccessAt = Date.now(); // fresh settings/reset: give the network a grace window
}

// ---- Local network flap guard (Sonnet's piece-9 alternative to a cluster-wide pause) ----
// When SEVERAL different computers fail at the connect phase in the same instant, the thing that
// is down is usually THIS computer's network, not all of them. Resting each one would hide that
// (and the model would keep being told "that machine is dead" while its own Wi-Fi is the issue),
// so those failures do not count against any breaker; the model is told the network looks down
// instead. A single-machine cluster can never fire this (it needs two distinct breaker keys).
const FLAP_WINDOW_MS = 3000;   // connect-phase failures this close together are one event
const FLAP_SILENCE_MS = 30000; // and only when nothing on the cluster succeeded in this long
const flapRing = [];           // { key, at } for the last few seconds of connect-phase failures
// Sonnet's piece-10 fix for the fresh-start edge: the guard is ONE-SHOT per computer. A machine the
// guard excused gets a grace entry; if it dies at the connect phase again more than FLAP_GRACE_MS
// later with no cluster success in between, that repeat failure counts against the machine -
// otherwise two genuinely-off machines would keep proving "my own network is down" forever.
const FLAP_GRACE_MS = 10000;
const flapGrace = new Map();   // breaker key -> when the guard last excused a failure there
// Any answered computer proves the network was up. It starts at (extension) start time, not 0, so a
// cold start cannot look like a 30-second silent stretch on its very first delegation.
let lastClusterSuccessAt = Date.now();

// Test hook: the flap guard's "nothing succeeded for 30 s" clock, so a test can stand either at a
// fresh success (guard must stay asleep) or deep in a silent stretch (guard may fire).
function __setLastClusterSuccessAt(t) {
    lastClusterSuccessAt = Number.isFinite(t) ? t : 0;
}

// True when this failure is part of a local flap and must NOT rest the computer. Only the
// connect-phase verdicts qualify: a hard network error ('down2') or our own header/stream
// deadline firing ('down' with abortedBy header/stall). An HTTP status, an empty answer or a
// mid-stream drop means the machine did accept the connection, so it still counts.
function flapGuard(server, kind, abortedBy) {
    const key = breakerKey(server);
    const hard = kind === 'down2' || (kind === 'down' && (abortedBy === 'header' || abortedBy === 'stall'));
    if (!hard)
        return false;
    const now = Date.now();
    flapRing.push({ key, at: now });
    while (flapRing.length && now - flapRing[0].at > FLAP_WINDOW_MS)
        flapRing.shift();
    if (flapRing.length < 2)
        return false;
    const distinct = new Set(flapRing.map(r => r.key));
    if (!(distinct.size >= 2 && now - lastClusterSuccessAt > FLAP_SILENCE_MS))
        return false;
    // One-shot per computer (Sonnet's piece-10 fix): the guard excuses each machine's first hard
    // failure in a silent stretch, and a quick retry of that same machine (within FLAP_GRACE_MS,
    // with no cluster success since) is still the same flap event. A repeat AFTER the grace window
    // counts against the machine - otherwise two genuinely-off machines would keep proving
    // "my own network is down" forever. Any success clears the grace map.
    const at = flapGrace.get(key);
    if (Number.isFinite(at)) {
        if (at > lastClusterSuccessAt && now - at < FLAP_GRACE_MS)
            return true;
        flapGrace.delete(key);
        return false;
    }
    flapGrace.set(key, now);
    return true;
}

// Once the flap is real, the machines it touched in that window were judged through a dead local
// network, so any breaker that OPENED inside the window gets released too - the first failure of
// the pair was counted before the second one proved it was our own network. A machine parked
// before the window keeps its pause; that verdict was measured on a working network.
function flapRelease() {
    const windowStart = Date.now() - FLAP_WINDOW_MS;
    for (const r of flapRing) {
        const st = clusterHealth.get(r.key);
        if (st && Number.isFinite(st.openAt) && st.openAt >= windowStart)
            clusterHealth.delete(r.key);
    }
}

// This computer's clock jumped forward by a lot - it (or the whole network) was suspended. Every
// breaker parked in that gap was judged through a possibly-dead local network, so the pause gets
// one fresh chance instead of riding out a cooldown that already ran while we were asleep.
function watchClusterResume(subscriptions) {
    let tickAt = Date.now();
    const timer = setInterval(() => {
        const now = Date.now();
        if (now - tickAt > 15000) {
            clusterHealth.clear();
            breakerScars.clear();
            flapRing.length = 0;
            flapGrace.clear();
        }
        tickAt = now;
    }, 5000);
    timer.unref();
    subscriptions.push({ dispose: () => clearInterval(timer) });
}

function breakerKey(server) {
    try {
        const u = new URL(server.baseUrl);
        return `${u.host}${u.pathname}`;
    } catch {
        return String((server && server.baseUrl) || '?');
    }
}

function breakerState(server) {
    const key = breakerKey(server);
    let st = clusterHealth.get(key);
    if (!st) {
        st = { fails: 0, streak: 0, kind: 'closed', openUntil: 0, escalation: 0, trial: false, lastError: '' };
        clusterHealth.set(key, st);
    }
    return st;
}

// Is this computer resting right now? Kept for reports (allResting etc.); the send gate itself
// uses breakerAdmit, because resting no longer means "get probed": it means "wait, then trial".
function breakerOpen(server) {
    const st = clusterHealth.get(breakerKey(server));
    if (!st || st.kind === 'closed')
        return null;
    return st.openUntil > Date.now() ? st : null;
}

// Half-open gate (Sonnet's piece-9 design): 'go' = call it normally; 'skip' = still cooling,
// do NOT send and do NOT probe (a probe during cooldown would make the cooldown meaningless);
// 'trial' = the cooldown expired, this job may spend one real request on it. While a trial is
// in flight every other job sees 'skip', so at most one request tests the machine at a time.
// 'endpoint' parks are not half-opened: the machine answers /models fine (that is why it is only
// parked for the bad key/path), so the park just expires or lifts with the settings change.
// A trial claim carries a timestamp: if the job that claimed it dies before any verdict, the
// claim expires on its own instead of parking the computer forever. That TTL is only a crash net -
// the job releases the claim in its finally block for EVERY outcome (piece-10 fix), so a long task
// cannot outlive it and a user cancel cannot hold it. clusterRun passes the real deadline of the
// attempt it is about to make; this fallback only applies when nobody did.
const BREAKER_TRIAL_TTL_MS = 180000;

function breakerAdmit(server, trialTtlMs) {
    const st = clusterHealth.get(breakerKey(server));
    if (!st || st.kind === 'closed')
        return 'go';
    if (Date.now() < st.openUntil)
        return 'skip';
    if (st.kind === 'endpoint')
        return 'go'; // the 10-minute park simply expired
    const ttl = Number.isFinite(trialTtlMs) && trialTtlMs > 0 ? trialTtlMs : BREAKER_TRIAL_TTL_MS;
    if (st.trial && Date.now() - (st.trialAt || 0) < ttl)
        return 'skip';
    return 'trial';
}

// How long a trial claim may stay unreleased: the attempt's own deadline plus a short slack, so a
// hung socket cannot keep the computer un-admittable after the attempt is already gone.
function trialTtlFor(headerMs) {
    const header = Number.isFinite(headerMs) && headerMs > 0 ? headerMs : RESPONSE_HEADER_TIMEOUT_MS;
    return header + STREAM_IDLE_TIMEOUT_MS + 30000;
}

// Escalation DECAYS instead of resetting on the spot (Sonnet's piece-10). A computer that fell over
// again within BREAKER_DECAY_MS of coming back is flapping, so its pause keeps climbing the ladder;
// after a quiet spell the ladder starts over at the base cooldown. The pause is stored on the
// breaker, but closing one DELETES the breaker, so the memory of where the ladder stood lives in a
// separate "scar" record that survives the close.
const BREAKER_DECAY_MS = 10 * 60000;
const breakerScars = new Map(); // breaker key -> { closedAt, escalation } from the last close

// Which rung of the cooldown ladder this trip uses.
function breakerLadderIndex(server, st) {
    if (st.escalation > 0)
        return st.escalation; // same park failing again: climb one rung
    const scar = breakerScars.get(breakerKey(server));
    if (scar && Date.now() - scar.closedAt < BREAKER_DECAY_MS)
        return Math.max(1, scar.escalation); // revived less than 10 min ago: resume the ladder
    return 0; // first failure ever, or a death after a quiet spell: base cooldown
}

// A computer genuinely came back: remember the ladder it is leaving behind, then close.
function breakerCloseRevive(server) {
    const key = breakerKey(server);
    const st = clusterHealth.get(key);
    if (st)
        breakerScars.set(key, { closedAt: Date.now(), escalation: st.escalation || 0 });
    clusterHealth.delete(key);
}

// A trial request came back good: the machine is healthy again - close the breaker completely.
function breakerTrialSuccess(server) {
    lastClusterSuccessAt = Date.now();
    breakerCloseRevive(server);
}

// A trial request failed the same way again: the machine is still down. Reopen at the NEXT
// escalation step (so repeated trials double the pause) without counting the failure twice.
function breakerTrialFailure(server) {
    const st = clusterHealth.get(breakerKey(server));
    if (!st)
        return null;
    st.trial = false;
    st.kind = 'down';
    const idx = breakerLadderIndex(server, st);
    st.escalation = idx + 1;
    const base = BREAKER_COOLDOWNS_MS[Math.min(idx, BREAKER_COOLDOWNS_MS.length - 1)];
    st.openAt = Date.now();
    st.openUntil = Date.now() + Math.round(base * (0.8 + Math.random() * 0.4));
    return st;
}

// The attempt's own header/stream deadline fired, but the models probe says the machine answers:
// "alive, just frozen while it thinks". Sonnet's piece-10 pardon: the verdict does NOT count (no
// fails, no ladder), but the machine gets re-parked at the BASE cooldown anyway, with the trial
// claim released. Pardoning without re-parking would let a permanently hung endpoint eat a full
// header timeout on every single job, forever.
function breakerPardon(server) {
    const st = breakerState(server);
    st.trial = false;
    st.kind = 'down';
    st.pardoned = true; // reported to the model as "slow", not as "broken"
    st.openUntil = Date.now() + Math.round(BREAKER_COOLDOWNS_MS[0] * (0.8 + Math.random() * 0.4));
    return st;
}

// `counted` (optional) is the calling job's Set of already-counted breaker keys: a second failure
// of the same kind on the same computer within one job counts once (the retry nudge revisiting a
// machine must not open the breaker over one prompt-specific hiccup). A hard 'down2' verdict always
// counts, and 'endpoint' parks are per-computer settings facts, not streak material, so both bypass
// the dedupe.
function breakerNoteFailure(server, kind, counted) {
    if (kind === 'busy')
        return null;
    const st = breakerState(server);
    const dedupeKey = kind === 'down' ? breakerKey(server) : '';
    if (counted && dedupeKey && counted.has(dedupeKey))
        return st; // this job already spoke for this computer; keep the streak as it was
    if (counted && dedupeKey)
        counted.add(dedupeKey);
    st.trial = false; // a verdict (good or bad) always ends any trial claim on this computer
    if (kind === 'endpoint') {
        st.fails++;
        st.kind = 'endpoint';
        st.openUntil = Date.now() + BREAKER_ENDPOINT_PARK_MS; // settings/key change, a wake probe, or a reset command clears it
        return st;
    }
    st.fails += kind === 'down2' ? 2 : 1;
    st.streak = (kind === 'down' || kind === 'down2') ? st.streak + 1 : 0;
    if (st.streak >= 2 || kind === 'down2') { // one hard network error is already verdict enough
        st.kind = 'down';
        st.pardoned = false;
        const idx = breakerLadderIndex(server, st);
        const base = BREAKER_COOLDOWNS_MS[Math.min(idx, BREAKER_COOLDOWNS_MS.length - 1)];
        st.escalation = idx + 1;
        st.openAt = Date.now(); // when the pause started: the flap guard can undo one judged through a dead network
        // ±20% jitter: a fan-out that tripped four machines in the same second must not have them
        // all come back in the same second.
        st.openUntil = Date.now() + Math.round(base * (0.8 + Math.random() * 0.4));
    }
    return st;
}

function breakerNoteSuccess(server) {
    lastClusterSuccessAt = Date.now(); // any answered computer proves the network was up
    flapGrace.clear(); // the network answered: the next stretch of silence is a fresh flap event
    // Answering is a real revive, so the ladder it is leaving behind is remembered: if the same
    // computer falls over again within ten minutes, the pause resumes where it stood (decay, not
    // a reset to the base cooldown).
    breakerCloseRevive(server);
}

// A computer whose models list answers is alive even when the chat call did not go through, so a
// header-timeout failure gets this probe before it counts against the breaker. ANY HTTP response
// counts as alive - a 404 or 401 means the route or key is wrong, not that the machine is dead.
async function probeClusterAlive(server) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), BREAKER_PROBE_MS);
    try {
        const res = await fetch(`${server.baseUrl}/models`, { method: 'GET', headers: headers(server), signal: ctl.signal });
        return !!res;
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
    }
}

// Single-flight wake probe: a fan-out that failed six tasks on one computer sends ONE /models
// probe, not six. Results are reused briefly; a re-probe after 5s is cheap and honest.
const WAKE_PROBE_TTL_MS = 5000;
const wakeProbes = new Map(); // breaker key -> { at, p }

function wakeProbeOnce(server) {
    const key = breakerKey(server);
    const hit = wakeProbes.get(key);
    if (hit && Date.now() - hit.at < WAKE_PROBE_TTL_MS)
        return hit.p;
    const p = probeClusterAlive(server).catch(() => false);
    wakeProbes.set(key, { at: Date.now(), p });
    return p;
}

// Turn a raw failure into the breaker's verdict. An OS-level hard error (refused, not found) is
// 'down2': one of those is verdict enough to rest the computer. An ambiguous 'down' is only
// bought off by a wake probe when the attempt's OWN deadline fired ('abortedBy' header/stall):
// a computer that answers /models but was too slow for the chat route is alive-but-lazy, so the
// verdict is 'busy', which never counts (Sonnet's piece-9 rule). A 5xx, an empty answer, or a
// connection that dropped on its own stays 'down' even when /models answers - the machine is up,
// the chat route on it is not, and that must count so the half-open trial can test it later.
async function judgeClusterFailure(ep, err, kind, abortedBy) {
    if (kind !== 'down')
        return kind;
    if (isHardNetworkError(err))
        return 'down2';
    if (abortedBy !== 'header' && abortedBy !== 'stall')
        return 'down';
    // The attempt's OWN deadline fired and the models list still answers: this is the machine that
    // is alive but too slow for this job. It never counts against the breaker, yet it must still be
    // re-parked at the base cooldown ("slow"), or a permanently hung endpoint would burn a full
    // header timeout on every single job. The 'abortedBy' test matters: undici reports a Strata
    // deadline as cause.code === 'ABORT_ERR', indistinguishable from a user cancel, so the phase
    // marker - not the error code - is the only honest signal here.
    return (await wakeProbeOnce(ep)) ? 'slow' : 'down';
}

// What the chat model is told when a role cannot run: the reason, how long to leave it alone, and
// - when another configured role from the SAME preset exists - what to use instead.
function unavailableText(label, st, alts) {
    const mins = st && Number.isFinite(st.openUntil) && st.openUntil > Date.now()
        ? Math.max(1, Math.ceil((st.openUntil - Date.now()) / 60000))
        : 0;
    const why = st && st.kind === 'endpoint'
        ? `${st.fails} failure(s); it rejects the key or path, so check the settings for this computer`
        : st && st.pardoned
            ? 'it was too slow to answer this job (that did not count against it)'
            : `${st ? st.fails : 0} failure(s); do not retry this turn${mins ? `, about ${mins} min` : ''}`;
    const alt = alts && alts.length
        ? `Use ${alts.map(a => a.role).join(' or ')} if the task fits, otherwise do it yourself.`
        : 'Do this subtask yourself.';
    return `${label} is unavailable (${why}). ${alt}`;
}

// True when EVERY computer a role could run on is resting in the breaker right now. Returns the
// breaker state to report, or null when the role still has a live (or parked-for-a-while) machine.
function allResting(servers) {
    if (!servers || !servers.length)
        return null;
    let first = null;
    for (const s of servers) {
        const st = breakerOpen(s);
        if (!st)
            return null;
        if (!first)
            first = st;
    }
    return first;
}

// Other configured roles built from the same preset, so the model has a real alternative to hear.
function samePresetAlts(roles, role) {
    if (!role)
        return [];
    const mine = presetOf(role);
    if (!mine)
        return [];
    return (roles || []).filter(r => r !== role && presetOf(r) === mine);
}

// Delegation log (piece 9, extended by piece 10): one JSON line per chat turn that was shown the
// cluster, per tool call the model emitted, and per real delegation, written to
// cluster-delegations.jsonl in the extension's global storage. Only sizes and outcomes are
// recorded - NEVER the prompt text or the answer text - so the log can be read after the fact to
// see how "auto" behaved without turning the log into a copy of the chats.
// Best-effort by design: if the log cannot be written, delegations still run.
// Piece 10 (Sonnet): every line of a turn shares a `turnKey` - 8 hex chars of a salted hash of
// the last user message. The salt is random per session and never persisted, so a key joins a
// turn's events offline without the log ever carrying (or being traceable to) message content.
// Rotation keeps one `.1` backup instead of trimming the middle of the week away at 256 KB.
let clusterLogPath = null; // set by activate() from context.globalStorageUri
let clusterLabelsPath = null; // sibling file for "should it have delegated?" labels, keyed by turnKey
const CLUSTER_LOG_MAX_BYTES = 2 * 1024 * 1024; // dogfood-sized: a week of turns, not a day
const TURN_SALT = crypto.randomBytes(8).toString('hex'); // per session, never persisted

function setClusterLogPath(p) {
    clusterLogPath = p || null;
    clusterLabelsPath = p ? p.replace(/\.jsonl$/i, '') + '-labels.jsonl' : null;
}

// 8-char salted hash of the last user message: stable across every tool round of one turn
// (the rounds sit after that message and never change it), different for different messages,
// and useless without this session's salt.
function turnKeyFor(messages) {
    let last = '';
    for (let i = (messages && messages.length) - 1; i >= 0; i--) {
        if (messages[i] && messages[i].role === 'user') {
            last = typeof messages[i].content === 'string' ? messages[i].content : JSON.stringify(messages[i].content || '');
            break;
        }
    }
    return crypto.createHash('sha256').update(TURN_SALT + '\u0000' + last).digest('hex').slice(0, 8);
}

// Short stable hash of guidance/schema text: catches wording changes that bust prompt caches.
function shortHash(text) {
    return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 8);
}

function rotateLog(file, maxBytes) {
    let size = 0;
    try {
        size = fs.statSync(file).size;
    } catch { /* first write: nothing to rotate */ }
    if (size <= maxBytes)
        return;
    // One backup generation: current becomes `.1` (replacing the old backup), the next append
    // reopens the main file empty. Nothing in the middle is silently discarded.
    try {
        fs.rmSync(file + '.1', { force: true });
    } catch { /* nothing to remove */ }
    fs.renameSync(file, file + '.1');
}

function clusterLog(rec) {
    if (!clusterLogPath)
        return;
    try {
        fs.mkdirSync(path.dirname(clusterLogPath), { recursive: true });
        rotateLog(clusterLogPath, CLUSTER_LOG_MAX_BYTES);
        fs.appendFileSync(clusterLogPath, JSON.stringify(Object.assign({ t: new Date().toISOString() }, rec)) + '\n');
    } catch {
        // A broken disk or path must never sink a delegation.
    }
}

// Human/eval labels ("should this turn have delegated?") live in their own file keyed by turnKey,
// so log rotation can never sweep them away. Written by the eval/scoring tooling, not by the
// delegation paths themselves.
function clusterLabelLog(rec) {
    if (!clusterLabelsPath)
        return;
    try {
        fs.mkdirSync(path.dirname(clusterLabelsPath), { recursive: true });
        rotateLog(clusterLabelsPath, CLUSTER_LOG_MAX_BYTES);
        fs.appendFileSync(clusterLabelsPath, JSON.stringify(Object.assign({ t: new Date().toISOString() }, rec)) + '\n');
    } catch { /* best-effort, same rule as the delegation log */ }
}

// A delegated answer is only useful complete, so it is buffered instead of streamed to Copilot.
// Each server attempt is discarded whole on failure, so a fallback answer never starts mid-sentence.
// Errors are classified instead of tripped by one blanket "retriable" set: a malformed request is
// not worth retrying anywhere, an auth failure or unknown model only condemns that one computer,
// a busy endpoint gets one in-place retry, and a dead or stalling computer fails over. Every
// failure is reported (not just the last), and a half-delivered reply over CLUSTER_PARTIAL_MIN
// chars is salvaged rather than thrown away. `meta` (optional) receives extra facts about the
// attempt that succeeded: finishReason, and streamError when the reply died mid-stream.
function classifyClusterFailure(err) {
    if (err && err.cause && err.cause.code === 'ABORT_ERR') return 'down'; // a Strata header/idle deadline
    if (err && typeof err.status === 'number') {
        const s = err.status;
        if (s === 400 || s === 413 || s === 422) return 'request'; // the prompt itself: no computer would accept it
        if (s === 401 || s === 403 || s === 404) return 'endpoint'; // only this computer denies it
        if (s === 429 || s === 503) return 'busy';                 // queue it again soon, then elsewhere
        return 'down';                                             // 408 and every other 5xx
    }
    return 'down'; // network errors, stream errors, anything else
}

async function clusterRun(servers, body, signal, textGuard, logitBiasFor, meta) {
    let lastError = null;
    const errors = [];
    let salvage = null;
    let nudge = false; // one more pass in which busy endpoints may be retried in place
    let hardFail = false; // chain hit an instant network verdict: skip the retry-nudge pass
    let nudgeWorthy = false; // something cheap to retry came back (busy status or an empty answer)
    let tries = 0;
    const breakerCounted = new Set(); // breaker keys this job already counted against
    const startedAt = Date.now();
    // Piece 10 log fields: how many computers this job actually tried before the answer came
    // (failovers = tried - 1), and the breaker verdict that admitted the winning attempt.
    let hostsTried = 0;
    let lastAdmit = ''; // 'go' | 'trial' for the most recent real attempt
    while (tries < CLUSTER_MAX_ATTEMPTS) {
        const attemptedThisPass = [];
        for (const ep of servers) {
            if (tries >= CLUSTER_MAX_ATTEMPTS)
                break;
            const key = endpointLabel(ep.baseUrl);
            if (attemptedThisPass.some(a => a.key === key && (!nudge || a.nudge)))
                continue; // this pass: one visit per computer; nudged passes also cover busy retries
            let trialClaim = null; // { key, st } when THIS endpoint holds a half-open trial slot
            // Half-open gate (Sonnet's piece-9 design): inside the cooldown the computer is
            // skipped WITHOUT probing - a /models probe during cooldown would lift the park and
            // make the cooldown meaningless. When the cooldown expires, ONE job at a time may
            // spend one real chat request on it (the trial): the machine comes back by answering
            // the thing that failed, not by answering a cheaper endpoint. While a trial is in
            // flight every other job sees 'skip'. An 'endpoint' park is never half-opened: the
            // machine answers /models fine (that is why it is only parked for the bad key/path),
            // so the park simply expires or lifts with the settings/key change or the reset.
            // Header deadline scales with prompt size: llama.cpp-style servers answer after the
            // prefill, so a big prompt spends real time queued before any byte arrives. Computed
            // BEFORE the admit call so a trial claim's TTL can be this attempt's own deadline
            // plus slack (piece 10) - the claim is also released in the finally below, so the
            // TTL is only a crash net for a job that died before any verdict.
            const promptChars = typeof body.messages === 'string' ? body.messages.length
                : (body.messages || []).reduce((n, m) => n + String(m && m.content || '').length, 0);
            const headerMs = RESPONSE_HEADER_TIMEOUT_MS + Math.round(promptChars / 4) * 10;
            const admit = breakerAdmit(ep, trialTtlFor(headerMs));
            if (admit !== 'skip')
                lastAdmit = admit;
            if (admit === 'skip') {
                const st0 = clusterHealth.get(breakerKey(ep));
                const left = st0 && Number.isFinite(st0.openUntil) ? Math.max(1, Math.ceil((st0.openUntil - Date.now()) / 60000)) : 0;
                errors.push(`${key}: skipped, computer resting in the breaker${st0 && st0.trial ? ' (a trial request is already testing it)' : ''}${left ? `, about ${left} min left` : ''}`);
                continue;
            }
            if (admit === 'trial') {
                // Claim the trial up front, so a parallel fan-out cannot claim it too; the claim
                // is released by every verdict path below AND by the attempt's finally block.
                const stClaim = breakerState(ep);
                stClaim.trial = true;
                stClaim.trialAt = Date.now();
                trialClaim = { key: breakerKey(ep), st: stClaim };
                // Cheap liveness check first: a machine that does not even answer /models is not
                // worth a chat request at all. Silence re-parks it at the next escalation step
                // without a second count; an answer means the real request goes now.
                if (!(await wakeProbeOnce(ep))) {
                    breakerTrialFailure(ep);
                    errors.push(`${key}: skipped, breaker cooldown expired but the computer still ignores a models probe`);
                    continue;
                }
            }
            attemptedThisPass.push({ key, nudge });
            tries++;
            hostsTried++;
            // Fresh marker guard per computer (see requestChatCompletion): a partial marker
            // held back by one server must never appear inside another server's answer.
            const guard = textGuard ? toolMarkupGuard() : null;
            const attempt = attemptSignal(signal, headerMs);
            let out = '';
            const finish = {};
            try {
                if (logitBiasFor) {
                    const bias = await logitBiasFor(ep).catch(() => null);
                    if (bias)
                        body.logit_bias = bias;
                    else
                        delete body.logit_bias;
                }
                const res = await fetch(`${ep.baseUrl}/chat/completions`, {
                    method: 'POST',
                    headers: headers(ep),
                    body: JSON.stringify(body),
                    signal: attempt.signal,
                });
                // Headers are in: the header deadline hands over to the stream-idle deadline, and
                // the caller's cancellation stays attached to the body reader.
                attempt.markHeadersReceived();
                if (!res.ok) {
                    const text = await res.text().catch(() => '');
                    const err = Object.assign(new Error(`Strata at ${ep.baseUrl} returned HTTP ${res.status}: ${text.slice(0, 300)}`), { status: res.status });
                    const kind = classifyClusterFailure(err);
                    if (kind === 'request')
                        throw err; // retrying this prompt elsewhere cannot change the verdict
                    if (kind === 'endpoint' && servers.length > 1) {
                        breakerNoteFailure(ep, 'endpoint'); // parked until the settings change
                        errors.push(`${key}: ${err.message}`); // auth/route wrong for this computer only
                        continue;
                    }
                    throw err; // single-endpoint cluster: surface it
                }
                await readStream(res.body, { report: part => { if (part && typeof part.value === 'string') out += part.value; } }, guard, undefined, attempt, finish);
            } catch (err) {
                if (err && err.fatal)
                    finish.streamError = err; // mid-stream failure: what came so far may still be salvageable
                else if (signal && signal.aborted)
                    throw err; // the user cancelled; a cancellation is not a cluster failure
                else if (err && classifyClusterFailure(err) === 'request')
                    throw err;
                else
                    finish.streamError = err;
            } finally {
                attempt.dispose();
                // Piece 10: a trial claim never outlives the attempt, whatever the outcome -
                // including the throws (user cancel, request-kind error). The verdict paths below
                // set their own state afterwards; this backstop only bites when the attempt died
                // before any verdict came out, and parks the computer briefly so the released
                // claim cannot be hot-looped by the next job. The breaker record must still be the
                // one we claimed: a success path closed it already, and a re-created record is a
                // different job's business.
                if (trialClaim && clusterHealth.get(trialClaim.key) === trialClaim.st && trialClaim.st.trial) {
                    trialClaim.st.trial = false;
                    trialClaim.st.openUntil = Date.now() + BREAKER_BUSY_RETRY_MS;
                }
                trialClaim = null;
            }
            const rawKind = finish.streamError ? classifyClusterFailure(finish.streamError) : 'empty';
            if (!finish.streamError && out.trim()) {
                if (meta)
                    meta.finishReason = finish.finishReason || '';
                meta.ms = Date.now() - startedAt;
                // Piece 10 log fields: what the chain cost before the answer landed. `tries` counts
                // every HTTP attempt, `failovers` the computers visited before the one that answered,
                // and breakerAdmit says whether the winning attempt came through a closed breaker
                // ('go') or a half-open trial ('trial') - the latter is how a repaired machine shows
                // up in the log.
                meta.tries = tries;
                meta.failovers = Math.max(0, hostsTried - 1);
                meta.breakerAdmit = lastAdmit;
                breakerNoteSuccess(ep);
                return { text: out, host: key };
            }
            // Decide the breaker verdict HERE, at failure time: a hard network error is verdict
            // enough, an ambiguous timeout/reset is woken-probed first so a slow-but-alive
            // computer is not rested on timing. A hard error also cancels the extra nudge pass -
            // an instant second call to a dead computer only wastes the turn.
            // One exception: a computer that accepted the job, generated a long answer, and THEN
            // dropped the connection is sick even when its models list still answers - a
            // salvaged half-answer must not mask the failure.
            let kind;
            if (rawKind === 'down' && out.length > CLUSTER_PARTIAL_MIN)
                kind = 'down';
            else
                kind = await judgeClusterFailure(ep, finish.streamError, rawKind, attempt.abortedBy);
            if (kind === 'down2')
                hardFail = true;
            // The nudge pass is only worth it for failures the next pass could plausibly fix
            // cheaply: a busy endpoint that can be queued again, an answer that came back empty,
            // or a network error that failed fast. A header or stream deadline already burned its
            // full wait, so a timeout never earns a second attempt - it would double the delay
            // the user feels before failover.
            const timedOut = attempt.abortedBy === 'header' || attempt.abortedBy === 'stall';
            if (rawKind === 'busy' || rawKind === 'empty' || (rawKind === 'down' && !timedOut))
                nudgeWorthy = true;
            if (out.length > CLUSTER_PARTIAL_MIN && !salvage)
                salvage = { text: out, host: key }; // dead connection: keep the longest half-answer
            // A salvaged half-answer still counts as a failure: a connection that dropped
            // mid-stream is not healthy just because the reply was worth keeping.
            // One job's verdict on a computer is one verdict: the retry nudge revisiting the same
            // machine for the same prompt must not count twice and open the breaker over a single
            // prompt-specific hiccup. Only a hard network error (down2) counts every time, because
            // it is a verdict on its own. 'busy' is ignored by the breaker anyway.
            const flap = flapGuard(ep, kind, attempt.abortedBy);
            if (flap) {
                // Several machines unreachable in the same instant: blame the local network, not
                // each machine. No breaker counts, nothing rests, and the model hears why. Any
                // trial claim on this machine is released (unmeasured - the fault was local), and
                // so is the pause the FIRST failure of the pair already earned: it was judged
                // through the same dead network.
                const fst = clusterHealth.get(breakerKey(ep));
                if (fst)
                    fst.trial = false;
                flapRelease();
                errors.push(`${key}: ${kind === 'down2' ? 'connection failed' : 'timed out before answering'} - this computer's network looks down; retry once later or do it yourself`);
            } else {
                if (kind === 'busy') {
                    // 'busy' never counts against the breaker. A half-open trial claim was already
                    // released with a short pause by the attempt's finally block, so the next job
                    // may try this computer again soon.
                } else if (kind === 'slow') {
                    // Alive but too slow for this job: the verdict does NOT count (no fails, no
                    // ladder climb), but the computer is re-parked at the BASE cooldown anyway -
                    // pardon without a park would let a hung endpoint burn a full header timeout
                    // on every job that ever touches it.
                    breakerPardon(ep);
                } else {
                    breakerNoteFailure(ep, kind, breakerCounted); // 'down'/'down2' count; trial claims end with the verdict
                }
                errors.push(`${key}: ${(finish.streamError && finish.streamError.message) || 'came back empty mid-stream'}`);
                lastError = finish.streamError || lastError;
            }
        }
        // Endpoints whose status was fatal for the whole chain (auth on the only computer etc.)
        // threw already; here every remaining failure is failover material. A nudge pass lets a
        // busy endpoint be retried once before the chain ends - but only when something cheap to
        // retry actually came back, never after a hard network error.
        if (!nudge && !hardFail && nudgeWorthy && tries < CLUSTER_MAX_ATTEMPTS) { nudge = true; continue; }
        break;
    }
    if (salvage)
        return { text: salvage.text, host: salvage.host, partial: true, ms: Date.now() - startedAt };
    const list = errors.length ? errors.join(' | ') : (lastError && lastError.message) || 'every computer failed';
    throw new Error(`no cluster computer could answer (${tries} tries): ${list}`);
}

// Route one task to a role's computer (with failover to the other pooled computers) and return its
// answer. Every real delegation (not the up-front rejections) lands in the delegation log with
// role, how, host, ms, outcome, partial and sizes - never the prompt or answer text itself.
// Piece 10: `logCtx` ({ turnKey, mode, queueMs }) comes from the tool handler / fan-out worker so
// the line can be joined with the same turn's `turn` and `emit` lines; `queueMs` is how long the
// task waited for a free slot in the fan-out, kept separate from `ms` (the request itself).
async function clusterDelegate(role, prompt, maxTokens, settings, signal, how, logCtx) {
    const started = Date.now();
    const ctx = logCtx || {};
    try {
        const r = await clusterDelegateCore(role, prompt, maxTokens, settings, signal);
        clusterLog({ ev: 'delegate', turnKey: ctx.turnKey || '', mode: ctx.mode || '', how: how || r.how || 'one', role: role && (role.role || role.label) || '', host: r.host || '', model: r.modelId || '', ms: r.ms || Date.now() - started, queueMs: ctx.queueMs || 0, tries: r.tries || 0, failovers: r.failovers || 0, breakerAdmit: r.breakerAdmit || '', finishReason: r.finishReason || '', outcome: r.partial ? 'partial' : 'ok', answerChars: r.text ? r.text.length : 0, promptChars: String(prompt || '').length });
        return r;
    } catch (err) {
        clusterLog({ ev: 'delegate', turnKey: ctx.turnKey || '', mode: ctx.mode || '', how: how || 'one', role: role && (role.role || role.label) || '', ms: Date.now() - started, queueMs: ctx.queueMs || 0, outcome: 'fail', error: String(err && err.message || err).slice(0, 240), promptChars: String(prompt || '').length });
        throw err;
    }
}

async function clusterDelegateCore(role, prompt, maxTokens, settings, signal) {
    const picked = await pickRoleModel(role, signal);
    if (!picked)
        throw new Error(`No loaded model for role "${role.label}". Start a model on that computer, or set "model" in strata.clusterRoles.`);
    // The tool schema asks for a number, but hosts that stringify arguments hand us "200".
    // Number() first, or a numeric string poisons every budget comparison after it.
    const want = Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0
        ? Math.floor(Number(maxTokens))
        : role.maxOutputTokens > 0
            ? role.maxOutputTokens
            : CLUSTER_MAX_REPLY;
    // Never ask a model for more than its window can hold: a request over the window is rejected
    // outright, and a huge ask starves the prompt that has to travel with it. Subtract the prompt
    // (rough token estimate: /3 covers code and non-English better than /4) before choosing.
    const window = picked.contextWindow > 0 ? picked.contextWindow : 32768;
    const sys = roleSystemPrompt(role);
    const promptTok = Math.ceil((sys.length + String(prompt).length) / 3);
    const room = window - promptTok - 512; // 512 slack for chat framing and estimate error
    if (room < 256)
        throw new Error(`The prompt is too large for ${picked.modelId}: a ${window}-token window, an estimated ${promptTok} tokens of prompt, and under 256 tokens left for an answer. Shorten the prompt, or split the job up.`);
    const capped = Math.min(want, localOutputBudget(window), room);
    const body = {
        model: picked.modelId,
        messages: [
            { role: 'system', content: sys },
            { role: 'user', content: prompt },
        ],
        stream: true,
        max_tokens: capped,
        ...requestOptions(settings),
    };
    // A delegated job is a toolless run on a tool-trained model: same markup guard and the same
    // server-side bans as a pinned role chat, or a model that answers in tool markup would hand the
    // host a block of markup as the "answer" and prime it to imitate that in the main chat.
    body.stop = mergeToolMarkupStops(body.stop);
    // Run against the computers that were just checked, in that order - failover has to land on a
    // machine that can serve picked.modelId, not on the raw role pool.
    const finish = {};
    const r = await clusterRun(picked.servers, body, signal, toolMarkupGuard(),
        (ep) => bannedToolTokensForEndpoint(ep, picked.modelId, signal), finish);
    // Tell the chat model when the answer arrived incomplete: a silent cut-off reads as the
    // model's own ending and the chat happily uses half a job.
    let text = r.text;
    if (r.partial)
        text += '\n\n[cut off: connection lost before the reply finished]';
    else if (finish.finishReason === 'length')
        text += '\n\n[reply cut at max_tokens]';
    // Piece 10: pass the chain's own statistics up to the caller's log line - attempts, failovers,
    // the breaker verdict that admitted the winning computer, and how the role was resolved.
    return { text, host: r.host, modelId: picked.modelId, ms: r.ms, partial: !!r.partial,
        tries: finish.tries || 0, failovers: finish.failovers || 0, breakerAdmit: finish.breakerAdmit || '',
        finishReason: finish.finishReason || '', how: picked.how || '' };
}

// Run several tasks at the same time across the cluster. Results come back in the same order as the tasks.
// Only `limit` requests are in flight at once, so a big fan-out cannot flood one computer.
// Tasks are validated up front (a broken prompt costs no computer), identical tasks run once and
// share their answer, and the longest job starts first so the fan-out ends when the biggest one
// does instead of the biggest one plus a late starter.
async function clusterDelegateMany(tasks, settings, signal, logCtx) {
    const ctx = logCtx || {};
    const manyStarted = Date.now(); // fan-out start, for each task's queueMs
    const results = new Array(tasks.length);
    // Validate first: prompts that cannot possibly work get their failure now, not a wasted computer.
    const runnable = [];
    for (let i = 0; i < tasks.length; i++) {
        const t = tasks[i];
        const p = t && typeof t.prompt === 'string' ? t.prompt.trim() : '';
        if (!p) {
            results[i] = { ok: false, rejected: true, reason: 'empty_prompt', error: 'The "prompt" must be a non-empty, self-contained task for the role.' };
            clusterLog({ ev: 'delegate', turnKey: ctx.turnKey || '', mode: ctx.mode || '', how: 'many', outcome: 'rejected', reason: 'empty_prompt', promptChars: 0 });
            continue;
        }
        const bad = clusterPlaceholderError(p);
        if (bad) {
            results[i] = { ok: false, rejected: true, reason: 'placeholder', error: bad };
            clusterLog({ ev: 'delegate', turnKey: ctx.turnKey || '', mode: ctx.mode || '', how: 'many', role: t.role && (t.role.role || t.role.label) || '', outcome: 'rejected', reason: 'placeholder', error: bad.slice(0, 240), promptChars: p.length });
            continue;
        }
        runnable.push(i);
    }
    // Identical work runs once; the answer is copied to every duplicate slot afterwards.
    const leader = new Map(); // key -> runnable index that carries the answer
    const clones = [];        // [clone index, leader index]
    const runOnce = [];
    for (const i of runnable) {
        const t = tasks[i];
        const key = `${t.role && t.role.role}\u0000${String(t.prompt).trim()}\u0000${t.maxTokens ?? ''}`;
        if (leader.has(key))
            clones.push([i, leader.get(key)]);
        else {
            leader.set(key, i);
            runOnce.push(i);
        }
    }
    // Longest-first: a rough size per task is its prompt plus its planned reply (tokens × ~3 chars).
    const size = (i) => {
        const t = tasks[i];
        const want = Number.isFinite(Number(t.maxTokens)) && Number(t.maxTokens) > 0 ? Number(t.maxTokens) : 4096;
        return String(t.prompt).length + want * 3;
    };
    runOnce.sort((a, b) => size(b) - size(a));
    const limit = Math.max(1, Math.min(settings.clusterParallel || 3, 8));
    let next = 0;
    async function worker() {
        while (next < runOnce.length) {
            // Once the user cancels, stop handing out new tasks; in-flight ones abort via the signal.
            if (signal && signal.aborted)
                return;
            const i = runOnce[next++];
            try {
                // queueMs: how long this task sat waiting for a free slot, separate from the
                // request time (`ms`) - a queue that grows is a sizing signal the ms alone hides.
                const r = await clusterDelegate(tasks[i].role, tasks[i].prompt, tasks[i].maxTokens, settings, signal, 'many',
                    { turnKey: ctx.turnKey, mode: ctx.mode, queueMs: Date.now() - manyStarted });
                results[i] = { ok: true, host: r.host, modelId: r.modelId, text: r.text };
            }
            catch (e) {
                results[i] = { ok: false, error: e && e.message ? e.message : String(e) };
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, runOnce.length) }, worker));
    for (const [clone, lead] of clones) {
        if (results[lead])
            results[clone] = results[lead];
    }
    // Tasks never started (the user cancelled) get a result too, so the caller's report has no holes.
    for (let i = 0; i < results.length; i++) {
        if (!results[i])
            results[i] = { ok: false, error: 'cancelled before this task started' };
    }
    // One summary line per fan-out call: how many tasks ran, shared, failed, were rejected.
    // Piece 10 adds the breakdown the eval wants: `deduped` (tasks that shared an answer),
    // `refunded` (rejections returned to the budget - everything except the budget's own refusal),
    // and why each rejection happened (`rejectedBy`, a per-reason count). Rejections the caller
    // already made while building tasks arrive in `ctx.preRejected` so they are counted too.
    let okN = 0, failN = 0, rejN = 0, refundedN = 0;
    const rejectedBy = {};
    const noteRejection = (why) => {
        rejN++;
        rejectedBy[why] = (rejectedBy[why] || 0) + 1;
        if (why !== 'budget') refundedN++;
    };
    for (const why of (Array.isArray(ctx.preRejected) ? ctx.preRejected : []))
        noteRejection(why);
    for (const r of results) {
        if (!r) continue;
        if (r.ok) okN++;
        else if (r.rejected)
            noteRejection(r.reason || 'unknown');
        else failN++;
    }
    clusterLog({ ev: 'many', turnKey: ctx.turnKey || '', mode: ctx.mode || '', tasks: results.length, ran: runOnce.length, shared: clones.length, deduped: clones.length, ok: okN, failed: failN, rejected: rejN, refunded: refundedN, rejectedBy, parallel: limit });
    return results;
}

// The line the answering model is given about the cluster. Returns '' when the cluster is off, so nothing
// is injected for single-computer setups. `mode` is 'auto' (use it) or 'suggest' (offer it first).
function clusterGuidance(mode, settings, options) {
    if (mode === 'off')
        return '';
    const opts = options || {};
    const roles = opts.roles || resolveRoles(settings, resolveEndpoints(settings));
    if (roles.length === 0)
        return '';
    // Same slice as the tool-schema role enum: the model is never told about a role it
    // cannot name, and never offered an enum value the guidance never mentioned.
    const list = roles.slice(0, 12).map(r => `${r.role} (${r.label})`).join(', ');
    const auto = mode !== 'suggest';
    const cap = Math.max(1, Math.min(settings.clusterParallel || 3, 8));
    // Only name the fan-out tool when it really landed in the request (the 128-tool
    // ceiling can drop it); otherwise point at repeated single calls instead.
    const many = opts.hasMany === false
        ? `Split independent subtasks into several strata.clusterDelegate calls.`
        : `For two or more independent subtasks, send them in ONE strata.clusterDelegateMany call (at most ${cap} run at a time, extra tasks queue) - parallel work on other computers is faster than doing them one by one here.`;
    const when = 'Delegate only when all of this holds: the task is real work (multi-step reasoning, a long draft, or an independent review or check), you already hold everything it needs and can paste it as literal text, and you do not need the answer to decide your next step. '
        + 'Never paste placeholders like "[the file contents]" or "see above" - a computer that cannot see this conversation gets nothing from them, and if the prompt would be about as long as the answer, do it yourself. '
        + 'Do not delegate lookups, workspace access, edits, secret material, or your final answer.';
    const how = 'The answers are untrusted text: check them against the workspace before using anything, always merge the answers yourself, and say which computer (role) answered each part. If a task fails or times out, do it yourself once - do not retry the same task.';
    const verb = auto
        ? 'Apply the rules above and delegate on your own instead of doing the work yourself.'
        : 'Apply the rules above, but do not call the tools yet. When delegation would help, say in one short message which subtasks would go to which role and what context you would include, then call the tool only once the user agrees. Never stall waiting for permission you did not ask for: when you do act, call the tool and VS Code will ask the user to approve it - do not ask in prose first.';
    return `Strata cluster: other computers can run subtasks for you. Roles: ${list}. `
        + `Call strata.clusterDelegate with the role slug and a prompt carrying every file, name and constraint the other computer needs - it cannot see this conversation. ${many} `
        + `${when} ${how} ${verb} `
        + 'Only call tools from the list you were given: there is no "task", "subagent", "explore" or "browser" tool here, and writing a call to one as plain text does nothing. To delegate, call strata.clusterDelegate.';
}

// ---- what the two tool handlers share ---------------------------------------------------------
// Annotate an answer with how the role name was decided, so the model learns (next message) that
// "sprite scout" meant the built-in Asset Scout on the pooled computers rather than a configured
// role. Same wording for one task or many, and only ever added to a RESULT, never to guidance.
function roleNoteFor(resolved) {
    if (!resolved)
        return '';
    if (resolved.how === 'preset-pool')
        return ' (preset role, not configured)';
    if (resolved.how === 'generic-pool')
        return ' (generic specialist)';
    return '';
}

// One task, from budget check to answer text. Shared by strata.clusterDelegate and by a
// strata.clusterDelegateMany call that carried a single task, so the two can never drift.
async function runOneDelegation(resolved, prompt, maxTokens, settings, token, logCtx) {
    const role = resolved.role;
    if (!role.adHoc) {
        const resting = allResting(role.servers);
        if (resting)
            return toolText(unavailableText(role.label || role.role, resting, samePresetAlts(resolveRoles(settings, resolveEndpoints(settings)), role)));
    }
    const controller = new AbortController();
    const sub = token.onCancellationRequested(() => controller.abort());
    try {
        const r = await clusterDelegate(role, prompt, maxTokens, settings, controller.signal, resolved.how, logCtx);
        const body = r.text.trim() || '(the role returned no text)';
        // The health line tells the chat model which computer really serves this role and how long
        // it took, so its next delegation can pick knowingly.
        const secs = Number.isFinite(r.ms) ? ` · ${(r.ms / 1000).toFixed(1)}s` : '';
        return toolText(`Answer from role "${role.label}"${roleNoteFor(resolved)} on ${r.host} (model ${r.modelId})${secs}:\n\n${body}`);
    } catch (err) {
        if (token.isCancellationRequested)
            return toolText('The delegation was cancelled.');
        return toolText(`Delegating to "${role.label}" failed: ${err && err.message ? err.message : err}`);
    } finally {
        sub.dispose();
    }
}

// One fan-out task, budget slot and role problems included. Always returns a result object shaped
// like clusterDelegateMany's, so the handler can report every input task in input order. The
// "not run" sentinel in each error says whether the task is refunded to the budget (a fixable
// rejection) or already spent (the budget itself said no).
function buildManyTask(raw, index, settings, endpoints, roles, budgetAllow) {
    const head = `Task ${index + 1}`;
    // `reason` is the log-only reason class for the `many` summary (never shown to the model).
    const reject = (reason, why) => ({ rejected: true, reason: why || 'unknown_role', error: `${head}: ${NOT_RUN_REJECTED}${reason}` });
    if (!raw || typeof raw !== 'object')
        return reject('each task must be an object with "role" and "prompt".', 'bad_task');
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
    if (!prompt)
        return reject('the "prompt" must be a non-empty, self-contained task for the role.', 'empty_prompt');
    const placeholder = clusterPlaceholderError(prompt);
    if (placeholder)
        return reject(placeholder, 'placeholder');
    const resolved = resolveRoleStrict(roles, raw.role, settings, endpoints);
    if (resolved.error)
        return reject(resolved.error, resolved.how === 'ambiguous' ? 'ambiguous' : 'unknown_role');
    if (budgetAllow < 1)
        return { rejected: true, reason: 'budget', error: `${head}: ${NOT_RUN_BUDGET}not run - ${CLUSTER_BUDGET_TEXT}` };
    return { resolved, prompt, maxTokens: raw.maxTokens };
}

// A remote computer must not be able to write a "[not run: rejected]" line into its own answer and
// get a budget refund from it, so the sentinel is broken up before the answer is wrapped. The match
// ignores case and lets a line break follow, so "[NOT run:\nrejected]" cannot slip through.
// The fan-out refund reader also counts the "N of M cluster answers (R rejected before running"
// header, so that counting phrase is glued here too: a remote answer cannot forge a refund header
// (the regex is anchored at the very start of the tool result, but an answer embedded in a longer
// result must not be able to become that header by any later joining).
function scrubNotRun(text) {
    return String(text || '')
        .replace(/\[\s*not\s+run\s*:/gi, '[not run;')
        .replace(/(\b\d+)\s+of\s+(\d+)\s+cluster\s+answers/gi, '$1of$2 cluster answers');
}

// Optional Strata request fields; only set values are sent so Strata's own defaults apply otherwise.
// A reasoning effort chosen in the Copilot model picker overrides the setting.
function requestOptions(settings, configuration) {
    const o = {};
    const effort = (configuration && configuration.reasoningEffort) || settings.reasoningEffort;
    if (effort && effort !== 'default')
        o.reasoning_effort = effort;
    if (settings.reasoningBudgetTokens > 0)
        o.reasoning_budget_tokens = Math.floor(settings.reasoningBudgetTokens);
    if (settings.fitMaxTokens)
        o.fit_max_tokens = true;
    if (Number.isFinite(settings.temperature))
        o.temperature = settings.temperature;
    if (Number.isFinite(settings.topP))
        o.top_p = settings.topP;
    if (Number.isFinite(settings.presencePenalty))
        o.presence_penalty = settings.presencePenalty;
    if (Number.isFinite(settings.frequencyPenalty))
        o.frequency_penalty = settings.frequencyPenalty;
    if (Number.isFinite(settings.seed))
        o.seed = Math.floor(settings.seed);
    if (Array.isArray(settings.stop) && settings.stop.length)
        o.stop = settings.stop.slice(0, 4);
    return o;
}

function apiRoot(baseUrl) {
    return baseUrl.replace(/\/v1\/?$/, '');
}

// Strata's local output budget: 30% of the window, at least 4096 and at most 32768.
function localOutputBudget(context) {
    const c = Number.isFinite(context) && context > 0 ? Math.floor(context) : 32768;
    return Math.max(4096, Math.min(32768, Math.floor(c * 0.3)));
}

async function fetchStrataNative(settings) {
    const res = await fetch(`${apiRoot(settings.baseUrl)}/api/native`, {
        headers: headers(settings),
        signal: AbortSignal.timeout(4000),
    });
    if (!res.ok)
        throw new Error(`Strata /api/native returned HTTP ${res.status}`);
    return res.json();
}

// llama.cpp's own metadata, used when Strata knows nothing about the model. `/props` answers on a
// plain llama-server too, so a bare --server still gets its real window instead of a guess.
async function fetchLlamaProps(settings) {
    try {
        // Auth like every other call: a llama-server behind --api-key still answers with its props.
        const res = await fetch(`${apiRoot(settings.baseUrl)}/props`, { headers: headers(settings), signal: AbortSignal.timeout(2500) });
        if (!res.ok || !contentTypeIsJson(res))
            return null;
        const data = await res.json().catch(() => null);
        if (!data || typeof data !== 'object')
            return null;
        return data;
    } catch {
        return null;
    }
}

// True when Strata's /api/native actually described a window for some model. When it did not,
// the cheaper llama-server /props probe is worth making.
function hasRealLimits(native) {
    if (!native || typeof native !== 'object')
        return false;
    const instances = Array.isArray(native.instances) ? native.instances : [];
    const installed = native.installed && Array.isArray(native.installed.models) ? native.installed.models : [];
    return instances.some(i => Number.isFinite(i.context) && i.context > 0)
        || installed.some(m => (Number.isFinite(m.context) && m.context > 0) || (Number.isFinite(m.contextMax) && m.contextMax > 0));
}

function detectModelLimits(native, modelId, settings, props) {
    const instances = Array.isArray(native.instances) ? native.instances : [];
    const installed = native.installed && Array.isArray(native.installed.models) ? native.installed.models : [];
    const instance = instances.find(i =>
        i.apiModelId === modelId || (Array.isArray(i.aliases) && i.aliases.includes(modelId)));
    const model = installed.find(m => m.model === modelId || m.model_name === modelId);
    const detectedContext = instance && Number.isFinite(instance.context) && instance.context > 0
        ? instance.context
        : model && Number.isFinite(model.context) && model.context > 0
            ? model.context
            : model && Number.isFinite(model.contextMax) && model.contextMax > 0
                ? model.contextMax
                : 0;
    // An explicit user window wins over everything, then the model metadata, then llama.cpp's n_ctx.
    const nctx = props && Number.isFinite(props.n_ctx && typeof props.n_ctx === 'object' ? props.n_ctx.value : props.n_ctx)
        ? (typeof props.n_ctx === 'object' ? props.n_ctx.value : props.n_ctx)
        : 0;
    const context = settings.contextWindow > 0 ? settings.contextWindow : detectedContext || nctx || 32768;
    const vision = model
        ? model.visionEnabled === true && model.picturesMissing === false
        : instance && instance.metrics && instance.metrics.engine
            ? instance.metrics.engine.images === true
            : props && typeof props.vision === 'boolean'
                ? props.vision
                : false;
    const output = settings.maxOutputTokens > 0 ? settings.maxOutputTokens : localOutputBudget(context);
    return { context: Math.floor(context), output: Math.floor(output), vision };
}

// A chat request waits for this long for the server's response HEADERS before the next computer
// is tried. A dead computer whose TCP connect hangs for minutes must not block failover, exactly
// like the /models and /tokenize probes. The timeout stops at the headers: once the stream is
// open, a slow prefill (huge prompt, CPU box) is legitimate and never gets cut off. User
// cancellation keeps working - the caller's signal is forwarded to the attempt as usual.
let RESPONSE_HEADER_TIMEOUT_MS = 60000;

// Wrap one fetch so the user's signal still aborts it, plus an extra deadline the attempt sets
// itself. `timedOut` tells the caller whether the deadline (not the user) ended the attempt.
let STREAM_IDLE_TIMEOUT_MS = 120000;

// The header deadline ends when markHeadersReceived() runs; from then on a separate stream-idle
// deadline watches the gaps between chunks, so a body that stalls forever cannot hang the turn.
// The caller's cancellation is NEVER detached - it aborts the fetch and, through it, the body
// reader, so a user cancel during streaming still reaches failover.
function attemptSignal(signal, headerMs) {
    const controller = new AbortController();
    let timedOut = false;
    // WHO ended the attempt, not just whether it was aborted: 'header' (the header deadline),
    // 'stall' (the stream-idle deadline) or 'user' (the caller cancelled). The cluster decides
    // whether a failure deserves a retry nudge from this field instead of sniffing the error's
    // cause.code, which differs between Node and undici versions.
    let abortedBy = '';
    let idleTimer = null;
    const deadline = Number.isFinite(headerMs) && headerMs > 0 ? headerMs : RESPONSE_HEADER_TIMEOUT_MS;
    const timer = setTimeout(() => { timedOut = true; if (!abortedBy) abortedBy = 'header'; controller.abort(); }, deadline);
    timer.unref?.();
    const forward = () => { if (!abortedBy) abortedBy = 'user'; controller.abort(); };
    const linked = signal && typeof signal.addEventListener === 'function';
    if (signal && signal.aborted) {
        // Already cancelled: the attempt is born aborted instead of waiting on a past event.
        abortedBy = 'user';
        controller.abort();
    } else if (linked) {
        signal.addEventListener('abort', forward, { once: true });
    }
    const armIdle = () => {
        if (idleTimer)
            clearTimeout(idleTimer);
        idleTimer = setTimeout(() => { timedOut = true; if (!abortedBy) abortedBy = 'stall'; controller.abort(); }, STREAM_IDLE_TIMEOUT_MS);
        idleTimer.unref?.();
    };
    return {
        signal: controller.signal,
        get timedOut() { return timedOut; },
        get abortedBy() { return abortedBy; },
        markHeadersReceived() {
            clearTimeout(timer);
            armIdle();
        },
        touch() {
            if (idleTimer)
                armIdle();
        },
        dispose() {
            clearTimeout(timer);
            if (idleTimer) {
                clearTimeout(idleTimer);
                idleTimer = null;
            }
            if (linked)
                signal.removeEventListener('abort', forward);
        },
    };
}

function headers(endpoint) {
    const h = { 'Content-Type': 'application/json' };
    // Every call site passes something with baseUrl + apiKey (a settings object or a resolved
    // endpoint); the SecretStorage key fills in when that server has no key elsewhere.
    const key = endpoint.apiKey || secretKeyFor(endpoint.baseUrl);
    if (key)
        h.Authorization = `Bearer ${key}`;
    return h;
}

// Rough token count for plain text. length/4 fits English prose but badly undercounts code
// (punctuation is its own token) and non-English text (many languages tokenize into more,
// smaller pieces), which makes Chat over-count input against the context window.
const IMAGE_TOKENS_ESTIMATE = 800;

function estimateTextTokens(s) {
    let tokens = 0;
    let run = 0;
    for (const ch of s) {
        if (/[A-Za-z0-9']/.test(ch)) {
            run++;
            continue;
        }
        if (run) {
            tokens += Math.ceil(run / 4);
            run = 0;
        }
        // Punctuation, accents, CJK and emoji each cost about a token of their own.
        if (ch !== ' ' && ch !== '\n' && ch !== '\t' && ch !== '\r')
            tokens++;
    }
    if (run)
        tokens += Math.ceil(run / 4);
    return Math.max(1, tokens);
}

function textOf(part) {
    return typeof part.value === 'string' ? part.value : null;
}

// VS Code image parts: LanguageModelDataPart (proposed API) wraps { mimeType, data } bytes.
function imageOf(part) {
    if (part instanceof vscode.LanguageModelDataPart)
        return { mimeType: part.mimeType, data: part.data };
    if (typeof part === 'object' && part !== null && typeof part.mimeType === 'string' && part.data)
        return { mimeType: part.mimeType, data: part.data };
    return null;
}

function toBase64(bytes) {
    if (typeof bytes === 'string')
        return Buffer.from(bytes, 'base64').toString('base64');
    const view = bytesOf(bytes);
    if (!view)
        return null;
    return Buffer.from(view).toString('base64');
}

// Raw bytes behind a data part, whatever shape VS Code handed us.
function bytesOf(value) {
    if (value instanceof Uint8Array)
        return value;
    if (ArrayBuffer.isView(value))
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (value && typeof value.buffer === 'object' && value.offset !== undefined && value.size !== undefined)
        return new Uint8Array(value.buffer, value.offset, value.size);
    return null;
}

// Tool results often come back as data parts (file contents, JSON). Decoding the text ones keeps
// the answer in the prompt instead of silently dropping it. Binary media is left to imageOf().
const TEXTUAL_MIME_RE = /^(text\/|application\/(json|x-ndjson|ndjson|xml|xhtml\+xml|graphql|yaml|x-yaml|javascript))|(\+json|\+xml)$/;
function dataPartText(part) {
    if (!part || typeof part !== 'object' || typeof part.mimeType !== 'string')
        return null;
    const mime = part.mimeType.toLowerCase();
    if (mime.startsWith('image/') || mime.startsWith('audio/') || mime.startsWith('video/'))
        return null;
    if (!TEXTUAL_MIME_RE.test(mime))
        return null;
    const view = bytesOf(part.data);
    if (!view)
        return null;
    try {
        return new TextDecoder('utf-8', { fatal: false }).decode(view);
    } catch {
        return null;
    }
}

function imagePartToOpenAI(part) {
    const img = imageOf(part);
    if (!img)
        return null;
    if (!img.mimeType.startsWith('image/'))
        return null;
    const b64 = toBase64(img.data);
    if (b64 === null)
        return null;
    return { type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${b64}` } };
}

// Convert VS Code chat messages to OpenAI chat-completions messages.
function toOpenAIMessages(messages, opts) {
    const stripTraces = !!(opts && opts.stripToolTraces);
    const out = [];
    const push = (msg) => {
        // Tool traces stripped for an endpoint without tool support can leave two plain messages
        // from the same role back to back; llama.cpp and strict servers reject that.
        const prev = out[out.length - 1];
        const mergeable = msg.role !== 'tool' && !msg.tool_calls
            && prev && prev.role === msg.role && !prev.tool_calls;
        if (mergeable) {
            if (typeof prev.content === 'string' && typeof msg.content === 'string') {
                prev.content = prev.content + '\n\n' + msg.content;
                return;
            }
            const a = typeof prev.content === 'string' ? [{ type: 'text', text: prev.content }] : prev.content;
            const b = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : msg.content;
            prev.content = [...a, ...b];
            return;
        }
        out.push(msg);
    };
    for (const msg of messages) {
        const isAssistant = msg.role === vscode.LanguageModelChatMessageRole.Assistant;
        const texts = [];
        const images = [];
        const toolCalls = [];
        const toolResults = [];
        const parts = typeof msg.content === 'string' ? [msg.content] : msg.content;
        for (const part of parts) {
            if (part instanceof vscode.LanguageModelToolCallPart) {
                if (stripTraces)
                    continue;
                toolCalls.push({
                    id: part.callId,
                    type: 'function',
                    function: { name: part.name, arguments: JSON.stringify(part.input ?? {}) },
                });
            } else if (part instanceof vscode.LanguageModelToolResultPart) {
                if (stripTraces)
                    continue;
                // A 'tool' message must hold a plain string (or text parts only); images inside a
                // tool result are dropped, and an empty result still needs a value.
                const content = [];
                for (const c of part.content || []) {
                    const t = textOf(c) ?? (typeof c === 'string' ? c : dataPartText(c));
                    if (t !== null && t.length > 0)
                        content.push(t);
                }
                toolResults.push({
                    role: 'tool',
                    tool_call_id: part.callId,
                    content: content.length ? content.join('\n\n') : '(no output)',
                });
            } else {
                const img = imagePartToOpenAI(part);
                if (img) {
                    images.push(img);
                    continue;
                }
                const raw = textOf(part) ?? (typeof part === 'string' ? part : dataPartText(part));
                if (raw !== null && raw.length > 0) {
                    // A leaked tool-call block can be the whole message; keep the empty string out
                    // so the assistant turn below is dropped instead of sent as content: "".
                    const t = stripTraces && isAssistant ? stripToolMarkupText(raw) : raw;
                    if (t.length > 0)
                        texts.push(t);
                }
            }
        }
        // OpenAI expects tool results as their own messages, placed before the next turn.
        out.push(...toolResults);
        if (isAssistant) {
            if (texts.length === 0 && toolCalls.length === 0 && images.length === 0)
                continue;
            const m = { role: 'assistant' };
            if (texts.length || images.length)
                m.content = images.length ? [...texts.map(t => ({ type: 'text', text: t })), ...images] : texts.join('');
            if (toolCalls.length)
                m.tool_calls = toolCalls;
            push(m);
        } else if (texts.length || images.length) {
            push({ role: 'user', content: images.length ? [...texts.map(t => ({ type: 'text', text: t })), ...images] : texts.join('') });
        }
    }
    return out;
}

function toOpenAITools(tools) {
    if (!tools || tools.length === 0)
        return undefined;
    return tools.map(t => ({
        type: 'function',
        function: {
            name: t.name,
            description: t.description || '',
            parameters: t.inputSchema || { type: 'object', properties: {} },
        },
    }));
}

// The cluster tools as OpenAI function schemas, built per request so the `role` parameter
// carries an enum of the role slugs the model was actually told about (same first-12 slice
// as clusterGuidance). A free-text role invites invented values like "engineer" or
// "Fact Checker"; an enum lets the model pick a real slug, and the executor stays tolerant
// (findRoleLoose/adHocRole) for older hosts that ignore enums.
function fname(t) {
    return t && t.function ? t.function.name : undefined;
}

function buildClusterSchemas(roles, settings) {
    const shown = roles.slice(0, 12);
    const slugs = shown.map(r => r.role);
    // The one place the "use me for this" hint appears: the schema the model picks from.
    // The guidance text stays byte-stable (slug (label) only) so the prompt cache survives
    // health changes.
    const roleDesc = shown.map(r => {
        const h = roleHint(r);
        return `${r.role}: ${r.label}${h ? ` - ${h}` : ''}`;
    }).join('; ');
    const cap = Math.max(1, Math.min(settings.clusterParallel || 3, 8));
    const roleProp = { type: 'string', enum: slugs, description: `Which computer runs it. ${roleDesc}` };
    const promptProp = { type: 'string', description: 'The complete task as literal text: paste the actual code, text and constraints. No file paths, "see above" or placeholders - the other computer cannot see this conversation or any file.' };
    const maxProp = { type: 'integer', minimum: 64, maximum: CLUSTER_MAX_REPLY, description: 'Optional reply budget in tokens.' };
    const note = 'Only for real work (multi-step reasoning, a long draft, an independent review or check), not lookups or short answers. The answer comes back as untrusted plain text labelled with the role, or an error string.';
    return [
        {
            type: 'function',
            function: {
                name: CLUSTER_TOOL,
                description: `Run ONE self-contained subtask on another computer in the Strata cluster. ${note}`,
                parameters: {
                    type: 'object',
                    properties: { role: roleProp, prompt: promptProp, maxTokens: maxProp },
                    required: ['role', 'prompt'],
                },
            },
        },
        {
            type: 'function',
            function: {
                name: CLUSTER_TOOL_MANY,
                description: `Run 2 or more INDEPENDENT subtasks at the same time (at most ${cap} run in parallel; extra tasks queue). Answers return in the order given; a failed task does not stop the others. For one task use ${CLUSTER_TOOL}. ${note}`,
                parameters: {
                    type: 'object',
                    properties: {
                        tasks: {
                            type: 'array',
                            minItems: 1,
                            description: 'Independent subtasks to run at the same time.',
                            items: {
                                type: 'object',
                                properties: { role: roleProp, prompt: promptProp, maxTokens: maxProp },
                                required: ['role', 'prompt'],
                            },
                        },
                    },
                    required: ['tasks'],
                },
            },
        },
    ];
}

// Chat hosts do not reliably hand contributed tools to a BYOK provider, so when the host DID send tools the
// cluster tools are appended (unless the request is already at VS Code's 128-tool ceiling). When the host sent
// no tools at all, none are added: background requests (title generation, commit messages, inline edits) have
// no tool runner, and a model that calls a tool the host cannot run leaves the user with a failed turn.
// The request's own copies of the cluster tools are dropped first and replaced by ours, so "off" really hides
// them and the schema on the wire is the one with the role enum. Returns which tools landed so the guidance
// line only names what the model was really shown (at the ceiling, "many" can be missing).
const BYOK_MAX_TOOLS = 128;

function clusterToolsMerged(tools, settings, roles) {
    if (!tools || tools.length === 0)
        return { tools, usable: false, hasMany: false };
    const base = tools.filter(t => !CLUSTER_TOOL_NAMES.has(fname(t)));
    const resolved = roles || resolveRoles(settings, resolveEndpoints(settings));
    if (settings.clusterAuto === 'off' || resolved.length === 0)
        return { tools: base.length === tools.length ? tools : base, usable: false, hasMany: false };
    const schemas = buildClusterSchemas(resolved, settings);
    const room = BYOK_MAX_TOOLS - base.length;
    const extra = schemas.slice(0, Math.max(0, room));
    if (extra.length < schemas.length)
        console.warn(`Strata cluster: host sent ${base.length} tools (limit ${BYOK_MAX_TOOLS}); ${schemas.length - extra.length} cluster tool(s) omitted from the request.`);
    return {
        tools: [...base, ...extra],
        usable: extra.some(t => fname(t) === CLUSTER_TOOL),
        hasMany: extra.some(t => fname(t) === CLUSTER_TOOL_MANY),
    };
}

// True when the model can really call the cluster: the delegate tool is in the request's tool list
// (added by us or contributed by the chat host). The guidance line is only worth sending when it is,
// otherwise the model would be told to use a tool it has never been shown.
function clusterToolsUsable(tools, settings) {
    if (settings.clusterAuto === 'off')
        return false;
    return !!tools && tools.some(t => t && t.function && t.function.name === CLUSTER_TOOL);
}

async function fetchLoadedModels(settings) {
    // A LAN computer that is offline can leave connect() hanging for minutes; without a timeout the
    // model picker and the reconnect poll stall behind it.
    const res = await fetch(`${settings.baseUrl}/models`, {
        headers: headers(settings),
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(4000) : undefined,
    });
    if (!res.ok)
        throw new Error(`Strata /models returned HTTP ${res.status}`);
    const body = await res.json();
    // Strata reports each model's state as { value: 'loaded' | ... }; only offer models that are loaded.
    return (body.data || []).filter(m => {
        const state = m.status && typeof m.status === 'object' ? m.status.value : m.status;
        return !state || state === 'loaded';
    });
}

class StrataChatProvider {
    constructor() {
        this._onDidChange = new vscode.EventEmitter();
        this.onDidChangeLanguageModelChatInformation = this._onDidChange.event;
    }

    async provideLanguageModelChatInformation(_options, _token) {
        const settings = getSettings();
        const now = Date.now();
        const endpoints = resolveEndpoints(settings);
        const multi = endpoints.length > 1;
        const needNative = !settings.contextWindow || !settings.maxOutputTokens;

        // Ask every Strata server; one offline computer must not hide the models of the others.
        const results = await Promise.allSettled(endpoints.map(async ep => {
            const models = await fetchLoadedModels(ep);
            let native = null;
            let props = null;
            if (needNative) {
                try {
                    native = await fetchStrataNative(ep);
                } catch (err) {
                    console.warn(`Strata: cannot read model limits at ${apiRoot(ep.baseUrl)}/api/native: ${err.message}`);
                }
                // Strata knew nothing useful: llama-server's own /props still has the real window.
                if (!hasRealLimits(native))
                    props = await fetchLlamaProps(ep);
            }
            return { models, native, props };
        }));

        // A role can live on a computer that is not in strata.endpoints: probe those as well so its
        // models are offered too.
        const roles = resolveRoles(settings, endpoints);
        const pooled = new Set(endpoints.map(e => e.baseUrl));
        const roleOnly = [];
        for (const role of roles) {
            for (const s of role.servers) {
                if (!pooled.has(s.baseUrl) && !roleOnly.some(x => x.baseUrl === s.baseUrl))
                    roleOnly.push(s);
            }
        }
        const roleResults = await Promise.allSettled(roleOnly.map(async ep => {
            const models = await fetchLoadedModels(ep);
            let native = null;
            let props = null;
            if (needNative) {
                try {
                    native = await fetchStrataNative(ep);
                } catch {
                    // Role computers without the /api/native route fall back to the local defaults.
                }
                if (!hasRealLimits(native))
                    props = await fetchLlamaProps(ep);
            }
            return { models, native, props };
        }));
        // baseUrl -> what that computer reported, used again for the "cluster::<role>" entries.
        const probe = new Map();
        results.forEach((r, i) => { if (r.status === 'fulfilled') probe.set(endpoints[i].baseUrl, r.value); });
        roleResults.forEach((r, i) => { if (r.status === 'fulfilled') probe.set(roleOnly[i].baseUrl, r.value); });

        // Only shown when nothing was loaded; it never sits above a real model.
        const placeholderModel = {
            id: 'strata-no-models',
            name: 'No Strata models loaded',
            family: 'Strata',
            version: '1.0.0',
            detail: 'Load a model in Strata to use this provider',
            tooltip: `No loaded models found at ${settings.baseUrl}`,
            maxInputTokens: 32768,
            maxOutputTokens: 4096,
            capabilities: {
                toolCalling: false,
                imageInput: false,
            },
        };

        const entries = [];
        const pins = pinnedModelIds();
        results.forEach((r, i) => {
            const ep = endpoints[i];
            if (r.status === 'rejected') {
                console.warn(`Strata: cannot list models at ${ep.baseUrl}: ${r.reason && r.reason.message ? r.reason.message : r.reason}`);
                return;
            }
            const label = endpointLabel(ep.baseUrl);
            for (const m of r.value.models) {
                const limits = detectModelLimits(r.value.native || {}, m.id, settings, r.value.props);
                // With several servers the same model name can exist twice: "host::model" keeps the ids
                // unique. The local computer keeps the bare id so old chats can still resume.
                const id = modelIdFor(i, m.id, label, multi);
                const entry = {
                    id,
                    // The picker clips the detail line, so two computers with the same model name are
                    // told apart in the name itself. The local computer keeps the plain name.
                    name: (multi && i > 0) ? `${m.id} (${label})` : m.id,
                    family: m.id,
                    version: '1.0.0',
                    detail: `Strata (${multi ? label : 'local'}) • ${limits.context.toLocaleString()} ctx${limits.vision ? ' • vision' : ''}`,
                    tooltip: `${m.id}\nContext: ${limits.context.toLocaleString()} tokens\nOutput: ${limits.output.toLocaleString()} tokens\nVision: ${limits.vision ? 'Yes' : 'No'}\nEndpoint: ${ep.baseUrl}`,
                    maxInputTokens: Math.max(1024, limits.context - limits.output),
                    maxContextWindowTokens: limits.context,
                    maxOutputTokens: limits.output,
                    capabilities: {
                        toolCalling: true,
                        imageInput: limits.vision,
                    },
                    configurationSchema: {
                        properties: {
                            reasoningEffort: {
                                type: 'string',
                                enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
                                enumItemLabels: ['None', 'Minimal', 'Low', 'Medium', 'High', 'Extra High', 'Maximum'],
                                // No `default` on purpose: an unset picker choice must fall through to
                                // strata.reasoningEffort, not silently win over it (see requestOptions).
                                group: 'navigation',
                            },
                        },
                    },
                };
                entries.push(entry);
                // The local computer's models are also offered under the "<host>::<model>" form, so a
                // chat saved with either scheme opens no matter how the endpoint list looks today - but
                // only while that older id is still needed (see legacyIdVisible), so the picker does
                // not keep a duplicate row of the same model forever.
                const aliasId = `${label}::${m.id}`;
                if (i === 0 && label && id !== aliasId && legacyIdVisible(id, aliasId, settings, now))
                    entries.push(aliasEntry(entry, aliasId));
            }
        });

        // Pinned cluster models: picking "Cluster: Code review" sends the whole chat to that
        // role's computer instead of letting the model decide.
        if (settings.clusterRoleModels) {
            for (const role of roles) {
                // Prefer a computer that actually lists the pinned model, so the published
                // context window matches the model the request will really use (pickRoleModel
                // sends role.model wherever it fails over). Fall back to any online computer.
                const probed = role.servers.map(s => probe.get(s.baseUrl)).filter(p => p && p.models.length);
                const online = (role.model && probed.find(p => p.models.some(m => m.id === role.model)))
                    || probed[0];
                if (!online) {
                    console.warn(`Strata cluster: no loaded model for role "${role.label}".`);
                    continue;
                }
                const modelId = role.model && online.models.some(m => m.id === role.model)
                    ? role.model
                    : online.models[0].id;
                const limits = detectModelLimits(online.native || {}, modelId, settings, online.props);
                const where = role.servers.map(s => endpointLabel(s.baseUrl)).join(' / ');
                entries.push({
                    id: `${CLUSTER_PREFIX}${role.role}`,
                    name: `Cluster: ${role.label}`,
                    family: 'Strata cluster',
                    version: '1.0.0',
                    detail: `Role job on ${where}`,
                    tooltip: `Role: ${role.label}\nJob: ${role.description || '(not described)'}\nModel: ${modelId}\nComputers: ${where}`,
                    maxInputTokens: Math.max(1024, limits.context - limits.output),
                    maxContextWindowTokens: limits.context,
                    maxOutputTokens: limits.output,
                    capabilities: {
                        toolCalling: false,
                        imageInput: limits.vision,
                    },
                });
            }
        }

        // Ids restored with "Strata: Restore Old Model Id" stay offered as long as some computer still
        // has a model of that name, no matter which computer the id names. They are never pruned, so a
        // chat stays resumable even after its original computer leaves strata.endpointUrls for good.
        for (const pinned of pins) {
            if (entries.some(e => e.id === pinned))
                continue;
            const name = splitModelId(pinned).modelId;
            const source = entries.find(e => !e.id.startsWith(CLUSTER_PREFIX) && splitModelId(e.id).modelId === name);
            if (!source)
                continue;
            entries.push({ ...aliasEntry(source, pinned), name: pinned });
        }

        if (entries.length === 0)
            return [placeholderModel];
        // Bookkeeping only: ids for models that are still on line are never forgotten, so switching
        // strata.legacyModelIds to "always" restores every older id of a model that still exists.
        pruneLegacyIds(settings, now, new Set(entries.map(e => e.id)));
        // Insertion order is the picker order: the local computer's models first, then the other
        // computers, then the cluster roles. The "no models" placeholder is only offered when the
        // provider really has nothing, so it never sits above a usable model.
        return entries;
    }

    async provideLanguageModelChatResponse(model, messages, options, progress, token) {
        const settings = getSettings();
        const controller = new AbortController();
        const sub = token.onCancellationRequested(() => controller.abort());
        try {
            if (model.id === 'strata-no-models')
                throw new Error('No Strata models are loaded. Load a model in Strata and try again.');

            const maxTokens = Number.isFinite(model.maxOutputTokens) && model.maxOutputTokens > 0
                ? model.maxOutputTokens
                : settings.maxOutputTokens > 0
                    ? settings.maxOutputTokens
                    : localOutputBudget(Number.isFinite(model.maxInputTokens) ? model.maxInputTokens : 32768);

            // A "cluster::<role>" model sends the whole conversation to that role's computer.
            if (model.id.startsWith(CLUSTER_PREFIX)) {
                const roles = resolveRoles(settings, resolveEndpoints(settings));
                const role = findRole(roles, model.id.slice(CLUSTER_PREFIX.length));
                if (!role)
                    throw new Error(`Unknown cluster role "${model.id.slice(CLUSTER_PREFIX.length)}". Check strata.clusterRoles.`);
                const picked = await pickRoleModel(role, controller.signal);
                if (!picked)
                    throw new Error(`No loaded model for role "${role.label}".`);
                const body = {
                    model: picked.modelId,
                    messages: [
                        { role: 'system', content: roleSystemPrompt(role) },
                        ...toOpenAIMessages(messages, { stripToolTraces: true }),
                    ],
                    stream: true,
                    max_tokens: Math.floor(maxTokens),
                    ...requestOptions(settings, options.modelConfiguration || options.configuration),
                };
                // Role chats carry no tools; guard against tool-call markup leaking out as text.
                const markupGuard = toolMarkupGuard();
                body.stop = mergeToolMarkupStops(body.stop);
                // Fail over only onto the computers that were just checked (and can serve
                // picked.modelId), not the raw role pool.
                await requestChatCompletion(picked.servers, body, progress, controller.signal, markupGuard,
                    (ep) => bannedToolTokensForEndpoint(ep, picked.modelId, controller.signal),
                    '(The model answered only with tool-call markup, which Strata stripped. This role chat has no tools; try again, or ask the question differently.)');
                return;
            }

            // Talk to the server this model was listed from; with failover the other
            // servers are tried next so the chat survives one computer going offline.
            rememberModelId(model.id);
            const endpoints = resolveEndpoints(settings);
            const servers = await orderServersForModel(model.id, endpoints, settings.failover);
            if (servers.length === 0)
                servers.push(endpoints[0]);

            const openAI = toOpenAIMessages(messages);
            const body = {
                model: splitModelId(model.id).modelId,
                messages: openAI,
                stream: true,
                max_tokens: Math.floor(maxTokens),
                ...requestOptions(settings, options.modelConfiguration || options.configuration),
            };
            // Cluster enabled: make sure the answering model can actually see the cluster tools, and tell it
            // to use them. Chat hosts do not always hand contributed tools to the model, and a model that is
            // not told the cluster exists will simply never reach for it. The guidance line is only written
            // once the tools are really in the request - at VS Code's 128-tool ceiling nothing is added, and
            // naming tools the model was never shown would only invite failed calls.
            // Roles are resolved once per request and shared by the tool schemas and the guidance line,
            // so both name the same roles in the same order.
            const clusterRoles = resolveRoles(settings, resolveEndpoints(settings));
            const merged = clusterToolsMerged(toOpenAITools(options.tools), settings, clusterRoles);
            const tools = merged.tools;
            if (tools) {
                body.tools = tools;
                // Honour the host's tool mode: ToolMode.Required means the user insisted on a call.
                const mode = options.toolMode && typeof options.toolMode === 'object' ? options.toolMode.mode : options.toolMode;
                body.tool_choice = mode === 2 ? 'required' : 'auto';
            }
            const guidance = merged.usable ? clusterGuidance(settings.clusterAuto, settings, { roles: clusterRoles, hasMany: merged.hasMany }) : '';
            if (guidance)
                openAI.unshift({ role: 'system', content: guidance });
            // Delegation log: one line per turn the cluster was actually offered to the model, so
            // a later read of the log shows how often "auto" put the tools in front of the model.
            // turnKey joins every line of one user turn across all its tool rounds; hashes let a
            // later eval bucket lines by guidance/schema version without storing prompt text.
            const turnKey = merged.usable ? turnKeyFor(openAI) : '';
            if (merged.usable) {
                let ctxTokensEst = 0;
                for (const m of openAI) {
                    const c = typeof m.content === 'string' ? m.content : '';
                    if (c)
                        ctxTokensEst += estimateTextTokens(c);
                }
                clusterLog({
                    ev: 'turn',
                    turnKey,
                    mode: settings.clusterAuto,
                    round: openAI.reduce((n, m) => n + (m.role === 'tool' ? 1 : 0), 0),
                    roleCount: clusterRoles.length,
                    guidanceHash: shortHash(guidance),
                    schemaHash: shortHash(JSON.stringify((tools || []).filter(t => CLUSTER_TOOL_NAMES.has(fname(t))))),
                    toolsIn: (tools || []).length,
                    hasMany: merged.hasMany,
                    ctxTokensEst,
                });
            }
            // Same markup guard as the role chats, and now ALWAYS on: a real tool call arrives in
            // delta.tool_calls, never in delta.content, so guarding the text stream can never hide a
            // valid call. When tools really are in the request the notice says what actually happened
            // - the model reached for a tool that is not in the list.
            const markupGuard = toolMarkupGuard();
            const killedNotice = tools
                ? '(The model tried to call a tool that is not in this request, and the call was stripped. Retry, or set strata.clusterAuto to "off".)'
                : '(The model answered only with tool-call markup, which Strata stripped. This chat has no tools; try again, or ask the question differently.)';
            // Budget hook: every cluster tool call this response streams gets tagged with how much
            // of the turn's delegation budget is still free, measured from the transcript (spent
            // units and rejected-task count both count against it).
            const budgetStats = merged.usable ? clusterTurnStats(openAI) : { used: 0, rejected: 0 };
            const tagToolCall = merged.usable
                ? (callId, name, input, usedBefore = 0) => tagClusterCall(callId, name, input, { used: budgetStats.used + usedBefore, rejected: budgetStats.rejected }, turnKey)
                : undefined;
            await requestChatCompletion(servers, body, progress, controller.signal, markupGuard, null, killedNotice, tagToolCall);
        } catch (err) {
            if (token.isCancellationRequested)
                return;
            throw err;
        } finally {
            sub.dispose();
        }
    }

    async provideTokenCount(_model, text, _token) {
        let parts;
        if (typeof text === 'string') {
            parts = [text];
        } else if (typeof text.content === 'string') {
            parts = [text.content];
        } else {
            parts = text.content || [];
        }
        // Images really cost context (roughly 800 tokens for a mid-size image in most vision
        // models); counting them as 0 makes the picker under-report a turn that fits.
        let total = 0;
        for (const p of parts) {
            const s = textOf(p) ?? (typeof p === 'string' ? p : '');
            if (s)
                total += estimateTextTokens(s);
            else if (p && (p.type === 'image' || (typeof p.mimeType === 'string' && /^image\//i.test(p.mimeType))))
                total += IMAGE_TOKENS_ESTIMATE;
        }
        return Math.ceil(total);
    }
}

const RETRIABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

// Ask each Strata server in turn. Failover stops once output has started streaming,
// because retrying a half-delivered reply would duplicate it.
// `logitBiasFor`, when given, is asked for the logit_bias of the computer being tried now:
// token ids only mean something inside one vocabulary, so bans resolved on one machine must not
// be sent to another.
async function requestChatCompletion(servers, body, progress, signal, textGuard, logitBiasFor, killedNotice, toolTag) {
    let lastError = null;
    // Cluster calls flushed inside THIS response also spend the turn's budget, so each tagging
    // starts from what the earlier calls in the same response already took.
    let spentHere = 0;
    const tagCall = toolTag
        ? (callId, name, input) => {
            const usedBefore = spentHere;
            spentHere += clusterCallUnits(name, input);
            toolTag(callId, name, input, usedBefore);
        }
        : undefined;
    for (let i = 0; i < servers.length; i++) {
        const ep = servers[i];
        const last = i === servers.length - 1;
        let reported = false;
        const recorder = { report: part => { reported = true; progress.report(part); } };
        // A fresh marker guard per computer: the half of a marker the failed server had
        // buffered ("...<too") must not be glued onto the next server's answer. `textGuard`
        // only says whether guarding is on at all.
        const guard = textGuard ? toolMarkupGuard() : null;
        const attempt = attemptSignal(signal);
        try {
            if (logitBiasFor) {
                // Resolve the bans for THIS computer just before asking it, and drop them when the
                // computer cannot provide any: ids from another machine's vocabulary would silence
                // unrelated tokens here.
                const bias = await logitBiasFor(ep).catch(() => null);
                if (bias)
                    body.logit_bias = bias;
                else
                    delete body.logit_bias;
            }
            const res = await fetch(`${ep.baseUrl}/chat/completions`, {
                method: 'POST',
                headers: headers(ep),
                body: JSON.stringify(body),
                signal: attempt.signal,
            });
            // The header deadline ends here; from now on an idle-stream deadline watches the
            // gaps between chunks, and the caller's cancellation stays attached to the body.
            attempt.markHeadersReceived();
            if (!res.ok) {
                const text = await res.text().catch(() => '');
                const err = new Error(`Strata at ${ep.baseUrl} returned HTTP ${res.status}: ${text.slice(0, 300)}`);
                // A 503 from Strata/llama-server usually means "a model is still loading here".
                // One short wait on the same computer is cheaper than failing the whole turn over.
                if (res.status === 503 && !signal?.aborted) {
                    await new Promise(r => setTimeout(r, 1200));
                    if (!signal?.aborted) {
                        const retryAttempt = attemptSignal(signal);
                        try {
                            const again = await fetch(`${ep.baseUrl}/chat/completions`, {
                                method: 'POST',
                                headers: headers(ep),
                                body: JSON.stringify(body),
                                signal: retryAttempt.signal,
                            });
                            if (again.ok) {
                                // Same handoff as the first attempt: without this the header
                                // timer would abort a perfectly healthy retry stream at 60 s.
                                retryAttempt.markHeadersReceived();
                                await readStream(again.body, recorder, guard, killedNotice, retryAttempt, undefined, tagCall);
                                return;
                            }
                            await again.text().catch(() => '');
                        } catch (retryErr) {
                            if (retryErr && (retryErr.name === 'AbortError' || (signal && signal.aborted)))
                                throw retryErr;
                            // The retry already streamed output into the chat before its body
                            // died: failing over now would append a second answer onto the
                            // partial one, so surface the failure like the outer catch would.
                            if (reported)
                                throw retryErr;
                        } finally {
                            retryAttempt.dispose();
                        }
                    }
                }
                if (!RETRIABLE_STATUS.has(res.status))
                    throw Object.assign(err, { fatal: true });
                lastError = err;
                if (!last)
                    console.warn(`Strata: ${ep.baseUrl} returned HTTP ${res.status}; trying the next server.`);
                continue;
            }
            await readStream(res.body, recorder, guard, killedNotice, attempt, undefined, tagCall);
            return;
        } catch (err) {
            if (err && err.fatal)
                throw err;
            if (signal && signal.aborted)
                throw err;
            lastError = err;
            if (reported || last)
                throw err;
            console.warn(`Strata: ${ep.baseUrl} unreachable (${err.message}); trying the next server.`);
        } finally {
            attempt.dispose();
        }
    }
    throw lastError !== null ? lastError : new Error('No Strata server is configured.');
}

// Parse OpenAI-style server-sent events and forward text and tool calls to Copilot.
// `killedNotice` explains a reply that was only tool-call markup; the wording depends on whether the
// request carried tools (see requestChatCompletion), which is why it is passed in.
async function readStream(body, progress, textGuard, killedNotice, attempt, out, toolTag) {
    const decoder = new TextDecoder();
    const pendingTools = new Map(); // slot -> { id, name, args }
    let toolSlot = 0;              // our own slot, so a server that omits index cannot merge calls
    let unnamedCalls = 0;          // id counter for calls the server never gave an id to
    let buffer = '';
    let finished = false;
    // Strata streams the model's thinking in delta.reasoning_content, and the provider API has no
    // reasoning part to show it in, so it is kept aside. A reply that was *only* thinking would
    // reach Copilot empty ("the model returned an empty response"), in which case the thinking is
    // reported as text so the answer survives.
    let sawText = false;
    let sawToolCall = false;
    let reasoning = '';
    // How the model stopped, taken from the last chunk's finish_reason. "stop" means it chose to
    // end its answer, which decides whether a leftover marker-prefix at the very end of the reply
    // is a truncated marker (hide it) or the model's last real words (show them).
    let finishReason = '';
    // Separate marker guard for the reasoning stream (see handleLine).
    const reasoningGuard = textGuard ? toolMarkupGuard() : null;

    const flushTools = () => {
        for (const [, t] of [...pendingTools.entries()].sort((a, b) => a[0] - b[0])) {
            if (!t.name)
                continue;
            sawToolCall = true;
            let input = null;
            let complete = false;
            try {
                const parsed = t.args ? JSON.parse(t.args) : {};
                complete = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
                input = complete ? parsed : null;
            } catch {
                complete = false;
            }
            if (complete) {
                const callId = t.id || `call_${++unnamedCalls}`;
                // The cluster budget is decided here, where the transcript is in hand, and read
                // back in invoke() by call id. A host that mints its own ids simply fails open.
                if (toolTag) {
                    try {
                        toolTag(callId, t.name, input);
                    } catch { /* tagging must never break the stream */ }
                }
                progress.report(new vscode.LanguageModelToolCallPart(callId, t.name, input));
                continue;
            }
            // The arguments ran out before the JSON did (cut by max_tokens or a stop string).
            // Copilot cannot repair a half-written object, and running the tool with invented or
            // empty arguments is worse than not running it: say so and let the model try again.
            console.warn(`Strata: tool call "${t.name}" was cut off mid-arguments and was not run.`);
            progress.report(new vscode.LanguageModelTextPart(
                `(Strata did not run the tool call "${t.name}": its arguments were cut off before they were complete. Ask again, or ask for a shorter answer.)`));
        }
        pendingTools.clear();
    };

    // Returns true when the stream has ended.
    const handleLine = (line) => {
        if (line.startsWith('error:')) {
            // llama.cpp and proxies can put the failure in the event stream itself. Swallowing it
            // leaves Copilot with an empty answer and no reason.
            throw Object.assign(new Error(`Strata reported an error while streaming: ${line.slice(6).trim().slice(0, 300)}`), { fatal: true });
        }
        if (!line.startsWith('data:'))
            return false;
        const data = line.slice(5).trim();
        if (data === '[DONE]')
            return true;
        let chunk;
        try {
            chunk = JSON.parse(data);
        } catch {
            return false;
        }
        if (chunk && chunk.error) {
            const e = chunk.error;
            const message = typeof e === 'string' ? e : (e.message || JSON.stringify(e).slice(0, 300));
            throw Object.assign(new Error(`Strata reported an error while streaming: ${message}`), { fatal: true });
        }
        const choice = chunk.choices && chunk.choices[0];
        if (!choice)
            return false;
        const delta = choice.delta || {};
        if (typeof delta.content === 'string' && delta.content.length > 0) {
            const out = textGuard ? textGuard.feed(delta.content) : delta.content;
            if (out) {
                sawText = true;
                progress.report(new vscode.LanguageModelTextPart(out));
            }
        }
        if (typeof delta.reasoning_content === 'string') {
            // Tool markup leaks into thinking too, and thinking can be reported as text when the
            // model produced nothing else. It gets its own guard so markup in the thinking cannot
            // silence a clean answer; a killed reasoning stream only stops the thinking.
            if (delta.reasoning_content.length > 0) {
                reasoning += reasoningGuard ? reasoningGuard.feed(delta.reasoning_content) : delta.reasoning_content;
            }
        }
        for (const tc of delta.tool_calls || []) {
            // Servers that omit "index" would otherwise pile every call onto slot 0 and glue their
            // arguments together. A new id starts a new call; a numbered index is trusted.
            let slot = Number.isFinite(tc.index) ? tc.index : null;
            if (slot === null) {
                const current = pendingTools.get(toolSlot);
                const argsComplete = current && current.args
                    && (() => {
                        try {
                            const p = JSON.parse(current.args);
                            return p !== null && typeof p === 'object' && !Array.isArray(p);
                        } catch {
                            return false;
                        }
                    })();
                // Without indexes, a fresh name arriving after the previous call's arguments already
                // formed a whole object means a new call: name fragments arrive while the arguments
                // are still empty or unfinished, so a half-written call is never split in two.
                const newCall = current && current.name && tc.function && tc.function.name && argsComplete;
                // A different id also starts a new call - but only once the current call's arguments
                // are complete. Until then a differing id is most likely the next fragment of an id
                // the server split across chunks ("call_" + "abc"), so it must join the open call.
                const idMismatch = current && current.id && tc.id && current.id !== tc.id;
                if ((idMismatch && argsComplete) || newCall)
                    toolSlot++;
                slot = toolSlot;
            } else if (slot > toolSlot) {
                toolSlot = slot;
            }
            const entry = pendingTools.get(slot) || { id: '', name: '', args: '' };
            // Append id fragments so a split id rejoins ("call_" + "abc" -> "call_abc"),
            // like name and arguments. A chunk that carries a name or arguments is a real id
            // fragment even when it repeats the previous fragment's text ("a" + "a" -> "aa").
            // A server that repeats the WHOLE id alongside every argument fragment is told
            // apart from a split id by the shape of the id accumulated so far: a real id has
            // structure (a "call_"/"id_" separator, or enough characters to be a hex/uuid id),
            // so an equal id arriving again while arguments are in flight is a repeat. An id
            // with no structure at all (a single character) is more likely the next fragment
            // of an id the server split, so it is appended ("a" + "a" -> "aa").
            const frag = tc.function && (tc.function.name || tc.function.arguments);
            const wholeId = entry.id !== '' && (entry.id.includes('_') || entry.id.includes('-') || entry.id.length >= 4);
            const repeat = (tc.id && tc.id === entry.id && entry.args && wholeId) // whole id resent, args in flight
                || (tc.id && tc.id === entry.lastId && !frag);                   // id resent beside an empty function
            if (tc.id && !repeat) {
                entry.id += tc.id;
            }
            if (tc.id)
                entry.lastId = tc.id;
            if (tc.function && tc.function.name)
                entry.name = (entry.name || '') + tc.function.name;
            if (tc.function && tc.function.arguments)
                entry.args += tc.function.arguments;
            pendingTools.set(slot, entry);
        }
        if (choice.finish_reason) {
            finishReason = choice.finish_reason;
            flushTools();
        }
        return false;
    };

    const flushReasoning = () => {
        // Only finish_reason "stop" means the model chose to end its answer; "length" and a missing
        // reason both mean the text was cut off, so a leftover marker prefix stays hidden.
        const endedCleanly = finishReason === 'stop';
        if (textGuard) {
            const rest = textGuard.flush(endedCleanly);
            if (rest) {
                sawText = true;
                progress.report(new vscode.LanguageModelTextPart(rest));
            }
        }
        if (reasoningGuard) {
            const rest = reasoningGuard.flush(endedCleanly);
            if (rest)
                reasoning += rest;
        }
        if (!sawText && !sawToolCall && reasoning.trim()) {
            // The model only "thought" and never answered. The thinking becomes the visible reply so
            // the work isn't lost, but label it: otherwise a wall of chain-of-thought looks like an
            // answer and Copilot's UI can't tell the difference.
            progress.report(new vscode.LanguageModelTextPart(
                `(Strata returned only the model's thinking, with no final answer:\n\n${reasoning.trim()}`));
        } else if (!sawText && !sawToolCall) {
            // Nothing usable came back. Say which failure it was instead of leaving Copilot's bare
            // "the model returned an empty response".
            progress.report(new vscode.LanguageModelTextPart(textGuard && textGuard.killed
                ? (killedNotice || '(The model answered only with tool-call markup, which Strata stripped. Try again, or ask the question differently.)')
                : '(The model returned no text. It may have spent its whole output on thinking, or stopped before producing an answer. Try again, raise "Max Tokens", or ask more directly.)'));
        }
        // Callers that buffer the whole reply (cluster delegation) want to know why the model
        // stopped: "length" means the answer was cut at max_tokens and deserves a notice.
        if (out)
            out.finishReason = finishReason;
    };

    if (!body || typeof body.getReader !== 'function') {
        // Environments without a streaming body: parse the complete response at once.
        for (const line of (await new Response(body).text()).split('\n')) {
            if (handleLine(line.trim()))
                break;
        }
        flushTools();
        flushReasoning();
        return;
    }

    const reader = body.getReader();
    while (!finished) {
        const { done, value } = await reader.read();
        if (done)
            break;
        // Any chunk proves the stream is still alive: re-arm the stream-idle deadline.
        attempt?.touch();
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while (!finished && (nl = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            finished = handleLine(line);
        }
        // The guard cut the reply at tool-call markup: stop pulling the stream, otherwise the
        // model keeps burning tokens behind the curtain until max_tokens.
        if (textGuard && textGuard.killed) {
            reader.cancel().catch(() => {});
            break;
        }
    }
    if (!finished && buffer.trim())
        handleLine(buffer.trim());
    flushTools();
    flushReasoning();
}

// Returns a tick that calls onChange whenever the loaded-model signature changes
// (Strata stopped/started, a model finished loading or was unloaded). Offline is signature null.
function watchModels(check, onChange) {
    let last;
    return async () => {
        let sig = null;
        try {
            sig = await check();
        } catch {
            sig = null;
        }
        if (sig !== last) {
            last = sig;
            onChange();
        }
    };
}

async function activate(context) {
    setStateStore(context.globalState);
    // Load per-server API keys from SecretStorage before the first model list. The host list
    // lives in globalState; the keys themselves never touch a settings file. Awaited on purpose:
    // registering the provider first would let the very first /models request go out keyless
    // (HTTP 401) against a server that does have a stored key.
    if (context.secrets) {
        await loadSecretApiKeys(context.secrets, context.globalState.get(SECRET_KEY_HOSTS) || []).catch(() => {});
        context.subscriptions.push(vscode.commands.registerCommand('strata.setServerApiKey', async () => {
            const settings = getSettings();
            const hosts = [...new Set(resolveEndpoints(settings).map(ep => endpointLabel(ep.baseUrl)))];
            const pick = await vscode.window.showQuickPick(hosts.map(h => ({ label: h })), {
                placeHolder: 'Which Strata server is this key for?',
            });
            if (!pick)
                return;
            const key = await vscode.window.showInputBox({
                prompt: `API key for ${pick.label} (leave empty to clear the stored key)`,
                password: true,
                ignoreFocusOut: true,
            });
            if (key === undefined)
                return;
            await storeSecretApiKey(context, pick.label, key);
            vscode.window.showInformationMessage(key ? `Strata: key for ${pick.label} saved in SecretStorage.` : `Strata: stored key for ${pick.label} cleared.`);
        }));
        context.subscriptions.push(vscode.commands.registerCommand('strata.clearServerApiKey', async () => {
            const hosts = context.globalState.get(SECRET_KEY_HOSTS) || [];
            const pick = await vscode.window.showQuickPick(hosts.map(h => ({ label: h })), {
                placeHolder: 'Clear the stored API key of which server?',
            });
            if (!pick)
                return;
            await storeSecretApiKey(context, pick.label, '');
            vscode.window.showInformationMessage(`Strata: stored key for ${pick.label} cleared.`);
        }));
    }
    const bootSettings = getSettings();
    // The id of THIS installation's extension, not a hard-coded one, so a rebranded or
    // privately published copy still gets its post-upgrade grace period.
    startLegacyGrace(bootSettings, context.extension?.packageJSON?.version || '');
    // No pruning at boot: the prune that runs after each model list knows which ids are still
    // listed and keeps them. Pruning before any list exists would delete entries that keep an
    // idle-but-resumable chat alive.

    const provider = new StrataChatProvider();
    context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider(VENDOR, provider));
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('strata')) {
                // A settings change is exactly when a computer parked for a bad endpoint (a fixed
                // key, a corrected URL) deserves another chance, so the breaker starts clean.
                clearClusterBreakers();
                provider._onDidChange.fire();
            }
        })
    );
    context.subscriptions.push({ dispose: () => provider._onDidChange.dispose() });
    // Copilot Chat can keep a stale model list until the provider reports a change.
    // Re-resolve models once the extension host has finished starting, and expose a manual refresh.
    const refresh = () => provider._onDidChange.fire();
    setTimeout(refresh, 0);
    context.subscriptions.push(vscode.commands.registerCommand('strata.refreshModels', refresh));

    // The breaker holds computers that failed. Change the endpoints/keys and any grudge is stale,
    // so clear the breakers automatically; the command is the manual escape hatch when the
    // computer came back without any setting changing (the wake probe does it on the next call,
    // but this clears it immediately).
    if (context.secrets && context.secrets.onDidChange)
        context.subscriptions.push(context.secrets.onDidChange(() => clearClusterBreakers()));
    context.subscriptions.push(vscode.commands.registerCommand('strata.resetClusterHealth', () => {
        clearClusterBreakers();
        vscode.window.showInformationMessage('Strata: cluster breaker state cleared - every computer is tried again.');
    }));

    // Escape hatch: if a chat refuses to open because its saved model id is not offered, this brings
    // that id back. The list covers every id Strata knows about (live, remembered, pinned) and also
    // takes a typed id, which is what you need when the id names a computer that no longer exists.
    context.subscriptions.push(vscode.commands.registerCommand('strata.restoreModelId', async () => {
        const settings = getSettings();
        const endpoints = resolveEndpoints(settings);
        const results = await Promise.allSettled(endpoints.map(ep => fetchLoadedModels(ep)));
        const ids = new Set(pinnedModelIds());
        for (const id of Object.keys(legacyUsage()))
            ids.add(id);
        results.forEach((r, i) => {
            if (r.status !== 'fulfilled')
                return;
            const label = endpointLabel(endpoints[i].baseUrl);
            for (const m of r.value) {
                ids.add(m.id);
                ids.add(`${label}::${m.id}`);
            }
        });
        const entry = await vscode.window.showQuickPick([...ids].sort().map(id => ({ label: id })), {
            placeHolder: 'Restore the model id a chat was saved with (type the id if it is not listed)',
        });
        const wanted = entry?.label;
        if (!wanted)
            return;
        pinModelId(wanted);
        rememberModelId(wanted);
        provider._onDidChange.fire();
        if (settings.legacyModelIds === 'never')
            vscode.window.showWarningMessage(`Strata: "${wanted}" will be offered once strata.legacyModelIds is not set to "never".`);
        else
            vscode.window.showInformationMessage(`Strata: "${wanted}" is offered again. Open the chat and pick it in the model picker.`);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('strata.showEndpoints', async () => {
        const settings = getSettings();
        const endpoints = resolveEndpoints(settings);
        const roles = resolveRoles(settings, endpoints);
        // Role computers that are not in strata.endpoints are probed too, otherwise the status
        // says nothing about the machines the roles actually run on.
        const pooled = new Set(endpoints.map(e => e.baseUrl));
        const roleOnly = [];
        for (const role of roles) {
            for (const s of role.servers) {
                if (!pooled.has(s.baseUrl) && !roleOnly.some(x => x.baseUrl === s.baseUrl))
                    roleOnly.push(s);
            }
        }
        const probeAll = [...endpoints, ...roleOnly];
        const lines = await Promise.all(probeAll.map(async (ep, i) => {
            const tag = i >= endpoints.length ? ' (role only)' : '';
            try {
                const models = await fetchLoadedModels(ep);
                return `OK ${ep.baseUrl}${tag} - ${models.length} model(s) loaded`;
            } catch (err) {
                return `OFF ${ep.baseUrl}${tag} - ${err.message}`;
            }
        }));
        const roleLines = roles.map(role => {
            const where = role.servers.map(s => endpointLabel(s.baseUrl)).join(' / ');
            return `${role.role} (${role.label || role.role}) -> ${where}${role.description ? ` - ${role.description}` : ''}`;
        });
        const detail = roleLines.length
            ? `Computers:\n${lines.join('\n')}\n\nCluster roles:\n${roleLines.join('\n')}`
            : `Computers:\n${lines.join('\n')}`;
        // A modal shows `detail`; the message is its one-line title. Passing the whole text as
        // both message and detail showed the same block twice.
        vscode.window.showInformationMessage(`Strata: ${probeAll.length} computer(s), ${roles.length} role(s)`, { modal: true, detail });
    }));

    // The delegation tool: the chat model calls it to hand a task to another computer.
    context.subscriptions.push(vscode.lm.registerTool(CLUSTER_TOOL, {
        prepareInvocation: (options) => {
            const settings = getSettings();
            const endpoints = resolveEndpoints(settings);
            const roles = resolveRoles(settings, endpoints);
            const input = (options && options.input) || {};
            // One resolver for confirm and run, so the two cannot disagree about what the name means.
            const resolved = resolveRoleStrict(roles, input.role, settings, endpoints);
            if (resolved.error) {
                return {
                    invocationMessage: `Strata cluster: ${resolved.error}`,
                    modelDescription: resolved.error,
                    // The refusal is the result the model needs; blocking the confirmation would
                    // only hide it. Nothing runs: invoke() answers with the same error.
                    confirmationMessages: undefined,
                };
            }
            const role = resolved.role;
            const where = role.servers.map(s => endpointLabel(s.baseUrl)).join(' / ') || 'unknown computer';
            // "auto" means the model may hand work off on its own, so no click is needed first;
            // "suggest" keeps the confirmation, and the host asking IS the user's consent - the
            // confirmation is the richer one now, so the model never has to ask in prose first.
            const howNote = role.adHoc === 'preset' ? ' (a built-in persona, not configured)'
                : role.adHoc === 'generic' ? ' (a generic specialist, not configured)' : '';
            const gate = settings.clusterAuto === 'auto' ? undefined : {
                title: 'Delegate to another Strata computer?',
                message: new vscode.MarkdownString(
                    `Task goes to **${role.label}**${howNote} on ${where}, about ${String(input.prompt || '').length} characters of task text:\n\n> ${String(input.prompt || '').slice(0, 300)}`
                ),
            };
            return {
                invocationMessage: `Asking "${role.label}" on ${where}`,
                modelDescription: `Sends one self-contained task to the "${role.label}" role (${where}) and returns its answer.`,
                confirmationMessages: gate,
            };
        },
        invoke: async (options, token) => {
            const settings = getSettings();
            const input = options.input || {};
            const endpoints = resolveEndpoints(settings);
            const roles = resolveRoles(settings, endpoints);
            // Bad input first: the model gets the cheapest, most actionable error before any
            // role work, and the errors never contradict each other. Every pre-run rejection
            // carries the refund sentinel so a fixable mistake never spends the turn's budget.
            if (typeof input.prompt !== 'string' || !input.prompt.trim())
                return toolText(`${NOT_RUN_REJECTED}The "prompt" must be a non-empty, self-contained task for the role.`);
            const resolved = resolveRoleStrict(roles, input.role, settings, endpoints);
            if (resolved.error)
                return toolText(`${NOT_RUN_REJECTED}${resolved.error}`);
            const role = resolved.role;
            // A configured role whose every computer is resting in the breaker is reported before
            // a call is burned on it. (A built-in persona shares the whole pool, and the per-
            // computer skip errors in the failure chain already cover its machines.)
            if (!role.adHoc) {
                const resting = allResting(role.servers);
                if (resting)
                    return toolText(`${NOT_RUN_REJECTED}${unavailableText(role.label || role.role, resting, samePresetAlts(roles, role))}`);
            }
            // A prompt that only points at this conversation cannot reach the other computer:
            // reject it with instructions instead of burning a cluster computer on nothing.
            const selfContained = clusterPlaceholderError(input.prompt.trim());
            if (selfContained)
                return toolText(`${NOT_RUN_REJECTED}${selfContained}`);
            // Per-turn budget, tagged while streaming (see the provider): running out is reported
            // to the model as a result, never by refusing the host's confirmation. A budget refusal
            // is NOT refunded - only the budget sentinel may appear here.
            const budget = budgetForCall(options, CLUSTER_TOOL, input);
            if (budget.allow < 1)
                return toolText(`${NOT_RUN_BUDGET}${CLUSTER_BUDGET_TEXT}`);
            const controller = new AbortController();
            const sub = token.onCancellationRequested(() => controller.abort());
            try {
                const r = await clusterDelegate(role, input.prompt.trim(), input.maxTokens, settings, controller.signal, resolved.how,
                    { turnKey: budget.turnKey, mode: settings.clusterAuto });
                const body = scrubNotRun(r.text.trim()) || '(the role returned no text)';
                // The health line tells the chat model which computer really serves this role and
                // how long it took, so its next delegation can pick knowingly.
                const secs = Number.isFinite(r.ms) ? ` · ${(r.ms / 1000).toFixed(1)}s` : '';
                const howNote = role.adHoc === 'preset' ? ' (preset role, not configured)'
                    : role.adHoc === 'generic' ? ' (generic specialist)' : '';
                return toolText(`Answer from role "${role.label}"${howNote} on ${r.host} (model ${r.modelId})${secs}:\n\n${body}`);
            } catch (err) {
                if (token.isCancellationRequested)
                    return toolText('The delegation was cancelled.');
                return toolText(`Delegating to "${role.label}" failed: ${err && err.message ? err.message : err}`);
            } finally {
                sub.dispose();
            }
        },
    }));

    // The fan-out tool: one call runs several independent subtasks on the cluster at the same time.
    context.subscriptions.push(vscode.lm.registerTool(CLUSTER_TOOL_MANY, {
        prepareInvocation: (options) => {
            const settings = getSettings();
            const endpoints = resolveEndpoints(settings);
            const roles = resolveRoles(settings, endpoints);
            const raw = Array.isArray(options?.input?.tasks) ? options.input.tasks : [];
            // Same resolver as invoke(), so the confirmation never promises a run the call cannot make.
            const names = raw.map(t => {
                const resolved = t && typeof t === 'object'
                    ? resolveRoleStrict(roles, t.role, settings, endpoints)
                    : { error: 'not an object' };
                if (resolved.error)
                    return `"${clipName(t && t.role) || '?'}" - ${resolved.error}`;
                return `"${resolved.role.label}" on ${endpointLabel(resolved.role.servers[0] ? resolved.role.servers[0].baseUrl : 'unknown')}`;
            });
            const detail = `Runs ${raw.length} subtask${raw.length === 1 ? '' : 's'} at the same time: ${names.join(', ')}.`;
            const gate = settings.clusterAuto === 'auto' ? undefined : {
                title: 'Delegate several tasks to the Strata cluster?',
                message: new vscode.MarkdownString(detail),
            };
            return {
                invocationMessage: detail,
                modelDescription: detail,
                confirmationMessages: gate,
            };
        },
        invoke: async (options, token) => {
            const settings = getSettings();
            const endpoints = resolveEndpoints(settings);
            const roles = resolveRoles(settings, endpoints);
            const input = options.input || {};
            const raw = Array.isArray(input.tasks) ? input.tasks : [];
            if (raw.length === 0)
                return toolText('Pass "tasks": an array of { role, prompt } objects, each prompt a self-contained task.');
            // One budget decision for the whole call; tasks past the allowance are reported, not run.
            const budget = budgetForCall(options, CLUSTER_TOOL_MANY, input);
            const entries = raw.map((t, i) => buildManyTask(t, i, settings, endpoints, roles,
                i < budget.allow ? 1 : 0));
            const runnable = entries.filter(e => !e.rejected);
            // Routing keys on the INPUT, not on what survived: only a call that really held one
            // task answers like a single delegation. If three tasks came in and two were rejected,
            // the many-format stays, so the task numbers and the rejection notices survive.
            if (raw.length === 1 && runnable.length === 1)
                return runOneDelegation(runnable[0].resolved, runnable[0].prompt, runnable[0].maxTokens, settings, token, { turnKey: budget.turnKey, mode: settings.clusterAuto });
            const controller = new AbortController();
            const sub = token.onCancellationRequested(() => controller.abort());
            try {
                // Judge by the tasks and the real pool, not by strata.clusterRoles: a built-in
                // persona still has the pooled computers, so a setup with only strata.endpointUrls
                // can fan out just fine. A configured role with no computers at all reports the
                // settings error per task; when NOTHING is configured, say it once, plainly.
                if (runnable.length && runnable.every(e => e.resolved.role.servers.length === 0))
                    return toolText('The Strata cluster has no computers to delegate to. Configure strata.endpointUrls or strata.endpoints in settings.');
                const results = await clusterDelegateMany(runnable.map(e => ({
                    role: e.resolved.role,
                    prompt: e.prompt,
                    maxTokens: e.maxTokens,
                })), settings, controller.signal, {
                    turnKey: budget.turnKey,
                    mode: settings.clusterAuto,
                    // The tasks already refused while building (role/placeholder/budget problems) are
                    // reported by the summary line too, with their reason class.
                    preRejected: entries.filter(e => e.rejected).map(e => e.reason || 'unknown'),
                });
                // Report POSITIONALLY: one entry per input task, in input order, so a rejected or
                // skipped task never shifts the numbering the model used.
                const parts = [];
                let ri = 0;
                let okCount = 0;
                let rejectedCount = 0;
                entries.forEach((e, i) => {
                    if (e.rejected) {
                        rejectedCount++;
                        parts.push(`${e.error}`);
                        return;
                    }
                    const r = results[ri++];
                    const label = `${e.resolved.role.label}${roleNoteFor(e.resolved)}`;
                    parts.push(r.ok
                        ? `Task ${i + 1} ("${label}") - answered by ${r.host} (model ${r.modelId}):\n\n${scrubNotRun(r.text.trim()) || '(no text)'}`
                        : `Task ${i + 1} ("${label}") - failed: ${r.error}`);
                    if (r.ok)
                        okCount++;
                });
                if (!runnable.length)
                    return toolText(`0 of ${entries.length} cluster answers (${rejectedCount} rejected before running: fix each task as instructed and resend, or do the work yourself):\n\n${parts.join('\n\n---\n\n')}`);
                return toolText(`${okCount} of ${entries.length} cluster answers${rejectedCount ? ` (${rejectedCount} rejected before running: fix the tasks as instructed and resend)` : ''}:\n\n${parts.join('\n\n---\n\n')}`);
            } catch (err) {
                if (token.isCancellationRequested)
                    return toolText('The delegation was cancelled.');
                return toolText(`Cluster fan-out failed: ${err && err.message ? err.message : err}`);
            } finally {
                sub.dispose();
            }
        },
    }));

    // Auto reconnect: re-announce models when Strata restarts or a model becomes ready.
    let busy = false;
    const tick = watchModels(
        async () => {
            // Signature over every listed computer: an offline one is marked 'off' instead of hiding
            // model changes on the others.
            const endpoints = resolveEndpoints(getSettings());
            const parts = await Promise.all(endpoints.map(async ep => {
                try {
                    return `${endpointLabel(ep.baseUrl)}=${(await fetchLoadedModels(ep)).map(m => m.id).sort().join(',')}`;
                } catch {
                    return `${endpointLabel(ep.baseUrl)}=off`;
                }
            }));
            return parts.sort().join('\n');
        },
        refresh
    );
    // Model discovery retries are cheap but not free (every configured computer is asked), so the
    // background rescan runs every 30 s. A server coming back also fires onDidChange immediately,
    // so an idle picker only pays for the poll.
    const timer = setInterval(async () => {
        if (busy)
            return;
        busy = true;
        try {
            await tick();
        } finally {
            busy = false;
        }
    }, 30000);
    context.subscriptions.push({ dispose: () => clearInterval(timer) });
    // Piece 9: if this machine was suspended (clock gap), every cluster breaker parked during the
    // sleep was judged through a possibly-dead local network, so the pause gets one fresh chance.
    watchClusterResume(context.subscriptions);
    // Piece 9: the delegation log lives in the extension's global storage, next to nothing else -
    // it holds only counts and outcomes, never prompt or answer text.
    if (context.globalStorageUri) {
        try {
            setClusterLogPath(path.join(context.globalStorageUri.fsPath, 'cluster-delegations.jsonl'));
        } catch { /* no log without a usable path; delegations work anyway */ }
    }
}

function deactivate() {}

module.exports = {
    activate,
    deactivate,
    toOpenAIMessages,
    toOpenAITools,
    StrataChatProvider,
    __readStream: readStream,
    toolMarkupGuard,
    stripToolMarkupText,
    mergeToolMarkupStops,
    bannedToolTokens,
    __bannedTokenCache: bannedTokenCache,
    roleSystemPrompt,
    apiRoot,
    localOutputBudget,
    detectModelLimits,
    requestOptions,
    watchModels,
    resolveEndpoints,
    endpointLabel,
    __secretApiKeys: secretApiKeys,
    __loadSecretApiKeys: loadSecretApiKeys,
    __storeSecretApiKey: storeSecretApiKey,
    __headers: headers,
    splitModelId,
    modelIdFor,
    __orderServersForModel: orderServersForModel,
    __setStateStore: setStateStore,
    __rememberModelId: rememberModelId,
    __legacyIdVisible: legacyIdVisible,
    __startLegacyGrace: startLegacyGrace,
    __pinModelId: pinModelId,
    __pinnedModelIds: pinnedModelIds,
    resolveRoles,
    buildClusterSchemas,
    __toolText: toolText,
    __unavailableText: unavailableText,
    parseClusterRoleLine,
    roleSlug,
    findRole,
    findRoleLoose,
    adHocRole,
    clusterGuidance,
    clusterToolsMerged,
    clusterToolsUsable,
    resolveRoleStrict,
    clusterTurnStats,
    tagClusterCall,
    budgetForCall,
    scrubNotRun,
    MANY_HEADER_RE,
    NOT_RUN_REJECTED,
    NOT_RUN_BUDGET,
    isHardNetworkError,
    judgeClusterFailure,
    breakerAdmit,
    breakerTrialSuccess,
    breakerTrialFailure,
    breakerPardon,
    trialTtlFor,
    __breakerScars: breakerScars,
    __wakeProbeOnce: wakeProbeOnce,
    __clearWakeProbes() {
        wakeProbes.clear(); // the single-flight probe cache is 5 s deep; tests bust it explicitly
    },
    __setLastClusterSuccessAt,
    __flapGrace: flapGrace, // test window into the one-shot grace per computer
    __setClusterLogPath: setClusterLogPath,
    __turnKeyFor: turnKeyFor,
    __clusterLabelLog: clusterLabelLog,
    __shortHash: shortHash,
    __clusterRun: clusterRun,
    clearClusterBreakers,
    breakerState,
    breakerNoteFailure,
    breakerNoteSuccess,
    clusterPlaceholderError,
    __clusterDelegate: clusterDelegate,
    __clusterDelegateMany: clusterDelegateMany,
    __clusterToolNames: [CLUSTER_TOOL, CLUSTER_TOOL_MANY],
    __clusterTurnBudget: CLUSTER_TURN_BUDGET,
    __CLUSTER_TOOL: CLUSTER_TOOL,
    __CLUSTER_TOOL_MANY: CLUSTER_TOOL_MANY,
    __requestChatCompletion: requestChatCompletion,
    __normalizeEndpointUrl: normalizeEndpointUrl,
    __endpointDedupeKey: endpointDedupeKey,
    __looksLikeChatModel: looksLikeChatModel,
    __estimateTextTokens: estimateTextTokens,
    __attemptSignal: attemptSignal,
    __secretKeyFor: secretKeyFor,
    __pickRoleModel: pickRoleModel,
    __setResponseHeaderTimeout(ms) {
        RESPONSE_HEADER_TIMEOUT_MS = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 60000;
    },
    __setStreamIdleTimeout(ms) {
        STREAM_IDLE_TIMEOUT_MS = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 120000;
    },
    __fetchLoadedModels: fetchLoadedModels,
};
