# Registers the per-user task HubAutoDeploy: scripts\auto-deploy.ps1 every 5 minutes, hidden. Re-run to update. Remove: Unregister-ScheduledTask HubAutoDeploy.
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot 'auto-deploy.ps1'
$arg = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}"' -f $script
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 20) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'HubAutoDeploy' -Action $action -Trigger $trigger -Settings $settings -Description 'Deploy discord-agent-hub origin/main after make check' -Force | Out-Null
Write-Output 'HubAutoDeploy registered'
