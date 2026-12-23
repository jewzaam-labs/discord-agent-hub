# Starts runner then hub if not already running. Used by the AgentHubStart logon task.
$ErrorActionPreference = 'Stop'
$src = 'C:\Users\thele\source'
$node = 'C:\Program Files\nodejs\node.exe'
# Hub-hosted sessions must not fire the old system's Stop-hook pings to its Discord channel: ORCH_WORKER exempts them (hooks read it).
$env:ORCH_WORKER = '1'
$log = Join-Path $env:LOCALAPPDATA 'discord-agent-hub\hub.log'

function Test-Running($pattern) {
    [bool](Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like $pattern })
}

if (-not (Test-Running '*discord-agent-runner*host.ts*')) {
    Start-Process conhost.exe -ArgumentList '--headless', "`"$node`"", 'src/main.ts' -WorkingDirectory "$src\discord-agent-runner" -WindowStyle Hidden
    Start-Sleep -Seconds 5
}
if (-not (Test-Running '*--log-file*hub.log*')) {
    Start-Process conhost.exe -ArgumentList '--headless', "`"$node`"", 'src/main.ts', '--log-file', "`"$log`"" -WorkingDirectory "$src\discord-agent-hub" -WindowStyle Hidden
}
