# Serial control-arm chain (Sonnet's tiny-rename controls). NEVER run two of these at once.
# Run from repo root: powershell -File eval\out\chain2.ps1
$ErrorActionPreference = 'Continue'
$log = 'eval\out\chain2.log'
"== chain2 start $(Get-Date -Format o) ==" *> $log

# Arm (0): paired reference on the current (fold) build, same 12 seeds as the control arms.
"== ctrl-normal: tiny cases, live build, auto, 12 runs $(Get-Date -Format o) ==" *>> $log
node eval\delegation-eval.js --runs 12 --mode auto --case tiny-rename,tiny-regex,tiny-translate,tiny-lookup,tiny-batch --label ctrl-normal --meta eval\meta.json *>> $log

# Arm (i): host prompt + host tools ONLY (no cluster tools, no guidance) on the 5 tiny cases.
"== ctrl-off: tiny cases, --nocluster, auto, 12 runs $(Get-Date -Format o) ==" *>> $log
node eval\delegation-eval.js --runs 12 --mode auto --case tiny-rename,tiny-regex,tiny-translate,tiny-lookup,tiny-batch --nocluster --label ctrl-off --meta eval\meta.json *>> $log

# Arm (ii): host tools stripped from the wire (model can only answer or delegate).
"== ctrl-nohosttools: tiny cases, --nohosttools, auto, 12 runs $(Get-Date -Format o) ==" *>> $log
node eval\delegation-eval.js --runs 12 --mode auto --case tiny-rename,tiny-regex,tiny-translate,tiny-lookup,tiny-batch --nohosttools --label ctrl-nohosttools --meta eval\meta.json *>> $log

"== chain2 done $(Get-Date -Format o) ==" *>> $log
