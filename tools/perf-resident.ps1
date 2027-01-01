# Perf builder: derives lib/popup-resident.ps1 from lib/popup.ps1.
# Run:  powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf-resident.ps1
#
# Why: every one-shot helper (powershell.exe) pays process start + Native.Win load +
# WPF assembly load + first JIT for every card (~1.8s cold measured). The resident
# helper pays once, keeps ONE hidden WPF Application alive, and serves each
# reminder by closing the old window and calling the same card-building code
# inside a fresh Show-Card invocation on the same STA dispatcher.
#
# The derived script is ASCII only, like popup.ps1. Every replacement is anchored
# on an exact line: if popup.ps1 moves, generation fails instead of emitting junk.
#
# Resident protocol (JSON lines on stdout; every line carries seq):
#   {"type":"resident-ready","seq":-1,"pid":N,"warmupMs":n}
#   {"type":"resident-pong","seq":N,"active":bool}
#   {"type":"resident-bye","seq":N}
#   {"type":"resident-error","seq":N,"message":"..."}
# plus the ordinary one-shot status lines with seq attached.
# Requests arrive on stdin, one compact JSON object per line:
#   {"op":"show","seq":N,"payload":{...},"config":{...}}
#   {"op":"ping","seq":N} | {"op":"shutdown","seq":N}
# config: staySeconds, margin, dsProcess, preview, trace, soundInProcess
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root 'lib/popup.ps1'
$out = Join-Path $root 'lib/popup-resident.ps1'
$raw = [System.IO.File]::ReadAllText($src).Replace([string][char]13 + [char]10, [string][char]10)
$lines0 = $raw.Split([char]10)
$lines = [System.Collections.Generic.List[string]]::new()
for ($i = 0; $i -lt $lines0.Count; $i++) {
    if ($i -eq $lines0.Count - 1 -and $lines0[$i] -eq '') { continue }
    $lines.Add($lines0[$i])
}
function Find-Line([string]$Exact, [int]$From = 0, [int]$Count = 4000) {
    $to = [Math]::Min($lines.Count, $From + $Count)
    for ($i = $From; $i -lt $to; $i++) {
        if ($lines[$i].Trim() -eq $Exact) { return $i }
    }
    throw ('marker not found after line {0}: {1}' -f ($From + 1), $Exact)
}
function Find-Re([string]$Pattern, [int]$From = 0, [int]$Count = 4000) {
    $to = [Math]::Min($lines.Count, $From + $Count)
    for ($i = $From; $i -lt $to; $i++) {
        if ($lines[$i] -match $Pattern) { return $i }
    }
    throw ('pattern not found after line {0}: {1}' -f ($From + 1), $Pattern)
}
function Ind([int]$i) { $t = $lines[$i]; return $t.Substring(0, $t.Length - $t.TrimStart().Length) }

# ---- 1) params + trace switch ----
$iParam = Find-Line '[switch]$Trace' 0 80
$lines[$iParam] = '[switch]$Trace,'
$lines.Insert($iParam + 1, '    [switch]$Resident')
$iTrace = Find-Line 'function Write-Trace {' 0 80
$iTraceParam = Find-Line 'param([string]$Stage)' $iTrace 3
$lines.Insert($iTraceParam + 1, '    if ($script:residentMode) { $Stage = [string]$script:residentPhase + '':'' + [int]$script:residentSw.ElapsedMilliseconds }')
$iTraceCheck = Find-Line 'if (-not $Trace) { return }' $iTrace 6
$lines[$iTraceCheck] = '    if (-not ($Trace -or $script:residentTrace)) { return }'
$iTraceWrite = Find-Line "try { [Console]::Error.WriteLine(('trace {0} {1}ms' -f `$Stage, `$script:traceSw.ElapsedMilliseconds)) } catch { }" $iTrace 8
$lines[$iTraceWrite] = '    if ($script:residentMode) { try { [Console]::Out.WriteLine((''trace '' + $Stage)) } catch { } } else { try { [Console]::Error.WriteLine((''trace {0} {1}ms'' -f $Stage, $script:traceSw.ElapsedMilliseconds)) } catch { } }'

# ---- 3) Write-Status: resident lines carry seq ----
$iWrite = Find-Line 'function Write-Status {' 0 400
$iWriteJson = Find-Line '$json = $Status | ConvertTo-Json -Compress -Depth 4' $iWrite 6
$lines.Insert($iWriteJson, '        if ($null -ne $script:residentSeq) { $Status[''seq''] = [int]$script:residentSeq }')

# ---- 4) the one-shot main block becomes Show-Card($payload) ----
$iMain = Find-Line '# ---------------- one-shot mode ----------------' 0 4000
$iNoPayload = Find-Line "Write-Status @{ type = 'error'; message = 'no payload: pass -PayloadB64 or -PayloadFile' }" ($iMain - 2)
if ($lines[$iNoPayload + 1].Trim() -ne 'exit 2') { throw 'tail moved' }
$lines.RemoveRange($iNoPayload, $lines.Count - $iNoPayload)
while ($lines.Count -gt 0 -and $lines[$lines.Count - 1].Trim() -eq '') { $lines.RemoveAt($lines.Count - 1) }
$iMain = Find-Line '# ---------------- one-shot mode ----------------' 0 4000
$iLoad = Find-Line '$payload = Resolve-Payload -B64 $PayloadB64 -File $PayloadFile' $iMain 8
$ind = Ind $iLoad
$lines[$iLoad] = $ind + '$script:residentPayload = $payload'
$lines.Insert($iLoad, 'function Show-Card {')
$lines.Insert($iLoad + 1, '    param([object]$payload = $null)')
$lines.Insert($iLoad + 2, '    if ($null -eq $payload) {')
$lines.Insert($iLoad + 3, '        Write-Status @{ type = ''error''; message = ''no payload: pass -PayloadB64 or -PayloadFile'' }')
$lines.Insert($iLoad + 4, '        return 2')
$lines.Insert($iLoad + 5, '    }')
for ($i = $iLoad + 6; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^\s*exit 0\s*$') { $lines[$i] = $lines[$i] -replace 'exit 0', 'return' }
    elseif ($lines[$i] -match '^\s*exit 1\s*$') { $lines[$i] = $lines[$i] -replace 'exit 1', 'return 1' }
    elseif ($lines[$i] -match '^\s*exit 2\s*$') { $lines[$i] = $lines[$i] -replace 'exit 2', 'return 2' }
}
$lines.Add('}')
$lines.Add('')
$lines.Add('if (-not $Resident) {')
$lines.Add('    $rc = Show-Card (Resolve-Payload -B64 $PayloadB64 -File $PayloadFile)')
$lines.Add('    if ($null -ne $rc -and [int]$rc -ne 0) { exit ([int]$rc) }')
$lines.Add('    exit 0')
$lines.Add('}')
$lines.Add('')

# ---- 5) resident-aware Show-Card: per-request config + clean state ----
$iShowCard = Find-Line 'function Show-Card {' 0 4000
$iShowParam = Find-Line 'param([object]$payload = $null)' $iShowCard 3
$iGuardEnd = -1
for ($i = $iShowParam; $i -lt $iShowParam + 12; $i++) { if ($lines[$i].Trim() -eq '}' -and $lines[$i+1].Trim() -eq '$script:residentPayload = $payload') { $iGuardEnd = $i; break } }
if ($iGuardEnd -lt 0) { throw 'Show-Card guard end not found' }
$inject = @(
'    if ($script:residentMode) {'
'        $script:residentAfterClose = $false'
'        $script:residentActive = $false'
'        if ($null -ne $script:residentCfgStay) { Set-Variable -Scope Local -Name StaySeconds -Value ([int]$script:residentCfgStay) }'
'        if ($null -ne $script:residentCfgMargin) { Set-Variable -Scope Local -Name Margin -Value ([int]$script:residentCfgMargin) }'
'        if (-not [string]::IsNullOrWhiteSpace([string]$script:residentCfgDs)) { Set-Variable -Scope Local -Name DsProcess -Value ([string]$script:residentCfgDs) }'
'        $pv = [System.Management.Automation.SwitchParameter]::new([bool]$script:residentCfgPreview)'
'        Set-Variable -Scope Local -Name Preview -Value $pv'
'        # Suppression and native-toast exits are handled safely by Invoke-ResidentCard before Show-Card;
'        # never let the one-shot branches run inline exit inside the long-lived resident process.
'        $off = [System.Management.Automation.SwitchParameter]::new($false)'
'        Set-Variable -Scope Local -Name SuppressWhenForeground -Value $off'
'        Set-Variable -Scope Local -Name SuppressWhenFullscreen -Value $off'
'        Set-Variable -Scope Local -Name NotificationOnly -Value $off'
'        if (-not [string]::IsNullOrWhiteSpace([string]$DsProcess)) { $script:DsExeName = [string]$DsProcess }'
'    }'
)
$lines.InsertRange($iGuardEnd + 1, [string[]]$inject)
# ---- 6) window/app lifecycle in resident mode: reuse one Application, return from Show() ----
$iApp = Find-Line '$app = New-Object System.Windows.Application' 0 4000
$ind = Ind $iApp
$lines[$iApp] = $ind + 'if ($script:residentApp) { $app = $script:residentApp } else { $app = New-Object System.Windows.Application }'
$iRun = Find-Line '[void]$app.Run()' $iApp 2000
$iShutdown = Find-Line 'try { $app.Shutdown() } catch { }' ($iRun - 20) 60
$ind = Ind $iShutdown
$lines[$iShutdown] = $ind + 'if ($script:residentMode) { $script:residentAfterClose = $true } else { try { $app.Shutdown() } catch { } }'
$iShow = Find-Line '[void]$window.Show()' $iShutdown 12
$ind = Ind $iShow
$lines.Insert($iShow, $ind + 'if ($script:residentMode) { $script:residentWindow = $window; $script:residentActive = $true }')
$iRun0 = Find-Line '[void]$app.Run()' $iShutdown 20
$ind = Ind $iRun0
$lines[$iRun0] = $ind + 'if (-not $script:residentMode) { [void]$app.Run() }'
$iLoaded = Find-Line '$window.Add_Loaded({' $iApp 400
if ($iLoaded -lt 0) { throw 'Add_Loaded missing' }
# track the window being shown so the next request can close it
$iCard = Find-Line '$script:card = $card' 0 5000
$ind = Ind $iCard
$lines.Insert($iCard, $ind + 'if ($script:residentMode) { $script:residentWindow = $window; $script:residentActive = $true }')
# shown counter for the host's health ping
$iShownTrace = Find-Line "Write-Trace 'shown'" $iApp 400
$ind = Ind $iShownTrace
$lines.Insert($iShownTrace, $ind + 'if ($script:residentMode) { $script:residentShown = $script:residentShown + 1 }')
# sound: Start-CardSound wrapper in popup.ps1 routes resident mode to Start-ResidentSound (which calls Start-CardSoundCore).

# ---- 8b) script-scope card state for resident event handlers ----
# Event/timer scriptblocks run after Show-Card has returned. Bind them to $script:
# slots so they never lose $window/$timer/$Preview to function-local dynamic scope.
$iWinNew = Find-Line '$window = New-Object System.Windows.Window' $iMain 500
$iScStart = Find-Line 'function Show-Card {' 0 5000
$iScEnd = -1
for ($k = $iScStart + 1; $k -lt $lines.Count; $k++) { if ($lines[$k] -eq '}') { $iScEnd = $k; break } }
if ($iScEnd -lt 0) { throw 'Show-Card closing brace not found' }
$iClosedOpen = Find-Line '$window.Add_Closed({' $iScStart 5000
for ($k = $iScEnd - 1; $k -gt $iScStart; $k--) {
    $l = $lines[$k]
    if ($k -lt $iWinNew -and $l.Contains('$script:residentWindow = $window;')) { $lines.RemoveAt($k); continue }
    $l = [regex]::Replace($l, '(?<![\w:.])\$window\b', '$script:cardWindow')
    $l = [regex]::Replace($l, '(?<![\w:.])\$timer\b', '$script:cardTimerMain')
    $l = [regex]::Replace($l, '(?<![\w:])\$cardTimers\b', '$script:cardTimers')
    $l = [regex]::Replace($l, '(?<![\w:.])\$watchdogTimer\b', '$script:watchdogTimer')
    $l = [regex]::Replace($l, '(?<![\w:.])\$replaceTimer\b', '$script:replaceTimer')
    $l = $l.Replace('preview = [bool]$Preview', 'preview = [bool]$script:cardIsPreview')
    $l = $l.Replace("Write-Status @{ type = 'shown';", "Write-Status @{ type = 'shown'; preview = [bool]`$script:cardIsPreview;")
    $indK = ($l -replace '^(\s*).*$', '$1')
    $trimK = $l.Trim()
    if ($trimK.StartsWith("Write-Status @{ type = 'shown';") -or $trimK.StartsWith("Write-Status @{ type = 'closed';") -or $trimK -eq 'try { Start-CardSound } catch { }') {
        $l = $indK + 'if (-not $script:residentWarming) { ' + $trimK + ' }'
    }
    elseif ($trimK -eq '$window.BeginAnimation([System.Windows.Window]::OpacityProperty, $fade)' -or $trimK -eq '$slide.BeginAnimation([System.Windows.Media.TranslateTransform]::YProperty, $move)') {
        $l = $indK + 'if (-not $script:residentWarming) { ' + $trimK + ' }'
    }
    if ($trimK.Contains('$script:residentWindow = $script:cardWindow; $script:residentActive = $true }')) {
        $l = $indK + 'if ($script:residentWarming) { $script:cardWindow.Opacity = 0 }' + [string][char]10 + $l
    }
    if ($k -eq $iWinNew) { $l = $l + [string][char]10 + (' ' * 4) + '$script:cardIsPreview = [bool]$Preview' }
    $lines[$k] = $l
}
$lines.Insert($iClosedOpen + 1, (' ' * 12) + 'if ($script:residentWindow -eq $script:cardWindow) { $script:residentWindow = $null; $script:residentActive = $false }')
$iSfpWin = Find-Line '$handle = (New-Object System.Windows.Interop.WindowInteropHelper $window).Handle' 0 5000
$lines[$iSfpWin] = (' ' * 8) + '$winRef = if ($null -ne $script:cardWindow) { $script:cardWindow } else { $window }' + [string][char]10 + (' ' * 8) + 'if ($null -eq $winRef) { return }' + [string][char]10 + (' ' * 8) + '$handle = (New-Object System.Windows.Interop.WindowInteropHelper $winRef).Handle'

$iSlotInit = Find-Line 'function Initialize-CardSlot {' 0 4000
$iSlotState = Find-Line '$slot = @{ owned = $false; took = $false }' $iSlotInit 5
$lines.Insert($iSlotState + 1, '    if ($script:residentWarming) { $script:slotMutexHeld = $false; return @{ owned = $true; took = $false } }')

# ---- 9) resident helper functions live in a separate plain file to keep the builder readable ----
$core = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'perf-resident-core.ps1'))
$text = ($lines -join [string][char]10)
$text = $text.Replace("`$script:exitCode = 0`n`$script:residentIn = New-Object", "`$script:exitCode = 0`n`$script:residentIn = New-Object")
# Inject the resident helpers right before the entry marker
$marker = 'if (-not $Resident) {'
$at = $text.IndexOf($marker)
if ($at -lt 0) { throw 'entry marker lost' }
$text = $text.Substring(0, $at) + $core + [string][char]10 + $text.Substring($at)
[System.IO.File]::WriteAllText($out, $text, (New-Object System.Text.UTF8Encoding($false)))
Write-Host ('wrote ' + $out + ' (' + $lines.Count + ' lines)')
