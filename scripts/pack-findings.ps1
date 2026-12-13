# Zips the findings of the last review run (Findings-*.md/.json in the worktree root) as <label>-<yyyyMMdd-HHmmss>.zip in
# <worktree parent>\review-zips, so a later review never overwrites an earlier one. Prints the zip path (or "none: <why>").
param([Parameter(Mandatory)][string]$Dir, [Parameter(Mandatory)][string]$Label)
$ErrorActionPreference = 'Stop'
$wt = (Resolve-Path $Dir).Path
$files = @(Get-ChildItem -LiteralPath $wt -File -Filter 'Findings-*' | Where-Object { $_.Extension -in '.md', '.json' })
if (-not $files) { 'none: no Findings-* files in ' + $wt; exit 0 }
$out = Join-Path (Split-Path $wt -Parent) 'review-zips'
New-Item -ItemType Directory -Force $out | Out-Null
$safe = ($Label -replace '[^A-Za-z0-9._-]', '-').Trim('-')
$zip = Join-Path $out ("$safe-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.zip')
Compress-Archive -LiteralPath $files.FullName -DestinationPath $zip -CompressionLevel Optimal
$zip -replace '\\', '/'
