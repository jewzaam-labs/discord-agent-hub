# Deploys origin/main to the live hub. Run every 5 min by the task HubAutoDeploy (scripts\install-auto-deploy.ps1).
# Flow: fetch; if origin/main is ahead of the main checkout, run `make check` on it in a temp worktree; on pass fast-forward the
# checkout, restart the hub and wait for a new pid; then drop a notice into the hub inject folder (main thread, counts as unread).
# A failed sha is recorded and skipped until you delete it from the state file. Windows PowerShell 5.1, no prompts.
# -DryRun: fetch, compare, test only; no pull, no restart, no notice. -ForceTest (dry run only): test origin/main even if deployed.
param(
  [switch]$DryRun,
  [switch]$ForceTest,
  [string]$Repo = 'C:\Users\thele\source\discord-agent-hub'
)
$ErrorActionPreference = 'Continue'
$node = 'C:\Program Files\nodejs\node.exe'
$data = Join-Path $env:LOCALAPPDATA 'discord-agent-hub'
$logFile = Join-Path $data 'auto-deploy.log'
$stateFile = Join-Path $data 'auto-deploy.json'
$lockFile = Join-Path $data 'auto-deploy.lock'
$injectDir = Join-Path $data 'inject'
New-Item -ItemType Directory -Force -Path $data | Out-Null

function Write-Log([string]$m) {
  $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
  Add-Content -Path $logFile -Value $line -Encoding UTF8
  if ($DryRun) { Write-Output $line }
}

# Runs an executable with a time limit; returns the exit code (-1 on timeout, the process tree is killed). Output goes to $out.
function Invoke-Limited([string]$exe, [string[]]$argList, [string]$cwd, [int]$seconds, [string]$out) {
  $p = Start-Process -FilePath $exe -ArgumentList $argList -WorkingDirectory $cwd -WindowStyle Hidden -PassThru -RedirectStandardOutput $out -RedirectStandardError ($out + '.err')
  $null = $p.Handle
  if (-not $p.WaitForExit($seconds * 1000)) {
    & taskkill.exe /PID $p.Id /T /F 2>&1 | Out-Null
    return -1
  }
  return $p.ExitCode
}

function Invoke-Git([string[]]$gitArgs, [int]$seconds = 60) {
  $out = Join-Path $env:TEMP ('ad-git-{0}.txt' -f [guid]::NewGuid().ToString('N'))
  $code = Invoke-Limited 'git.exe' $gitArgs $Repo $seconds $out
  $text = ''
  if (Test-Path $out) { $text = [IO.File]::ReadAllText($out) }
  Remove-Item $out, ($out + '.err') -Force -ErrorAction SilentlyContinue
  return @{ Code = $code; Text = $text.Trim() }
}

function Read-State {
  $st = @{ failed = @{}; reported = @{} }
  if (Test-Path $stateFile) {
    try {
      $j = Get-Content $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
      foreach ($k in 'failed', 'reported') { if ($j.$k) { foreach ($p in $j.$k.PSObject.Properties) { $st[$k][$p.Name] = [string]$p.Value } } }
    } catch { }
  }
  return $st
}

function Save-State($st) {
  $tmp = $stateFile + '.tmp'
  [IO.File]::WriteAllText($tmp, ($st | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding($false)))
  Move-Item -Force $tmp $stateFile
}

# Atomic inject file: the hub ignores .tmp, reads the .json after the rename. Survives a hub restart.
function Send-Notice([string]$text) {
  if ($DryRun) { Write-Log "dry run, notice would be: $text"; return }
  New-Item -ItemType Directory -Force -Path $injectDir | Out-Null
  $id = 'auto-deploy-{0}' -f [guid]::NewGuid().ToString('N')
  $tmp = Join-Path $injectDir ($id + '.json.tmp')
  $body = @{ threadId = 'main'; from = 'auto-deploy'; text = $text; unread = $true } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($tmp, $body, (New-Object Text.UTF8Encoding($false)))
  Move-Item -Force $tmp (Join-Path $injectDir ($id + '.json'))
}

function Get-Subject([string]$sha) {
  $s = (Invoke-Git @('log', '-1', '--format=%s', $sha)).Text
  return (($s -replace '[^\x20-\x7E]', '') -replace '[\[\]()<>|`*_]', '').Trim()
}

function Get-HubPids {
  @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*--log-file*hub.log*' } | ForEach-Object { $_.ProcessId })
}

function Fail-Notice($st, [string]$sha, [string]$reason, [string]$old, [bool]$record) {
  $subj = Get-Subject $sha
  if ($record) { $st.failed[$sha] = $reason } else { $st.reported[$sha] = $reason }
  if (-not $DryRun) { Save-State $st }
  Write-Log "not deployed: $reason on $sha"
  Send-Notice ('Hub not deployed: {0} on {1} {2}; still running {3}' -f $reason, $sha.Substring(0, 7), $subj, $old.Substring(0, 7))
}

# ---- single instance (lock file with stale-pid check) ----
if (Test-Path $lockFile) {
  $lp = 0
  try { $lp = [int](Get-Content $lockFile -Raw -ErrorAction Stop).Trim() } catch { }
  if ($lp -and $lp -ne $PID -and (Get-Process -Id $lp -ErrorAction SilentlyContinue)) { exit 0 }
}
Set-Content -Path $lockFile -Value $PID
$wt = $null
try {
  $f = Invoke-Git @('fetch', 'origin', 'main') 120
  if ($f.Code -ne 0) { Write-Log "fetch failed ($($f.Code)): $($f.Text)"; exit 0 }
  $new = (Invoke-Git @('rev-parse', 'origin/main')).Text
  $old = (Invoke-Git @('rev-parse', 'HEAD')).Text
  if ($new -notmatch '^[0-9a-f]{40}$' -or $old -notmatch '^[0-9a-f]{40}$') { Write-Log 'rev-parse failed'; exit 0 }
  if ($new -eq $old -and -not ($DryRun -and $ForceTest)) { if ($DryRun) { Write-Log "up to date at $($new.Substring(0,7))" }; exit 0 }
  $st = Read-State
  if ($st.failed.ContainsKey($new)) { if ($DryRun) { Write-Log "$($new.Substring(0,7)) already failed, skipped" }; exit 0 }

  if (-not $DryRun -or -not $ForceTest) {
    $branch = (Invoke-Git @('rev-parse', '--abbrev-ref', 'HEAD')).Text
    $problem = ''
    if ($branch -ne 'main') { $problem = "checkout not on main ($branch)" }
    elseif ((Invoke-Git @('status', '--porcelain')).Text) { $problem = 'checkout dirty' }
    elseif ((Invoke-Git @('merge-base', '--is-ancestor', $old, $new)).Code -ne 0) { $problem = 'checkout diverged from origin/main' }
    if ($problem) {
      if ($DryRun) { Write-Log "would skip: $problem" }
      elseif (-not $st.reported.ContainsKey($new)) { Fail-Notice $st $new $problem $old $false }
      exit 0
    }
  }

  # ---- test the new commit away from the live checkout ----
  $wt = Join-Path $Repo '.worktrees\auto-deploy'
  if (Test-Path $wt) { Invoke-Git @('worktree', 'remove', '--force', $wt) | Out-Null; if (Test-Path $wt) { Remove-Item -Recurse -Force $wt -ErrorAction SilentlyContinue } }
  Invoke-Git @('worktree', 'prune') | Out-Null
  $a = Invoke-Git @('worktree', 'add', '--detach', $wt, $new) 120
  if ($a.Code -ne 0) { Write-Log "worktree add failed: $($a.Text)"; $wt = $null; exit 0 }
  $make = (Get-Command make.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (-not $make) { $make = 'make.exe' }
  $env:PATH = 'C:\Program Files\nodejs;' + $env:PATH
  $testLog = Join-Path $data ('auto-deploy-{0}.test.log' -f $new.Substring(0, 7))
  Write-Log "testing $($new.Substring(0,7)) (live at $($old.Substring(0,7)))"
  $code = Invoke-Limited $make @('check') $wt 600 $testLog
  Get-Content ($testLog + '.err') -ErrorAction SilentlyContinue | Add-Content -Path $testLog
  Remove-Item ($testLog + '.err') -Force -ErrorAction SilentlyContinue
  if ($code -ne 0) {
    $why = if ($code -eq -1) { 'make check timed out' } else { "make check failed, log $testLog" }
    if ($DryRun) { Write-Log "dry run: $why" } else { Fail-Notice $st $new $why $old $true }
    exit 0
  }
  Write-Log "make check passed on $($new.Substring(0,7))"
  if ($DryRun) { Write-Log "dry run: would pull, restart the hub and notify"; exit 0 }

  # ---- deploy ----
  $pull = Invoke-Git @('pull', '--ff-only', 'origin', 'main') 120
  if ($pull.Code -ne 0) { Write-Log "pull failed: $($pull.Text)"; Fail-Notice $st $new 'fast-forward failed' $old $false; exit 0 }
  $n = [int](Invoke-Git @('rev-list', '--count', "$old..$new")).Text
  $oldPids = Get-HubPids
  foreach ($hp in $oldPids) { Stop-Process -Id $hp -Force -ErrorAction SilentlyContinue }
  $sa = Invoke-Limited 'powershell.exe' @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Repo 'scripts\start-all.ps1')) $Repo 90 (Join-Path $env:TEMP 'auto-deploy-start.txt')
  $newPid = $null
  $deadline = (Get-Date).AddSeconds(120)
  while ((Get-Date) -lt $deadline -and -not $newPid) {
    $newPid = Get-HubPids | Where-Object { $oldPids -notcontains $_ } | Select-Object -First 1
    if (-not $newPid) { Start-Sleep -Seconds 3 }
  }
  if (-not $newPid) { Write-Log "no new hub pid (start-all exit $sa)"; Fail-Notice $st $new 'hub did not restart' $old $true; exit 0 }
  Write-Log "deployed $($new.Substring(0,7)), hub pid $newPid"
  $subj = Get-Subject $new
  Send-Notice ('Hub deployed [{0} {1}](<https://github.com/jewzaam-labs/discord-agent-hub/commit/{2}>) ({3} commits)' -f $new.Substring(0, 7), $subj, $new, $n)
}
finally {
  if ($wt -and (Test-Path $wt)) {
    Invoke-Git @('worktree', 'remove', '--force', $wt) | Out-Null
    if (Test-Path $wt) { Remove-Item -Recurse -Force $wt -ErrorAction SilentlyContinue }
  }
  Remove-Item $lockFile -Force -ErrorAction SilentlyContinue
}
