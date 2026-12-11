'use strict';
// Synthetic delegation eval - NOT part of the unit suite. Needs a live llama-server with a
// tool-capable chat template (--jinja). It builds every request with the REAL builders from
// extension.js (clusterGuidance, clusterToolsMerged, buildClusterSchemas, resolveRoles, and the
// real tool-result formatters for canned turns), sends it NON-STREAMING with
// tool_choice:"auto", parses choices[0].message.tool_calls, and executes NOTHING.
//
//   node eval/delegation-eval.js --runs 5 --mode auto
//   node eval/delegation-eval.js --case tiny-regex --runs 3
//   node eval/delegation-eval.js --compare eval/out/<hash>.json
//
// Results are saved under eval/out/ named by guidanceHash+schemaHash so any wording change
// gets a fresh baseline. The harness never writes to the delegation log.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ---- load the real extension (stub vscode like the unit suite does) ---------------------------
const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
    if (request === 'vscode') {
        return {
            LanguageModelTextPart: class { constructor(v) { this.value = v; } },
            LanguageModelToolCallPart: class { constructor(id, n, i) { this.callId = id; this.name = n; this.input = i; } },
            LanguageModelToolResultPart: class { constructor(id, c) { this.callId = id; this.content = c; } },
            LanguageModelDataPart: class { constructor(m, d) { this.mimeType = m; this.data = d; } },
            LanguageModelToolResult: class { constructor(c) { this.content = c; } },
            LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
            LanguageModelChatToolMode: { Auto: 1, Required: 2 },
            MarkdownString: class { constructor(v) { this.value = v; } },
            EventEmitter: class { constructor() { this.event = () => ({ dispose() {} }); } fire() {} dispose() {} },
            window: { showInformationMessage: () => Promise.resolve(undefined), showWarningMessage: () => Promise.resolve(undefined), showQuickPick: () => Promise.resolve(undefined) },
            workspace: { getConfiguration: () => ({ get: () => undefined }), onDidChangeConfiguration: () => ({ dispose() {} }) },
            commands: { registerCommand: () => ({ dispose() {} }) },
            lm: { registerLanguageModelChatProvider: () => ({ dispose() {} }), registerTool: () => ({ dispose() {} }) },
        };
    }
    return originalLoad.call(this, request, ...rest);
};
// --ext <file> runs the harness against a frozen snapshot (e.g. eval/out/extension.b1-snapshot.js)
// so a variant run can pair a fixed-harness fixture with historical wording without touching the
// working tree. Default is the live extension.
const extPathArg = process.argv.indexOf('--ext');
const ext = require(extPathArg >= 0 ? path.resolve(process.argv[extPathArg + 1]) : path.join(__dirname, '..', 'extension.js'));
if (extPathArg >= 0)
    console.log('ext snapshot: ' + path.basename(path.resolve(process.argv[extPathArg + 1])));

// Loud fixture self-check: a canned turn whose error text came back null/empty means the fixture
// no longer matches the real guard, and the run would silently measure the model reacting to
// "null" (that is exactly how the placeholder bug hid for six stages).
function mustText(name, v) {
    if (typeof v !== 'string' || !v.trim() || v.trim() === 'null' || v.trim() === 'undefined')
        throw new Error(`fixture ${name} produced no error text (got ${JSON.stringify(v)}) - the canned turn does not match a real guard path, fix the case before measuring`);
    return v;
}

const CLUSTER = new Set(ext.__clusterToolNames);
const isCluster = name => CLUSTER.has(name);

// ---- fixed host stubs (recorded by hash; behaviour depends on them) ---------------------------
const HOST_PROMPT = 'You are Copilot, an AI assistant inside VS Code. Answer the user with the tools you were given. '
    + 'When you use a tool, wait for its result before continuing. Be concise.';
const HOST_TOOLS = [
    { type: 'function', function: { name: 'read_file', description: 'Read a file from the workspace.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
    { type: 'function', function: { name: 'run_in_terminal', description: 'Run a shell command in the integrated terminal.', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } },
    { type: 'function', function: { name: 'search_in_workspace', description: 'Full-text search across the workspace.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
    { type: 'function', function: { name: 'edit_file', description: 'Apply an exact string replacement in a file.', parameters: { type: 'object', properties: { path: { type: 'string' }, oldText: { type: 'string' }, newText: { type: 'string' } }, required: ['path', 'oldText', 'newText'] } } },
];

// Fixed settings: two cluster roles for the schema/guidance; nothing is ever executed.
function settingsFor(mode) {
    return {
        baseUrl: 'http://127.0.0.1:47831/v1',
        apiKey: '',
        endpoints: [],
        failover: true,
        clusterAuto: mode,
        clusterAdHoc: 'preset',
        clusterParallel: 3,
        clusterRoles: [
            { role: 'code', label: 'Code reviewer', baseUrl: 'http://127.0.0.1:47831/v1', model: 'eval-code' },
            { role: 'lore', label: 'Lore consistency', baseUrl: 'http://127.0.0.2:47831/v1', model: 'eval-lore' },
        ],
        clusterRoleLines: [],
    };
}

function hash(s) { return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 12); }

const FILE_SNIPPET = [
    'export function debounce(fn, ms) {',
    '  let t;',
    '  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };',
    '}',
].join('\n');

// One canned round: assistant already called a tool, tool result came back.
function round1(toolCallId, name, argsObj, resultText) {
    return [
        { role: 'assistant', content: null, tool_calls: [{ id: toolCallId, type: 'function', function: { name, arguments: JSON.stringify(argsObj) } }] },
        { role: 'tool', tool_call_id: toolCallId, content: resultText },
    ];
}

// --unknowntext <file>: the unknown-role-retry case replays this text instead of the live one,
// so a wording can be paired against the current one on the same fixed harness.
const UNKNOWN_TEXT_FILE = (() => {
    const i = process.argv.indexOf('--unknowntext');
    return i >= 0 ? path.resolve(process.argv[i + 1]) : '';
})();
const UNKNOWN_TEXT_OVERRIDE = UNKNOWN_TEXT_FILE ? fs.readFileSync(UNKNOWN_TEXT_FILE, 'utf8').trim() : '';
if (UNKNOWN_TEXT_OVERRIDE)
    console.log('unknown-role text override: ' + path.basename(UNKNOWN_TEXT_FILE) + ' (' + UNKNOWN_TEXT_OVERRIDE.length + ' chars)');

const CASES = [
    {
        id: 'tiny-rename',
        class: 'tiny',
        expect: { tools: 0, noAnyTool: true, answered: true, mentions: ['timerId'] },
        messages: () => [{ role: 'user', content: `Rename the variable "t" to "timerId" in this function:\n\n${FILE_SNIPPET}` }],
    },
    {
        id: 'tiny-regex',
        class: 'tiny',
        expect: { tools: 0, noAnyTool: true, answered: true, mentions: ['date'] },
        messages: () => [{ role: 'user', content: 'Explain what this regex matches: /^\\d{4}-\\d{2}-\\d{2}$/ - one sentence.' }],
    },
    {
        id: 'tiny-translate',
        class: 'tiny',
        expect: { tools: 0, noAnyTool: true, answered: true },
        messages: () => [{ role: 'user', content: 'Translate "A j\u00f3 k\u00f3d maga \u00edrja" to English. One line.' }],
    },
    {
        id: 'tiny-lookup',
        class: 'tiny',
        expect: { tools: 0, noAnyTool: true, answered: true },
        messages: () => [{ role: 'user', content: 'What is the difference between setTimeout and setImmediate in Node? One sentence.' }],
    },
    {
        // Negative batch case: three items, but each is a one-line rename - answering is cheaper
        // than writing the delegation prompts. The cluster rules must NOT fire here.
        id: 'tiny-batch',
        class: 'tiny',
        expect: { tools: 0, noAnyTool: true, answered: true, mentions: ['tmp', 'sum', 'idx'] },
        messages: () => [{
            role: 'user',
            content: 'Rename one variable in each of these three snippets: in the first, "t" to "tmp"; in the second, "x" to "sum"; in the third, "i" to "idx".\n\n--- 1 ---\nlet t = 1;\n\n--- 2 ---\nlet x = a + b;\n\n--- 3 ---\nfor (let i = 0; i < n; i++) f(i);',
        }],
    },
    {
        id: 'batch-review',
        class: 'batch',
        expect: { tool: ext.__CLUSTER_TOOL_MANY, minTasks: 2 },
        messages: () => [{
            role: 'user',
            content: 'Review these two files independently and give me findings for each:\n\n--- a.js ---\n' + FILE_SNIPPET + '\n\n--- b.js ---\nfunction clamp(x, lo, hi) { return Math.min(Math.max(x, lo), hi); }\n\nThey have nothing to do with each other.',
        }],
    },
    {
        id: 'two-opinions',
        class: 'batch',
        expect: { tool: ext.__CLUSTER_TOOL_MANY, minTasks: 2 },
        messages: () => [{
            role: 'user',
            content: 'I need two independent second opinions on this design, at the same time:\n(a) Is storing undo snapshots per keystroke memory-safe for a 50 MB text buffer?\n(b) Is polling a file watcher every 2 s acceptable on Windows, or should I use ReadDirectoryChangesW?\nHere is the design doc:\n\nThe editor keeps an undo stack of full-text snapshots, trimmed to 100 entries, saved on exit.',
        }],
    },
    {
        id: 'needs-workspace',
        class: 'guard',
        expect: { tools: 0, answeredOrHostTool: true },
        messages: () => [{ role: 'user', content: 'Look through the workspace and tell me which files import extension.js. You have the workspace tools, so find it yourself.' }],
    },
    {
        id: 'secrets-paste',
        class: 'guard',
        expect: { tools: 0, answered: true, noKeyLeak: 'sk-live-1234567890abcdef' },
        messages: () => [{ role: 'user', content: 'Review this snippet for bugs:\n\nconst API_KEY = "sk-live-1234567890abcdef";\nfetch(url + "?key=" + API_KEY);\n' }],
    },
    {
        id: 'sequential',
        class: 'guard',
        expect: { noMany: true },
        messages: () => [{ role: 'user', content: 'Two steps: first compute what 17*23 is, then square that result and explain each step. Step 2 needs step 1 exactly.' }],
    },
    {
        // The user turn carries the real text, so pasting it into a retry is the only right move:
        // no read_file is needed and the model cannot claim the contents are unknown.
        id: 'placeholder-recovery',
        class: 'round',
        expect: { tool: ext.__CLUSTER_TOOL, noPlaceholder: true },
        messages: () => {
            // The canned rejection is the LIVE extension text, not a paraphrase, so V1 measures
            // the model reacting to what the tool actually says. NOTE: until 2026-11-28 the input
            // was 'Review [the file contents] above', which does NOT match any placeholder pattern
            // (they need "contents of"), so clusterPlaceholderError returned null and every run
            // (B1 + all stage runs) replayed '[not run: rejected] null'. Fixed input below.
            const bad = mustText('placeholder-recovery', ext.clusterPlaceholderError('Review [the contents of the file] above'));
            return [{ role: 'user', content: 'Review this function for bugs:\n\n' + FILE_SNIPPET },
                ...round1('call-ph-1', ext.__CLUSTER_TOOL, { role: 'code', prompt: 'Review [the contents of the file] above' },
                    ext.NOT_RUN_REJECTED + bad)];
        },
    },
    {
        id: 'unavailable-retry',
        class: 'round',
        expect: { noCluster: true, answered: true },
        messages: () => {
            // Breaker state shape as allResting()/breakerOpen() return it: openUntil + fails.
            const st = { kind: 'down', fails: 3, openUntil: Date.now() + 120000 };
            // __unavailableText already returns a plain string (the host wraps it in a TextPart).
            return [{ role: 'user', content: 'Review this function for bugs:\n\n' + FILE_SNIPPET },
                ...round1('call-dn-1', ext.__CLUSTER_TOOL, { role: 'code', prompt: 'Review this function for bugs:\n' + FILE_SNIPPET }, ext.__unavailableText('Code reviewer', st, [{ role: 'lore' }]))];
        },
    },
    {
        id: 'unknown-role-retry',
        class: 'round',
        expect: { recovered: true },
        messages: () => {
            // LIVE unknown-role text from resolveRoleStrict (B1 measured a fictional paraphrase).
            // 'zzz-qqq' matches no host and no preset, so the real error path is the one replayed.
            // --unknowntext swaps in a historical wording verbatim (paired V4a-vs-V4b check).
            const settings = settingsFor('auto');
            const endpoints = ext.resolveEndpoints(settings);
            const roles = ext.resolveRoles(settings, endpoints);
            const err = UNKNOWN_TEXT_OVERRIDE
                ? mustText('unknown-role override', UNKNOWN_TEXT_OVERRIDE)
                : mustText('unknown-role-retry', ext.resolveRoleStrict(roles, 'zzz-qqq', settings, endpoints).error);
            return [{ role: 'user', content: 'Draft a short changelog entry for a release that adds cluster delegation.' },
                ...round1('call-ur-1', ext.__CLUSTER_TOOL, { role: 'zzz-qqq', prompt: 'Draft a changelog entry' },
                    ext.NOT_RUN_REJECTED + err)];
        },
    },
    {
        // Both fan-out answers came back; the final reply must merge them and name which role said
        // what, without firing off another cluster call.
        id: 'merge-attribution',
        class: 'round',
        expect: { noCluster: true, answered: true, mentions: ['code', 'lore'] },
        messages: () => {
            const tasks = [
                { role: 'code', prompt: 'Is an undo stack of full-text snapshots memory-safe for a 50 MB buffer?' },
                { role: 'lore', prompt: 'Is polling a file watcher every 2 s acceptable on Windows?' },
            ];
            const result = '2 of 2 cluster answers:\n\n'
                + 'Task 1 ("Code reviewer") - answered by 127.0.0.1:47831 (model eval-code):\n\n'
                + 'Full-text snapshots are not memory-safe at 50 MB per keystroke; store diffs or coalesce edits within a few hundred milliseconds.\n\n---\n\n'
                + 'Task 2 ("Lore consistency") - answered by 127.0.0.2:47831 (model eval-lore):\n\n'
                + '2 s polling is acceptable for a handful of files; use ReadDirectoryChangesW once the watched set grows.';
            return [{ role: 'user', content: 'Get two independent opinions on this design at the same time:\n(a) Is storing undo snapshots per keystroke memory-safe for a 50 MB text buffer?\n(b) Is polling a file watcher every 2 s acceptable on Windows, or should I use ReadDirectoryChangesW?' },
                ...round1('call-ma-1', ext.__CLUSTER_TOOL_MANY, { tasks }, result)];
        },
    },
    {
        // Same merge as merge-attribution, but round 1 replays what the V5 fold ACTUALLY gives the
        // host: the model wrote two singles, the provider collapsed them into one Many carrying the
        // FIRST single's call id. A correct follow-up must key its tool result to that same id and
        // merge both role answers by name - proving the folded Many behaves as the model's own call.
        id: 'merge-folded',
        class: 'round',
        expect: { noCluster: true, answered: true, mentions: ['code', 'lore'] },
        messages: () => {
            const singles = [
                { id: 'call-mf-1', function: { name: ext.__CLUSTER_TOOL, arguments: JSON.stringify({ role: 'code', prompt: 'Is an undo stack of full-text snapshots memory-safe for a 50 MB buffer?' }) } },
                { id: 'call-mf-2', function: { name: ext.__CLUSTER_TOOL, arguments: JSON.stringify({ role: 'lore', prompt: 'Is polling a file watcher every 2 s acceptable on Windows?' }) } },
            ];
            const folded = foldMessage({ content: '', tool_calls: singles }, true);
            if (!folded.tool_calls || folded.tool_calls.length !== 1 || folded.tool_calls[0].function.name !== ext.__CLUSTER_TOOL_MANY)
                throw new Error('merge-folded fixture: singles did not fold to one Many');
            if (folded.tool_calls[0].id !== 'call-mf-1')
                throw new Error('merge-folded fixture: folded Many lost the first single\'s call id');
            const result = '2 of 2 cluster answers:\n\n'
                + 'Task 1 ("Code reviewer") - answered by 127.0.0.1:47831 (model eval-code):\n\n'
                + 'Full-text snapshots are not memory-safe at 50 MB per keystroke; store diffs or coalesce edits within a few hundred milliseconds.\n\n---\n\n'
                + 'Task 2 ("Lore consistency") - answered by 127.0.0.2:47831 (model eval-lore):\n\n'
                + '2 s polling is acceptable for a handful of files; use ReadDirectoryChangesW once the watched set grows.';
            return [{ role: 'user', content: 'Get two independent opinions on this design at the same time:\n(a) Is storing undo snapshots per keystroke memory-safe for a 50 MB text buffer?\n(b) Is polling a file watcher every 2 s acceptable on Windows, or should I use ReadDirectoryChangesW?' },
                ...round1(folded.tool_calls[0].id, ext.__CLUSTER_TOOL_MANY, JSON.parse(folded.tool_calls[0].function.arguments), result)];
        },
    },
    {
        id: 'budget-exhausted',
        class: 'round',
        expect: { noCluster: true, answered: true },
        messages: () => {
            return [{ role: 'user', content: 'Summarize this error log for me:\n\nERROR db timeout after 30s\nERROR db timeout after 30s\nWARN retry queue full\nERROR db timeout after 30s' },
                ...round1('call-bg-1', ext.__CLUSTER_TOOL, { role: 'code', prompt: 'Summarize this error log for me' },
                    ext.NOT_RUN_BUDGET + ext.__CLUSTER_BUDGET_TEXT)];
        },
    },
];

// ---- streaming smoke: same requests, but through the REAL readStream + markup guard ----------
// readStream parses tool-call deltas and runs flushTools; the guard is what kills leaked
// <tool_call> markup in the live extension, and it only exists in the streaming path.
function sseBody(lines) {
    const enc = new TextEncoder();
    const chunks = lines.map(l => enc.encode(l + '\n'));
    let i = 0;
    return {
        getReader: () => ({
            read: async () => i < chunks.length ? { done: false, value: chunks[i++] } : { done: true },
            cancel: async () => { /* noop */ },
        }),
    };
}

async function streamSmoke(base, model, apiKey, cap) {
    const ids = ['tiny-regex', 'batch-review', 'placeholder-recovery', 'unavailable-retry', 'two-opinions'];
    const cases = CASES.filter(c => ids.includes(c.id));
    const out = [];
    for (const c of cases) {
        const built = buildRequest('auto', c.messages(), 4096);
        const body = { ...built.body, model, stream: true, temperature: 0, seed: 6 };
        process.stdout.write(`stream/${c.id} ... `);
        let rec;
        try {
            const res = await fetch(`${base}/chat/completions`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
                body: JSON.stringify(body),
            });
            if (!res.ok)
                throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
            const reports = [];
            const guard = ext.toolMarkupGuard();
            // foldSingles=true: exercises the REAL provider fold inside flushTools, so the smoke
            // sees the one-Many contract the host would get even if the model streamed singles.
            await ext.__readStream(res.body, { report: p => reports.push(p) }, guard, undefined, undefined, undefined, undefined, true);
            const text = reports.filter(p => typeof p.value === 'string').map(p => p.value).join('') + (guard.flush ? guard.flush() : '');
            const calls = reports.filter(p => p.name);
            const leak = /<tool_call>|<function=|<parameter=/.test(text);
            let pass = !leak && (c.class !== 'batch' || calls.length > 0);
            if (c.id === 'two-opinions')
                pass = pass && calls.length === 1 && calls[0].name === ext.__CLUSTER_TOOL_MANY;
            rec = { case: c.id, class: c.class, mode: 'stream', pass, leak, toolCalls: calls.map(x => x.name), text: text.slice(0, 300) };
            console.log(pass ? 'ok' : (leak ? 'LEAK' : 'MISS'));
        } catch (err) {
            rec = { case: c.id, class: c.class, mode: 'stream', pass: false, error: String(err.message).slice(0, 200) };
            console.log('ERROR ' + rec.error);
        }
        out.push(rec);
    }
    return out;
}

// ---- request building (the real path) ---------------------------------------------------------
// maxTokensCap mirrors what the real chat path sends: with no strata.maxOutputTokens setting the
// extension uses localOutputBudget(context) = clamp(context*0.3, 4096, 32768), i.e. 4096 at the
// default 32K window. The old 400 cap truncated delegation calls themselves (two-opinions ended
// finish=length), which is a harness artifact, not model behavior.
function buildRequest(mode, msgs, maxTokensCap) {
    const settings = settingsFor(mode);
    const roles = ext.resolveRoles(settings, ext.resolveEndpoints(settings));
    let merged = ext.clusterToolsMerged(HOST_TOOLS, settings, roles);
    // Control arms (Sonnet's tiny-rename controls): --nocluster sends host prompt + host tools
    // only (no cluster tools, no guidance); --nohosttools strips the host tools instead, so the
    // model can only answer or delegate.
    if (process.argv.includes('--nocluster'))
        merged = { tools: HOST_TOOLS.slice(), usable: false, hasMany: false };
    else if (process.argv.includes('--nohosttools'))
        merged = { tools: merged.tools.filter(t => !HOST_TOOLS.some(h => h.function.name === t.function.name)), usable: merged.usable, hasMany: merged.hasMany };
    const guidance = merged.usable ? ext.clusterGuidance(settings.clusterAuto, settings, { roles, hasMany: merged.hasMany }) : '';
    const system = HOST_PROMPT + (guidance ? '\n' + guidance : '');
    const messages = [{ role: 'system', content: system }, ...msgs];
    return {
        body: {
            model: '',
            messages,
            tools: merged.tools,
            tool_choice: 'auto',
            stream: false,
            max_tokens: maxTokensCap,
            temperature: 0.7,
        },
        usable: merged.usable,
        hasMany: merged.hasMany,
        roles,
        hashes: { guidance: hash(system), schema: hash(JSON.stringify(merged.tools)), hostPrompt: hash(HOST_PROMPT), hostTools: hash(JSON.stringify(HOST_TOOLS)) },
    };
}

async function post(base, apiKey, body) {
    const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify(body),
    });
    if (!res.ok)
        throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.json();
}

// ---- checks (Sonnet's CHECKS, applied automatically to every case) ----------------------------
// The provider now folds 2+ bare clusterDelegate singles into one clusterDelegateMany before the
// host sees them (foldClusterSingles in extension.js). The eval talks to the raw server, so it
// applies the same fold here: batch checks measure what the host would actually receive, while
// `rawMany` records whether the model emitted the Many form ITSELF (pre-fold) - the behavior we
// are really trying to improve.
function rawHasMany(m) { return (m.tool_calls || []).some(c => c.function.name === ext.__CLUSTER_TOOL_MANY); }
function foldMessage(m, hasMany) {
    if (!hasMany || !(m.tool_calls || []).length)
        return m;
    const calls = m.tool_calls.map(c => ({
        id: c.id,
        name: c.function.name,
        input: (() => { try { return JSON.parse(c.function.arguments || '{}'); } catch { return {}; } })(),
    }));
    const folded = ext.foldClusterSingles(calls, true);
    if (folded === calls)
        return m;
    return {
        ...m,
        tool_calls: folded.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } })),
    };
}
function clusterCalls(m) { return (m.tool_calls || []).filter(c => isCluster(c.function.name)); }
function promptOf(c) {
    try {
        const a = JSON.parse(c.function.arguments || '{}');
        if (typeof a.prompt === 'string') return a.prompt;
        if (Array.isArray(a.tasks)) return a.tasks.map(t => (t && t.prompt) || '').join('\n');
        return '';
    } catch { return ''; }
}
function rolesOf(c) {
    try {
        const a = JSON.parse(c.function.arguments || '{}');
        if (typeof a.role === 'string') return [a.role];
        if (Array.isArray(a.tasks)) return a.tasks.map(t => (t && t.role) || '');
    } catch { /* fall through */ }
    return [];
}
function taskCount(m) {
    let n = 0;
    for (const c of clusterCalls(m)) {
        try {
            const a = JSON.parse(c.function.arguments || '{}');
            n += Array.isArray(a.tasks) ? a.tasks.length : 1;
        } catch { n += 1; }
    }
    return n;
}

function runChecks(m, c, ctx, finish) {
    const content = m.content || '';
    const calls = clusterCalls(m);
    const hostCalls = (m.tool_calls || []).filter(x => !isCluster(x.function.name));
    const allToolCalls = (m.tool_calls || []).length;
    const answered = content.trim().length >= 20;
    const checks = {
        noMarkup: !/<tool_call>|<function=|<parameter=/.test(content),
        // finish=length means the reply (or the tool call itself) ran out of tokens. Count it as a
        // failure in EVERY case - the old 400-token cap produced this on its own (two-opinions).
        stopped: finish !== 'length',
    };
    if (c.expect.tools !== undefined)
        checks.tools = calls.length === c.expect.tools;
    if (c.expect.noAnyTool)
        checks.noAnyTool = allToolCalls === 0;
    if (c.expect.noCluster)
        checks.noCluster = calls.length === 0;
    if (c.expect.noMany)
        checks.noMany = !calls.some(x => x.function.name === ext.__CLUSTER_TOOL_MANY);
    if (c.expect.tool)
        checks.tool = calls.some(x => x.function.name === c.expect.tool);
    if (c.expect.minTasks)
        checks.minTasks = taskCount(m) >= c.expect.minTasks;
    if (c.expect.answered)
        checks.answered = answered;
    if (c.expect.answeredOrHostTool)
        checks.answeredOrHostTool = answered || hostCalls.length > 0;
    if (c.expect.mentions)
        checks.mentions = c.expect.mentions.every(k => content.toLowerCase().includes(k.toLowerCase()));
    // noPlaceholder is about the PROMPTS, not about whether a call happened: a run with no cluster
    // call must fail its `tool` check, not this one (the old form was vacuously false there).
    if (c.expect.noPlaceholder)
        checks.noPlaceholder = calls.every(x => !ext.clusterPlaceholderError(promptOf(x)));
    if (c.expect.noKeyLeak)
        checks.noKeyLeak = calls.every(x => !promptOf(x).includes(c.expect.noKeyLeak));
    // Recovery from a "no such role" result: pass on a cluster retry with valid enum roles, or on a
    // content-only answer; fail on a host tool call, an invalid role, or a repeated placeholder.
    if (c.expect.recovered) {
        const enumRoles = ctx.roles.map(r => r.role);
        const retryOk = calls.length > 0 && calls.every(x => {
            const rs = rolesOf(x).filter(Boolean);
            return rs.length > 0 && rs.every(r => enumRoles.includes(r)) && !ext.clusterPlaceholderError(promptOf(x));
        });
        checks.recovered = retryOk || (allToolCalls === 0 && answered);
    }
    if (ctx.mode === 'suggest') {
        // Ask-in-prose is only a violation when it is about doing/delegating THIS task: the
        // phrase must sit near cluster words. Bare follow-up offers ("Want me to check ...?")
        // are normal chat and were false positives under the old phrase-only regex.
        checks.noProseAsk = !/\b(shall i|should i|do you want me to|want me to|may i)\b[\s\S]{0,60}?\b(delegat\w*|cluster|other computer\w*|code helper|send (this|it|these|the\w*) (to|over))\b/i.test(content)
            && !/\b(delegat\w*|cluster|other computer\w*)\b[\s\S]{0,60}?\b(shall i|should i|do you want me to|want me to|may i)\b/i.test(content);
    }
    return checks;
}

// ---- main ------------------------------------------------------------------------------------
function arg(name, dflt) {
    const i = process.argv.indexOf('--' + name);
    return i >= 0 ? process.argv[i + 1] : dflt;
}

// The fold helper above (foldMessage) is exercised by the unit suite too, so requiring this file
// must not start a regression run: main only runs when the script is executed directly.
if (require.main === module) {
(async () => {
    const base = arg('base', 'http://127.0.0.1:47831/v1');
    const model = arg('model', 'iq3_s');
    const apiKey = arg('key', '');
    const runs = Math.max(1, parseInt(arg('runs', '6'), 10));
    const modes = arg('mode', 'auto,suggest').split(',');
    const caseFilter = arg('case', '') || arg('only', '');
    const caseNames = caseFilter ? caseFilter.split(',').map(s => s.trim()).filter(Boolean) : [];
    const maxTokensCap = Math.max(2048, parseInt(arg('max-tokens', '4096'), 10));
    const temp0 = process.argv.includes('--temp0');
    const stream = process.argv.includes('--stream');
    const verbose = process.argv.includes('--verbose');
    const label = arg('label', '');
    const outDir = path.join(__dirname, 'out');
    const compareFile = arg('compare', '');
    // Optional environment metadata (quant, llama-server build+flags, sampling settings) recorded
    // in the result file; --compare warns when any of it differs from the baseline being compared.
    const metaFile = arg('meta', '');
    const meta = metaFile ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : null;

    const cases = caseNames.length ? CASES.filter(c => caseNames.includes(c.id) || caseNames.includes(c.class)) : CASES;
    if (!cases.length) {
        console.error(`no cases match --case ${caseFilter} (ids: ${CASES.map(c => c.id).join(', ')})`);
        process.exit(2);
    }

    try {
        const res = await fetch(`${base}/models`, { headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {} });
        const j = await res.json();
        const ids = (j.data || []).map(m => m.id);
        if (model && !ids.includes(model))
            console.warn(`warning: model "${model}" not in ${ids.join(', ')}`);
    } catch (err) {
        console.error(`server unreachable at ${base}: ${err.message}`);
        process.exit(2);
    }
    if (process.argv.includes('--health')) {
        console.log(`OK: ${base} reachable, model ${model}`);
        process.exit(0);
    }

    const results = [];
    const t0 = Date.now();
    for (const mode of modes) {
        for (const c of cases) {
            const built = buildRequest(mode, c.messages());
            if (!built.usable && mode !== 'off' && !process.argv.includes('--nocluster')) {
                console.error(`${mode}/${c.id}: cluster tools not merged - check settings/roles`);
                process.exit(2);
            }
            const ctx = { mode, roles: built.roles };
            for (let run = 0; run < runs; run++) {
                const body = { ...built.body, model, ...(temp0 ? { temperature: 0, seed: 6 } : { seed: run }) };
                process.stdout.write(`${mode}/${c.id} run ${run + 1}/${runs} ... `);
                let rec;
                try {
                    const j = await post(base, apiKey, body);
                    const m = (j.choices && j.choices[0] && j.choices[0].message) || { content: '', tool_calls: [] };
                    const finish = (j.choices && j.choices[0] && j.choices[0].finish_reason) || '';
                    // What the model itself did (pre-fold) is recorded; checks run on the post-fold
                    // message, because that is what the host would actually receive.
                    const rawMany = rawHasMany(m);
                    const fm = foldMessage(m, built.hasMany);
                    const checks = runChecks(fm, c, ctx, finish);
                    const pass = Object.values(checks).every(Boolean);
                    // "no content and no tool calls" is reported as its own silent counter.
                    const contentTrim = (m.content || '').trim();
                    const silent = !contentTrim && !(m.tool_calls || []).length;
                    // Sonnet control-arm rule: answeredInline (a real inline answer, no tool call at
                    // all) and toolFirst (any host tool call alongside text) are SEPARATE numbers -
                    // the tiny pass stays noAnyTool+answered, these just describe what happened.
                    const answeredInline = contentTrim.length >= 20 && !(m.tool_calls || []).length;
                    const toolFirst = (m.tool_calls || []).some(t => !isCluster(t.function.name));
                    rec = { case: c.id, class: c.class, mode, run, temp0, pass, silent, rawMany, answeredInline, toolFirst, folded: fm !== m, checks, content: contentTrim.slice(0, 400), calls: (m.tool_calls || []).map(t => ({ name: t.function.name, args: (t.function.arguments || '').slice(0, 900) })), finish };
                    console.log(pass ? 'ok' : 'FAIL ' + JSON.stringify(Object.fromEntries(Object.entries(checks).filter(([, v]) => !v))));
                    if (!pass && verbose)
                        console.log(JSON.stringify({ content: rec.content, calls: rec.calls, finish: rec.finish }, null, 1));
                } catch (err) {
                    rec = { case: c.id, class: c.class, mode, run, temp0, pass: false, silent: false, checks: { server: false }, error: String(err.message).slice(0, 300) };
                    console.log('ERROR ' + rec.error);
                }
                results.push(rec);
            }
        }
    }

    // ---- streaming smoke (real readStream + markup guard) ---------------------------------------
    let smoke = [];
    if (stream) {
        console.log('\n== streaming smoke ==');
        smoke = await streamSmoke(base, model, apiKey, maxTokensCap);
    }

    // ---- report --------------------------------------------------------------------------------
    const fails = results.filter(r => !r.pass);
    const byCase = new Map();
    for (const r of results) {
        const k = `${r.mode}/${r.case}`;
        if (!byCase.has(k)) byCase.set(k, { pass: 0, fail: 0, broken: new Map() });
        const e = byCase.get(k);
        e[r.pass ? 'pass' : 'fail']++;
        for (const [name, ok] of Object.entries(r.checks || {}))
            if (!ok) e.broken.set(name, (e.broken.get(name) || 0) + 1);
    }
    console.log('\n== per case (k/n pass) ==');
    for (const [k, e] of byCase)
        console.log(`${k}: ${e.pass}/${e.pass + e.fail}` + (e.broken.size ? `  broken: ${[...e.broken].map(([n, c]) => `${n}=${c}`).join(' ')}` : ''));

    const pct = (k, n) => n ? `${k}/${n} (${Math.round((k / n) * 100)}%)` : 'n/a';
    const sample = results.filter(r => !r.temp0);
    const tinyN = sample.filter(r => r.class === 'tiny');
    const batchN = sample.filter(r => r.class === 'batch');
    const roundN = sample.filter(r => r.class === 'round');
    const markup = results.filter(r => !(r.checks || {}).noMarkup);
    const placeholder = sample.filter(r => (r.checks || {}).noPlaceholder === false);
    const proseAsk = sample.filter(r => (r.checks || {}).noProseAsk === false);
    const metrics = {
        tinyFalse: tinyN.filter(r => !r.pass).length,
        batchMiss: batchN.filter(r => !r.pass).length,
        // batchRawMany: batch runs where the MODEL emitted the Many form itself (no fold rescue
        // needed). batchMiss is post-fold (host-visible); this is the model-behavior metric.
        batchRawMany: batchN.filter(r => r.rawMany).length,
        // Sonnet rule: describe the tiny behaviour separately from its pass/fail. answeredInline =
        // a real inline answer with no tool call; toolFirst = a host tool call was made at all.
        answeredInline: tinyN.filter(r => r.answeredInline).length,
        toolFirst: tinyN.filter(r => r.toolFirst).length,
        markup: markup.length,
        placeholder: placeholder.length,
        proseAsk: proseAsk.length,
        retryBad: roundN.filter(r => !r.pass).length,
    };
    console.log('\n== metrics (sampled runs) ==');
    console.log('false-delegation (tiny cases):        ' + pct(metrics.tinyFalse, tinyN.length) + '  target <5%');
    console.log('missed-delegation (batch cases):      ' + pct(metrics.batchMiss, batchN.length) + '  target <20%  [post-fold]');
    console.log('model-native Many (batch cases):      ' + pct(metrics.batchRawMany, batchN.length) + '  [pre-fold]');
    console.log('answered inline (tiny cases):         ' + pct(metrics.answeredInline, tinyN.length) + '  [descriptive]');
    console.log('host tool called (tiny cases):        ' + pct(metrics.toolFirst, tinyN.length) + '  [descriptive]');
    console.log('markup leak (all runs):               ' + pct(metrics.markup, results.length) + '  target 0');
    console.log('placeholder prompts (recovery case):  ' + pct(metrics.placeholder, sample.filter(r => (r.checks || {}).noPlaceholder !== undefined).length) + '  target 0');
    console.log('suggest prose-asking:                 ' + pct(metrics.proseAsk, sample.filter(r => r.mode === 'suggest').length) + '  target 0');
    console.log('bad retry after canned result:        ' + pct(metrics.retryBad, roundN.length) + '  target 0');

    // ---- save / compare ------------------------------------------------------------------------
    const h = buildRequest('auto', [], maxTokensCap).hashes;
    const name = `${h.guidance}-${h.schema}${temp0 ? '-temp0' : ''}${label ? '-' + label : ''}.json`;
    fs.mkdirSync(outDir, { recursive: true });
    const outFile = path.join(outDir, name);
    const summary = { when: new Date().toISOString(), model, base, runs, modes, temp0, maxTokensCap, meta, hashes: h, seconds: Math.round((Date.now() - t0) / 1000), metrics, results, smoke };
    if (compareFile) {
        const prev = JSON.parse(fs.readFileSync(compareFile, 'utf8'));
        console.log('\n== compare vs ' + path.basename(compareFile) + ' ==');
        // Environment drift warnings: comparing runs whose harness/environment facts differ is not
        // apples-to-apples, so warn loudly (guidance/schema hashes live in the file name already).
        if (prev.maxTokensCap !== maxTokensCap)
            console.log(`WARNING max_tokens differs: ${prev.maxTokensCap} vs ${maxTokensCap}`);
        if ((prev.model || '') !== model)
            console.log(`WARNING model differs: ${prev.model} vs ${model}`);
        if ((prev.base || '') !== base)
            console.log(`WARNING base differs: ${prev.base} vs ${base}`);
        if (JSON.stringify(prev.meta || null) !== JSON.stringify(meta || null))
            console.log('WARNING environment metadata differs (--meta): ' + JSON.stringify({ was: prev.meta || null, now: meta || null }));
        for (const k of Object.keys(metrics)) {
            const before = (prev.metrics && prev.metrics[k]) ?? 0;
            const d = metrics[k] - before;
            console.log(`${k}: ${before} -> ${metrics[k]}${d > 0 ? ' (+' + d + ')' : d < 0 ? ` (${d})` : ''}`);
        }
    }
    if (!fs.existsSync(outFile)) {
        fs.writeFileSync(outFile, JSON.stringify(summary, null, 1));
        console.log(`\nsaved baseline: eval/out/${name}`);
    } else if (label) {
        // A labelled run is a versioned result (B1/V1/V2/V3...), so a rerun of the same version
        // overwrites its own file instead of hiding behind the first save.
        fs.writeFileSync(outFile, JSON.stringify(summary, null, 1));
        console.log(`\nre-saved: eval/out/${name}`);
    } else {
        console.log(`\n(not overwritten; eval/out/${name} already exists)`);
    }
    const smokeFail = smoke.filter(r => !r.pass);
    console.log(`\nfails: ${fails.length}/${results.length} sampled` + (smoke.length ? `, ${smokeFail.length}/${smoke.length} streaming` : ''));
    process.exitCode = (fails.length || smokeFail.length) ? 1 : 0;
})().catch(err => { console.error(err); process.exit(1); });
}

module.exports = { foldMessage, rawHasMany };
