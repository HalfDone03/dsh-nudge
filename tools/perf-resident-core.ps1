# ======================= resident helpers =======================
# Inlined into lib/popup-resident.ps1 by tools/perf-resident.ps1.

function Write-ResidentLine([hashtable]$Obj) {
    try { $script:residentOut.WriteLine(($Obj | ConvertTo-Json -Compress -Depth 6)); $script:residentOut.Flush() } catch { }
}

function Stop-ResidentSound {
    try { if ($null -ne $script:residentSound) { $script:residentSound.Stop() } catch { } } catch { }
    try { if ($null -ne $script:residentSound) { $script:residentSound.Dispose() } catch { } } catch { }
    $script:residentSound = $null
    # Also stop MediaPlayer (neural mp3 / file / preset clip) and SpeechSynthesizer so a
    # replaced or closed card never keeps talking over the next one.
    try { Stop-CardSound } catch { }
}

function Stop-ResidentCard([string]$Reason = 'replaced') {
    if (-not $script:residentActive) { return }
    $script:residentActive = $false
    $script:residentAfterClose = $false
    $script:residentIsPreview = $false
    try { Stop-ResidentSound } catch { }
    try {
        if ($null -ne $script:residentWindow) {
            $script:closeReason = $Reason
            try { $script:replaceTimerRef = $null } catch { }
            $win = $script:residentWindow
            $script:residentWindow = $null
            $win.Close()
        }
    } catch { }
}

function Start-ResidentSound {
    # Non-blocking for every source: Start-CardSoundCore uses MediaPlayer.Play() and SAPI
    # SpeakAsync() for neural mp3, preset clips (mp3/wav/m4a), custom audio and TTS. Calling
    # Start-CardSound here would bounce straight back into Start-ResidentSound forever.
    try { Stop-ResidentSound } catch { }
    try { Start-CardSoundCore } catch { }
}

function Test-ResidentFullscreenFallback {
    param($Payload)
    # Never calls Invoke-FullscreenFallback: that function uses exit on its one-shot paths.
    $shellState = 0
    try { $shellState = [int](Get-NotificationState) } catch { $shellState = 0 }
    $fgFull = $false
    try { $fgFull = [bool](Test-ForegroundFullscreen) } catch { $fgFull = $false }
    if (-not (($script:QuietNotificationStates -contains $shellState) -or $fgFull)) { return $false }
    if (Test-ForegroundIsDs) { return $false }
    try { $script:Sound = Resolve-Sound $Payload.sound } catch { }
    Write-Status @{ type = 'suppressed'; reason = 'fullscreen'; state = $shellState; theme = $script:ThemeName }
    try {
        if ($null -ne (Get-NotificationMarkup $Payload)) {
            [void](Submit-FullscreenNotification -Kind ([string]$Payload.kind))
        }
    } catch { }
    if ($Payload.sound.enabled -eq $true) { try { Start-FullscreenSound -Payload $Payload } catch { } }
    return $true
}

function Invoke-ResidentCard($Payload, $Cfg) {
    Stop-ResidentCard 'replaced'
    $script:residentActive = $false
    $script:residentAfterClose = $false
    $script:residentTrace = ($null -ne $Cfg -and $Cfg.trace -eq $true)
    $script:residentCfgStay = $null; $script:residentCfgMargin = $null; $script:residentCfgDs = ''; $script:residentCfgPreview = $false
    $script:residentCfgSuppressFg = $false; $script:residentCfgSuppressFs = $false
    if ($null -ne $Cfg) {
        if ($null -ne $Cfg.staySeconds) { $script:residentCfgStay = [int]$Cfg.staySeconds }
        if ($null -ne $Cfg.margin) { $script:residentCfgMargin = [int]$Cfg.margin }
        if ($null -ne $Cfg.dsProcess) { $script:residentCfgDs = [string]$Cfg.dsProcess }
        if ($null -ne $Cfg.preview) { $script:residentCfgPreview = [bool]$Cfg.preview }
        if ($null -ne $Cfg.suppressForeground) { $script:residentCfgSuppressFg = [bool]$Cfg.suppressForeground }
        if ($null -ne $Cfg.suppressFullscreen) { $script:residentCfgSuppressFs = [bool]$Cfg.suppressFullscreen }
    }
    $script:residentIsPreview = $script:residentCfgPreview
    try {
        if ($null -ne $Payload -and -not $script:residentIsPreview) {
            Set-CardTheme (Resolve-Theme -Requested '' -FromPayload ([string]$Payload.theme))
            if ($script:residentCfgSuppressFg -and (Test-ForegroundIsDs)) {
                Write-Status @{ type = 'suppressed'; reason = 'foreground'; state = 0; theme = $script:ThemeName }
                return
            }
            if ($script:residentCfgSuppressFs -and (Test-ResidentFullscreenFallback $Payload)) { return }
        }
        $rc = Show-Card $Payload
        if ($null -ne $rc -and [int]$rc -ne 0) { Write-ResidentLine @{ type = 'resident-error'; seq = [int]$script:residentSeq; message = ('show-card returned ' + [string]$rc) } }
    } catch {
        Write-ResidentLine @{ type = 'resident-error'; seq = [int]$script:residentSeq; message = [string]$_.Exception.Message }
    }
}

function Invoke-ResidentRequest([string]$Line) {
    if ($null -eq $Line -or $Line.Length -eq 0) { return }
    $req = $null
    try { $req = $Line | ConvertFrom-Json } catch { $req = $null }
    if ($null -eq $req) { Write-ResidentLine @{ type = 'resident-error'; seq = -1; message = 'bad json' }; return }
    $op = [string]$req.op
    $script:residentReqSeq = [int]$req.seq
    if ($op -eq 'ping') {
        Write-ResidentLine @{ type = 'resident-pong'; seq = [int]$req.seq; active = [bool]$script:residentActive; seen = [int]$script:residentShown }
        return
    }
    if ($op -eq 'shutdown') {
        $script:residentQuit = $true
        Write-ResidentLine @{ type = 'resident-bye'; seq = [int]$req.seq }
        try { $script:residentPoll.Stop() } catch { }
        try { $script:residentApp.Shutdown() } catch { }
        return
    }
    if ($op -eq 'show') {
        $script:residentSw.Restart()
        $script:residentPhase = 'show'
        # Close the previous card BEFORE bumping seq so its Closed status carries the old seq
        # and the host drops it instead of mistaking it for the new card closing.
        Stop-ResidentCard 'replaced'
        $script:residentSeq = [int]$req.seq
        $script:residentShown = 0
        $script:residentAfterClose = $false
        Write-Trace 'start'
        Invoke-ResidentCard $req.payload $req.config
        if ($script:residentActive) { Write-Trace 'done' }
        $script:residentPhase = ''
        return
    }
    if ($op -eq 'close') {
        $isPrev = [bool]$script:residentIsPreview
        if ($script:residentActive -and (-not ($req.previewOnly -eq $true) -or $isPrev)) {
            if ($isPrev) { $script:placementDirty = $true }
            $reason = if ($isPrev) { 'preview' } else { 'dismissed' }
            Stop-ResidentCard $reason
        }
        return
    }
    if ($op -eq 'sound') {
        $soundOk = $true
        try {
            if ($null -eq $req.payload -or $null -eq $req.payload.sound) { $soundOk = $false }
            else {
                $script:Sound = Resolve-Sound $req.payload.sound
                $script:Sound.Enabled = $true
                Start-CardSound
            }
        } catch { $soundOk = $false }
        Write-ResidentLine @{ type = 'sound-ack'; seq = [int]$req.seq; ok = $soundOk }
        return
    }
    if ($op -eq 'refresh') {
        $script:residentSeq = [int]$req.seq
        $script:residentPhase = 'refresh'
        if ($script:residentActive -and $script:residentIsPreview -and $null -ne $script:residentWindow) {
            try { Update-CardInPlace -Payload $req.payload -Window $script:residentWindow }
            catch { Invoke-ResidentCard $req.payload $req.config }
        } else {
            Invoke-ResidentCard $req.payload $req.config
        }
        $script:residentPhase = ''
        return
    }
    Write-ResidentLine @{ type = 'resident-error'; seq = [int]$req.seq; message = ('unknown op: ' + $op) }
}

function Invoke-ResidentLoop {
    # The Application's dispatcher is running now (we are inside Run).
    # A tiny C# stdin pump owns blocking ReadLine() on a background thread and pushes complete
    # UTF-8 lines into a ConcurrentQueue; a DispatcherTimer drains it on the STA thread.
    if ($null -eq $script:residentQueue) { $script:residentQueue = New-Object 'System.Collections.Concurrent.ConcurrentQueue[string]' }
    if ($null -eq ('DshNudgeResidentStdinPump' -as [type])) {
        Add-Type -ReferencedAssemblies 'System.Core' -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.IO;
using System.Text;
using System.Threading;
namespace DshNudgeResident {
    public sealed class StdinPump {
        private readonly ConcurrentQueue<string> queue = new ConcurrentQueue<string>();
        private readonly StreamReader reader;
        public StdinPump() {
            reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
            Thread thread = new Thread(Loop);
            thread.IsBackground = true;
            thread.Name = "dsh-nudge-stdin";
            thread.Start();
        }
        private void Loop() {
            try {
                string line;
                while ((line = reader.ReadLine()) != null) { queue.Enqueue(line); }
            } catch { }
            queue.Enqueue("__EOF__");
        }
        public bool TryDequeue(out string line) { return queue.TryDequeue(out line); }
    }
}
'@
    }
    $script:residentPump = New-Object DshNudgeResident.StdinPump
    $script:residentQueue = $script:residentPump
    $script:residentPoll = New-Object System.Windows.Threading.DispatcherTimer
    # Adaptive cadence: 4ms while commands are flowing, 16ms when idle so the resident helper
    # does not wake the WPF dispatcher 250 times a second for hours on end.
    $script:residentPoll.Interval = [TimeSpan]::FromMilliseconds(4)
    $script:residentPoll.Add_Tick({
            try {
                $script:residentTicks = [int]$script:residentTicks + 1
                $guard = 0
                $line = $null
                while ($guard -lt 16 -and $script:residentPump.TryDequeue([ref]$line)) {
                    $guard = $guard + 1
                    if ($line -eq '__EOF__') {
                        $script:residentQuit = $true
                        try { $script:residentPoll.Stop() } catch { }
                        try { $script:residentApp.Shutdown() } catch { }
                        return
                    }
                    Invoke-ResidentRequest $line
                    if ($script:residentQuit) { break }
                }
                if ($script:residentQuit) { return }
                $nextMs = if ($guard -gt 0) { 4 } else { 16 }
                if ($script:residentPoll.Interval.TotalMilliseconds -ne $nextMs) {
                    $script:residentPoll.Interval = [TimeSpan]::FromMilliseconds($nextMs)
                }
            } catch { }
        })
    $script:residentPoll.Start()
    Write-ResidentLine @{ type = 'resident-loop-started'; ticks = [int]$script:residentTicks }
}

$script:residentMode = $false
$script:residentTrace = $false
$script:residentSw = [System.Diagnostics.Stopwatch]::StartNew()
$script:residentActive = $false
$script:residentAfterClose = $false
$script:residentWindow = $null
$script:residentSound = $null
$script:residentSeq = $null
$script:residentShown = 0
$script:residentReqSeq = 0
$script:residentPhase = ''
$script:residentPayload = $null
$script:residentIsPreview = $false
$script:residentCfgStay = $null; $script:residentCfgMargin = $null; $script:residentCfgDs = ''; $script:residentCfgPreview = $false
$script:residentCfgSuppressFg = $false; $script:residentCfgSuppressFs = $false
$script:residentQuit = $false
$script:residentPoll = $null
$script:residentQueue = $null
$script:residentTicks = 0

if ($Resident) {
    $script:residentMode = $true
    $script:residentIn = New-Object System.IO.StreamReader([System.Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)
    $script:residentOut = New-Object System.IO.StreamWriter([System.Console]::OpenStandardOutput(), (New-Object System.Text.UTF8Encoding($false)))
    $script:residentOut.AutoFlush = $true
    $script:residentSw.Restart()
    # Preload while the host is still booting: WPF runtime, native helpers, the Application.
    Initialize-UiRuntime
    Initialize-Native
    $script:residentApp = New-Object System.Windows.Application
    $script:residentApp.ShutdownMode = [System.Windows.ShutdownMode]::OnExplicitShutdown
    $script:appRef = $script:residentApp
    $script:residentApp.Add_Startup({
            try { $script:residentPoll = $script:residentPoll } catch { }
        })
    $script:residentApp.Add_Startup({
            try {
                # Queued at Background: runs only once Run() owns the dispatcher.
                $null = $script:residentApp.Dispatcher.BeginInvoke([System.Windows.Threading.DispatcherPriority]::Background, [action]{
                        try {
                            $script:residentWarm = [int]$script:residentSw.ElapsedMilliseconds
                            Write-ResidentLine @{ type = 'resident-ready'; seq = -1; pid = $PID }
                            Invoke-ResidentLoop
                        } catch { }
                    })
            } catch { }
        })
    # Warm WPF JIT/template caches before announcing ready: also pre-populates the frozen
    # brush and geometry caches in both themes so real cards skip ColorConverter/Parse.
    $warmThemes = @('dark', 'light')
    for ($wi = 0; $wi -lt 2; $wi++) {
        foreach ($wtheme in $warmThemes) {
            try {
                $warmPayload = [pscustomobject]@{ kind = 'completed'; label = 'warmup'; title = 'warmup'; headline = 'warmup'; body = 'warmup'; accent = '#3B82F6'; glyph = 'check'; count = 1; items = @(); verdictKind = 'completed'; verdictText = 'warmup'; context = 'warmup'; summary = 'warmup'; overflow = 0; more = ''; footer = ''; clickLabel = ''; theme = $wtheme; typography = @{}; visible = @{}; width = 384; anchor = 'bottom-right'; rememberPosition = $false; placementFile = ''; sound = @{ enabled = $false; source = 'tts'; text = '' }; clickToFocus = $false; clickThrough = $false; nativeNotice = $false }
                $warmCard = New-Card $warmPayload -Width 384
                $warmSize = Measure-Card $warmCard
                $warmWin = New-Object System.Windows.Window
                $warmWin.WindowStyle = 'None'
                $warmWin.AllowsTransparency = $true
                $warmWin.Background = [System.Windows.Media.Brushes]::Transparent
                $warmWin.ShowInTaskbar = $false
                $warmWin.Topmost = $false
                $warmWin.ShowActivated = $false
                $warmWin.WindowStartupLocation = 'Manual'
                $warmWin.Left = -32000
                $warmWin.Top = -32000
                $warmWin.Width = $warmSize.Width
                $warmWin.Height = $warmSize.Height
                $warmWin.Content = $warmCard
                $warmWin.Opacity = 0
                [void]$warmWin.Show()
                $warmWin.Close()
            } catch { }
        }
    }
    # Also run Show-Card once in warm mode (invisible Opacity=0 window, no status/sound) so PowerShell
    # compiles/JITs the full Show-Card body and Loaded placement path before the first real card arrives.
    try {
        $script:residentWarming = $true
        $script:closeReason = ''
        $warmItem1 = [pscustomobject]@{ kind = 'completed'; label = 'done'; title = 'item one'; context = 'proj'; status = ''; detail = 'detail text' }
        $warmItem2 = [pscustomobject]@{ kind = 'failed'; label = 'fail'; title = 'item two'; context = 'proj'; status = ''; detail = 'detail text two' }
        $warmFull = [pscustomobject]@{ kind = 'completed'; label = 'warmup'; title = 'warmup'; headline = 'warmup'; body = 'warmup'; accent = '#3B82F6'; glyph = 'check'; count = 2; items = @($warmItem1, $warmItem2); verdictKind = 'completed'; verdictText = 'warmup'; context = 'warmup'; summary = 'warmup'; overflow = 1; more = '+1'; footer = 'footer'; clickLabel = 'focus'; theme = 'dark'; typography = @{}; visible = @{ title = $true; verdict = $true; context = $true; detail = $true; items = $true; footer = $true }; width = 384; anchor = 'bottom-right'; rememberPosition = $false; placementFile = ''; sound = @{ enabled = $false; source = 'tts'; text = '' }; clickToFocus = $true; clickThrough = $false; nativeNotice = $false }
        Show-Card $warmFull | Out-Null
        Stop-ResidentCard 'warmup'
        try { if ($null -ne $script:cardWindow) { $script:cardWindow.Close() } } catch { }
    } catch { }
    try { Release-CardSlot } catch { }
    $script:residentWindow = $null
    $script:cardWindow = $null
    $script:residentActive = $false
    $script:closeReason = ''
    $script:residentSeq = 0
    $script:residentShown = 0
    $script:residentWarming = $false
    $script:residentWarmMs = [int]$script:residentSw.ElapsedMilliseconds
    Write-ResidentLine @{ type = 'resident-warmed'; seq = -1; ms = $script:residentWarmMs }
    try { [void]$script:residentApp.Run() } catch { }
    try { Stop-ResidentCard } catch { }
    try { Stop-ResidentSound } catch { }
    exit 0
}
