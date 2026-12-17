# Interactive foreground and suppression probe (Windows PowerShell 5.1).
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\scenario-test.ps1
# This briefly changes foreground. It uses only its own windows and never closes
# the user's windows. For fullscreen, an ordinary borderless WPF window is not an
# exclusive Direct3D game; it tests the rectangle fallback, not a game engine.
#Requires -Version 5.1
param([string]$DsProcess = 'DeepSeek Harness')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, WindowsBase, PresentationCore, PresentationFramework
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ScenarioNative {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr window);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
}
'@
$originalForeground = [ScenarioNative]::GetForegroundWindow()
$originalProcess = [uint32]0
if ($originalForeground -ne [IntPtr]::Zero) { [void][ScenarioNative]::GetWindowThreadProcessId($originalForeground, [ref]$originalProcess) }
$results = [System.Collections.Generic.List[object]]::new()
$ownedWindows = [System.Collections.Generic.List[System.Windows.Window]]::new()
$fatal = $false
$helperPath = Join-Path $PSScriptRoot '..\lib\popup.ps1'
$runner = Join-Path $PSScriptRoot 'scenario-host.mjs'
$node = (Get-Command node -CommandType Application -ErrorAction Stop).Source
$ps = (Get-Command powershell.exe -CommandType Application -ErrorAction Stop).Source

function Add-Check {
    param([string]$Name, [string]$Expected, [string]$Actual, [bool]$Pass, [string]$Note = '')
    $results.Add([pscustomobject]@{ Name = $Name; Expected = $Expected; Actual = $Actual; Pass = $Pass; Note = $Note })
    Write-Host ("[{0}] {1}: expected={2}; actual={3} {4}" -f $(if ($Pass) { 'PASS' } else { 'FAIL' }), $Name, $Expected, $Actual, $Note)
}

function Get-WindowHandle {
    param([System.Windows.Window]$Window)
    return (New-Object System.Windows.Interop.WindowInteropHelper $Window).Handle
}

function Set-Foreground {
    param([System.Windows.Window]$Window = $null, [IntPtr]$Handle = [IntPtr]::Zero, [int]$TimeoutMs = 4000)
    if ($null -ne $Window) {
        if (-not $Window.IsVisible) { [void]$Window.Show() }
        $Handle = Get-WindowHandle $Window
        if ($Window.WindowState -eq 'Minimized') { $Window.WindowState = 'Normal' }
    }
    if ($Handle -eq [IntPtr]::Zero) { throw 'A target window was not found.' }
    $end = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
    while ([DateTime]::UtcNow -lt $end) {
        [void][ScenarioNative]::SetForegroundWindow($Handle)
        Start-Sleep -Milliseconds 100
        if ([ScenarioNative]::GetForegroundWindow() -eq $Handle) {
            Start-Sleep -Milliseconds 200
            if ([ScenarioNative]::GetForegroundWindow() -eq $Handle) { return $Handle }
        }
    }
    throw ('Windows did not permit foreground for window {0}; no behavior verdict is recorded.' -f $Handle)
}

function Get-TestWindow {
    param([string]$Kind)
    $window = New-Object System.Windows.Window
    $window.Title = 'nudge-scenario-' + $Kind
    $window.Width = 480; $window.Height = 320
    if ($Kind -eq 'fullscreen') {
        $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
        $window.WindowStyle = 'None'; $window.ResizeMode = 'NoResize'
        $window.WindowStartupLocation = 'Manual'
        $window.Left = $bounds.Left; $window.Top = $bounds.Top
        $window.Width = $bounds.Width; $window.Height = $bounds.Height
    }
    if ($Kind -eq 'max') { $window.WindowState = 'Maximized' }
    $ownedWindows.Add($window)
    try {
        $handle = Set-Foreground -Window $window
        if ($Kind -eq 'fullscreen' -and [ScenarioNative]::IsZoomed($handle)) { throw 'Borderless test window was maximized.' }
        return $handle
    } catch {
        try { $window.Close() } catch {}
        throw
    }
}

try {
    $originalForeground = [ScenarioNative]::GetForegroundWindow()
    Write-Host ('input hash before probe: ' + (Get-FileHash -LiteralPath $helperPath -Algorithm SHA256).Hash)
    Add-Check 'Current foreground recorded' 'valid window' ('process=' + $originalProcess) ($originalForeground -ne [IntPtr]::Zero -and $originalProcess -gt 0)
    $normalWindow = Get-TestWindow 'normal'
    $maxWindow = Get-TestWindow 'max'
    $fullWindow = Get-TestWindow 'fullscreen'
    $dshProcess = Get-Process -ErrorAction SilentlyContinue | Where-Object {
        try { ($_.ProcessName -eq $DsProcess -or ($DsProcess -eq 'DeepSeek Harness' -and $_.ProcessName -match '^DeepSeek[ .]Harness$')) -and $_.MainWindowHandle -ne [IntPtr]::Zero } catch { $false }
    } | Sort-Object Id | Select-Object -First 1
    $dshWindow = if ($null -eq $dshProcess -or [ScenarioNative]::IsZoomed($dshProcess.MainWindowHandle)) { [IntPtr]::Zero } else { [IntPtr]$dshProcess.MainWindowHandle }
    $scenarios = @(
        @{ Id = 'S1'; Expected = 'suppressed(fullscreen)'; Kind = 'fullscreen'; Target = $fullWindow; Count = 1 },
        @{ Id = 'S2'; Expected = 'shown'; Kind = 'default'; Target = $fullWindow; Count = 1 },
        @{ Id = 'S3'; Expected = 'shown'; Kind = 'default'; Target = $normalWindow; Count = 1 },
        @{ Id = 'S4'; Expected = 'shown'; Kind = 'default'; Target = $maxWindow; Count = 2 },
        @{ Id = 'S5'; Expected = 'suppressed(foreground)'; Kind = 'foreground'; Target = $dshWindow; Count = 1 }
    )
    $index = 0
    foreach ($case in $scenarios) {
        $index++
        try {
            if ($case.Target -eq [IntPtr]::Zero) { throw 'Foreground target is unavailable (not running or maximized).' }
            [void](Set-Foreground -Handle $case.Target)
            $options = @{ kind = $case.Kind; expected = $case.Expected; count = $case.Count }
            $env:NUDGE_PROBE_OPTIONS = ConvertTo-Json -InputObject $options -Compress
            $oldSlot = $env:DSH_NUDGE_SLOT_SUFFIX
            $env:DSH_NUDGE_SLOT_SUFFIX = 'scenario-' + $PID + '-case-' + $index
            try {
                $output = & $node $runner 2>$null | Out-String
                $code = $LASTEXITCODE
            } finally { $env:DSH_NUDGE_SLOT_SUFFIX = $oldSlot }
            $reply = ($output -split '\r?\n' | Where-Object { $_.Trim() -ne '' } | Select-Object -Last 1 | ConvertFrom-Json)
            Add-Check $case.Id $case.Expected ([string]$reply.actual) ($code -eq 0 -and $reply.valid -eq $true) ([string]$reply.note)
        } catch {
            Add-Check $case.Id $case.Expected 'not observed' $false ('setup failed: ' + $_.Exception.Message)
        }
    }
    $muteOptions = @{ kind = 'muted'; expected = 'host suppressed at fixed clock'; kinds = @('completed', 'needs_choice') }
    $env:NUDGE_PROBE_OPTIONS = ConvertTo-Json -InputObject $muteOptions -Compress
    try {
        $output = & $node $runner | Out-String
        $code = $LASTEXITCODE
    } finally { Remove-Item Env:NUDGE_PROBE_OPTIONS -ErrorAction SilentlyContinue }
    $reply = ($output -split '\r?\n' | Where-Object { $_.Trim() -ne '' } | Select-Object -Last 1 | ConvertFrom-Json)
    Add-Check 'S6 mute filter' 'muted' ([string]$reply.actual) ($code -eq 0 -and $reply.valid -eq $true) ([string]$reply.note)
} catch {
    $fatal = $true
    Add-Check 'Probe setup' 'completes' 'stopped' $false $_.Exception.Message
} finally {
    foreach ($window in $ownedWindows) {
        try { $window.Close() } catch { $fatal = $true; Add-Check 'Close owned test window' 'closed' $_.Exception.Message $false }
    }
    $current = [ScenarioNative]::GetForegroundWindow()
    if ($current -ne $originalForeground) {
        $currentProcess = [uint32]0
        [void][ScenarioNative]::GetWindowThreadProcessId($current, [ref]$currentProcess)
        if ($originalForeground -ne [IntPtr]::Zero -and [ScenarioNative]::IsWindow($originalForeground) -and $originalProcess -ne $currentProcess) {
            try { [void](Set-Foreground -Handle $originalForeground -TimeoutMs 1000) } catch {}
        }
    }
    $after = [ScenarioNative]::GetForegroundWindow()
    if ($after -ne $originalForeground) {
        $fatal = $true
        Add-Check 'Restore original foreground' 'same foreground window' 'different foreground' $false 'Leave the desktop for inspection; a clean foreground is not claimed.'
    }
}
$failed = @($results | Where-Object { -not $_.Pass }).Count
Write-Host ("Total: {0} pass / {1} fail" -f @($results | Where-Object { $_.Pass }).Count, $failed)
if ($fatal -or $failed -gt 0) { exit 1 }
exit 0
