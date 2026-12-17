# dsh-nudge popup helper (Windows PowerShell 5.1, STA required)
#
# Modes:
#   1. one-shot (default): renders ONE card, writes status to stdout, then exits
#      on timeout or click. Payload is passed on the command line:
#        -PayloadB64 <base64 UTF-8 JSON> | -PayloadFile <path>
#      plus -StaySeconds, -Margin, and optional -SuppressWhenForeground /
#      -SuppressWhenFullscreen.
#      The process is deliberately short-lived: Windows PowerShell 5.1's
#      [Console]::In over a redirected pipe can stall for seconds, so a
#      daemon/stdin protocol is not used.
#   2. snapshot: -Snapshot <out.png> (-PayloadB64 <b64> | -PayloadFile <path>)
#      Renders the same card offline (no window) so layout can be verified in
#      automated tests and headless runs.
#
# stdout protocol (one JSON per line):
#   {"type":"shown","count":N,"slot":"owner|replaced|parallel","theme":"dark|light"}
#   {"type":"closed","reason":"clicked|dismissed|timeout|replaced|watchdog","clipboard":bool}
#   {"type":"suppressed","reason":"foreground|fullscreen","state":N,"theme":"dark|light"}
#   {"type":"error","message":"..."}
#   {"type":"snapshot","path":"..."}
#
# Only one card may be up at a time: a per-session named mutex elects the owner and
# a newer helper asks the resident card to step aside (see Initialize-CardSlot).
#
# This script stays ASCII-only on purpose: Windows PowerShell 5.1 reads non-BOM
# scripts as ANSI, so any literal CJK here would be mojibake.

param(
    [int]$StaySeconds = 15,
    [int]$Margin = 16,
    [switch]$SuppressWhenForeground,
    [switch]$SuppressWhenFullscreen,
    [string]$DsProcess = 'DeepSeek Harness',
    [string]$Theme = '',
    [string]$Snapshot = '',
    [string]$PayloadFile = '',
    [string]$PayloadB64 = '',
    [int]$SnapshotWidth = 0,
    [switch]$Preview,
    # Sound-only: play the payload's sound and exit, no window. Used by the settings
    # page's "listen" button, which must not leave a card behind.
    [switch]$SoundOnly,
    # Fullscreen safe path: submit a native notification instead of a WPF window.
    [switch]$NotificationOnly,
    # Print the installed voices as JSON and exit (diagnostics).
    [switch]$ListVoices,
    [string]$StopFile = '',
    [switch]$Trace
)

$ErrorActionPreference = 'Stop'

# Startup cost is the whole story for a helper that lives one to fifteen seconds, so
# the two expensive loads are split and made lazy:
#   * the WPF stack (~90ms) is only needed once a card will really be built, so a
#     suppressed batch (user is looking at the harness, a game is fullscreen, ...)
#     never pays for it;
#   * the Native type is compiled from source in every process by Add-Type (~55ms),
#     so the compiled assembly is cached on disk and loaded instead.
$script:traceSw = [System.Diagnostics.Stopwatch]::StartNew()

function Write-Trace {
    param([string]$Stage)
    if (-not $Trace) { return }
    # stderr, not stdout: stdout carries the JSON status protocol the host parses.
    try { [Console]::Error.WriteLine(('trace {0} {1}ms' -f $Stage, $script:traceSw.ElapsedMilliseconds)) } catch { }
}

function Initialize-UiRuntime {
    if ($script:uiReady) { return }
    Add-Type -AssemblyName PresentationFramework
    Add-Type -AssemblyName PresentationCore
    Add-Type -AssemblyName WindowsBase
    $script:uiReady = $true
    Write-Trace 'ui-runtime'
}

$script:uiReady = $false
$script:nativeReady = $false
$script:nativeSource = @'
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
[DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, System.Text.StringBuilder name, int maxCount);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
[DllImport("user32.dll")] public static extern bool ReleaseCapture();
[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
[DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
[DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int nNewLong);
[DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint flags);
[DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(POINT pt, uint flags);
[DllImport("user32.dll")] public static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFO info);
[DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT pt);
[StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
[StructLayout(LayoutKind.Sequential)] public struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
public static int[] WorkAreaOf(IntPtr monitor) {
    if (monitor == IntPtr.Zero) return null;
    MONITORINFO info = new MONITORINFO();
    info.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
    if (!GetMonitorInfo(monitor, ref info)) return null;
    return new int[] { info.rcWork.Left, info.rcWork.Top, info.rcWork.Right, info.rcWork.Bottom };
}
public static int[] WorkAreaOfWindow(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return null;
    return WorkAreaOf(MonitorFromWindow(hWnd, 2));
}
public static int[] WorkAreaOfCursor() {
    POINT pt;
    if (!GetCursorPos(out pt)) return null;
    return WorkAreaOf(MonitorFromPoint(pt, 2));
}
// Physical monitor rect (rcMonitor), unlike WorkAreaOf which excludes the taskbar.
public static int[] MonitorBoundsOf(IntPtr monitor) {
    if (monitor == IntPtr.Zero) return null;
    MONITORINFO info = new MONITORINFO();
    info.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
    if (!GetMonitorInfo(monitor, ref info)) return null;
    return new int[] { info.rcMonitor.Left, info.rcMonitor.Top, info.rcMonitor.Right, info.rcMonitor.Bottom };
}
// Monitor that owns a physical point; used to check a remembered card rect still
// lands on a screen before trusting it.
public static int[] MonitorBoundsOfPoint(int x, int y) {
    POINT pt = new POINT();
    pt.X = x;
    pt.Y = y;
    return MonitorBoundsOf(MonitorFromPoint(pt, 2));
}
// Read-only shell query: is this a bad moment to interrupt (fullscreen app, slide
// show, locked screen)? It only returns a state number; nothing is hooked or grabbed.
[DllImport("shell32.dll")] public static extern int SHQueryUserNotificationState(out int state);
[DllImport("user32.dll", SetLastError = true)] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
[DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
[DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr monitor, int dpiType, out uint dpiX, out uint dpiY);
public static IntPtr MonitorOfWindow(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return IntPtr.Zero;
    return MonitorFromWindow(hWnd, 2);
}
public static IntPtr MonitorOfCursor() {
    POINT pt;
    if (!GetCursorPos(out pt)) return IntPtr.Zero;
    return MonitorFromPoint(pt, 2);
}
// Effective DPI of one monitor: 96 on failure, so callers can always divide.
public static int DpiOf(IntPtr monitor) {
    if (monitor == IntPtr.Zero) return 96;
    uint dx;
    uint dy;
    if (GetDpiForMonitor(monitor, 0, out dx, out dy) == 0 && dx > 0) return (int)dx;
    return 96;
}
[DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);
[DllImport("kernel32.dll")] public static extern bool Process32First(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);
[DllImport("kernel32.dll")] public static extern bool Process32Next(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);
[DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr hObject);
[StructLayout(LayoutKind.Sequential)]
public struct PROCESSENTRY32 {
    public uint dwSize;
    public uint cntUsage;
    public uint th32ProcessID;
    public IntPtr th32DefaultHeapID;
    public uint th32ModuleID;
    public uint cntThreads;
    public uint th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
}
// Ancestor pid chain, nearest first, read from one process snapshot (~1 ms).
// A single CIM query per level costs ~500 ms, which is too much on the click path.
public static int[] AncestorChain(uint startPid, int maxDepth) {
    var parentOf = new System.Collections.Generic.Dictionary<uint, uint>();
    IntPtr snap = CreateToolhelp32Snapshot(0x00000002, 0);
    if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return new int[0];
    try {
        PROCESSENTRY32 entry = new PROCESSENTRY32();
        entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
        if (Process32First(snap, ref entry)) {
            do {
                parentOf[entry.th32ProcessID] = entry.th32ParentProcessID;
                entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
            } while (Process32Next(snap, ref entry));
        }
    } finally {
        CloseHandle(snap);
    }
    var chain = new System.Collections.Generic.List<int>();
    uint cursor = startPid;
    for (int i = 0; i < maxDepth; i++) {
        uint parent;
        if (!parentOf.TryGetValue(cursor, out parent)) break;
        if (parent == 0 || parent == cursor) break;
        chain.Add((int)parent);
        cursor = parent;
    }
    return chain.ToArray();
}
'@

# Keyed by a hash of the source above: change a DllImport line and the next helper
# compiles fresh, so a stale DLL can never shadow the source. Every failure falls
# back to compiling in memory, which is what the helper did before the cache.
function Get-NativeCachePath {
    param([string]$Source)
    try {
        $root = [Environment]::GetFolderPath('LocalApplicationData')
        if ([string]::IsNullOrWhiteSpace($root)) { return '' }
        $dir = Join-Path $root 'dsh-nudge\bin'
        if (-not (Test-Path -LiteralPath $dir)) {
            [void](New-Item -ItemType Directory -Path $dir -Force -ErrorAction Stop)
        }
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try {
            $bytes = [System.Text.Encoding]::UTF8.GetBytes($Source)
            $hash = ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') }) -join ''
        } finally { $sha.Dispose() }
        return (Join-Path $dir ('native-' + $hash.Substring(0, 16) + '.dll'))
    } catch { return '' }
}

function Initialize-Native {
    if ($script:nativeReady) { return }
    $cache = Get-NativeCachePath -Source $script:nativeSource
    if ($cache -ne '' -and (Test-Path -LiteralPath $cache)) {
        try { [void][System.Reflection.Assembly]::LoadFile($cache) } catch { }
        if (-not ('Native.Win' -as [type])) {
            try { Add-Type -Path $cache -ErrorAction Stop } catch { }
        }
        if ('Native.Win' -as [type]) { $script:nativeReady = $true; Write-Trace 'native-cached'; return }
    }
    if ($cache -ne '') {
        try {
            Add-Type -Namespace Native -Name Win -MemberDefinition $script:nativeSource -OutputAssembly $cache -OutputType Library -ErrorAction Stop
        } catch { }
        if ('Native.Win' -as [type]) { $script:nativeReady = $true; Write-Trace 'native-compiled'; return }
    }
    Add-Type -Namespace Native -Name Win -MemberDefinition $script:nativeSource
    $script:nativeReady = $true
    Write-Trace 'native-compiled'
}

Initialize-Native

function Enable-DpiAwareness {
    # Monitor work areas come back in physical pixels, but WPF positions windows in
    # device-independent units: on a 150% secondary monitor the two disagree and the
    # card lands off the corner (or off the screen). Per-monitor-v2 makes both sides
    # agree per monitor. Older Windows falls back one step at a time.
    # NOTE: if the host manifest already pinned the awareness level, every call below
    # fails and the mode stays 'system' -- that is the pre-0.2.2 behaviour, still fine
    # on a single 100% screen because scale is then 1.0 anyway.
    try { if ([Native.Win]::SetProcessDpiAwarenessContext([IntPtr](-4))) { return 'per-monitor-v2' } } catch { }
    try { if ([Native.Win]::SetProcessDpiAwareness(2) -eq 0) { return 'per-monitor' } } catch { }
    try { [void][Native.Win]::SetProcessDPIAware(); return 'system' } catch { }
    return 'none'
}

$script:DpiMode = Enable-DpiAwareness
$script:DpiPerMonitor = ($script:DpiMode -eq 'per-monitor-v2' -or $script:DpiMode -eq 'per-monitor')

$script:DsExeName = if ([string]::IsNullOrWhiteSpace($DsProcess)) { 'DeepSeek Harness' } else { $DsProcess }

function Write-Status {
    param([hashtable]$Status)
    try {
        $json = $Status | ConvertTo-Json -Compress -Depth 4
        # Write into the existing redirected stream synchronously so the next
        # native shutdown or exit cannot drop the final status line.
        [Console]::Out.WriteLine($json)
        [Console]::Out.Flush()
    } catch { }
}

function ConvertFrom-Base64Payload {
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return $null }
    $bytes = [Convert]::FromBase64String($Text)
    $json = [System.Text.Encoding]::UTF8.GetString($bytes)
    return $json | ConvertFrom-Json
}

function Read-Payload {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return $null }
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $text = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
    return $text | ConvertFrom-Json
}

function Resolve-Payload {
    param([string]$B64, [string]$File)
    if (-not [string]::IsNullOrWhiteSpace($B64)) {
        try { return ConvertFrom-Base64Payload $B64 } catch { return $null }
    }
    return Read-Payload $File
}

$script:CardWidth = 384
$script:ShadowPad = 14
# Type scales with the window: base sizes are captured the first time a block
# is touched, so resizing back and forth never compounds the factor.
$script:textBase = @{}
$script:scaleBase = 0
$script:CardRadius = 12
$script:FontStack = 'Microsoft YaHei UI, Microsoft YaHei, Segoe UI, Arial'
$script:IconFont = 'Segoe MDL2 Assets'

# Typography overrides. The plugin ships one {color, size} pair per text
# role; an empty colour or a zero size means "keep the built-in value",
# so a card with no overrides renders exactly as before.
$script:Fonts = @{}

function Resolve-Typography {
    param($Source)
    $result = @{}
    if ($null -eq $Source) { return $result }
    foreach ($role in @('title', 'project', 'task', 'reason', 'status', 'time', 'more', 'footer')) {
        $entry = $null
        try { $entry = $Source.$role } catch { $entry = $null }
        if ($null -eq $entry) { continue }
        $size = 0.0
        try { $size = [double]$entry.size } catch { $size = 0.0 }
        if ($size -lt 0) { $size = 0.0 }
        if ($size -gt 48) { $size = 48 }
        $color = ''
        try { $color = [string]$entry.color } catch { $color = '' }
        $color = $color.Trim()
        # Weight is tri-state: empty keeps the built-in weight for that role,
        # "normal" / "bold" override it. Only "normal" and "bold" are accepted;
        # anything else falls back to the built-in so a bad value cannot make text
        # disappear.
        $weight = ''
        try { $weight = ([string]$entry.weight).Trim().ToLowerInvariant() } catch { $weight = '' }
        if ($weight -ne 'normal' -and $weight -ne 'bold') { $weight = '' }
        if ($size -le 0 -and [string]::IsNullOrEmpty($color) -and $weight -eq '') { continue }
        $result[$role] = @{ Size = $size; Color = $color; Weight = $weight }
    }
    return $result
}

function Get-FontSize {
    param([string]$Role, [double]$Fallback)
    $entry = $script:Fonts[$Role]
    if ($null -ne $entry -and $entry.Size -gt 0) { return $entry.Size }
    return $Fallback
}

function Get-FontColor {
    param([string]$Role, [string]$Fallback)
    $entry = $script:Fonts[$Role]
    if ($null -ne $entry -and -not [string]::IsNullOrEmpty($entry.Color)) { return $entry.Color }
    return $Fallback
}

# A role's weight: the user's choice when set, otherwise the weight that role was
# designed with (project names and status words are SemiBold, body copy is Normal).
function Get-FontWeight {
    param([string]$Role, [string]$Fallback)
    $entry = $script:Fonts[$Role]
    if ($null -ne $entry -and -not [string]::IsNullOrEmpty($entry.Weight)) {
        if ($entry.Weight -eq 'bold') { return 'Bold' }
        return 'Normal'
    }
    return $Fallback
}

# Palette: two surfaces (dark glass / light glass) sharing one token list, so
# every colour below is referenced from here and switching theme never needs a
# second code path. Values are filled in by Set-CardTheme before the first card
# is built; the assignments here are the dark defaults plus a documented fallback
# in case anything runs before theming.
$script:CardTop = '#F8212530'
$script:CardBottom = '#F8181B24'
$script:CardEdge = '#2BFFFFFF'
$script:CardEdgeHover = '#5CFFFFFF'
$script:TextPrimary = '#FFFFFFFF'
$script:TextBody = '#F0FFFFFF'
$script:TextMuted = '#8AFFFFFF'
$script:TextFaint = '#5CFFFFFF'
$script:TextGhost = '#4DFFFFFF'
$script:RuleColor = '#1FFFFFFF'
$script:VerdictText = '#DCFFFFFF'
$script:MoreText = '#75FFFFFF'
$script:FooterText = '#59FFFFFF'
$script:FrameBg = '#FF1F1F1F'
$script:EdgeFailed = '#4DE74C3C'
$script:EdgeChoice = '#45F5A623'
$script:ShadowOpacity = 0.42

function Set-CardTheme {
    param([string]$Name)
    switch ($Name) {
        'light' {
            # Light glass: near-white surface, ink text ramp, and a much softer
            # shadow - a 0.42 black halo on a white card looks like dirt.
            $script:ThemeName = 'light'
            $script:CardTop = '#F7FBFCFE'
            $script:CardBottom = '#F4ECEEF3'
            $script:CardEdge = '#22000000'
            $script:CardEdgeHover = '#40000000'
            $script:TextPrimary = '#FF14171C'
            $script:TextBody = '#FF23282F'
            $script:TextMuted = '#FF5B6472'
            $script:TextFaint = '#FF8A929E'
            $script:TextGhost = '#FFA8AFB9'
            $script:RuleColor = '#14000000'
            $script:VerdictText = '#E014171C'
            $script:MoreText = '#FF6E7686'
            $script:FooterText = '#FF8A929E'
            $script:FrameBg = '#FFF0F2F5'
            $script:ShadowOpacity = 0.18
        }
        default {
            $script:ThemeName = 'dark'
            $script:CardTop = '#F8212530'
            $script:CardBottom = '#F8181B24'
            $script:CardEdge = '#2BFFFFFF'
            $script:CardEdgeHover = '#5CFFFFFF'
            $script:TextPrimary = '#FFFFFFFF'
            $script:TextBody = '#F0FFFFFF'
            $script:TextMuted = '#8AFFFFFF'
            $script:TextFaint = '#5CFFFFFF'
            $script:TextGhost = '#4DFFFFFF'
            $script:RuleColor = '#1FFFFFFF'
            $script:VerdictText = '#DCFFFFFF'
            $script:MoreText = '#75FFFFFF'
            $script:FooterText = '#59FFFFFF'
            $script:FrameBg = '#FF1F1F1F'
            $script:ShadowOpacity = 0.42
        }
    }
}

# "auto" means: follow the Windows setting for app surfaces
# (Settings > Personalization > Colors > Choose your default app mode).
# Anything unreadable falls back to dark, which is what the card shipped with.
function Resolve-Theme {
    param([string]$Requested, [string]$FromPayload)
    $want = $Requested
    if ([string]::IsNullOrWhiteSpace($want)) { $want = $FromPayload }
    if ([string]::IsNullOrWhiteSpace($want)) { $want = 'auto' }
    $want = $want.Trim().ToLowerInvariant()
    if ($want -eq 'dark' -or $want -eq 'light') { return $want }
    try {
        $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize'
        $light = (Get-ItemProperty -Path $key -Name 'AppsUseLightTheme' -ErrorAction Stop).AppsUseLightTheme
        if ($light -eq 1) { return 'light' }
        if ($light -eq 0) { return 'dark' }
    } catch { }
    return 'dark'
}

function New-Brush {
    param([string]$Hex, [string]$Fallback = '#F2FFFFFF')
    # A malformed colour string used to kill the whole helper: the window
    # never appeared and stdout stayed empty, so the host saw nothing.
    $color = $null
    try {
        $color = [System.Windows.Media.ColorConverter]::ConvertFromString($Hex)
    } catch {
        $color = $null
    }
    if ($null -eq $color) {
        try {
            $color = [System.Windows.Media.ColorConverter]::ConvertFromString($Fallback)
        } catch {
            $color = [System.Windows.Media.Colors]::White
        }
    }
    $brush = New-Object System.Windows.Media.SolidColorBrush $color
    $brush.Freeze()
    return $brush
}
function New-Text {
    param(
        [string]$Text,
        [double]$Size = 12,
        [string]$Color = '#F2FFFFFF',
        [string]$Weight = 'Normal'
    )
    $block = New-Object System.Windows.Controls.TextBlock
    $block.Text = $Text
    $block.FontFamily = New-Object System.Windows.Media.FontFamily $script:FontStack
    $block.FontSize = $Size
    $block.FontWeight = $Weight
    $block.Foreground = New-Brush $Color
    $block.VerticalAlignment = 'Center'
    $block.SnapsToDevicePixels = $true
    $block.UseLayoutRounding = $true
    [System.Windows.Media.TextOptions]::SetTextFormattingMode($block, [System.Windows.Media.TextFormattingMode]::Display)
    [System.Windows.Media.TextOptions]::SetTextRenderingMode($block, [System.Windows.Media.TextRenderingMode]::ClearType)
    return $block
}

function Get-KindAccent {
    param([string]$Kind)
    switch ($Kind) {
        'failed' { return '#E74C3C' }
        'needs_choice' { return '#F5A623' }
        default { return '#2ECC71' }
    }
}

function Measure-Card {
    param($Card)
    $Card.Measure([System.Windows.Size]::new([double]::PositiveInfinity, [double]::PositiveInfinity))
    return @{
        Width  = [int][Math]::Ceiling($Card.DesiredSize.Width)
        Height = [int][Math]::Ceiling($Card.DesiredSize.Height)
    }
}

function Set-CardTextScale {
    param($Root, [double]$Factor)
    if ($null -eq $Root) { return }
    # A card dragged much wider than it was drawn for gets bigger type; a card
    # squeezed narrow stops shrinking at 0.85 so nothing turns unreadable.
    if ($Factor -lt 0.85) { $Factor = 0.85 }
    if ($Factor -gt 1.8) { $Factor = 1.8 }
    $stack = New-Object System.Collections.Stack
    $stack.Push($Root)
    while ($stack.Count -gt 0) {
        $node = $stack.Pop()
        if ($node -is [System.Windows.Controls.TextBlock]) {
            if (-not $script:textBase.ContainsKey($node)) {
                $script:textBase[$node] = @{
                    Size = [double]$node.FontSize
                    Line = [double]$node.LineHeight
                    Max  = [double]$node.MaxHeight
                }
        }
            $base = $script:textBase[$node]
            $node.FontSize = [double]$base.Size * $Factor
            if (-not [double]::IsNaN([double]$base.Line)) { $node.LineHeight = [double]$base.Line * $Factor }
            if (-not [double]::IsInfinity([double]$base.Max) -and [double]$base.Max -gt 0) {
                $node.MaxHeight = [double]$base.Max * $Factor
        }
        }
        $count = 0
        try { $count = [System.Windows.Media.VisualTreeHelper]::GetChildrenCount($node) } catch { $count = 0 }
        for ($i = 0; $i -lt $count; $i++) {
            $child = $null
            try { $child = [System.Windows.Media.VisualTreeHelper]::GetChild($node, $i) } catch { $child = $null }
            if ($null -ne $child) { $stack.Push($child) }
        }
    }
}

# Rebuilds a resident preview card's content in place. The window, its position, its
# size and every handler stay exactly as they are: only the card inside changes, so a
# settings change shows up in ~250ms instead of a fresh helper's ~900ms startup.
# ---------------- voice ----------------
# Two sources, both optional: SAPI speech (nothing is bundled, Windows already has it)
# and a local audio file played through WPF's MediaPlayer. Everything here is
# best-effort: a missing voice or a bad path must never cost the user their card,
# so every failure just writes a status line and returns.
$script:Sound = @{ Enabled = $false; Source = 'tts'; File = ''; Voice = ''; Rate = 0; Volume = 80; Text = '' }
$script:synth = $null
$script:media = $null

function Resolve-Sound {
    param($Source)
    $result = @{ Enabled = $false; Source = 'tts'; File = ''; Voice = ''; Rate = 0; Volume = 80; Text = ''; PresetDir = ''; PresetVoice = ''; Kind = ''; NeuralFile = '' }
    if ($null -eq $Source) { return $result }
    try { $result.Enabled = [bool]$Source.enabled } catch { $result.Enabled = $false }
    if (-not $result.Enabled) { return $result }
    try {
        $wanted = [string]$Source.source
        if ($wanted -eq 'file') { $result.Source = 'file' }
        elseif ($wanted -eq 'preset') { $result.Source = 'preset' }
    } catch { }
    try { $result.PresetDir = [string]$Source.presetDir } catch { $result.PresetDir = '' }
    try { $result.PresetVoice = [string]$Source.presetVoice } catch { $result.PresetVoice = '' }
    try { $result.Kind = [string]$Source.kind } catch { $result.Kind = '' }
    try { $result.NeuralFile = [string]$Source.neuralFile } catch { $result.NeuralFile = '' }
    try { $result.File = [string]$Source.file } catch { $result.File = '' }
    try { $result.Voice = [string]$Source.voice } catch { $result.Voice = '' }
    try { $result.Rate = [int]$Source.rate } catch { $result.Rate = 0 }
    if ($result.Rate -lt -10) { $result.Rate = -10 }
    if ($result.Rate -gt 10) { $result.Rate = 10 }
    try { $result.Volume = [int]$Source.volume } catch { $result.Volume = 80 }
    if ($result.Volume -lt 0) { $result.Volume = 0 }
    if ($result.Volume -gt 100) { $result.Volume = 100 }
    try { $result.Text = ([string]$Source.text).Trim() } catch { $result.Text = '' }
    return $result
}

# Stops whatever is playing. Called on close so a 20-second sentence does not keep
# talking after the card is gone (the process is about to exit, but the user may
# still be reading a replaced card).
function Stop-CardSound {
    if ($null -ne $script:synth) {
        try { $script:synth.SpeakAsyncCancelAll() } catch { }
        try { $script:synth.Dispose() } catch { }
        $script:synth = $null
    }
    if ($null -ne $script:media) {
        try { $script:media.Stop() } catch { }
        try { $script:media.Close() } catch { }
        $script:media = $null
    }
}

# A preset clip is a short, fixed sentence rendered ahead of time with a neural voice
# (scripts/make-voice-presets.ps1 does that on the user's machine). It lives outside the
# package on purpose: the audio is not redistributed, only generated locally.
# Returns the path it played, or '' when there is nothing to play.
function Get-PresetClipPath {
    $kind = $script:Sound.Kind
    if ([string]::IsNullOrWhiteSpace($kind)) { return '' }
    # Two places, in this order: the user's own data dir (so a re-render with another
    # voice wins) and the clips that ship inside the package next to this script.
    $roots = @()
    if (-not [string]::IsNullOrWhiteSpace($script:Sound.PresetDir)) { $roots += $script:Sound.PresetDir }
    if (-not [string]::IsNullOrWhiteSpace($PSScriptRoot)) { $roots += (Join-Path $PSScriptRoot 'voices') }
    if ($roots.Count -eq 0) { return '' }
    $voices = @()
    if (-not [string]::IsNullOrWhiteSpace($script:Sound.PresetVoice)) { $voices += $script:Sound.PresetVoice }
    # Fall back to whatever sets exist, so a renamed voice does not silence the card.
    foreach ($root in $roots) {
        try {
            if (Test-Path -LiteralPath $root) {
                foreach ($dir in (Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue)) {
                    if (-not ($voices -contains $dir.Name)) { $voices += $dir.Name }
                }
            }
        } catch { }
    }
    foreach ($voice in $voices) {
        foreach ($root in $roots) {
            foreach ($ext in @('.mp3', '.wav', '.m4a')) {
                $candidate = Join-Path (Join-Path $root $voice) ($kind + $ext)
                if (Test-Path -LiteralPath $candidate) { return $candidate }
            }
        }
    }
    return ''
}

function Play-PresetClip {
    $clip = Get-PresetClipPath
    if ($clip -eq '') { return $false }
    try {
        $player = New-Object System.Windows.Media.MediaPlayer
        $player.Volume = [double]$script:Sound.Volume / 100.0
        $player.Open((New-Object System.Uri -ArgumentList $clip))
        $player.Play()
        # When the natural clip ends, read any extra sentence (task / reason).
        $script:media = $player
        Write-Status @{ type = 'sound'; mode = 'preset'; ok = $true; clip = (Split-Path -Leaf $clip) }
        return $true
    } catch {
        Write-Status @{ type = 'sound'; mode = 'preset'; ok = $false; reason = 'error' }
        return $false
    }
}

# Speak the extra sentence after a preset clip, using the same SAPI path as tts.
# Synchronous in -SoundOnly (this process is the player); async for a card.

function Start-CardSound {
    if (-not $script:Sound.Enabled) { return }
    if ($script:Sound.Source -eq 'preset') {
        # One natural voice reads the whole sentence from a cached file.
        $nf = $script:Sound.NeuralFile
        if (-not [string]::IsNullOrWhiteSpace($nf) -and (Test-Path -LiteralPath $nf)) {
            try {
                $player = New-Object System.Windows.Media.MediaPlayer
                $player.Volume = [double]$script:Sound.Volume / 100.0
                $player.Open((New-Object System.Uri -ArgumentList $nf))
                $player.Play()
                $script:media = $player
                Write-Status @{ type = 'sound'; mode = 'neural'; ok = $true; file = (Split-Path -Leaf $nf) }
                return
            } catch { }
        }
        # No neural audio and no bundled clip: keep talking with system speech
        # instead of going silent (that is what "voice sometimes works" felt like).
        if (Play-PresetClip) { return }
        Write-Status @{ type = 'sound'; mode = 'preset'; ok = $false; reason = 'missing'; degraded = 'fallback-tts' }
        $script:Sound.Source = 'tts'
    }
    if ($script:Sound.Source -eq 'file') {
        $path = $script:Sound.File
        $played = $false
        if ([string]::IsNullOrWhiteSpace($path)) {
            Write-Status @{ type = 'sound'; mode = 'file'; ok = $false; reason = 'no-file' }
        } elseif (-not (Test-Path -LiteralPath $path)) {
            Write-Status @{ type = 'sound'; mode = 'file'; ok = $false; reason = 'missing' }
        } else {
            try {
                $player = New-Object System.Windows.Media.MediaPlayer
                $player.Volume = [double]$script:Sound.Volume / 100.0
                $player.Open((New-Object System.Uri -ArgumentList $path))
                $player.Play()
                $script:media = $player
                $played = $true
                Write-Status @{ type = 'sound'; mode = 'file'; ok = $true }
            } catch {
                Write-Status @{ type = 'sound'; mode = 'file'; ok = $false; reason = 'error' }
            }
        }
        # A missing or broken file falls through to speech, exactly like preset does:
        # a deleted mp3 should not leave the card mute when we can still talk.
        if ($played) { return }
    }
    if ([string]::IsNullOrWhiteSpace($script:Sound.Text)) {
        Write-Status @{ type = 'sound'; mode = 'tts'; ok = $false; reason = 'no-text' }
        return
    }
    try {
        Add-Type -AssemblyName System.Speech -ErrorAction Stop
        $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
        $synth.Volume = $script:Sound.Volume
        $synth.Rate = $script:Sound.Rate
        $wanted = $script:Sound.Voice
        if (-not [string]::IsNullOrWhiteSpace($wanted)) {
            $picked = ''
            try {
                foreach ($installed in $synth.GetInstalledVoices()) {
                    if (-not $installed.Enabled) { continue }
                    $name = [string]$installed.VoiceInfo.Name
                    if ($name -like ('*' + $wanted + '*')) { $picked = $name; break }
                }
            } catch { }
            if ($picked -ne '') { try { $synth.SelectVoice($picked) } catch { } }
        }
        $script:synth = $synth
        $voiceName = ''
        try { $voiceName = [string]$synth.Voice.Name } catch { }
        $synth.SpeakAsync($script:Sound.Text) | Out-Null
        Write-Status @{ type = 'sound'; mode = 'tts'; ok = $true; voice = $voiceName }
    } catch {
        # No System.Speech, no Chinese voice, or a hostile policy: stay silent.
        Write-Status @{ type = 'sound'; mode = 'tts'; ok = $false; reason = $_.Exception.Message }
    }
}

function Update-CardInPlace {
    param($Payload, $Window, [int]$KeepWidth = 0)
    if ($null -eq $Window -or $null -eq $Payload) { return }
    $width = $KeepWidth
    if ($width -le 0) {
        $width = [int][Math]::Round([double]$Window.ActualWidth - (2 * $script:ShadowPad))
    }
    if ($width -lt 260) { $width = 260 }
    $next = New-Card $Payload -Width $width
    $size = Measure-Card $next
    # The rebuild carries new sound settings too: stop whatever is still talking, take
    # the new payload's voice config, and speak again. This is what makes the settings
    # page's preview card a "listen to it" button.
    try { Stop-CardSound } catch { }
    $script:Sound = Resolve-Sound $Payload.sound
    # The type is laid out for this width; every other width is a ratio of it.
    $script:scaleBase = [double]$size.Width
    $next.Width = [double]::NaN
    $next.HorizontalAlignment = 'Stretch'
    $next.VerticalAlignment = 'Stretch'
    try { $next.Add_MouseEnter($script:cardHover) } catch { }
    try { $next.Add_MouseLeave($script:cardLeave) } catch { }
    $script:card = $next
    $Window.Content = $next
    # MinHeight was raised for the old content when the window was created: drop the floor
    try { $Window.MinHeight = 90 } catch { }
    try { $Window.Width = [double]$size.Width } catch { }
    try { $Window.Height = [double]$size.Height } catch { }
    try { Update-CardScale -Window $Window -Card $next } catch { }
    try { $Window.UpdateLayout() } catch { }
    try { Start-CardSound } catch { }
}

function Update-CardScale {
    param($Window, $Card)
    if ($null -eq $Window -or $null -eq $Card) { return }
    $base = [double]$script:scaleBase
    if ($base -le 0) { return }
    Set-CardTextScale -Root $Card -Factor ([double]$Window.ActualWidth / $base)
    # Measure at the width we are about to have: DesiredSize still describes the
    # previous layout pass, so trusting it lags one resize step and clips.
    $probeWidth = [Math]::Max(120, [double]$Window.ActualWidth - (2 * $script:ShadowPad))
    $Card.Measure([System.Windows.Size]::new($probeWidth, [double]::PositiveInfinity))
    $needed = $Card.DesiredSize.Height
    # Always re-derive the floor from the current width: only raising it would
    # leave the window stuck tall after a narrow-then-wide drag.
    if ($needed -gt 0) { $Window.MinHeight = [Math]::Max(90, $needed) }
}

function New-VerticalGradient {
    param([string]$Top, [string]$Bottom)
    $brush = New-Object System.Windows.Media.LinearGradientBrush
    $brush.StartPoint = New-Object System.Windows.Point 0.5, 0
    $brush.EndPoint = New-Object System.Windows.Point 0.5, 1
    $topStop = New-Object System.Windows.Media.GradientStop ([System.Windows.Media.ColorConverter]::ConvertFromString($Top)), 0
    $bottomStop = New-Object System.Windows.Media.GradientStop ([System.Windows.Media.ColorConverter]::ConvertFromString($Bottom)), 1
    [void]$brush.GradientStops.Add($topStop)
    [void]$brush.GradientStops.Add($bottomStop)
    $brush.Freeze()
    return $brush
}

function New-Badge {
    param([string]$Accent, [string]$Glyph)
    # A soft tinted disc instead of a solid accent blob: the glyph keeps the
    # accent colour, so the card carries less visual weight.
    $disc = New-Object System.Windows.Controls.Border
    $disc.Width = 22
    $disc.Height = 22
    $disc.CornerRadius = New-Object System.Windows.CornerRadius 11
    $disc.Background = New-Brush ('#2E' + $Accent.Substring(1))
    $disc.VerticalAlignment = 'Center'
    $disc.Margin = New-Object System.Windows.Thickness 0,0,10,0
    $disc.SnapsToDevicePixels = $true

    $glyphText = $null
    if ($Glyph -eq ([string][char]0x2713) -or $Glyph -eq ([string][char]0x2714)) {
        # Check mark from the icon font keeps the same optical weight as the
        # punctuation glyphs used by the other two states.
        $glyphText = New-Text -Text ([string][char]0xE73E) -Size 11 -Color $Accent -Weight 'Normal'
        $glyphText.FontFamily = New-Object System.Windows.Media.FontFamily $script:IconFont
    } else {
        $glyphText = New-Text -Text $Glyph -Size 13 -Color $Accent -Weight 'Bold'
    }
    $glyphText.HorizontalAlignment = 'Center'
    $glyphText.TextAlignment = 'Center'
    $glyphText.Margin = New-Object System.Windows.Thickness 0,0,0,1
    $disc.Child = $glyphText
    return $disc
}

function New-CountPill {
    param([int]$Count, [string]$Accent)
    $pill = New-Object System.Windows.Controls.Border
    $pill.Height = 17
    $pill.CornerRadius = New-Object System.Windows.CornerRadius 8.5
    $pill.Background = New-Brush ('#24' + $Accent.Substring(1))
    $pill.BorderBrush = New-Brush ('#38' + $Accent.Substring(1))
    $pill.BorderThickness = New-Object System.Windows.Thickness 1
    $pill.Padding = New-Object System.Windows.Thickness 7,0,7,0
    $pill.Margin = New-Object System.Windows.Thickness 8,0,0,0
    $pill.VerticalAlignment = 'Center'
    $pill.SnapsToDevicePixels = $true
    $pill.Child = (New-Text -Text ([string]$Count) -Size (Get-FontSize 'status' 10) -Color (Get-FontColor 'status' $Accent) -Weight (Get-FontWeight 'status' 'SemiBold'))
    return $pill
}

function New-ItemRow {
    param($Item)
    $accent = Get-KindAccent ([string]$Item.kind)
    $row = New-Object System.Windows.Controls.Grid
    $row.Margin = New-Object System.Windows.Thickness 0,10,0,0
    $colDot = New-Object System.Windows.Controls.ColumnDefinition
    $colDot.Width = [System.Windows.GridLength]::Auto
    $colText = New-Object System.Windows.Controls.ColumnDefinition
    $colText.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
    $colTime = New-Object System.Windows.Controls.ColumnDefinition
    $colTime.Width = [System.Windows.GridLength]::Auto
    [void]$row.ColumnDefinitions.Add($colDot)
    [void]$row.ColumnDefinitions.Add($colText)
    [void]$row.ColumnDefinitions.Add($colTime)

    $dot = New-Object System.Windows.Shapes.Ellipse
    $dot.Width = 6
    $dot.Height = 6
    $dot.Fill = New-Brush $accent
    $dot.VerticalAlignment = 'Top'
    $dot.Margin = New-Object System.Windows.Thickness 1,6,9,0
    [System.Windows.Controls.Grid]::SetColumn($dot, 0)
    [void]$row.Children.Add($dot)

    $stack = New-Object System.Windows.Controls.StackPanel
    [System.Windows.Controls.Grid]::SetColumn($stack, 1)

    $suffix = ''
    if ([int]$Item.count -gt 1) { $suffix = "  x$([int]$Item.count)" }
    # Reading ladder, largest type first: the project folder says "where", the
    # task name says "what ran", and the detail underneath is the reported
    # problem. A glance at the card has to answer "where" first, so the project
    # owns the biggest line of the row. No leading glyph here either: the name
    # leads on size alone, and the 16px the icon took is now text width.
    $rowProject = [string]$Item.rowProject
    if (-not [string]::IsNullOrWhiteSpace($rowProject)) {
        $projectLabel = New-Text -Text $rowProject -Size (Get-FontSize 'project' 15) -Color (Get-FontColor 'project' $script:TextPrimary) -Weight (Get-FontWeight 'project' 'SemiBold')
        $projectLabel.TextTrimming = 'CharacterEllipsis'
        $projectLabel.TextWrapping = 'NoWrap'
        $projectLabel.HorizontalAlignment = 'Left'
        [void]$stack.Children.Add($projectLabel)
    }

    $title = New-Text -Text ("$($Item.title)$suffix") -Size (Get-FontSize 'task' 12.5) -Color (Get-FontColor 'task' $script:TextBody) -Weight (Get-FontWeight 'task' 'Normal')
    $title.TextTrimming = 'CharacterEllipsis'
    $title.TextWrapping = 'NoWrap'
    $title.HorizontalAlignment = 'Left'
    if (-not [string]::IsNullOrWhiteSpace($rowProject)) {
        $title.Margin = New-Object System.Windows.Thickness 0,2,0,0
    }
    [void]$stack.Children.Add($title)

    # The reported problem is the smallest rung of the ladder on purpose: you
    # read it only after the project and the task told you whether you care.
    # The wrapping TextBlock needs a constrained width, which the vertical stack
    # already passes down (infinite height, finite width).
    $metaText = [string]$Item.detail
    if (-not [string]::IsNullOrWhiteSpace($metaText)) {
        $detail = New-Text -Text $metaText -Size (Get-FontSize 'reason' 10.5) -Color (Get-FontColor 'reason' $script:TextMuted) -Weight (Get-FontWeight 'reason' 'Normal')
        $detail.TextWrapping = 'Wrap'
        $detail.LineHeight = 15
        $detail.LineStackingStrategy = 'BlockLineHeight'
        # Fold at six lines: a very long error on a narrow card would
        # otherwise make the card taller than the screen. 90 = 6 * LineHeight,
        # so the cut lands on a line boundary instead of slicing a glyph.
        $detail.MaxHeight = 90
        $detail.VerticalAlignment = 'Top'
        $detail.Margin = New-Object System.Windows.Thickness 0,3,0,0
        [void]$stack.Children.Add($detail)
    }
    [void]$row.Children.Add($stack)

    # The kind word is spelled out next to the timestamp, in the same accent as
    # the dot: a 6 px dot alone is a weak cue when four notices are stacked.
    # Stacked, not side by side: on a 260 px card "pending 21:19" in one line is
    # wide enough to squeeze the task name into the card edge.
    $timeBox = New-Object System.Windows.Controls.StackPanel
    $timeBox.Orientation = 'Vertical'
    $timeBox.VerticalAlignment = 'Top'
    $timeBox.HorizontalAlignment = 'Right'
    $timeBox.Margin = New-Object System.Windows.Thickness 10,1,0,0
    $kindWord = [string]$Item.rowKind
    if (-not [string]::IsNullOrWhiteSpace($kindWord)) {
        $kindText = New-Text -Text $kindWord -Size (Get-FontSize 'status' 9.5) -Color (Get-FontColor 'status' $accent) -Weight (Get-FontWeight 'status' 'Normal')
        $kindText.HorizontalAlignment = 'Right'
        [void]$timeBox.Children.Add($kindText)
    }
    $time = New-Text -Text ([string]$Item.at) -Size (Get-FontSize 'time' 10) -Color (Get-FontColor 'time' $script:TextGhost) -Weight (Get-FontWeight 'time' 'Normal')
    $time.HorizontalAlignment = 'Right'
    $time.Margin = New-Object System.Windows.Thickness 0,1,0,0
    [void]$timeBox.Children.Add($time)
    [System.Windows.Controls.Grid]::SetColumn($timeBox, 2)
    [void]$row.Children.Add($timeBox)
    return $row
}

# Which parts of the card the user asked to see. Missing flag means visible, so a
# payload from an older host keeps drawing the whole card.
function Test-PartVisible {
    param($Payload, [string]$Name)
    if ($null -eq $Payload) { return $true }
    if ($null -eq $Payload.visible) { return $true }
    $flag = $Payload.visible.$Name
    if ($null -eq $flag) { return $true }
    return [bool]$flag
}

# Fills a card's body (the StackPanel to the right of the accent strip). Split out of
# New-Card so a resident preview card can rebuild its own content in place: restarting
# the whole PowerShell + WPF process costs ~900ms, which read as "the settings page is
# laggy" every time a block was toggled.
function Fill-CardBody {
    param($Payload, [string]$Accent, $Body)
    $items = @($Payload.items | Where-Object { $null -ne $_ })
    $firstCarrier = $null
    $header = New-Object System.Windows.Controls.Grid
    $colHead = New-Object System.Windows.Controls.ColumnDefinition
    $colHead.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
    $colHeadTime = New-Object System.Windows.Controls.ColumnDefinition
    $colHeadTime.Width = [System.Windows.GridLength]::Auto
    [void]$header.ColumnDefinitions.Add($colHead)
    [void]$header.ColumnDefinitions.Add($colHeadTime)

    # Badge + label + count pill as a grid: the label owns the star column so a
    # narrow card trims it instead of shoving the timestamp off the edge.
    $titleLine = New-Object System.Windows.Controls.Grid
    $colBadge = New-Object System.Windows.Controls.ColumnDefinition
    $colBadge.Width = [System.Windows.GridLength]::Auto
    $colLabel = New-Object System.Windows.Controls.ColumnDefinition
    $colLabel.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
    $colPill = New-Object System.Windows.Controls.ColumnDefinition
    $colPill.Width = [System.Windows.GridLength]::Auto
    [void]$titleLine.ColumnDefinitions.Add($colBadge)
    [void]$titleLine.ColumnDefinitions.Add($colLabel)
    [void]$titleLine.ColumnDefinitions.Add($colPill)
    $badge = New-Badge -Accent $accent -Glyph ([string]$Payload.glyph)
    $badge.VerticalAlignment = 'Center'
    [System.Windows.Controls.Grid]::SetColumn($badge, 0)
    [void]$titleLine.Children.Add($badge)
    $labelText = New-Text -Text ([string]$Payload.label) -Size (Get-FontSize 'title' 14) -Color (Get-FontColor 'title' $script:TextPrimary) -Weight (Get-FontWeight 'title' 'SemiBold')
    $labelText.TextTrimming = 'CharacterEllipsis'
    $labelText.TextWrapping = 'NoWrap'
    $labelText.VerticalAlignment = 'Center'
    [System.Windows.Controls.Grid]::SetColumn($labelText, 1)
    [void]$titleLine.Children.Add($labelText)
    if ([int]$Payload.count -gt 1) {
        $pill = New-CountPill -Count ([int]$Payload.count) -Accent $accent
        $pill.VerticalAlignment = 'Center'
        [System.Windows.Controls.Grid]::SetColumn($pill, 2)
        [void]$titleLine.Children.Add($pill)
    }
    [System.Windows.Controls.Grid]::SetColumn($titleLine, 0)
    [void]$header.Children.Add($titleLine)

    $newest = ''
    if ($items.Count -gt 0) { $newest = [string]$items[0].at }
    if ([string]::IsNullOrWhiteSpace($newest)) { $newest = [string]$Payload.at }
    if (-not [string]::IsNullOrWhiteSpace($newest)) {
        $headTime = New-Text -Text $newest -Size (Get-FontSize 'time' 10) -Color (Get-FontColor 'time' $script:TextFaint) -Weight (Get-FontWeight 'time' 'Normal')
        $headTime.VerticalAlignment = 'Center'
        $headTime.Margin = New-Object System.Windows.Thickness 8,0,0,0
        [System.Windows.Controls.Grid]::SetColumn($headTime, 1)
        [void]$header.Children.Add($headTime)
    }
    if (Test-PartVisible $Payload 'title') {
        if ($null -eq $firstCarrier) { $firstCarrier = $header }
        [void]$Body.Children.Add($header)
    }

    # Reading order, top to bottom: WHERE (the project folder, biggest), then WHICH
    # task, then why it stopped. You triage a reminder by project first: the folder
    # name is what tells you from across the desk whether this one is even yours.
    # No leading glyph: at 15.5px the name is already the loudest thing on the card,
    # and an icon-font square in front of it just read as a box and stole width.
    $contextText = [string]$Payload.context
    if ($items.Count -eq 0 -and -not [string]::IsNullOrWhiteSpace($contextText)) {
        $contextLabel = New-Text -Text $contextText -Size (Get-FontSize 'project' 15.5) -Color (Get-FontColor 'project' $script:TextPrimary) -Weight (Get-FontWeight 'project' 'SemiBold')
        $contextLabel.TextTrimming = 'CharacterEllipsis'
        $contextLabel.TextWrapping = 'NoWrap'
        $contextLabel.HorizontalAlignment = 'Left'
        $contextLabel.Margin = New-Object System.Windows.Thickness 0,7,0,0
        if (Test-PartVisible $Payload 'project') {
            if ($null -eq $firstCarrier) { $firstCarrier = $contextLabel }
            [void]$Body.Children.Add($contextLabel)
        }
    }

    # One rung down: which task inside that project.
    $headlineText = [string]$Payload.headline
    if (-not [string]::IsNullOrWhiteSpace($headlineText)) {
        $headlineBlock = New-Text -Text $headlineText -Size (Get-FontSize 'task' 12.5) -Color (Get-FontColor 'task' $script:TextBody) -Weight (Get-FontWeight 'task' 'Normal')
        $headlineBlock.TextWrapping = 'Wrap'
        $headlineBlock.TextTrimming = 'CharacterEllipsis'
        $headlineBlock.LineHeight = 18
        $headlineBlock.LineStackingStrategy = 'BlockLineHeight'
        $headlineBlock.MaxHeight = 54
        $headlineBlock.HorizontalAlignment = 'Left'
        $headlineBlock.Margin = New-Object System.Windows.Thickness 0,2,0,0
        if (Test-PartVisible $Payload 'task') {
            if ($null -eq $firstCarrier) { $firstCarrier = $headlineBlock }
            [void]$Body.Children.Add($headlineBlock)
        }
    }

    # Third line, the smallest rung: what was reported. It is read only after the
    # project and the task told you whether you care.
    $verdictKind = [string]$Payload.verdictKind
    $verdictText = [string]$Payload.verdictText
    if (-not [string]::IsNullOrWhiteSpace($verdictKind) -or -not [string]::IsNullOrWhiteSpace($verdictText)) {
        $verdictRow = New-Object System.Windows.Controls.Grid
        $colVerdictLabel = New-Object System.Windows.Controls.ColumnDefinition
        $colVerdictLabel.Width = [System.Windows.GridLength]::Auto
        $colVerdictBody = New-Object System.Windows.Controls.ColumnDefinition
        $colVerdictBody.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
        [void]$verdictRow.ColumnDefinitions.Add($colVerdictLabel)
        [void]$verdictRow.ColumnDefinitions.Add($colVerdictBody)
        if (-not [string]::IsNullOrWhiteSpace($verdictKind)) {
            # Only add the full-width colon when a reason follows it: the completion
            # word alone reads fine, with a colon and nothing after it it does not.
            $verdictLabelText = $verdictKind
            if (-not [string]::IsNullOrWhiteSpace($verdictText)) { $verdictLabelText = $verdictKind + [string][char]0xFF1A }
            $verdictLabel = New-Text -Text $verdictLabelText -Size (Get-FontSize 'status' 10.5) -Color (Get-FontColor 'status' (Get-KindAccent ([string]$Payload.kind))) -Weight (Get-FontWeight 'status' 'SemiBold')
            $verdictLabel.VerticalAlignment = 'Top'
            [System.Windows.Controls.Grid]::SetColumn($verdictLabel, 0)
            [void]$verdictRow.Children.Add($verdictLabel)
        }
        if (-not [string]::IsNullOrWhiteSpace($verdictText)) {
            $verdictBody = New-Text -Text $verdictText -Size (Get-FontSize 'reason' 10.5) -Color (Get-FontColor 'reason' $script:VerdictText) -Weight (Get-FontWeight 'reason' 'Normal')
            $verdictBody.TextWrapping = 'Wrap'
            $verdictBody.TextTrimming = 'CharacterEllipsis'
            $verdictBody.LineHeight = 15
            $verdictBody.LineStackingStrategy = 'BlockLineHeight'
            $verdictBody.MaxHeight = 45
            $verdictBody.VerticalAlignment = 'Top'
            [System.Windows.Controls.Grid]::SetColumn($verdictBody, 1)
            [void]$verdictRow.Children.Add($verdictBody)
        }
        $verdictTint = [string]$Payload.headlineTint
        if (-not (Test-PartVisible $Payload 'status')) {
            # skipped: the user turned this part off
        } elseif ([string]::IsNullOrWhiteSpace($verdictTint)) {
            $verdictRow.Margin = New-Object System.Windows.Thickness 0,6,0,0
            if ($null -eq $firstCarrier) { $firstCarrier = $verdictRow }
            [void]$Body.Children.Add($verdictRow)
            } else {
            # Failure and pending decisions get a faint coloured plate so the reason
            # reads as a status, not as more body copy.
            $verdictFrame = New-Object System.Windows.Controls.Border
            $verdictFrame.Background = New-Brush $verdictTint
            $verdictFrame.CornerRadius = New-Object System.Windows.CornerRadius 6
            $verdictFrame.Padding = New-Object System.Windows.Thickness 9,6,9,6
            $verdictFrame.Margin = New-Object System.Windows.Thickness 0,8,0,0
            $verdictFrame.SnapsToDevicePixels = $true
            $verdictFrame.Child = $verdictRow
            if ($null -eq $firstCarrier) { $firstCarrier = $verdictFrame }
            [void]$Body.Children.Add($verdictFrame)
        }
    }

    # Which project / session this batch came from. A single-alert card already
    # showed the project as its headline line above; a batch lists one project per
    # row, so the shared line would only repeat it.

    if ($items.Count -gt 0 -and (Test-PartVisible $Payload 'items')) {
        $itemsPanel = New-Object System.Windows.Controls.StackPanel
        $divider = New-Object System.Windows.Controls.Border
        $divider.Height = 1
        $divider.Background = New-Brush $script:RuleColor
        $divider.Margin = New-Object System.Windows.Thickness 0,11,0,1
        [void]$itemsPanel.Children.Add($divider)
        foreach ($item in $items) { [void]$itemsPanel.Children.Add((New-ItemRow $item)) }
        # The list block is spaced by its own divider, so that is the carrier.
        if ($null -eq $firstCarrier) { $firstCarrier = $divider }
        [void]$Body.Children.Add($itemsPanel)
    }

    $more = [string]$Payload.more
    if (-not [string]::IsNullOrWhiteSpace($more) -and (Test-PartVisible $Payload 'more')) {
        $moreText = New-Text -Text $more -Size (Get-FontSize 'more' 10.5) -Color (Get-FontColor 'more' $script:MoreText) -Weight (Get-FontWeight 'more' 'Normal')
        $moreText.Margin = New-Object System.Windows.Thickness 0,8,0,0
        if ($null -eq $firstCarrier) { $firstCarrier = $moreText }
        [void]$Body.Children.Add($moreText)
    }

    $footerText = [string]$Payload.footer
    if (-not [string]::IsNullOrWhiteSpace($footerText) -and (Test-PartVisible $Payload 'footer')) {
        $footer = New-Text -Text $footerText -Size (Get-FontSize 'footer' 10) -Color (Get-FontColor 'footer' $script:FooterText) -Weight (Get-FontWeight 'footer' 'Normal')
        $footer.Margin = New-Object System.Windows.Thickness 0,12,0,0
        if ($null -eq $firstCarrier) { $firstCarrier = $footer }
        [void]$Body.Children.Add($footer)
    }

    # Zero the top edge of whichever block ended up first (see $firstCarrier above).
    if ($null -ne $firstCarrier) {
        $carrierMargin = $firstCarrier.Margin
        $firstCarrier.Margin = New-Object System.Windows.Thickness $carrierMargin.Left, 0, $carrierMargin.Right, $carrierMargin.Bottom
    }

}

function New-Card {
    param($Payload, [int]$Width = $script:CardWidth)
    $accent = [string]$Payload.accent
    if ([string]::IsNullOrWhiteSpace($accent)) { $accent = Get-KindAccent ([string]$Payload.kind) }
    if (-not [string]::IsNullOrWhiteSpace([string]$Payload.accentColor)) { $accent = [string]$Payload.accentColor }

    $card = New-Object System.Windows.Controls.Border
    if ($Width -gt 0) {
        $card.Width = $Width
    } else {
        $card.HorizontalAlignment = 'Stretch'
        $card.VerticalAlignment = 'Stretch'
    }
    $card.CornerRadius = New-Object System.Windows.CornerRadius $script:CardRadius
    $card.Background = New-VerticalGradient -Top $script:CardTop -Bottom $script:CardBottom
    if (-not [string]::IsNullOrWhiteSpace([string]$Payload.cardColor)) { $card.Background = New-Brush ([string]$Payload.cardColor) }
    # A failed batch tints the whole outline red, so the card reads as "something
    # broke" from the corner of your eye before you parse a single word.
    $script:cardEdgeNow = $script:CardEdge
    $kindName = [string]$Payload.kind
    if ($kindName -eq 'failed') { $script:cardEdgeNow = $script:EdgeFailed }
    elseif ($kindName -eq 'needs_choice') { $script:cardEdgeNow = $script:EdgeChoice }
    $card.BorderBrush = New-Brush $script:cardEdgeNow
    $card.BorderThickness = New-Object System.Windows.Thickness 1
    $card.Margin = New-Object System.Windows.Thickness $script:ShadowPad
    $card.Cursor = [System.Windows.Input.Cursors]::Hand
    $card.SnapsToDevicePixels = $true

    # Blur 14 with depth 3 reaches about 10 px, so the 12 px margin cannot
    # clip the halo the way the previous 16 px blur did.
    $shadow = New-Object System.Windows.Media.Effects.DropShadowEffect
    $shadow.BlurRadius = 14
    $shadow.ShadowDepth = 3
    $shadow.Direction = 270
    $shadow.Opacity = $script:ShadowOpacity
    $shadow.Color = [System.Windows.Media.Colors]::Black
    $card.Effect = $shadow

    $outer = New-Object System.Windows.Controls.Grid
    $colStrip = New-Object System.Windows.Controls.ColumnDefinition
    $colStrip.Width = [System.Windows.GridLength]::Auto
    $colBody = New-Object System.Windows.Controls.ColumnDefinition
    $colBody.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
    [void]$outer.ColumnDefinitions.Add($colStrip)
    [void]$outer.ColumnDefinitions.Add($colBody)

    $strip = New-Object System.Windows.Controls.Border
    $strip.Width = 3
    $strip.Background = New-Brush $accent
    $strip.CornerRadius = New-Object System.Windows.CornerRadius 1.5
    $strip.Margin = New-Object System.Windows.Thickness 1,13,0,13
    $strip.SnapsToDevicePixels = $true
    [System.Windows.Controls.Grid]::SetColumn($strip, 0)
    [void]$outer.Children.Add($strip)

    $body = New-Object System.Windows.Controls.StackPanel
    $body.Margin = New-Object System.Windows.Thickness 16,14,16,14
    [System.Windows.Controls.Grid]::SetColumn($body, 1)
    # The body (including the "first block drops its top margin" rule) comes from Fill-CardBody.
    Fill-CardBody -Payload $Payload -Accent $accent -Body $body

    # The window can be dragged smaller than the content: keep every line
    # reachable by scrolling instead of clipping it away.
    # No scrollbar: the card grows with its content, so nothing is ever cut off.
    [void]$outer.Children.Add($body)
    $card.Child = $outer

    return $card
}

# Which harness window does this card belong to? The Host that spawned us is itself an
# app-named process that owns no window, and a user can run two instances side by side:
# walking the real ancestor chain and keeping the outermost windowed match is the only
# answer that brings forward the window this reminder actually came from.
function Resolve-OwnerWindow {
    if ($script:ownerResolved) { return $script:ownerWindow }
    $script:ownerResolved = $true
    $script:ownerWindow = [IntPtr]::Zero
    $script:ownerPid = 0
    $script:ownerSource = 'none'
    try {
        foreach ($ancestorPid in [Native.Win]::AncestorChain([uint32]$PID, 12)) {
            $proc = Get-Process -Id $ancestorPid -ErrorAction SilentlyContinue
            if ($null -eq $proc) { continue }
            if ($proc.ProcessName -ne $script:DsExeName) { continue }
            if ($proc.MainWindowHandle -eq 0) { continue }
            # Outermost match wins: the window lives in the app's root process, not in
            # the per-session Host that is our direct parent.
            $script:ownerWindow = $proc.MainWindowHandle
            $script:ownerPid = $proc.Id
            $script:ownerSource = 'ancestor'
        }
    } catch { }
    if ($script:ownerWindow -eq [IntPtr]::Zero) {
        # Standalone runs (self test, manual probe) have no harness ancestor.
        try {
            $fallback = Get-Process -Name $script:DsExeName -ErrorAction SilentlyContinue |
                Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
            if ($null -ne $fallback) {
                $script:ownerWindow = $fallback.MainWindowHandle
                $script:ownerPid = $fallback.Id
                $script:ownerSource = 'fallback'
        }
        } catch { }
    }
    return $script:ownerWindow
}

function Test-ForegroundIsDs {
    try {
        $hwnd = [Native.Win]::GetForegroundWindow()
        if ($hwnd -eq [IntPtr]::Zero) { return $false }
        $procId = 0
        [void][Native.Win]::GetWindowThreadProcessId($hwnd, [ref]$procId)
        if ($procId -eq 0) { return $false }
        # Cheap name check first: only the harness case is worth an owner lookup.
        $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
        if ($null -eq $proc) { return $false }
        if ($proc.ProcessName -ne $script:DsExeName) { return $false }
        $owner = Resolve-OwnerWindow
        if ($owner -eq [IntPtr]::Zero) { return $true }
        if ($hwnd -eq $owner) { return $true }
        $ownerPid = 0
        [void][Native.Win]::GetWindowThreadProcessId($owner, [ref]$ownerPid)
        if ($ownerPid -gt 0) { return ($procId -eq $ownerPid) }
        return $true
    } catch {
        return $false
    }
}

# QUNS_* states that mean "do not interrupt now": 1 = locked / screen saver,
# 2 = fullscreen app busy, 3 = Direct3D fullscreen, 4 = presentation mode,
# 7 = immersive fullscreen app (Windows 8+). 5 (accepts notifications) and
# 6 (first hour of a new account) are deliberately left alone.
$script:QuietNotificationStates = @(1, 2, 3, 4, 7)

function Get-NotificationState {
    try {
        $state = 0
        if ([Native.Win]::SHQueryUserNotificationState([ref]$state) -eq 0) { return [int]$state }
    } catch { }
    return 0
}

# Borderless fullscreen (a game in windowed-fullscreen mode, a video player, F11 in a
# browser) is not reported by the shell query, so also compare the foreground window
# rect with its physical monitor rect. Both checks are read-only: nothing is hooked,
# injected, captured or grabbed from the game.
#
# Two shapes look like fullscreen but are not, and used to swallow every card:
#   * the desktop itself (Progman / WorkerW) and the taskbar - their rect is the monitor;
#   * a maximized window - since Windows 10 its extended frame rect also covers the
#     whole monitor, so the taskbar is not what tells them apart.
# Both are excluded before the rect comparison.
$script:ShellWindowClasses = @('Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd')

function Test-ShellWindowClass {
    param([IntPtr]$Window)
    try {
        $sb = New-Object System.Text.StringBuilder 128
        [void][Native.Win]::GetClassNameW($Window, $sb, 128)
        return ($script:ShellWindowClasses -contains $sb.ToString())
    } catch {
        return $false
    }
}

function Test-ForegroundFullscreen {
    try {
        $hwnd = [Native.Win]::GetForegroundWindow()
        if ($hwnd -eq [IntPtr]::Zero) { return $false }
        if ($hwnd -eq [Native.Win]::GetShellWindow()) { return $false }
        if ([Native.Win]::IsZoomed($hwnd)) { return $false }
        if (Test-ShellWindowClass $hwnd) { return $false }
        $rect = New-Object 'Native.Win+RECT'
        if (-not [Native.Win]::GetWindowRect($hwnd, [ref]$rect)) { return $false }
        $area = [Native.Win]::MonitorBoundsOf([Native.Win]::MonitorFromWindow($hwnd, 2))
        if ($null -eq $area) { return $false }
        # 2px tolerance for DPI rounding.
        return (($rect.Left -le $area[0] + 2) -and ($rect.Top -le $area[1] + 2) -and
            ($rect.Right -ge $area[2] - 2) -and ($rect.Bottom -ge $area[3] - 2))
    } catch {
        return $false
    }
}

function Focus-Ds {
    try {
        $hwnd = Resolve-OwnerWindow
        if ($hwnd -eq [IntPtr]::Zero) { return $false }
        [void][Native.Win]::ShowWindow($hwnd, 9)
        [void][Native.Win]::SetForegroundWindow($hwnd)
        return $true
    } catch {
        return $false
    }
}

function Show-CardWindow {
    param([System.Windows.Window]$Window)
    # The host spawns us with a hidden window station flag (windowsHide / -WindowStyle Hidden),
    # so the first WPF window can come up invisible: force it visible + topmost without activating.
    try {
        $helper = New-Object System.Windows.Interop.WindowInteropHelper $Window
        $hwnd = $helper.Handle
        if ($hwnd -eq [IntPtr]::Zero) { return }
        # WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW: a notification must never become the
        # active window. Without this, any click on the card activates it and pulls
        # focus (and effectively the mouse) away from whatever the user is typing in.
        $exStyle = [Native.Win]::GetWindowLong($hwnd, -20)
        $style = $exStyle -bor 0x08000000 -bor 0x00000080
        if ($script:clickThrough) {
            # WS_EX_LAYERED (already on via AllowsTransparency) + WS_EX_TRANSPARENT: the
            # window is skipped by hit testing, so the click goes to the window below it.
            # This is what makes a pure-hint card: visible, topmost, and still invisible
            # to the mouse.
            $style = $style -bor 0x00080000 -bor 0x00000020
        }
        [void][Native.Win]::SetWindowLong($hwnd, -20, $style)
        [void][Native.Win]::ShowWindow($hwnd, 4)
        $topmost = New-Object IntPtr -ArgumentList (-1)
        [void][Native.Win]::SetWindowPos($hwnd, $topmost, 0, 0, 0, 0, 0x0001 -bor 0x0002 -bor 0x0010 -bor 0x0040)
    } catch { }
}

# ---------------- remembered position ----------------
# Default placement is the bottom-right corner of the work area. If the user drags
# or resizes the card, the physical rect it ended at is remembered, so the next
# reminder comes back where they left it - but only while that spot still lands on a
# monitor: unplugging the screen must not park the card outside the desktop.
function Get-PlacementPath {
    param([string]$Override)
    if (-not [string]::IsNullOrWhiteSpace($Override)) { return $Override }
    $base = [Environment]::GetFolderPath('LocalApplicationData')
    if ([string]::IsNullOrWhiteSpace($base)) { return '' }
    return (Join-Path (Join-Path $base 'dsh-nudge') 'placement.json')
}

function Read-Placement {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return $null }
    try {
        if (-not (Test-Path -LiteralPath $Path)) { return $null }
        $data = Get-Content -LiteralPath $Path -Raw -ErrorAction Stop | ConvertFrom-Json
        $left = [int]$data.left
        $top = [int]$data.top
        $bounds = [Native.Win]::MonitorBoundsOfPoint($left, $top)
        if ($null -eq $bounds) { return $null }
        # Keep at least a corner-ish sliver of the card reachable.
        if ($left -lt $bounds[0] -or $left -gt ($bounds[2] - 80)) { return $null }
        if ($top -lt $bounds[1] -or $top -gt ($bounds[3] - 60)) { return $null }
        $spot = @{ left = $left; top = $top }
        # Size is a preference too: preview mode exists so the user can drag the
        # card to a size they like, so keep whatever they settled on.
        $savedWidth = [int]$data.width
        $savedHeight = [int]$data.height
        # A size is a preference, not a validity check: clamp a strange number instead of
        # dropping the whole record. Dropping it meant "no placement at all", so the card
        # came back at the natural size and looked like it had never remembered anything.
        if ($savedWidth -gt 0) { $spot.width = [Math]::Max(200, [Math]::Min(2000, $savedWidth)) }
        if ($savedHeight -gt 0) { $spot.height = [Math]::Max(90, [Math]::Min(2000, $savedHeight)) }
        # A size is a preference only when the edge was dragged out by hand. A plain
        # move writes the window rect as well, and taking that width as a preference
        # pinned the card at whatever size it had when it was last moved: the width
        # set in the settings page then never came back.
        $spot.sized = ($data.sized -eq $true)
        $spot.base = 0
        if ($null -ne $data.base) {
            try { $spot.base = [int]$data.base } catch { $spot.base = 0 }
        }
        # A remembered spot belongs to one corner. Without that link, changing the
        # anchor in the settings page left the card sitting on the old dragged spot
        # forever, which read as "I picked bottom-right, it opened somewhere else".
        $spot.anchor = ''
        if ($null -ne $data.anchor) {
            try { $spot.anchor = ([string]$data.anchor).Trim().ToLowerInvariant() } catch { $spot.anchor = '' }
        }
        return $spot
    } catch {
        return $null
    }
}

function Save-Placement {
    param([IntPtr]$Handle, [string]$Path, [switch]$Sized, [int]$Base = 0)
    if ([string]::IsNullOrWhiteSpace($Path)) { return }
    if ($Handle -eq [IntPtr]::Zero) { return }
    try {
        $rect = New-Object 'Native.Win+RECT'
        if (-not [Native.Win]::GetWindowRect($Handle, [ref]$rect)) { return }
        $dir = Split-Path -Parent $Path
        if (-not [string]::IsNullOrWhiteSpace($dir) -and -not (Test-Path -LiteralPath $dir)) {
            New-Item -ItemType Directory -Path $dir -Force | Out-Null
        }
        # Moving the card must not turn its current size into a preference: keep
        # whatever size record the file already carries, and only the edge-resize
        # path is allowed to write a new one.
        $previous = $null
        if (-not $Sized -and (Test-Path -LiteralPath $Path)) {
            try { $previous = Get-Content -LiteralPath $Path -Raw -ErrorAction Stop | ConvertFrom-Json } catch { $previous = $null }
        }
        $data = @{ left = $rect.Left; top = $rect.Top }
        $data.anchor = $script:configAnchor
        if ($Sized) {
            $data.width = $rect.Right - $rect.Left
            $data.height = $rect.Bottom - $rect.Top
            $data.sized = $true
            $data.base = $Base
        } elseif ($null -ne $previous -and $null -ne $previous.width -and $null -ne $previous.height) {
            $data.width = [int]$previous.width
            $data.height = [int]$previous.height
            if ($previous.sized -eq $true) { $data.sized = $true }
            if ($null -ne $previous.base) { $data.base = [int]$previous.base }
        } else {
            # First record is a move: keep the running size for reference only (never
            # as a preference -- only an edge resize sets "sized"), the height still
            # matters as the bottom edge a taller card has to grow upwards from.
            $data.width = $rect.Right - $rect.Left
            $data.height = $rect.Bottom - $rect.Top
        }
        Set-Content -LiteralPath $Path -Value (($data | ConvertTo-Json -Compress) + [Environment]::NewLine) -Encoding ASCII -NoNewline
    } catch { }
}

# Anything the user moved by hand is worth remembering: the next card opens where
# this one ended instead of jumping back to the corner.
function Save-CurrentPlacement {
    param([switch]$Sized, [int]$Base = 0)
    if (-not $script:rememberPosition) { return }
    if ([string]::IsNullOrWhiteSpace($script:placementPath)) { return }
    if (-not $script:placementDirty) { return }
    try {
        $handle = (New-Object System.Windows.Interop.WindowInteropHelper $window).Handle
        Save-Placement -Handle $handle -Path $script:placementPath -Sized:$Sized -Base $Base
    } catch { }
}

# ---------------- single-card slot ----------------
# Only one card may be on screen at a time. Every DSH instance starts its own helper,
# and every helper computes the same bottom-right corner, so a second card would land
# straight on top of the first with its own timer and its own click target. A
# per-session named mutex elects the owner, and a later helper signs the resident card
# off through a named event and takes the slot: the newest reminder always wins
# instead of stacking. If named objects are unavailable this degrades to the old
# behaviour (one card per helper) rather than refusing to show anything.
# Native fullscreen fallback: Windows has its own notification UI and audio
# consent. Nothing in this path creates a Desktop Window Manager-owned window.
function Get-StatusOwnerWindow {
    $owner = Resolve-OwnerWindow
    if ($owner -ne [IntPtr]::Zero) { return $owner }
    try {
        $running = Get-Process -Name $script:DsExeName -ErrorAction SilentlyContinue |
            Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1
        if ($null -ne $running) { return [IntPtr]$running.MainWindowHandle }
    } catch { }
    return [IntPtr]::Zero
}

function Get-NotificationMarkup {
    param($Payload)
    try {
        $doc = [Windows.Data.Xml.Dom.XmlDocument]::new()
        $toast = $doc.CreateElement('toast')
        [void]$doc.AppendChild($toast)
        $toast.SetAttribute('scenario', 'reminder')
        $toast.SetAttribute('duration', 'short')
        $toast.SetAttribute('displayTimestamp', [DateTimeOffset]::Now.ToString('o'))
        $visual = $doc.CreateElement('visual')
        $binding = $doc.CreateElement('binding')
        $binding.SetAttribute('template', 'ToastGeneric')
        $ruleTitle = [string]$Payload.title
        $ruleBody = [string]$Payload.body
        if ($null -ne $Payload.notification) {
            $ruleTitle = [string]$Payload.notification.title
            $ruleBody = [string]$Payload.notification.body
        }
        if ([string]::IsNullOrWhiteSpace($ruleTitle)) { $ruleTitle = 'DeepSeek Harness' }
        $line = $doc.CreateElement('text'); [void]$line.AppendChild($doc.CreateTextNode($ruleTitle)); [void]$binding.AppendChild($line)
        if (-not [string]::IsNullOrWhiteSpace($ruleBody)) {
            $line = $doc.CreateElement('text'); [void]$line.AppendChild($doc.CreateTextNode($ruleBody)); [void]$binding.AppendChild($line)
        }
        [void]$visual.AppendChild($binding); [void]$toast.AppendChild($visual)
        # Silent native toast: audio uses the configured background helper after
        # a successful submission, with the same full speech text as non-fullscreen.
        $played = $doc.CreateElement('audio')
        $played.SetAttribute('silent', 'true')
        [void]$toast.AppendChild($played)
        $script:NotificationXml = $doc.GetXml()
        return $doc
    } catch { return $null }
}

function Submit-FullscreenNotification {
    param([string]$Kind = 'completed')
    try {
        Add-Type -AssemblyName System.Runtime.WindowsRuntime -ErrorAction Stop
        [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
        [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]
        [void][Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]
        $appId = 'Microsoft.WindowsStore_8wekyb3d8bbwe!App'
        $toastNotifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)
        $toastSetting = [string]$toastNotifier.Setting
        if ($toastSetting -ne 'Enabled') {
            Write-Status @{ type = 'notification'; status = 'disabled'; reason = $toastSetting; kind = $Kind }
            return $false
        }
        $toastXml = [Windows.Data.Xml.Dom.XmlDocument]::new()
        [void]$toastXml.LoadXml([string]$script:NotificationXml)
        $script:ToastMessage = [Windows.UI.Notifications.ToastNotification]::new($toastXml)
        $script:ToastMessage.ExpirationTime = [DateTimeOffset]::UtcNow.AddSeconds(10)
        # Windows owns this UI surface. No WPF Window, injected input or foreground
        # activation is involved. The audio starts only after Show returns success.
        [void]$toastNotifier.Show($script:ToastMessage)
        Write-Status @{ type = 'notification'; status = 'shown'; channel = 'windows-toast'; kind = $Kind; appId = $appId; winrt = $toastSetting }
        return $true
    } catch {
        $reason = $_.Exception.Message
        if ([string]::IsNullOrWhiteSpace($reason)) { $reason = 'winrt-unavailable' }
        Write-Status @{ type = 'notification'; status = 'unavailable'; reason = $reason; kind = $Kind }
        return $false
    }
}

function Invoke-FullscreenFallback {
    param($Payload)
    $shellState = Get-NotificationState
    if (-not (($script:QuietNotificationStates -contains $shellState) -or (Test-ForegroundFullscreen))) { return $false }
    if (Test-ForegroundIsDs) { return $false }
    Write-Status @{ type = 'suppressed'; reason = 'fullscreen'; state = $shellState; theme = $script:ThemeName }
    try {
        if ($null -eq (Get-NotificationMarkup $Payload)) { exit 2 }
        if (-not (Submit-FullscreenNotification -Kind ([string]$Payload.kind))) { exit 2 }
    } catch { exit 2 }
    if ($Payload.sound.enabled -eq $true) {
        # System toast is silent; this uses the existing headless, non-focus voice
        # process once after submission. It never claims a second desktop slot.
        try { Start-FullscreenSound -Payload $Payload } catch { Write-Status @{ type = 'sound'; mode = 'fallback'; ok = $false; reason = $_.Exception.Message } }
    }
    exit 0
}

function Start-FullscreenSound {
    param($Payload)
    try {
        $script:Sound = Resolve-Sound $Payload.sound
        # file, preset and system speech are all handled by the existing sound-only
        # entry, including the natural-voice cache and fallback chain.
        if (-not [string]::IsNullOrWhiteSpace([string]$script:Sound.NeuralFile) -and (Test-Path -LiteralPath ([string]$script:Sound.NeuralFile))) {
            $script:Sound.File = $script:Sound.NeuralFile
            $script:Sound.Source = 'file'
        }
        $audioPayload = @{
            sound = @{ enabled = $true; source = $script:Sound.Source; file = if ($script:Sound.Source -eq 'file') { $script:Sound.File } else { '' }; text = $script:Sound.Text; voice = $script:Sound.Voice; rate = $script:Sound.Rate; volume = $script:Sound.Volume; neuralFile = $script:Sound.NeuralFile; presetDir = $script:Sound.PresetDir; presetVoice = $script:Sound.PresetVoice; kind = $script:Sound.Kind }
        }
        $json = $audioPayload | ConvertTo-Json -Depth 5 -Compress
        $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
        $soundHelper = $PSCommandPath
        $argLine = '-NoLogo -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File "' + $soundHelper + '" -PayloadB64 ' + $b64 + ' -SoundOnly'
        $pInfo = New-Object System.Diagnostics.ProcessStartInfo
        $pInfo.FileName = (Join-Path $PSHOME 'powershell.exe')
        $pInfo.Arguments = $argLine
        $pInfo.UseShellExecute = $false
        $pInfo.CreateNoWindow = $true
        $pInfo.WorkingDirectory = [IO.Path]::GetTempPath()
        $soundProcess = [System.Diagnostics.Process]::Start($pInfo)
        if ($null -eq $soundProcess) { throw 'audio helper did not start' }
        Write-Status @{ type = 'sound'; mode = $script:Sound.Source; ok = $true; pid = $soundProcess.Id }
    } catch {
        Write-Status @{ type = 'sound'; mode = 'fallback'; ok = $false; reason = $_.Exception.Message }
    }
}

function Initialize-CardSlot {
    $slot = @{ owned = $false; took = $false }
    # A preview card is not a reminder: it must not take the slot away from a real
    # reminder, and it must not be closed the moment one arrives.
    if ($Preview) {
        $slot.owned = $true
        return $slot
    }
    # A test run must not fight the user's live card for this slot: the self test sets
    # DSH_NUDGE_SLOT_SUFFIX so its cards elect among themselves and never touch the
    # mutex the running harness holds. Without the variable the names are unchanged.
    $slotSuffix = ''
    try { $slotSuffix = [string]$env:DSH_NUDGE_SLOT_SUFFIX } catch { $slotSuffix = '' }
    if ($null -eq $slotSuffix) { $slotSuffix = '' }
    try {
        $script:slotMutex = New-Object -TypeName System.Threading.Mutex -ArgumentList $false, ('Local\dsh-nudge-card' + $slotSuffix)
        $script:slotEvent = New-Object -TypeName System.Threading.EventWaitHandle -ArgumentList $false, ([System.Threading.EventResetMode]::AutoReset), ('Local\dsh-nudge-replace' + $slotSuffix)
    } catch {
        $slot.owned = $true
        return $slot
    }
    $acquired = $false
    try { $acquired = [bool]$script:slotMutex.WaitOne(0) }
    catch [System.Threading.AbandonedMutexException] { $acquired = $true }
    if ($acquired) {
        $slot.owned = $true
        return $slot
    }
    try { [void]$script:slotEvent.Set() } catch { }
    try { $acquired = [bool]$script:slotMutex.WaitOne(1200) }
    catch [System.Threading.AbandonedMutexException] { $acquired = $true }
    $slot.owned = $acquired
    $slot.took = $acquired
    return $slot
}

# Polled by the resident card: a newer helper signals this to ask it to step aside.
function Test-CardSlotTakenOver {
    if ($null -eq $script:slotEvent) { return $false }
    try { return [bool]$script:slotEvent.WaitOne(0) } catch { return $false }
}

# ---------------- theme ----------------
# Resolved once, before any surface is built: -Theme wins, then the payload
# (plugin config), then "auto" (follow the Windows app-mode setting).
Set-CardTheme (Resolve-Theme -Requested $Theme -FromPayload '')

# ---------------- voice inventory ----------------
# Prints what the machine actually has, so a user can see why a name they typed is not
# found. SAPI and OneCore keep separate lists: OneCore carries the newer voices, but on
# a plain Windows install the Chinese entries are the same old Huihui/Yaoyao/Kangkang.
if ($ListVoices) {
    $sapiNames = @()
    try {
        Add-Type -AssemblyName System.Speech -ErrorAction Stop
        $sapiSynth = New-Object System.Speech.Synthesis.SpeechSynthesizer
        foreach ($v in $sapiSynth.GetInstalledVoices()) {
            $sapiNames += [string]$v.VoiceInfo.Name
        }
        $sapiSynth.Dispose()
    } catch { }
    $oneCoreNames = @()
    try {
        Add-Type -AssemblyName System.Runtime.WindowsRuntime -ErrorAction Stop
        [void][Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media, ContentType = WindowsRuntime]
        foreach ($v in [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices) {
            $oneCoreNames += [string]$v.DisplayName
        }
    } catch { }
    Write-Status @{ type = 'voices'; sapi = $sapiNames; onecore = $oneCoreNames }
    exit 0
}
# ---------------- sound-only mode ----------------
# Play the payload's sound and exit: no window, no card, no slot. The settings page's
# "listen" button goes through this, so a test must not leave anything on screen.
# Speech and file playback both run synchronously here on purpose - the process is the
# player, so exiting early would cut the sound off mid-sentence.
if ($SoundOnly) {
    $payload = Resolve-Payload -B64 $PayloadB64 -File $PayloadFile
    if ($null -eq $payload) {
        Write-Status @{ type = 'error'; message = 'sound-only: no payload' }
        exit 2
    }
    $script:Sound = Resolve-Sound $payload.sound
    if (-not $script:Sound.Enabled) {
        Write-Status @{ type = 'sound'; mode = 'none'; ok = $false; reason = 'disabled' }
        exit 0
    }
    $presetClip = ''
    if ($script:Sound.Source -eq 'preset') {
        $neuralFile = $script:Sound.NeuralFile
        if ((-not [string]::IsNullOrWhiteSpace($neuralFile)) -and (Test-Path -LiteralPath $neuralFile)) {
            try {
                Add-Type -AssemblyName PresentationCore -ErrorAction Stop
                $media = New-Object System.Windows.Media.MediaPlayer
                $media.Volume = [double]$script:Sound.Volume / 100.0
                $script:mediaEnded = $false
                $media.Add_MediaEnded({ $script:mediaEnded = $true })
                $media.Add_MediaFailed({ $script:mediaEnded = $true })
                $media.Open((New-Object System.Uri -ArgumentList $neuralFile))
                $media.Play()
                $deadline = [DateTime]::UtcNow.AddSeconds(15)
                while (-not $script:mediaEnded -and [DateTime]::UtcNow -lt $deadline) {
                    [System.Windows.Threading.Dispatcher]::CurrentDispatcher.Invoke(
                        [System.Windows.Threading.DispatcherPriority]::Background, [action] { })
                    Start-Sleep -Milliseconds 40
                }
                try { $media.Stop() } catch { }
                try { $media.Close() } catch { }
                Write-Status @{ type = 'sound'; mode = 'neural'; ok = $true; file = (Split-Path -Leaf $neuralFile) }
                exit 0
            } catch { }
        }
    }
    if ($script:Sound.Source -eq 'file') {
        $path = $script:Sound.File
        if ([string]::IsNullOrWhiteSpace($path) -or -not (Test-Path -LiteralPath $path)) {
            # Fall through to speech below instead of exiting: same rule as the card.
            Write-Status @{ type = 'sound'; mode = 'file'; ok = $false; reason = 'missing' }
            $script:Sound.Source = 'tts'
        } else {
        try {
            # WAV goes through SoundPlayer (PlaySync blocks until done, which is exactly
            # what a short-lived player wants). Anything else needs WPF's MediaPlayer,
            # which is asynchronous, so pump the dispatcher until it ends or times out.
            if ([System.IO.Path]::GetExtension($path).ToLowerInvariant() -eq '.wav') {
                $player = New-Object System.Media.SoundPlayer $path
                $player.PlaySync()
                Write-Status @{ type = 'sound'; mode = 'file'; ok = $true }
                exit 0
            }
            Add-Type -AssemblyName PresentationCore -ErrorAction Stop
            $media = New-Object System.Windows.Media.MediaPlayer
            $media.Volume = [double]$script:Sound.Volume / 100.0
            $ended = $false
            $media.Add_MediaEnded({ $script:mediaEnded = $true })
            $media.Add_MediaFailed({ $script:mediaEnded = $true })
            $script:mediaEnded = $false
            $media.Open((New-Object System.Uri -ArgumentList $path))
            $media.Play()
            $deadline = [DateTime]::UtcNow.AddSeconds(30)
            while (-not $script:mediaEnded -and [DateTime]::UtcNow -lt $deadline) {
                [System.Windows.Threading.Dispatcher]::CurrentDispatcher.Invoke(
                    [System.Windows.Threading.DispatcherPriority]::Background,
                    [action] { }
                )
                Start-Sleep -Milliseconds 50
            }
            try { $media.Stop() } catch { }
            try { $media.Close() } catch { }
            Write-Status @{ type = 'sound'; mode = 'file'; ok = $true }
            exit 0
        } catch {
            Write-Status @{ type = 'sound'; mode = 'file'; ok = $false; reason = $_.Exception.Message }
            exit 0
        }
        }
    }
    if ([string]::IsNullOrWhiteSpace($script:Sound.Text)) {
        Write-Status @{ type = 'sound'; mode = 'tts'; ok = $false; reason = 'no-text' }
        exit 0
    }
    try {
        Add-Type -AssemblyName System.Speech -ErrorAction Stop
        $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
        $synth.Volume = $script:Sound.Volume
        $synth.Rate = $script:Sound.Rate
        $wanted = $script:Sound.Voice
        if (-not [string]::IsNullOrWhiteSpace($wanted)) {
            $picked = ''
            try {
                foreach ($installed in $synth.GetInstalledVoices()) {
                    if (-not $installed.Enabled) { continue }
                    $name = [string]$installed.VoiceInfo.Name
                    if ($name -like ('*' + $wanted + '*')) { $picked = $name; break }
                }
            } catch { }
            if ($picked -ne '') { try { $synth.SelectVoice($picked) } catch { } }
        }
        $voiceName = ''
        try { $voiceName = [string]$synth.Voice.Name } catch { }
        # Speak() blocks until the sentence is done: the process *is* the player.
        $synth.Speak($script:Sound.Text)
        Write-Status @{ type = 'sound'; mode = 'tts'; ok = $true; voice = $voiceName }
        try { $synth.Dispose() } catch { }
        exit 0
    } catch {
        Write-Status @{ type = 'sound'; mode = 'tts'; ok = $false; reason = $_.Exception.Message }
        exit 0
    }
}

# ---------------- snapshot mode ----------------
if (-not [string]::IsNullOrWhiteSpace($Snapshot)) {
    $payload = Resolve-Payload -B64 $PayloadB64 -File $PayloadFile
    if ($null -eq $payload) {
        Write-Status @{ type = 'error'; message = 'snapshot: no payload' }
        exit 2
    }
    # The payload may pin its own theme; the CLI switch keeps the last word.
    Set-CardTheme (Resolve-Theme -Requested $Theme -FromPayload ([string]$payload.theme))
    $script:Fonts = Resolve-Typography $payload.typography
    $script:Sound = Resolve-Sound $payload.sound
    Initialize-UiRuntime
    Write-Trace 'snapshot-ui'
    $cardWidth = if ($SnapshotWidth -gt 0) { $SnapshotWidth } else { $script:CardWidth }
    $card = New-Card $payload -Width $cardWidth
    $size = Measure-Card $card

    # Snapshot output is meant to be published, so it must never contain desktop
    # pixels: render the card on a solid backdrop with a fixed margin.
    $pad = 12
    $frame = New-Object System.Windows.Controls.Border
    $frame.Background = New-Brush $script:FrameBg 
    $frame.Padding = [System.Windows.Thickness]::new($pad)
    $frame.Child = $card
    $frameWidth = $size.Width + ($pad * 2)
    $frameHeight = $size.Height + ($pad * 2)
    $frame.Arrange([System.Windows.Rect]::new(0, 0, $frameWidth, $frameHeight))
    $frame.UpdateLayout()

    $rtb = New-Object System.Windows.Media.Imaging.RenderTargetBitmap $frameWidth, $frameHeight, 96, 96, ([System.Windows.Media.PixelFormats]::Pbgra32)
    $rtb.Render($frame)
    $encoder = New-Object System.Windows.Media.Imaging.PngBitmapEncoder
    [void]$encoder.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($rtb))
    $stream = [System.IO.File]::Create($Snapshot)
    try { $encoder.Save($stream) } finally { $stream.Close() }
    Write-Status @{ type = 'snapshot'; path = $Snapshot; width = $frameWidth; height = $frameHeight; theme = $script:ThemeName }
    exit 0
}

# ---------------- one-shot mode ----------------
# The plugin starts one helper per batch with the payload already known: show the
# card, then exit when it is clicked or the stay timer fires. No stdin, no daemon.
$payload = Resolve-Payload -B64 $PayloadB64 -File $PayloadFile
Write-Trace 'payload'
if ($null -ne $payload) {
    # Theme before the suppress checks: "shown"/"suppressed" both report it, and the
    # payload is the only place the plugin's config could say otherwise.
    Set-CardTheme (Resolve-Theme -Requested $Theme -FromPayload ([string]$payload.theme))
    $script:Fonts = Resolve-Typography $payload.typography
    $script:Sound = Resolve-Sound $payload.sound

    if ($SuppressWhenForeground -and (Test-ForegroundIsDs)) {
        Write-Status @{ type = 'suppressed'; reason = 'foreground'; state = 0; theme = $script:ThemeName }
        exit 0
    }

    if ($NotificationOnly) {
        if ($SuppressWhenFullscreen) {
            if (Invoke-FullscreenFallback $payload) { exit 1 }
            Write-Status @{ type = 'notification'; status = 'unavailable'; reason = 'not-fullscreen' }
            exit 2
        }
        if ($payload.nativeNotice -eq $true -and -not $Preview -and -not (Test-ForegroundIsDs)) {
            try {
                if ($null -eq (Get-NotificationMarkup $payload)) { exit 2 }
                if (-not (Submit-FullscreenNotification -Kind ([string]$payload.kind))) { exit 2 }
            } catch { exit 2 }
            if ($payload.sound.enabled -eq $true) { Start-FullscreenSound -Payload $payload }
            exit 0
        }
        Write-Status @{ type = 'notification'; status = 'unavailable'; reason = 'fullscreen-check-disabled' }
        exit 2
    }
    if ($SuppressWhenFullscreen) {
        if (Invoke-FullscreenFallback $payload) { exit 1 }
    }

    # Elect the single card for this user session before building anything: if a
    # resident card is up, it has been asked to leave and the slot is ours now.
    $script:slotState = Initialize-CardSlot
    $script:closeReason = ''
    $script:clipboardOk = $false

    # Single-item cards carry no rows, so the host sends a flat summary too.
    $script:lastSummary = [string]$payload.summary
    if ([string]::IsNullOrWhiteSpace($script:lastSummary)) {
        $summaryParts = @()
        foreach ($item in @($payload.items)) {
            if ($null -eq $item) { continue }
            $summaryParts += ("{0}: {1}" -f $item.title, $item.detail)
        }
        $script:lastSummary = ($summaryParts -join ' | ')
    }

    # The clipboard header is supplied by the host: this script stays ASCII-only, so
    # any human-facing Chinese has to arrive in the payload. Fall back to a neutral
    # English line when an older host does not send one.
    $script:clipboardHeader = [string]$payload.clipboardHeader
    if ([string]::IsNullOrWhiteSpace($script:clipboardHeader)) { $script:clipboardHeader = 'DeepSeek Harness session alert' }

    # Click behaviour, two independent switches from the host:
    #   clickToFocus = $false -> a click only dismisses the card: no jump back to the
    #                            harness and no clipboard write. The card is a note.
    #   clickThrough = $true  -> the window takes no mouse input at all (WS_EX_TRANSPARENT):
    #                            every click lands on whatever is behind the card, so the
    #                            card only hints and never gets in the way.
    # A preview card opts out of click-through: its whole point is to be dragged and
    # resized, so it keeps taking the mouse while the setting stays on.
    $script:clickToFocus = -not ($payload.clickToFocus -eq $false)
    $script:clickThrough = ($payload.clickThrough -eq $true) -and (-not $Preview)

    # Default placement is the work-area corner, but a card the user dragged or
    # resized before comes back to that spot. The host owns the toggle and the file
    # location, so this script never has to spell out a user path.
    $script:rememberPosition = -not ($payload.rememberPosition -eq $false)
    # Set when the user actually drags or resizes: only then is there a position
    # worth remembering. A card that never moved has nothing to save.
    $script:placementDirty = $false
    $script:placementPath = ''
    $script:placement = $null
$script:placementUsed = $false
$script:configAnchor = 'bottom-right'
    if ($script:rememberPosition) {
        $script:placementPath = Get-PlacementPath -Override ([string]$payload.placementFile)
        $script:placement = Read-Placement -Path $script:placementPath
    }

    Write-Trace 'visible'
    Initialize-UiRuntime
    $cardWidth = [int]$script:CardWidth
    if ($null -ne $payload.width) {
        $wantCardWidth = [int]$payload.width
        if ($wantCardWidth -ge 260 -and $wantCardWidth -le 900) { $cardWidth = $wantCardWidth }
    }
    # The width the settings page asks for. A remembered size is only allowed to win
    # while this number is the same one it was saved with.
    $script:configWidth = [int]$cardWidth
    $card = New-Card $payload -Width $cardWidth
    Write-Trace 'card'
    $size = Measure-Card $card
    Write-Trace 'measure'
    # The type is laid out for this width; every other width is a ratio of it.
    $script:scaleBase = [double]$size.Width

    $window = New-Object System.Windows.Window
    $window.WindowStyle = 'None'
    $window.AllowsTransparency = $true
    $window.Background = [System.Windows.Media.Brushes]::Transparent
    $window.UseLayoutRounding = $true
    $window.SnapsToDevicePixels = $true
    $window.ShowInTaskbar = $false
    $window.Topmost = $true
    $window.ResizeMode = 'CanResize'
    $window.ShowActivated = $false
    $window.Focusable = $false
    $window.WindowStartupLocation = 'Manual'
    $window.SizeToContent = 'Manual'
    $window.MinWidth = 260
    $window.MinHeight = 118
    $window.Width = $size.Width
    $window.Height = $size.Height
    # The card follows the window from here on: no fixed width, content reflows
    # into whatever space the user drags out.
    $card.Width = [double]::NaN
    $card.HorizontalAlignment = 'Stretch'
    $card.VerticalAlignment = 'Stretch'
    $window.Content = $card
    # In-place rebuild swaps the current card; the handlers follow $script:card.
    $script:card = $card

    # Pure-hint mode: the card is a picture, not a control. WPF stops hit testing it
    # (the native WS_EX_TRANSPARENT above already does the same at the window level);
    # belt and braces, because a hover or a cursor change would still be a lie.
    if ($script:clickThrough) {
        try { $window.IsHitTestVisible = $false } catch { }
    }

    # Place the card on the monitor the user is actually looking at: the one that
    # holds the harness window, else the one under the cursor, else the primary.
    # SystemParameters.WorkArea only ever knows the primary monitor.
    $area = $null
    $monitor = [IntPtr]::Zero
    try {
        $dsProc = Get-Process -Name $script:DsExeName -ErrorAction SilentlyContinue |
            Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
        if ($null -ne $dsProc) {
            $monitor = [Native.Win]::MonitorOfWindow($dsProc.MainWindowHandle)
            $area = [Native.Win]::WorkAreaOf($monitor)
        }
    } catch { }
    if ($null -eq $area) {
        try {
            $monitor = [Native.Win]::MonitorOfCursor()
            $area = [Native.Win]::WorkAreaOf($monitor)
        } catch { }
    }
    if ($null -eq $area) {
        $monitor = [IntPtr]::Zero
        $work = [System.Windows.SystemParameters]::WorkArea
        $area = @([int]$work.Left, [int]$work.Top, [int]$work.Right, [int]$work.Bottom)
    }
    # Keep the chosen monitor's work area for the post-layout correction below.
    $script:targetArea = $area
    # Margin is a device-independent unit. On a scaled monitor it must grow with the
    # DPI, otherwise a 16px margin turns into ~11 real pixels at 150%.
    $scale = 1.0
    if ($script:DpiPerMonitor) {
        $dpi = [Native.Win]::DpiOf($monitor)
        if ($dpi -gt 0) { $scale = $dpi / 96.0 }
    }
    $script:marginPx = [int][Math]::Round($Margin * $scale)
    $script:scale = $scale
    # Convert the physical work area into the DIP space WPF positions windows in.
    # The shadow halo is transparent and sits inside the window, so the window has to
    # overshoot the corner by ShadowPad for the visible border to land exactly Margin
    # away from the work-area edge.
    $script:padPx = [int][Math]::Round($script:ShadowPad * $scale)
    # Which of the nine spots the card lands on. A remembered position (a spot the
    # user dragged the card to) still wins over this, further down.
    $anchor = 'bottom-right'
    if ($null -ne $payload.anchor) {
        $wantAnchor = ([string]$payload.anchor).Trim().ToLowerInvariant()
        if (-not [string]::IsNullOrWhiteSpace($wantAnchor)) { $anchor = $wantAnchor }
    }
    $script:anchorV = 'bottom'
    $script:anchorH = 'right'
    if ($anchor -eq 'center') {
        $script:anchorV = 'middle'
        $script:anchorH = 'center'
    } else {
        $anchorParts = $anchor.Split('-')
        if ($anchorParts.Count -eq 2) {
            if ($anchorParts[0] -eq 'top') { $script:anchorV = 'top' }
            if ($anchorParts[0] -eq 'middle') { $script:anchorV = 'middle' }
            if ($anchorParts[1] -eq 'left') { $script:anchorH = 'left' }
            if ($anchorParts[1] -eq 'center') { $script:anchorH = 'center' }
        }
    }
    $script:configAnchor = $anchor
    # A size the user dragged out by hand comes back before the anchor is computed: the
    # corner pin has to use the size the card will actually have, or a widened card is
    # still placed as if it were the natural width and hangs off the edge of the screen.
    # Values are physical pixels, so divide by the scale. A number outside the sane range
    # is clamped, never dropped: dropping it reset the card to its natural size, which is
    # exactly what "I sized it, and the next one was different again" looked like.
    # A remembered size wins only when it was dragged out by hand and the configured
    # width has not changed since. Otherwise the card kept coming back at an old
    # width the settings page no longer showed, which read as two different cards.
    $keepSize = $false
    if ($null -ne $script:placement) {
        $keepSize = ($script:placement.sized -eq $true) -and ([int]$script:placement.base -eq [int]$script:configWidth)
    }
    if ($keepSize) {
        # Width is a real preference: a card dragged wider stays wide.
        if ($script:placement.ContainsKey('width')) {
            $wantWidth = [double]$script:placement.width / $scale
            $wantWidth = [Math]::Max(260, [Math]::Min(1200, $wantWidth))
            $window.Width = [Math]::Round($wantWidth)
        }
        # Height is NOT: a reminder card's height is whatever its content needs. Honouring
        # a remembered height left the card taller than its text after blocks were switched
        # off in the settings page - empty space at the bottom that read as "the card did not
        # reflow". A preview card keeps the remembered height: the user is sizing that one
        # on purpose to judge the layout.
        if ($Preview -and $script:placement.ContainsKey('height')) {
            $wantHeight = [double]$script:placement.height / $scale
            $wantHeight = [Math]::Max(118, [Math]::Min(1400, $wantHeight))
            $window.Height = [Math]::Round($wantHeight)
        }
    }

    $edgeLeft = ($area[0] / $scale) + $Margin - $script:ShadowPad
    $edgeTop = ($area[1] / $scale) + $Margin - $script:ShadowPad
    $edgeRight = ($area[2] / $scale) - $window.Width - $Margin + $script:ShadowPad
    $edgeBottom = ($area[3] / $scale) - $window.Height - $Margin + $script:ShadowPad
    $middleX = [Math]::Round((($area[0] / $scale) + ($area[2] / $scale) - $window.Width) / 2)
    $middleY = [Math]::Round((($area[1] / $scale) + ($area[3] / $scale) - $window.Height) / 2)
    if ($script:anchorH -eq 'left') {
        $window.Left = $edgeLeft
    } elseif ($script:anchorH -eq 'center') {
        $window.Left = $middleX
    } else {
        $window.Left = $edgeRight
    }
    if ($script:anchorV -eq 'top') {
        $window.Top = $edgeTop
    } elseif ($script:anchorV -eq 'middle') {
        $window.Top = $middleY
    } else {
        $window.Top = $edgeBottom
    }

    # Preview cards are the exception to every timer below: they stay until the host
    # says otherwise, which is exactly what makes them usable as a size/position knob.
    $script:autoClose = -not $Preview

    Write-Trace 'window'
    $script:shownAt = [DateTime]::UtcNow
    $slide = New-Object System.Windows.Media.TranslateTransform 0, 10
    $card.RenderTransform = $slide
    $window.Opacity = 0

    $script:cardHover = {
            try { $script:card.BorderBrush = New-Brush $script:CardEdgeHover } catch { }
            # Looking at the card should not cost you the card: hovering restarts
            # the dwell instead of letting the original countdown run out mid-read.
            try {
                if ($script:autoClose) { $timer.Stop(); $timer.Start() }
            } catch { }
        }
    $script:cardLeave = { try { $script:card.BorderBrush = New-Brush $script:cardEdgeNow } catch { } }
    [void]$card.Add_MouseEnter($script:cardHover)
    [void]$card.Add_MouseLeave($script:cardLeave)

    # A transparent window has no non-client area, so the resize gesture has to be
    # handed to the system ourselves: press on an edge -> ReleaseCapture + a
    # WM_NCLBUTTONDOWN with the matching HT code starts the native sizing loop.
    $script:edgeHit = {
            param($point)
            # The card is inset by ShadowPad, so a band measured from the window
            # edge must reach past the halo to cover the visible border.
            $edge = $script:ShadowPad + 6
            $width = $window.ActualWidth
            $height = $window.ActualHeight
            $left = $point.X -lt $edge
            $right = $point.X -gt ($width - $edge)
            $top = $point.Y -lt $edge
            $bottom = $point.Y -gt ($height - $edge)
            if ($left -and $top) { return 13 }
            if ($right -and $top) { return 14 }
            if ($left -and $bottom) { return 16 }
            if ($right -and $bottom) { return 17 }
            if ($left) { return 10 }
            if ($right) { return 11 }
            if ($top) { return 12 }
            if ($bottom) { return 15 }
            return 0
        }

    # A press that lands while the card is still fading in almost always belongs to
    # whatever the user was clicking before the card appeared. Eating it is exactly
    # what makes a popup feel like it grabbed the mouse.
    $script:pressGrace = 320
    $script:pressActive = $false
    $script:dragging = $false
    $script:resizing = $false
    $script:pressX = 0.0
    $script:pressY = 0.0

    $window.Add_PreviewMouseMove({
            param($sender, $eventArgs)
            if ($script:clickThrough) { return }
            try {
                $point = $eventArgs.GetPosition($window)
                $code = & $script:edgeHit $point
                $cursor = [System.Windows.Input.Cursors]::Arrow
                if ($code -eq 13 -or $code -eq 17) { $cursor = [System.Windows.Input.Cursors]::SizeNWSE }
                elseif ($code -eq 14 -or $code -eq 16) { $cursor = [System.Windows.Input.Cursors]::SizeNESW }
                elseif ($code -eq 10 -or $code -eq 11) { $cursor = [System.Windows.Input.Cursors]::SizeWE }
                elseif ($code -eq 12 -or $code -eq 15) { $cursor = [System.Windows.Input.Cursors]::SizeNS }
                if ($script:card.Cursor -ne $cursor) { $script:card.Cursor = $cursor }
                # Only a press that actually travels becomes a drag. A plain click
                # never enters the native move loop, so it never captures the mouse.
                if ($script:pressActive -and -not $script:dragging) {
                    if (([Math]::Abs($point.X - $script:pressX) + [Math]::Abs($point.Y - $script:pressY)) -gt 4) {
                        $script:dragging = $true
                        try { $window.DragMove() } catch { }
                        $script:placementDirty = $true
                        Save-CurrentPlacement
                        try {
                            if ($script:autoClose) { $timer.Stop(); $timer.Start() }
                        } catch { }
                    }
                }
            } catch { }
        })

    $window.Add_PreviewMouseLeftButtonDown({
            param($sender, $eventArgs)
            # Click-through: nothing here can ever receive a press, and a card that
            # cannot be hit must not start a drag either.
            if ($script:clickThrough) { return }
            try {
                if (([DateTime]::UtcNow - $script:shownAt).TotalMilliseconds -lt $script:pressGrace) {
                    $eventArgs.Handled = $true
                    return
                }
                $point = $eventArgs.GetPosition($window)
                $code = & $script:edgeHit $point
                if ($code -eq 0) {
                    $script:pressActive = $true
                    $script:dragging = $false
                    $script:pressX = $point.X
                    $script:pressY = $point.Y
                    # The dwell timer keeps running on purpose: stopping it here
                    # pinned the card forever whenever the button came up outside
                    # the window, because the mouse-up never reached us again.
                    return
                }
                $eventArgs.Handled = $true
                $script:resizing = $true
                $handle = (New-Object System.Windows.Interop.WindowInteropHelper $window).Handle
                [void][Native.Win]::ReleaseCapture()
                [void][Native.Win]::SendMessage($handle, 0x00A1, [IntPtr]$code, [IntPtr]::Zero)
                $script:resizing = $false
                $script:placementDirty = $true
                Save-CurrentPlacement -Sized -Base $script:configWidth
                $script:pressActive = $false
                try {
                    if ($script:autoClose) { $timer.Stop(); $timer.Start() }
                } catch { }
            } catch { }
        })

    # Right click just gets rid of the card: no focus change, no clipboard write.
    # A preview card is excluded: it must outlive clicks, and the host owns its end.
    $window.Add_MouseRightButtonUp({
            if ($Preview) { return }
            # A click-through card never receives this event; the guard keeps the intent
            # explicit for anyone reading the handlers in order.
            if ($script:clickThrough) { return }
            $script:closeReason = 'dismissed'
            try { $window.Close() } catch { }
        })

    # A press that never travels is a click and keeps the original behaviour
    # (focus the harness, copy the batch, close). With clickToFocus off the same click
    # only dismisses the card: no focus change, no clipboard write. Preview keeps the
    # card up: the point is to leave it on screen while the setting stays on.
    $window.Add_MouseLeftButtonUp({
            try {
                if ($Preview) { $script:pressActive = $false; return }
                if ($script:clickThrough) { return }
                if ($script:resizing) { $script:resizing = $false; return }
                if ($script:dragging) { $script:dragging = $false; $script:pressActive = $false; return }
                if (-not $script:pressActive) { return }
                $script:pressActive = $false
                $script:closeReason = 'clicked'
                if ($script:clickToFocus) {
                    try { [void](Focus-Ds) } catch { }
                    # The clipboard can be held hostage by another process; a silent
                    # failure would leave the user believing the batch was copied. Record
                    # the outcome so the status line can report it instead.
                    try {
                        if (-not [string]::IsNullOrWhiteSpace($script:lastSummary)) {
                            Set-Clipboard -Value ($script:clipboardHeader + [Environment]::NewLine + $script:lastSummary)
                            $script:clipboardOk = $true
                        }
                    } catch { $script:clipboardOk = $false }
                } else {
                    # Click-to-focus is off, so the reason has to say so: a "clicked" line
                    # with clipboard=false would otherwise look like a failed copy.
                    $script:closeReason = 'clicked-nojump'
                }
                try { $window.Close() } catch { }
            } catch { }
        })

    $timer = New-Object System.Windows.Threading.DispatcherTimer
    $timer.Interval = [TimeSpan]::FromSeconds([Math]::Max(1, $StaySeconds))
    $timer.Add_Tick({
            # Never close while the pointer is still down, but keep re-arming: a
            # lost mouse-up then just costs one more interval instead of leaving a
            # topmost card stuck on screen. A click-through card cannot be clicked at
            # all, so a button held down somewhere else must not pin it either.
            if (-not $script:clickThrough -and [System.Windows.Input.Mouse]::LeftButton -eq 'Pressed') {
                $timer.Start()
                return
        }
            $timer.Stop()
            $script:closeReason = 'timeout'
            try { $window.Close() } catch { }
        })

    # Absolute lifetime cap. Whatever happens to the mouse, the card goes away.
    # Preview cards opt out: they are a knob, not a notice.
    if ($script:autoClose) {
        $script:hardDeadline = [DateTime]::UtcNow.AddSeconds([Math]::Max(30, ($StaySeconds * 4) + 30))
        # Last resort when even Close() fails: stop every timer, close, shut the app
        # down, and finally leave the process. A topmost window that nobody can dismiss
        # is worse than an abrupt exit - it sits over everything until the user kills
        # powershell by hand. $app is created later on purpose: the timer only fires
        # seconds after the window is up, so the variable is bound by then.
        $script:forceQuit = {
            try { $script:closeReason = 'watchdog' } catch { }
            try { $script:watchdog.Stop() } catch { }
            try { $timer.Stop() } catch { }
            try { Stop-CardSound } catch { }
            try { $script:replacePoll.Stop() } catch { }
            try { if ($null -ne $script:stopPoll) { $script:stopPoll.Stop() } } catch { }
            try { $window.Close() } catch { }
            try { $script:appRef.Shutdown() } catch { }
            # Shutdown is queued on the dispatcher; if that is wedged too, leave hard.
            try { [System.Environment]::Exit(0) } catch { }
        }
        $script:watchdog = New-Object System.Windows.Threading.DispatcherTimer
        $script:watchdog.Interval = [TimeSpan]::FromSeconds(5)
        $script:watchdog.Add_Tick({
                $script:watchdog.Stop()
                if ([DateTime]::UtcNow -ge $script:hardDeadline) { & $script:forceQuit }
                else { $script:watchdog.Start() }
            })
        $script:watchdog.Start()
    }

    # A newer helper asks this card to step aside through the slot event. Poll it on
    # the UI thread so the close happens on the same thread as every other close.
    $script:replacePoll = New-Object System.Windows.Threading.DispatcherTimer
    $script:replacePoll.Interval = [TimeSpan]::FromMilliseconds(200)
    $script:replacePoll.Add_Tick({
            if (Test-CardSlotTakenOver) {
                $script:replacePoll.Stop()
                $script:closeReason = 'replaced'
                try { $window.Close() } catch { }
        }
        })
    # A preview card stays until the host asks it to stop, so it never polls for a
    # takeover; otherwise a real reminder would make the card vanish while dragging.
    if (-not $Preview) { try { $script:replacePoll.Start() } catch { } }

    # The host ends a preview by dropping a marker file next to the card rather than
    # killing the process: that way the window closes itself, the Closed handler runs,
    # and the position/size it ended at is written before the process exits.
    if ($Preview -and -not [string]::IsNullOrWhiteSpace($StopFile)) {
        $script:stopPoll = New-Object System.Windows.Threading.DispatcherTimer
        $script:stopPoll.Interval = [TimeSpan]::FromMilliseconds(250)
        $script:stopPoll.Add_Tick({
                try {
                    if (Test-Path -LiteralPath $StopFile) {
                        $script:stopPoll.Stop()
                        $script:closeReason = 'preview'
                        $script:placementDirty = $true
                        try { Save-CurrentPlacement } catch { }
                        try { $window.Close() } catch { }
                    }
                } catch { }
            })
        try { $script:stopPoll.Start() } catch { }
    }

    # A resident preview card redraws itself in place instead of being restarted: the
    # host rewrites the payload file, this poll notices and rebuilds the content. That
    # turns a settings change into ~250ms instead of ~1.5s (a fresh helper costs ~900ms
    # of PowerShell + WPF startup alone). Only preview cards get this; a reminder card
    # is one-shot and never needs to change while it is up.
    $script:payloadPath = ''
    if ($Preview -and -not [string]::IsNullOrWhiteSpace($PayloadFile)) {
        $script:payloadPath = $PayloadFile
        $script:payloadSeen = ''
        try { $script:payloadSeen = [System.IO.File]::ReadAllText($script:payloadPath, [System.Text.Encoding]::UTF8) } catch { }
        $script:payloadPoll = New-Object System.Windows.Threading.DispatcherTimer
        $script:payloadPoll.Interval = [TimeSpan]::FromMilliseconds(250)
        $script:payloadPoll.Add_Tick({
                try {
                    $text = [System.IO.File]::ReadAllText($script:payloadPath, [System.Text.Encoding]::UTF8)
                    if ($text -eq $script:payloadSeen) { return }
                    $script:payloadSeen = $text
                    $next = $text | ConvertFrom-Json
                    if ($null -ne $next) {
                        Write-Trace 'inplace'
                        Update-CardInPlace -Payload $next -Window $window
                    }
                } catch { Write-Trace ('inplace-failed ' + $_.Exception.Message) }
            })
        try { $script:payloadPoll.Start() } catch { }
    }

    $app = New-Object System.Windows.Application
    $app.ShutdownMode = 'OnExplicitShutdown'
    # The watchdog's last-resort exit needs the app object; bind it as soon as it exists.
    $script:appRef = $app

    $window.Add_SizeChanged({
            if (-not [bool]$script:cardReady) { return }
            # Widen/narrow reflows the text, so the card may need more height than
            # the window has. Lift MinHeight instead of clipping or scrolling.
            try { Update-CardScale -Window $window -Card $card } catch { }
            try {
                if ($script:autoClose) { $timer.Stop(); $timer.Start() }
            } catch { }
        })

    $window.Add_Loaded({
            Show-CardWindow -Window $window
            # A remembered size can be wider or narrower than the natural one:
            # scale the type before the final placement is computed, so the
            # height used for the bottom-right pin is already right.
            try { Update-CardScale -Window $window -Card $card } catch { }
            # Final placement in physical pixels. WPF positioned the window through
            # DIPs, which can disagree with the monitor's work area once scaling is in
            # play; re-pin it to the spot the anchor picked and let the system do the
            # arithmetic. On a 100% single screen this is a no-op.
            try {
                $handle = (New-Object System.Windows.Interop.WindowInteropHelper $window).Handle
                $rect = New-Object 'Native.Win+RECT'
                if ([Native.Win]::GetWindowRect($handle, [ref]$rect)) {
                    $useSavedSpot = $false
                    if ($null -ne $script:placement) {
                        $savedAnchor = ''
                        if ($script:placement.ContainsKey('anchor')) { $savedAnchor = [string]$script:placement.anchor }
                        # The spot is only valid for the corner it was dragged to: once the
                        # anchor changes, the card has to go back to that corner instead of
                        # staying pinned where the old anchor had been dragged.
                        $useSavedSpot = [string]::IsNullOrWhiteSpace($savedAnchor) -or ($savedAnchor -eq $script:configAnchor)
                    }
                    if ($useSavedSpot) {
                        # A spot the user picked by hand. Read-Placement already
                        # dropped anything that no longer lands on a monitor.
                        $cardWidthPx = $rect.Right - $rect.Left
                        $cardHeightPx = $rect.Bottom - $rect.Top
                        $targetLeft = [int]$script:placement.left
                        $targetTop = [int]$script:placement.top
                        # Pin the edge that sits nearest the screen border. A card in
                        # the lower half has to stretch up from its footer when a
                        # second message arrives; pinning the top instead pushed the
                        # footer 66px further down the screen.
                        $savedBottom = [int]$script:placement.top + [int]$script:placement.height
                        $areaMiddleY = [int][Math]::Round(($script:targetArea[1] + $script:targetArea[3]) / 2)
                        if ($savedBottom -gt $areaMiddleY) {
                            $targetTop = $savedBottom - $cardHeightPx
                        }
                    } else {
                        $cardWidthPx = $rect.Right - $rect.Left
                        $cardHeightPx = $rect.Bottom - $rect.Top
                        $targetLeft = $script:targetArea[2] - $cardWidthPx - $script:marginPx + $script:padPx
                        $targetTop = $script:targetArea[3] - $cardHeightPx - $script:marginPx + $script:padPx
                        if ($script:anchorH -eq 'left') {
                            $targetLeft = $script:targetArea[0] + $script:marginPx - $script:padPx
                        } elseif ($script:anchorH -eq 'center') {
                            $targetLeft = [int][Math]::Round((($script:targetArea[0] + $script:targetArea[2] - $cardWidthPx) / 2))
                        }
                        if ($script:anchorV -eq 'top') {
                            $targetTop = $script:targetArea[1] + $script:marginPx - $script:padPx
                        } elseif ($script:anchorV -eq 'middle') {
                            $targetTop = [int][Math]::Round((($script:targetArea[1] + $script:targetArea[3] - $cardHeightPx) / 2))
                        }
                    }
                    # Keep the card inside the work area. The card grows with
                    # its content, so a tall one used to push its own header
                    # off the top of the screen where it could not be read.
                    if ($targetTop -lt $script:targetArea[1]) { $targetTop = $script:targetArea[1] }
                    if ($targetTop -gt $script:targetArea[3]) { $targetTop = $script:targetArea[3] }
                    if ($targetLeft -lt $script:targetArea[0]) { $targetLeft = $script:targetArea[0] }
                    if ($targetLeft -gt $script:targetArea[2]) { $targetLeft = $script:targetArea[2] }
                    $topmost = New-Object IntPtr -ArgumentList (-1)
                    [void][Native.Win]::SetWindowPos($handle, $topmost, $targetLeft, $targetTop, 0, 0, (0x0001 -bor 0x0010 -bor 0x0040))
                    $script:placementUsed = $useSavedSpot
                    $script:placedLeft = [int]$targetLeft
                    $script:placedTop = [int]$targetTop
                }
            } catch { }
            $script:cardReady = $true
            try {
                $fade = New-Object System.Windows.Media.Animation.DoubleAnimation 0, 1, ([System.Windows.Duration]::new([TimeSpan]::FromMilliseconds(180)))
                $window.BeginAnimation([System.Windows.Window]::OpacityProperty, $fade)
                $ease = New-Object System.Windows.Media.Animation.QuadraticEase
                $ease.EasingMode = 'EaseOut'
                $move = New-Object System.Windows.Media.Animation.DoubleAnimation 10, 0, ([System.Windows.Duration]::new([TimeSpan]::FromMilliseconds(220)))
                $move.EasingFunction = $ease
                $slide.BeginAnimation([System.Windows.Media.TranslateTransform]::YProperty, $move)
            } catch { }
            if ($script:autoClose) { $timer.Start() }
            # Resolve the owner once here so a click never pays the lookup cost, and so
            # the status line can prove which process the card would focus.
            [void](Resolve-OwnerWindow)
            Write-Trace 'shown'
            Write-Status @{ type = 'shown'; count = [int]$payload.count; theme = $script:ThemeName; left = [int]$window.Left; top = [int]$window.Top; placedLeft = [int]$script:placedLeft; placedTop = [int]$script:placedTop; placement = $(if ($script:placementUsed) { 'remembered' } else { 'corner' }); width = [int]$window.Width; height = [int]$window.Height; dpi = $script:DpiMode; scale = [double]$script:scale; marginPx = [int]$script:marginPx; padPx = [int]$script:padPx; owner = [int]$script:ownerPid; ownerSrc = $script:ownerSource; clickThrough = [bool]$script:clickThrough; clickToFocus = [bool]$script:clickToFocus; slot = $(if ($script:slotState.took) { 'replaced' } elseif ($script:slotState.owned) { 'owner' } else { 'parallel' }) }
            # Speak / play once the card is actually on screen: a suppressed or failed
            # card must stay silent.
            try { Start-CardSound } catch { }
        })
    # By the time Closed runs the window handle is gone, so GetWindowRect cannot read
    # the final geometry: save once here, where the handle still works.
    $window.Add_Closing({
            try { Save-CurrentPlacement } catch { }
        })

    $window.Add_Closed({
            try { $script:replacePoll.Stop() } catch { }
            try { if ($null -ne $script:stopPoll) { $script:stopPoll.Stop() } } catch { }
            # A preview card is closed by the host, and the spot it ended at is the whole
            # point of the exercise: save before reporting so the next card can use it.
            try { Save-CurrentPlacement } catch { }
            # One line on the way out tells the host how the card ended and whether the
            # batch actually reached the clipboard, which used to fail silently.
            Write-Trace 'closed'
            $reason = if ($script:closeReason -ne '') { $script:closeReason } else { 'closed' }
            if ($reason -eq 'clicked' -or $reason -eq 'clicked-nojump') {
                # Both click paths report the clipboard outcome: with clickToFocus off
                # nothing is ever copied, and that "false" is the answer to the question
                # "did my click copy the batch?".
                Write-Status @{ type = 'closed'; reason = $reason; clipboard = [bool]$script:clipboardOk; width = [int]$window.Width; height = [int]$window.Height; preview = [bool]$Preview }
            } else {
                Write-Status @{ type = 'closed'; reason = $reason; width = [int]$window.Width; height = [int]$window.Height; preview = [bool]$Preview; clickThrough = [bool]$script:clickThrough }
        }
            try { $app.Shutdown() } catch { }
        })

    try {
        [void]$window.Show()
        [void]$app.Run()
    } catch {
        Write-Status @{ type = 'error'; message = $_.Exception.Message }
        exit 1
    }
    exit 0
}

Write-Status @{ type = 'error'; message = 'no payload: pass -PayloadB64 or -PayloadFile' }
exit 2
