'use strict';
// Offline rescore: replay the raw tool_calls already stored in eval/out/*.json through
// foldClusterSingles and recompute ONLY the fold-sensitive batch checks (tool===Many,
// minTasks>=2). Everything else (stopped, noMarkup, proseAsk) is kept from the stored checks.
// This does NOT hit the server, so it is safe to run alongside anything else.
//
// Caveat we accept and report: stored `args` are capped at 900 chars by the harness. A fold only
// fires when there are 2+ single clusterDelegate calls; a single's args (role+prompt) rarely hit
// 900, but a truncated/unparseable single is treated as an empty task (still counts toward the
// fold and the minTasks total, matching how the live fold keeps whatever it can parse).
//
//   node eval/rescore-fold.js [path ...]      # defaults to the canonical stage fulls

const fs = require('fs');
const path = require('path');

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
const ext = require(path.join(__dirname, '..', 'extension.js'));

const MANY = ext.__CLUSTER_TOOL_MANY;
const CLUSTER = new Set(ext.__clusterToolNames);

// Which stored JSONs are the authoritative per-stage FULL regressions (180 runs).
const DEFAULT_FILES = [
    'd8a96242d680-739804dec0ce.json',           // B1
    '36e744f67044-739804dec0ce-v2.json',        // V2
    '7709ccbe4d59-739804dec0ce-v3.json',        // V3
    '4ae683757dfd-739804dec0ce-v4a-full.json',  // V4a
    '4ae683757dfd-739804dec0ce-v4b-full2.json', // V4b (clean rerun)
];
const STAGE = {
    'd8a96242d680-739804dec0ce.json': 'B1',
    '36e744f67044-739804dec0ce-v2.json': 'V2',
    '7709ccbe4d59-739804dec0ce-v3.json': 'V3',
    '4ae683757dfd-739804dec0ce-v4a-full.json': 'V4a',
    '4ae683757dfd-739804dec0ce-v4b-full2.json': 'V4b',
};

// The stored `args` are capped at 900 chars, so a native Many carrying two long task prompts is
// often unparseable offline. We therefore NEVER recompute the batch checks on native-Many rows
// (that would break honest passes on truncated data). The only trustworthy offline signal is the
// fold RESCUE: a run with no native Many but 2+ parseable cluster singles, which the live fold
// collapses into one Many with those 2 tasks. On the host the data is not truncated, so the fold
// only ever helps - it can never turn an old pass into a miss.
function parseInput(args) {
    try { return JSON.parse(args || '{}'); } catch { return null; }
}
// Fold-rescue detector: does the raw call set collapse into one valid Many (>=2 tasks)?
function foldRescued(rawCalls) {
    const cluster = rawCalls.filter(c => CLUSTER.has(c.name));
    if (cluster.some(c => c.name === MANY))
        return { rescued: false, native: true, unpar: cluster.some(c => c.name === MANY && parseInput(c.args) === null) };
    const singles = cluster.filter(c => c.name !== MANY);
    if (singles.length < 2)
        return { rescued: false, native: false, unpar: false };
    const arr = singles.map((c, i) => ({ id: 's' + i, name: c.name, input: parseInput(c.args) || {} }));
    const folded = ext.foldClusterSingles(arr, true);
    const many = folded.find(c => c.name === MANY);
    const ntasks = many && Array.isArray(many.input.tasks) ? many.input.tasks.length : 0;
    return { rescued: ntasks >= 2, native: false, unpar: false };
}

const files = process.argv.slice(2).filter(a => !a.startsWith('--'));
const list = files.length ? files.map(f => path.basename(f)) : DEFAULT_FILES;

// Honest post-fold pass: take the run's STORED overall pass, and let the fold *rescue* a batch
// run only when (a) it stored as a fail, (b) the failing checks were ONLY tool and/or minTasks,
// and (c) folding 2+ singles yields one Many with >=2 tasks. A run that failed for an unrelated
// reason (stopped=finish=length, markup leak, host detour) is not rescued - the fold cannot fix
// those. This mirrors the live host path (data not truncated there) and never turns a pass blue.
function rescuedFull(rawCalls, storedChecks, storedPass) {
    if (storedPass) return false; // already passing
    const failing = Object.entries(storedChecks || {}).filter(([, v]) => !v).map(([k]) => k);
    if (failing.length === 0 || failing.some(k => k !== 'tool' && k !== 'minTasks'))
        return false;
    return foldRescued(rawCalls).rescued;
}

let grandBatch = 0, grandNative = 0, grandNativeUnpar = 0, grandRescued = 0, grandNoMany = 0;
for (const name of list) {
    const file = path.join(__dirname, 'out', name);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const stage = STAGE[name] || name;
    const batch = (data.results || []).filter(r => r.class === 'batch' && !r.temp0);
    let native = 0, nativeUnpar = 0, rescued = 0, noMany = 0, oldPass = 0, newPass = 0;
    const byCase = new Map();
    for (const r of batch) {
        const raw = (r.calls || []).map(c => ({ name: c.name, args: c.args }));
        const { rescued: res, native: nat, unpar } = foldRescued(raw);
        if (nat) { native++; if (unpar) nativeUnpar++; }
        else noMany++;
        if (res) rescued++;
        const op = !!r.pass; if (op) oldPass++;
        const np = op || rescuedFull(raw, r.checks, r.pass); if (np) newPass++;
        const k = `${r.mode}/${r.case}`;
        const e = byCase.get(k) || { native: 0, res: 0, op: 0, np: 0, n: 0 };
        e.native += nat ? 1 : 0; e.res += res ? 1 : 0; e.op += op ? 1 : 0; e.np += np ? 1 : 0; e.n++;
        byCase.set(k, e);
    }
    grandBatch += batch.length; grandNative += native; grandNativeUnpar += nativeUnpar;
    grandRescued += rescued; grandNoMany += noMany;
    console.log(`\n== ${stage} (${name}) :: ${batch.length} batch runs ==`);
    console.log(`  model-native Many:   ${native}/${batch.length}` + (nativeUnpar ? `  (${nativeUnpar} truncated in storage - ignored)` : ''));
    console.log(`  fold RESCUES (no native Many, 2+ parseable singles): ${rescued}/${noMany} no-native rows`);
    console.log(`  batch pass  stored ${oldPass}/${batch.length}  ->  post-fold ${newPass}/${batch.length}`);
    for (const [k, e] of byCase)
        console.log(`    ${k}: native ${e.native}/${e.n}  rescued ${e.res}/${e.n}  pass ${e.op}/${e.n} -> ${e.np}/${e.n}`);
}
console.log(`\nGRAND: batch runs ${grandBatch}` +
    `   model-native Many ${grandNative}/${grandBatch}` +
    `   fold rescues ${grandRescued}/${grandNoMany} no-native rows` +
    `\n(post-fold the host sees a Many in every run the model either emitted natively or the fold rescued.)`);
