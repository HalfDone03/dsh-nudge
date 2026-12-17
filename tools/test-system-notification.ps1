# A smoke probe, not a UI assertion. It uses the same native API as fullscreen fallback.
# Check your output device and volume first. Audio is played by a headless helper,
# not inside the native toast; no visible desktop card is created or activated.
param()
$ErrorActionPreference = 'Stop'
$source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot '..\lib\popup.ps1'))
$start = $source.IndexOf('function Get-NotificationMarkup {')
$end = $source.IndexOf('function Invoke-FullscreenFallback {', $start)
if ($start -lt 0 -or $end -lt 0) { throw 'notification helpers missing' }
Invoke-Expression $source.Substring($start, $end - $start)
function Write-Status { param([hashtable]$Status) [Console]::Out.WriteLine(($Status | ConvertTo-Json -Compress -Depth 4)) }
$payload = @{ kind = 'completed'; title = 'DSH Nudge'; body = 'Native notification smoke probe'; sound = @{ enabled = $false; source = 'tts' } }
if ($null -eq (Get-NotificationMarkup $payload)) { throw 'notification XML could not be built' }
if (-not (Submit-FullscreenNotification -Kind 'completed')) { exit 2 }
exit 0
