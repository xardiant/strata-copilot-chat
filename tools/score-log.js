#!/usr/bin/env node
// score-log.js - aggregate the extension's cluster delegation log (cluster-delegations.jsonl)
// into per-guidance metrics, so real-user turns can complement the synthetic eval suite.
//
// Usage:
//   node tools/score-log.js [--file <path>]... [--since 7d] [--gate] [--json]
//                           [--labels <path>] [--unlabelled] [--label <turnKey> yes|no|many [--note <text>]]
//
// With no --file it looks for the extension's globalStorage log next to the installed extension:
//   %APPDATA%/Code/User/globalStorage/<publisher>/strata*/cluster-delegations.jsonl
// Rotated ".1" files are read before the current one. Events are time-sorted and grouped by
// turnKey (a turn ends when 'turn' round returns to 0 or the gap exceeds 30 minutes). Sections
// are keyed by mode|guidanceHash so A/B guidance changes are visible in one report.

const fs = require('fs');
const path = require('path');
const os = require('os');

// ---- args -------------------------------------------------------------------------------------
function arg(name, dflt) {
    const i = process.argv.indexOf('--' + name);
    return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : dflt;
}
const has = (name) => process.argv.includes('--' + name);
const files = [];
for (let i = 2; i < process.argv.length; i++)
    if (process.argv[i] === '--file' && process.argv[i + 1]) files.push(process.argv[++i]);

function parseSince(s) {
    if (!s) return null;
    const m = /^(\d+)([smhdw])$/.exec(s);
    if (!m) throw new Error('--since expects e.g. 90m, 12h, 7d, 2w');
    const mult = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[m[2]];
    return Date.now() - Number(m[1]) * mult;
}
const since = parseSince(arg('since', null));

// ---- discovery --------------------------------------------------------------------------------
function defaultLogFiles() {
    const roots = [];
    if (process.platform === 'win32') roots.push(path.join(process.env.APPDATA || '', 'Code', 'User', 'globalStorage'));
    else if (process.platform === 'darwin') roots.push(path.join(os.homedir(), 'Library', 'Application Support', 'Code', 'User', 'globalStorage'));
    else roots.push(path.join(os.homedir(), '.config', 'Code', 'User', 'globalStorage'));
    const found = [];
    for (const root of roots) {
        if (!root || !fs.existsSync(root)) continue;
        for (const entry of fs.readdirSync(root)) {
            if (!/strata/i.test(entry)) continue;
            const dir = path.join(root, entry);
            let st;
            try { st = fs.statSync(dir); } catch { continue; }
            if (!st.isDirectory()) continue;
            for (const f of fs.readdirSync(dir))
                if (/cluster-delegations\.jsonl(\.\d+)?$/.test(f)) found.push(path.join(dir, f));
        }
    }
    return found;
}

// ---- read & parse -----------------------------------------------------------------------------
function readLines(fp) {
    let text;
    try { text = fs.readFileSync(fp, 'utf8'); } catch { return []; }
    const out = [];
    for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try { out.push(JSON.parse(line)); } catch { /* skip corrupt line */ }
    }
    return out;
}

let events = [];
const sourceFiles = files.length ? files : defaultLogFiles();
for (const fp of sourceFiles) {
    // read rotated (.1) copies before the live file so stable sort keeps chronological order
    const dir = path.dirname(fp), base = path.basename(fp);
    const rotated = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.startsWith(base + '.') && /^\.\d+$/.test(f.slice(base.length))).sort() : [];
    for (const r of rotated) events = events.concat(readLines(path.join(dir, r)));
    events = events.concat(readLines(fp));
}
events = events.filter(e => e && e.t && !Number.isNaN(Date.parse(e.t)));
if (since) events = events.filter(e => Date.parse(e.t) >= since);
events.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));

// ---- group into turns -------------------------------------------------------------------------
const TURN_GAP_MS = 30 * 60 * 1000;
const turns = new Map(); // key -> {key, mode, guidanceHash, schemaHash, round, events[], started, last}
let unkeyed = [];
for (const e of events) {
    if (!e.turnKey) { unkeyed.push(e); continue; }
    const ts = Date.parse(e.t);
    let t = turns.get(e.turnKey);
    if (t && (ts - t.last) > TURN_GAP_MS) t = null; // same key reused after a long gap: new turn
    if (!t) {
        t = { key: e.turnKey, mode: e.mode || '?', guidanceHash: e.guidanceHash || '?', schemaHash: e.schemaHash || '?', extVersion: e.extVersion || '?', redactVersion: e.redactVersion ?? '?', round: -1, events: [], started: ts, last: ts };
        turns.set(e.turnKey, t);
    }
    if (e.ev === 'turn') {
        if (t.round === 0 && e.round === 0 && t.events.some(x => x.ev === 'turn')) {
            // round back to 0 with an existing turn line: split into a fresh segment under same key
            const seg = { ...t, events: [], started: ts };
            turns.set(t.key + '#' + turns.size, seg);
        }
        t.round = e.round ?? t.round;
        if (e.mode) t.mode = e.mode;
        if (e.guidanceHash) t.guidanceHash = e.guidanceHash;
        if (e.schemaHash) t.schemaHash = e.schemaHash;
        if (e.extVersion) t.extVersion = e.extVersion;
        if (e.redactVersion !== undefined) t.redactVersion = e.redactVersion;
    }
    t.events.push(e);
    t.last = Math.max(t.last, ts);
}

// ---- metrics per section (mode|guidanceHash|build) --------------------------------------------
// Sonnet's fix 2: two different extension builds must never be pooled in one section, so the
// section key carries extVersion/redactVersion when the log has them ('?' for older logs).
const sections = new Map();
function sectionOf(t) {
    const k = t.mode + '|' + t.guidanceHash + '|' + (t.extVersion || '?') + '|rv' + (t.redactVersion ?? '?');
    if (!sections.has(k)) sections.set(k, { mode: t.mode, guidanceHash: t.guidanceHash, extVersion: t.extVersion || '?', redactVersion: t.redactVersion ?? '?', turns: [], events: [] });
    const s = sections.get(k);
    s.turns.push(t);
    s.events.push(...t.events);
    return s;
}
for (const t of turns.values()) sectionOf(t);

function median(arr) {
    if (!arr.length) return null;
    const a = arr.slice().sort((x, y) => x - y);
    return a.length % 2 ? a[(a.length - 1) / 2] : Math.round((a[a.length / 2 - 1] + a[a.length / 2]) / 2);
}
function pctl(arr, p) {
    if (!arr.length) return null;
    const a = arr.slice().sort((x, y) => x - y);
    return a[Math.min(a.length - 1, Math.floor(p * a.length))];
}

function buildReport() {
    const rep = { generated: new Date().toISOString(), files: sourceFiles, events: events.length, turns: turns.size, unkeyed: unkeyed.length, sections: [] };
    // "Cluster: All" is a speed-OUT (the same task to N machines), not N extra rounds. One
    // broadcast writes TWO lines: an ev:'all' line with the per-machine detail (hosts, results[])
    // and - on the tool path only - one ev:'delegate' summary line with how:'all'. Rules below:
    //   * round counts never add the delegate line and the all line together;
    //   * ev:'all' is the single source for the broadcast block, so results[] is counted once;
    //   * byRole/byHost keep coming from delegate lines only, so broadcast answers can never
    //     inflate them (they get their own per-machine block instead).
    const allLines = (es) => es.filter(e => e.ev === 'all');
    const isAllBroadcastDelegate = (e) => e.ev === 'delegate' && e.how === 'all';
    const isManyTaskDelegate = (e) => e.ev === 'delegate' && e.how === 'many';
    // Which path ran a broadcast. Newer logs say `via: 'tool'|'model'`; older ones overloaded the
    // `mode` field, which collided with the mode the turn is keyed by (chunk-5 Q10).
    const isModelBroadcast = (e) => e.via === 'model' || (!e.via && e.mode === 'model');
    const broadcastStats = (lines) => {
        const st = { broadcasts: lines.length, machinesAsked: 0, answered: 0, ok: 0, partial: 0, failed: 0, cancelled: 0, ms: [], perHost: new Map(), paths: {} };
        for (const l of lines) {
            if (l.cancelled) st.cancelled++;
            if (typeof l.ms === 'number') st.ms.push(l.ms);
            const p = l.via || (l.mode === 'model' ? 'model' : l.mode === 'tool' ? 'tool' : '?');
            st.paths[p] = (st.paths[p] || 0) + 1;
            const rows = Array.isArray(l.results) ? l.results : null;
            // Machines asked comes from results[] (a JSON array). The hosts CSV is only a fallback
            // for older logs, and a friendly label containing a comma makes one machine look like
            // two there (chunk-5 Q5).
            st.machinesAsked += rows ? rows.length : String(l.hosts || '').split(',').filter(x => x.trim()).length;
            // A run the user stopped struck every machine with an abort; those failures say nothing
            // about a machine, so the run counts as cancelled, never as N faults.
            const countsFaults = !l.cancelled;
            for (const r of (rows || [])) {
                // Keyed by the STABLE host:port, not the label - labels get renamed or collide, and
                // one machine's history then splits across two rows (chunk-5 Q5).
                const name = String((r && (r.host || r.label)) || '?');
                if (!st.perHost.has(name)) st.perHost.set(name, { n: 0, ok: 0, partial: 0, fail: 0, ms: [] });
                const b = st.perHost.get(name);
                b.n++;
                if (!r.ok) { if (countsFaults) { st.failed++; b.fail++; } }
                else if (r.partial) { st.partial++; st.answered++; b.partial++; }
                else { st.ok++; st.answered++; b.ok++; }
                // Only an answer measured anything; a failed attempt logged with ms:0 would drag
                // this machine's median and p90 toward zero.
                if (typeof r.ms === 'number' && r.ok) b.ms.push(r.ms);
            }
        }
        return st;
    };
    for (const s of sections.values()) {
        const dels = s.events.filter(e => e.ev === 'delegate');
        const emits = s.events.filter(e => e.ev === 'emit');
        const manys = s.events.filter(e => e.ev === 'many');
        const rejByReason = {};
        for (const d of dels) if (d.outcome === 'rejected') rejByReason[d.reason || '?'] = (rejByReason[d.reason || '?'] || 0) + 1;

        // emit-vs-run: tasks allowed at emit vs tasks actually run
        const emitTasks = emits.reduce((n, e) => n + (e.taskCount || 0), 0);
        const emitBlocked = emits.filter(e => e.allow === false).length;
        // Transport rounds (the PROMPTS.md denominator): one round per issued call, never per
        // machine and never per line. Which line stands for a round depends on the path, so the
        // rule is an explicit enumeration:
        //   1. ev:'delegate' with how 'one'/'auto'/'configured'  -> a single delegation
        //   2. ev:'delegate' with how 'all'                      -> a tool-issued Cluster: All
        //      (its ev:'all' line is mode='tool' and is machine detail only, never a round)
        //   3. ev:'many'                                         -> one clusterDelegateMany call,
        //      however many tasks it carried (its how:'many' task lines and any ev:'all' line of a
        //      broadcast task are folded into this one round)
        //   4. ev:'all' from the chat path (via:'model', or mode:'model' in older logs)
        //      -> a chat-pinned "Cluster: All" turn, which has no delegate line at all
        // Rejected calls wrote neither line and cannot be recovered from the log, so `rejected`
        // stays a separate number and is never folded into a ratio.
        const transportRounds =
            dels.filter(e => !isAllBroadcastDelegate(e) && !isManyTaskDelegate(e)).length
            + dels.filter(isAllBroadcastDelegate).length
            + manys.length
            + allLines(s.events).filter(isModelBroadcast).length;
        const ran = dels.filter(d => d.outcome !== 'rejected').length;
        const broadcast = broadcastStats(allLines(s.events));

        // V5 fold visibility (Sonnet rule): emit lines for the single tool mean the model wrote
        // singles the fold did NOT catch (splits across replies/rounds) - that is lost
        // parallelism. foldedFrom marks a fold that DID fire, with the single count it merged.
        const isSingleEmit = (e) => /(^|\.)clusterDelegate$/.test(e.name || '');
        const singlesEmits = emits.filter(isSingleEmit).length;
        const foldFirings = emits.filter(e => e.foldedFrom).length;
        const foldedSingles = emits.reduce((n, e) => n + (e.foldedFrom || 0), 0);
        const lostParallelTurns = s.turns.filter(t => t.events.filter(e => e.ev === 'emit' && isSingleEmit(e)).length >= 2).length;

        // per role & host. 'all' stays a role (the role axis is how the task was addressed) but is
        // dropped from the host axis: there is no machine named "all", and the broadcast block
        // below already reports each machine's answers.
        const byRole = new Map(), byHost = new Map();
        for (const d of dels) {
            if (d.outcome === 'rejected') continue;
            const pairs = [[byRole, d.role || '?']];
            if ((d.host || '?') !== 'all') pairs.push([byHost, d.host || '?']);
            for (const [map, key] of pairs) {
                if (!map.has(key)) map.set(key, { n: 0, ok: 0, partial: 0, fail: 0, ms: [], queue: [], tries: [], failovers: 0 });
                const b = map.get(key);
                b.n++;
                if (d.outcome === 'ok') b.ok++; else if (d.outcome === 'partial') b.partial++; else b.fail++;
                if (typeof d.ms === 'number') b.ms.push(d.ms);
                if (typeof d.queueMs === 'number') b.queue.push(d.queueMs);
                if (typeof d.tries === 'number') b.tries.push(d.tries);
                b.failovers += d.failovers || 0;
            }
        }
        const fmt = (map) => [...map.entries()].map(([name, b]) => ({
            name, n: b.n, ok: b.ok, partial: b.partial, fail: b.fail,
            okRate: b.n ? +(b.ok / b.n).toFixed(2) : null,
            failoverRate: b.n ? +(b.failovers / b.n).toFixed(2) : null,
            meanTries: b.tries.length ? +(b.tries.reduce((x, y) => x + y, 0) / b.tries.length).toFixed(2) : null,
            medianMs: median(b.ms), p90Ms: pctl(b.ms, 0.9), medianQueueMs: median(b.queue),
        })).sort((a, b) => b.n - a.n);

        // budget signals
        const manyUnderRun = manys.filter(m => (m.tasks || 0) > (m.ran || 0) && (m.rejected || 0) === 0 && (m.deduped || 0) === 0).length;
        const budgetRej = (rejByReason['budget'] || 0);
        const turnsAtLimit = s.turns.filter(t => t.events.some(e => e.ev === 'emit' && e.allow === false)).length;

        rep.sections.push({
            mode: s.mode, guidanceHash: s.guidanceHash, extVersion: s.extVersion, redactVersion: s.redactVersion,
            volume: { turns: s.turns.length, emits: emits.length, manyCalls: manys.length, delegateEvents: dels.length, transportRounds, ran, rejected: dels.length - ran },
            emitVsRun: { emitTasks, blockedAtEmit: emitBlocked, ran, manyPartial: manyUnderRun },
            fold: { singlesEmits, foldFirings, foldedSingles, lostParallelTurns },
            broadcast: {
                broadcasts: broadcast.broadcasts,
                machinesAsked: broadcast.machinesAsked,
                answered: broadcast.answered,
                ok: broadcast.ok,
                partial: broadcast.partial,
                failed: broadcast.failed,
                cancelled: broadcast.cancelled,
                byPath: broadcast.paths,
                medianMs: median(broadcast.ms),
                p90Ms: pctl(broadcast.ms, 0.9),
                byMachine: [...broadcast.perHost.entries()].map(([name, b]) => ({
                    name, n: b.n, ok: b.ok, partial: b.partial, fail: b.fail,
                    okRate: b.n ? +(b.ok / b.n).toFixed(2) : null,
                    medianMs: median(b.ms), p90Ms: pctl(b.ms, 0.9),
                })).sort((a, b) => b.n - a.n),
            },
            rejectionsByReason: rejByReason,
            byRole: fmt(byRole), byHost: fmt(byHost),
            budget: { emitBlocked, budgetRejections: budgetRej, turnsAtLimit },
        });
    }
    return rep;
}
const report = buildReport();

// ---- labels -----------------------------------------------------------------------------------
// When no log file was found (fresh install, extension not used yet), fall back to the extension's
// globalStorage labels path so --label can always create the file. Matches where activate() points
// the delegation log: <globalStorage>/strata.strata-copilot-chat/cluster-delegations-labels.jsonl.
function storageLabelsFile() {
    let root;
    if (process.platform === 'win32') root = path.join(process.env.APPDATA || '', 'Code', 'User', 'globalStorage');
    else if (process.platform === 'darwin') root = path.join(os.homedir(), 'Library', 'Application Support', 'Code', 'User', 'globalStorage');
    else root = path.join(os.homedir(), '.config', 'Code', 'User', 'globalStorage');
    if (!root || !path.isAbsolute(root)) return null;
    return path.join(root, 'strata.strata-copilot-chat', 'cluster-delegations-labels.jsonl');
}
function labelsFile() {
    const explicit = arg('labels', null);
    if (explicit) return explicit;
    const first = sourceFiles.find(f => /cluster-delegations\.jsonl(\.\d+)?$/.test(path.basename(f)));
    if (first) return first.replace(/cluster-delegations\.jsonl(\.\d+)?$/, 'cluster-delegations-labels.jsonl');
    return storageLabelsFile();
}
function readLabels() {
    const lp = labelsFile();
    if (!lp) return { lp: null, labels: new Map() };
    const map = new Map();
    for (const l of readLines(lp)) if (l && l.turnKey) map.set(l.turnKey, l);
    return { lp, labels: map };
}

const labelArg = arg('label', null);
if (labelArg) {
    const verdict = process.argv[process.argv.indexOf('--label') + 2];
    const noteI = process.argv.indexOf('--note');
    const note = noteI >= 0 ? (process.argv[noteI + 1] || '') : '';
    if (!['yes', 'no', 'many'].includes(verdict)) {
        console.error('--label expects <turnKey> yes|no|many [--note text]');
        process.exit(2);
    }
    const { lp } = labelsFile() ? { lp: labelsFile() } : { lp: null };
    if (!lp) { console.error('No labels file could be derived; pass --labels <path> or --file <log path>.'); process.exit(2); }
    try { fs.mkdirSync(path.dirname(lp), { recursive: true }); } catch { /* existing dir, or surface below */ }
    try {
        fs.appendFileSync(lp, JSON.stringify({ t: new Date().toISOString(), turnKey: labelArg, verdict, note, guidanceHash: (turns.get(labelArg) || {}).guidanceHash || null }) + '\n');
    } catch (e) {
        console.error(`Could not write labels file ${lp}: ${e && e.message || e}`);
        console.error('Pass --labels <path> to choose a writable location.');
        process.exit(2);
    }
    console.log('labelled ' + labelArg + ' -> ' + verdict + ' in ' + lp);
    process.exit(0);
}

// ---- output -----------------------------------------------------------------------------------
const { lp, labels } = readLabels();
if (has('unlabelled')) {
    const missing = [...turns.values()].filter(t => t.events.some(e => e.ev === 'delegate') && !labels.has(t.key));
    console.log(`Unlabelled turns with delegations: ${missing.length} (labels file: ${lp || 'none found'})`);
    for (const t of missing.slice(0, 50))
        console.log(`  ${t.key}  ${new Date(t.started).toISOString()}  mode=${t.mode}  delegates=${t.events.filter(e => e.ev === 'delegate').length}`);
    process.exit(0);
}

if (has('json')) {
    console.log(JSON.stringify(report, null, 2));
} else {
    console.log(`Cluster log score report - ${events.length} events, ${turns.size} turns from ${sourceFiles.length} file(s)`);
    if (!sourceFiles.length)
        console.log('(no log files found; pass --file <path> or install the extension so globalStorage contains cluster-delegations.jsonl)');
    if (unkeyed.length) console.log(`Tag misses (events without turnKey): ${unkeyed.length}`);
    for (const s of report.sections) {
        console.log('');
        console.log(`=== mode=${s.mode} guidance=${s.guidanceHash} build=${s.extVersion} redact=${s.redactVersion} ===`);
        console.log(`Volume: turns=${s.volume.turns} emits=${s.volume.emits} manyCalls=${s.volume.manyCalls} delegates=${s.volume.delegateEvents} ran=${s.volume.ran} rejected=${s.volume.rejected}`);
        console.log(`Emit-vs-run: tasks-at-emit=${s.emitVsRun.emitTasks} blocked-at-emit=${s.emitVsRun.blockedAtEmit} ran=${s.emitVsRun.ran} many-partially-run=${s.emitVsRun.manyPartial}`);
        console.log(`Fold: singles-emitted=${s.fold.singlesEmits} fold-firings=${s.fold.foldFirings} singles-merged=${s.fold.foldedSingles} multi-single-turns=${s.fold.lostParallelTurns}`);
        console.log(`Broadcasts: runs=${s.broadcast.broadcasts} machines-asked=${s.broadcast.machinesAsked} answered=${s.broadcast.answered} (ok=${s.broadcast.ok} partial=${s.broadcast.partial}) failed=${s.broadcast.failed} cancelled=${s.broadcast.cancelled} medMs=${s.broadcast.medianMs} p90Ms=${s.broadcast.p90Ms}`);
        for (const m of s.broadcast.byMachine)
            console.log(`  machine ${m.name}: n=${m.n} ok=${m.ok} partial=${m.partial} fail=${m.fail} okRate=${m.okRate} medMs=${m.medianMs} p90Ms=${m.p90Ms}`);
        console.log('Rejections by reason: ' + JSON.stringify(s.rejectionsByReason));
        console.log('By role:');
        for (const r of s.byRole)
            console.log(`  ${r.name}: n=${r.n} ok=${r.ok} partial=${r.partial} fail=${r.fail} okRate=${r.okRate} failover=${r.failoverRate} tries=${r.meanTries} medMs=${r.medianMs} p90Ms=${r.p90Ms} queueMs=${r.medianQueueMs}`);
        console.log('By host:');
        for (const h of s.byHost)
            console.log(`  ${h.name}: n=${h.n} ok=${h.ok} partial=${h.partial} fail=${h.fail} okRate=${h.okRate} failover=${h.failoverRate} tries=${h.meanTries} medMs=${h.medianMs} p90Ms=${h.p90Ms} queueMs=${h.medianQueueMs}`);
        console.log(`Budget: blockedAtEmit=${s.budget.emitBlocked} budgetRejections=${s.budget.budgetRejections} turnsAtLimit=${s.budget.turnsAtLimit}`);
    }
    const labelled = [...turns.keys()].filter(k => labels.has(k)).length;
    const withDel = [...turns.values()].filter(t => t.events.some(e => e.ev === 'delegate')).length;
    console.log(`\nLabel coverage: ${labelled}/${withDel} delegation turns labelled${lp ? ' (' + lp + ')' : ' (no labels file)'}`);
}

if (has('gate') && unkeyed.length) {
    console.error(`gate: ${unkeyed.length} events without turnKey`);
    process.exit(1);
}
