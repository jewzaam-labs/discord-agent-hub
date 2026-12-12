<#
Stores the hub's Discord bot token in %APPDATA%\discord-agent-hub\secrets.env, readable only by the current user.
Run it yourself in a normal PowerShell window; it prompts with hidden input. The token is never printed.
  powershell -ExecutionPolicy Bypass -File scripts\set-token.ps1
#>
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:APPDATA 'discord-agent-hub'
New-Item -ItemType Directory -Force $dir | Out-Null
$sec = Read-Host 'Paste the Discord BOT token (input hidden)' -AsSecureString
$tok = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)).Trim()
if ($tok -notmatch '^[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{20,}$') { Write-Error 'That does not look like a Discord bot token (three dot-separated parts). Nothing written.'; exit 1 }
$f = Join-Path $dir 'secrets.env'
[IO.File]::WriteAllText($f, "DISCORD_BOT_TOKEN=$tok`n", (New-Object Text.UTF8Encoding $false))
icacls.exe $f /inheritance:r | Out-Null
icacls.exe $f /grant:r "$($env:USERNAME):(R,W)" | Out-Null
Write-Output "Saved to $f (your account only). The token was not printed."
