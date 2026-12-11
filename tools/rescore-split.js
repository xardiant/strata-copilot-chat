// One-off re-scorer: splits the old "false-delegation (tiny)" metric into falseCluster vs
// hostNoise and reports silent / finish=length, from the stored per-run JSON (calls[].name).
// Usage: node tools/rescore-split.js eval/out/<a>.json eval/out/<b>.json ...
const fs = require('fs');

function isClusterName(n) {
    return /^strata\.cluster/i.test(n || '');
}

for (const file of process.argv.slice(2)) {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const label = (j.meta && j.meta.label) ? j.meta.label : file.split(/[\\/]/).pop();
    const tiny = j.results.filter(r => r.class === 'tiny');
    const lines = [];
    const count = (arr, pred) => arr.filter(pred).length;

    const falseCluster = count(tiny, r => r.calls.some(c => isClusterName(c.name)));
    const hostNoiseRuns = count(tiny, r => r.calls.some(c => !isClusterName(c.name)));
    const failFalseCluster = count(tiny, r => !r.pass && r.calls.some(c => isClusterName(c.name)));
    const failHostNoise = count(tiny, r => !r.pass && !r.calls.some(c => isClusterName(c.name)) && r.calls.length > 0);
    const failSilent = count(tiny, r => !r.pass && r.calls.length === 0);
    const silentAll = count(j.results, r => r.silent);
    const lengthAll = count(j.results, r => r.finish === 'length');

    lines.push(`== ${label} (guidance ${j.hashes && j.hashes.guidanceHash}) results=${j.results.length}`);
    lines.push(`   tiny n=${tiny.length}: clusterFired=${falseCluster} hostToolRuns=${hostNoiseRuns}`);
    lines.push(`   tiny FAILS by shape: falseCluster=${failFalseCluster} hostNoise=${failHostNoise} silentNoCall=${failSilent}`);
    lines.push(`   all: silent=${silentAll} finish=length=${lengthAll}`);

    const rec = {};
    for (const r of j.results) {
        if (r.class === 'tiny') continue;
        rec[r.case] = rec[r.case] || {};
        rec[r.case][r.mode] = rec[r.case][r.mode] || { pass: 0, n: 0 };
        rec[r.case][r.mode].n++;
        if (r.pass) rec[r.case][r.mode].pass++;
    }
    for (const c of Object.keys(rec).sort()) {
        const m = rec[c];
        lines.push(`   ${c}: auto ${m.auto ? m.auto.pass + '/' + m.auto.n : '-'} suggest ${m.suggest ? m.suggest.pass + '/' + m.suggest.n : '-'}`);
    }
    console.log(lines.join('\n'));
}
