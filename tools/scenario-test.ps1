# scenario-test.ps1
#
# Scenario detection: DSH in background, foreground is a fullscreen game,
# a normal window, a maximized window, the desktop, or DSH itself.
# Checks whether the popup is shown or suppressed in each case.
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\scenario-test.ps1
#
# The script creates temporary windows and takes the foreground; do not
# interact with the desktop while it runs. It cleans up on exit.

$ErrorActionPreference = 'Stop'

$script:Root = $PSScriptRoot
$script:Popup = Join-Path $script:Root '..\lib\popup.ps1'
$script:Results = [System.Collections.Generic.List[object]]::new()

Add-Type -AssemblyName PresentationFramework, System.Windows.Forms, WindowsBase

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Win32 {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr hWnd, out int lpdwProcessId);
}
'@

function Get-PayloadB64 {
    $payload = @{
        kind = 'completed'
        label = 'Task Done'
        headline = 'Scenario Test'
        context = 'dsh-nudge'
        items = @()
        count = 1
        summary = 'Scenario Test'
        sound = @{ enabled = $false }
    }
    $json = $payload | ConvertTo-Json -Depth 6 -Compress
    return [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
}

function Run-Popup {
    param([object[]]$ExtraArgs = @(), [string]$DsProcessValue = 'DeepSeek Harness')
    $b64 = Get-PayloadB64
    $args = @(
        '-NoLogo', '-NoProfile', '-NonInteractive', '-STA',
        '-ExecutionPolicy', 'Bypass', '-File', $script:Popup,
        '-PayloadB64', $b64, '-StaySeconds', '1',
        '-DsProcess', $DsProcessValue
    )
    $args += $ExtraArgs
    $out = (& powershell.exe @args 2>$null | Out-String)
    return $out
}

function Get-StatusType {
    param([string]$Out)
    foreach ($line in ($Out -split "`n")) {
        $l = $line.Trim()
        if ($l -match '"type"\s*:\s*"(shown|suppressed|closed)"') { return $Matches[1] }
    }
    return 'unknown'
}

function Get-Reason {
    param([string]$Out)
    if ($Out -match '"reason"\s*:\s*"([^"]+)"') { return $Matches[1] }
    return ''
}

function Add-Result {
    param([string]$Scene, [string]$Expected, [string]$Actual, [bool]$Pass, [string]$Note = '')
    $script:Results.Add([pscustomobject]@{
        Scene = $Scene; Expected = $Expected; Actual = $Actual
        Result = $(if ($Pass) { 'PASS' } else { 'FAIL' }); Note = $Note
    })
    $color = $(if ($Pass) { 'Green' } else { 'Red' })
    Write-Host ("  [{0}] {1}: expected={2} got={3} {4}" -f $(if ($Pass) { 'PASS' } else { 'FAIL' }), $Scene, $Expected, $Actual, $Note) -ForegroundColor $color
}

function Set-Foreground {
    param([System.Windows.Window]$Window)
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($Window)
    $hwnd = $helper.Handle
    [void][Win32]::ShowWindow($hwnd, 9)
    [void][Win32]::SetForegroundWindow($hwnd)
    Start-Sleep -Milliseconds 400
}

function New-FullscreenWindow {
    $win = New-Object System.Windows.Window
    $win.WindowStyle = 'None'
    $win.ResizeMode = 'NoResize'
    $win.Background = [System.Windows.Media.Brushes]::Black
    $win.Topmost = $true
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $win.Left = $b.Left; $win.Top = $b.Top
    $win.Width = $b.Width; $win.Height = $b.Height
    [void]$win.Show()
    return $win
}

function New-NormalWindow {
    $win = New-Object System.Windows.Window
    $win.Width = 480; $win.Height = 320
    $win.Title = 'nudge-normal'
    [void]$win.Show()
    return $win
}

function New-MaximizedWindow {
    $win = New-Object System.Windows.Window
    $win.Width = 480; $win.Height = 320
    $win.Title = 'nudge-max'
    $win.WindowState = 'Maximized'
    [void]$win.Show()
    return $win
}

Write-Host "`n=== Scenario detection start ===" -ForegroundColor Cyan

$fs = New-FullscreenWindow
Set-Foreground $fs
$out = Run-Popup @('-SuppressWhenFullscreen')
$st = Get-StatusType $out; $rs = Get-Reason $out
Add-Result -Scene 'S1 fullscreen + suppress flag' -Expected 'suppressed(fullscreen)' -Actual "$st($rs)" -Pass ($st -eq 'suppressed' -and $rs -eq 'fullscreen')

$out = Run-Popup
$st = Get-StatusType $out; $rs = Get-Reason $out
Add-Result -Scene 'S2 fullscreen + no flag (new default)' -Expected 'shown' -Actual "$st($rs)" -Pass ($st -eq 'shown')
$fs.Close(); Start-Sleep -Milliseconds 400

$nw = New-NormalWindow
Set-Foreground $nw
$out = Run-Popup
$st = Get-StatusType $out; $rs = Get-Reason $out
Add-Result -Scene 'S3 normal window' -Expected 'shown' -Actual "$st($rs)" -Pass ($st -eq 'shown')
$nw.Close(); Start-Sleep -Milliseconds 300

$mw = New-MaximizedWindow
Set-Foreground $mw
$out = Run-Popup
$st = Get-StatusType $out; $rs = Get-Reason $out
Add-Result -Scene 'S4 maximized window' -Expected 'shown' -Actual "$st($rs)" -Pass ($st -eq 'shown')
$mw.Close(); Start-Sleep -Milliseconds 300

$hwnd = [Win32]::GetForegroundWindow()
[void][Win32]::ShowWindow($hwnd, 6)
Start-Sleep -Milliseconds 400
$out = Run-Popup
$st = Get-StatusType $out; $rs = Get-Reason $out
Add-Result -Scene 'S5 desktop' -Expected 'shown' -Actual "$st($rs)" -Pass ($st -eq 'shown')

$dshProc = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($null -ne $dshProc) {
    $dshHwnd = $dshProc.MainWindowHandle
    [void][Win32]::ShowWindow($dshHwnd, 9)
    [void][Win32]::SetForegroundWindow($dshHwnd)
    Start-Sleep -Milliseconds 500
}
$out = Run-Popup -DsProcessValue 'DeepSeek Harness' -ExtraArgs @('-SuppressWhenForeground')
$st = Get-StatusType $out; $rs = Get-Reason $out
Add-Result -Scene 'S6 DSH foreground + suppress flag' -Expected 'suppressed(foreground)' -Actual "$st($rs)" -Pass ($st -eq 'suppressed' -and $rs -eq 'foreground')

Write-Host "`n=== Scenario detection end ===" -ForegroundColor Cyan
$fail = ($script:Results | Where-Object { $_.Result -eq 'FAIL' }).Count
$pass = ($script:Results | Where-Object { $_.Result -eq 'PASS' }).Count
Write-Host ("Total: {0} pass / {1} fail" -f $pass, $fail) -ForegroundColor $(if ($fail -eq 0) { 'Green' } else { 'Red' })
if ($fail -gt 0) { exit 1 } else { exit 0 }
