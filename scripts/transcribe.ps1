<#
Transcribes one audio file, or a folder of parts (NNNN.webm|ogg|mp4|m4a|wav|mp3), as ONE recording with local-transcribe
(faster-whisper, VAD, look-back context). Prints only the transcript on stdout; errors go to stderr with exit 1.
  .\transcribe.ps1 -Path C:\path\voice.ogg|C:\path\recording-dir [-TimeoutSec 3600]
#>
param([Parameter(Mandatory)][string]$Path, [int]$TimeoutSec = 3600)
$ErrorActionPreference = 'Stop'
$tmp = Join-Path $env:TEMP ('hub-transcribe-' + [guid]::NewGuid().ToString('N'))

# Runs an exe with a time limit; returns exit code, stdout and stderr (the process tree is killed on timeout).
function Invoke-Bounded([string]$Exe, [string[]]$Arguments, [int]$Seconds, [string]$Tag, [string]$Priority = 'Normal') {
  $o = Join-Path $tmp "$Tag.out"; $e = Join-Path $tmp "$Tag.err"
  $p = Start-Process $Exe -ArgumentList $Arguments -PassThru -WindowStyle Hidden -RedirectStandardOutput $o -RedirectStandardError $e
  $null = $p.Handle
  if ($Priority -ne 'Normal') { try { $p.PriorityClass = $Priority } catch { } } # best effort: the process may already be gone
  if (-not $p.WaitForExit($Seconds * 1000)) { & taskkill.exe /PID $p.Id /T /F | Out-Null; throw "$Tag timed out after $Seconds s" }
  $p.WaitForExit()
  [pscustomobject]@{ Code = $p.ExitCode; Out = (Get-Content $o -Raw -Encoding UTF8); Err = (Get-Content $e -Raw -Encoding UTF8) }
}
# The last non-empty stderr line is the actual error (python prints warnings and a traceback first).
function Get-LastLine([string]$s) { $l = @(($s -split "`n") | Where-Object { $_.Trim() }); if ($l.Count) { $l[-1].Trim() } else { "" } }
function Quote([string]$s) { '"' + $s + '"' }

try {
  if (-not (Test-Path -LiteralPath $Path)) { throw "not found: $Path" }
  New-Item -ItemType Directory $tmp | Out-Null
  $ff = (Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages') -Recurse -Filter ffmpeg.exe -ErrorAction SilentlyContinue | Select-Object -First 1).FullName
  if (-not $ff) { throw 'ffmpeg not found (winget install Gyan.FFmpeg)' }
  $lt = (Get-Command local-transcribe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (-not $lt) { $lt = Join-Path $env:LOCALAPPDATA 'Programs\Python\Python314\Scripts\local-transcribe.exe' }
  if (-not (Test-Path -LiteralPath $lt)) { throw 'local-transcribe not found' }
  # Run the package with its own python, not the pip launcher: the launcher's python child would not inherit the raised priority.
  $py = Join-Path (Split-Path (Split-Path $lt)) 'python.exe'
  $pre = if (Test-Path -LiteralPath $py) { @('-m', 'local_transcribe_ui') } else { $py = $lt; @() }

  $wav = Join-Path $tmp 'a.wav'
  $conv = @('-y', '-loglevel', 'error')
  if ((Get-Item -LiteralPath $Path).PSIsContainer) {
    $files = @(Get-ChildItem -LiteralPath $Path -File | Where-Object { $_.Name -match '^\d{4}\.(webm|ogg|mp4|m4a|wav|mp3)$' } | Sort-Object Name)
    if ($files.Count -eq 0) { throw 'no audio parts in folder' }
    $list = Join-Path $tmp 'list.txt'
    $lines = $files | ForEach-Object { "file '" + $_.FullName.Replace('\', '/').Replace("'", "'\''") + "'" }
    [IO.File]::WriteAllLines($list, [string[]]$lines, (New-Object Text.UTF8Encoding($false)))
    $conv += @('-f', 'concat', '-safe', '0', '-i', (Quote $list))
  } else {
    $conv += @('-i', (Quote $Path))
  }
  $conv += @('-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', (Quote $wav))
  $r = Invoke-Bounded $ff $conv 1800 'ffmpeg'
  if ($r.Code -ne 0) { throw "ffmpeg failed (exit $($r.Code)): $(Get-LastLine $r.Err)" }
  if (-not (Test-Path -LiteralPath $wav)) { throw 'ffmpeg produced no audio (unsupported or empty input)' }

  $a = $pre + @('transcribe', (Quote $wav), '--quiet')
  foreach ($c in @((Join-Path $env:USERPROFILE '.config\local-transcribe-config.json'), (Join-Path $env:APPDATA 'local-transcribe\config.json'))) {
    if (Test-Path -LiteralPath $c) { $a += @('--config', (Quote $c)); break }
  }
  # AboveNormal: the owner waits on the transcript while agent work competes for the CPU
  $r = Invoke-Bounded $py $a $TimeoutSec 'transcribe' 'AboveNormal'
  if ($r.Code -ne 0) { throw "local-transcribe failed (exit $($r.Code)): $(Get-LastLine $r.Err)" }
  $m = [regex]::Match([string]$r.Out, '(?s)\[BEGIN[^\]]*\](.*?)\[END\]')
  if (-not $m.Success) { throw 'local-transcribe printed no [BEGIN]..[END] transcript' }
  $text = ($m.Groups[1].Value -replace '\s*[\r\n]+\s*', ' ').Trim()
  if ($text) { [Console]::Out.WriteLine($text) }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
} finally {
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
