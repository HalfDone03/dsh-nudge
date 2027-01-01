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
[switch]$Trace,
    [switch]$Resident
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
    if ($script:residentMode) { $Stage = [string]$script:residentPhase + ':' + [int]$script:residentSw.ElapsedMilliseconds }
    if (-not ($Trace -or $script:residentTrace)) { return }
    # stderr, not stdout: stdout carries the JSON status protocol the host parses.
    if ($script:residentMode) { try { [Console]::Out.WriteLine(('trace ' + $Stage)) } catch { } } else { try { [Console]::Error.WriteLine(('trace {0} {1}ms' -f $Stage, $script:traceSw.ElapsedMilliseconds)) } catch { } }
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
        if ($null -ne $script:residentSeq) { $Status['seq'] = [int]$script:residentSeq }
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
$script:CardRadius = 14
$script:FontStack = 'Microsoft YaHei UI, Microsoft YaHei, Segoe UI, Arial'
$script:MonoFont = 'Consolas, Segoe UI'
$script:clickThrough = $false
$script:overClose = $false
$script:dwellBar = $null
$script:dwellTrack = $null
$script:countdownText = $null
$script:dwellTimer = $null
$script:dwellTotal = 15
$script:dwellUntil = [DateTime]::UtcNow
# Obsidian vector icon geometry on a 20x20 grid: pure XAML path data, no icon font.
$script:IconGeos = @{
    check  = 'M5 10.5l3.2 3.2L15.5 6.5'
    fail   = 'M10 2.8a7.2 7.2 0 1 0 0 14.4a7.2 7.2 0 1 0 0 -14.4 M6.9 6.9l6.2 6.2 M13.1 6.9l-6.2 6.2'
    choice = 'M10 3L2 17h16L10 3z M10 8v4 M10 14h0.01'
    ask    = 'M7.8 7.6a2.3 2.3 0 1 1 3.4 2c-.8.5-1.2 1-1.2 2.1 M10 14.2h0.01'
    folder = 'M2.5 5.5h5l2 2h8v10h-15z'
    arrow  = 'M5.5 14.5l9-9 M7 5.5h7.5V13'
    close  = 'M6 6l8 8 M14 6l-8 8'
    more   = 'M4 10h0.02 M10 10h0.02 M16 10h0.02'
}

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

# Concept A palette: deep navy glass with amber-tinted plates and semantic chips.
# Text inks are solid high-contrast colours (WCAG >= 4.5:1 on their surfaces).
$script:CardTop = '#F51E2431'
$script:CardBottom = '#F6151923'
$script:CardEdge = '#2EFFFFFF'
$script:CardEdgeHover = '#52FFFFFF'
$script:BadgeBg = '#1AFFFFFF'
$script:BadgeEdge = '#26FFFFFF'
$script:TrackColor = '#24FFFFFF'
$script:TextPrimary = '#FFF5F7FB'
$script:TextBody = '#FFF4F6FA'
$script:TextProject = '#FFA5B0C2'
$script:TextTask = '#FFF5F7FB'
$script:TextRowTitle = '#FFF5F7FB'
$script:TextMuted = '#FFA5B0C2'
$script:TextFaint = '#FFB3BCCB'
$script:TextGhost = '#FF98A4B8'
$script:RuleColor = '#16FFFFFF'
$script:VerdictText = '#FFF4F6FA'
$script:MoreText = '#FF9BA6B8'
$script:FooterText = '#FF9BA6B8'
$script:FrameBg = '#FF222734'
$script:EdgeFailed = '#3DFFFFFF'
$script:EdgeChoice = '#3DFFFFFF'
$script:ShadowOpacity = 0.5

function Set-CardTheme {
    param([string]$Name)
    switch ($Name) {
        'light' {
            $script:ThemeName = 'light'
            $script:CardTop = '#FEFFFFFF'
            $script:CardBottom = '#FFF3F5F9'
            $script:CardEdge = '#290F172A'
            $script:CardEdgeHover = '#4D0F172A'
            $script:BadgeBg = '#120F172A'
            $script:BadgeEdge = '#1A0F172A'
            $script:TrackColor = '#1F0F172A'
            $script:TextPrimary = '#FF0F172A'
            $script:TextBody = '#FF1E293B'
            $script:TextProject = '#FF475569'
            $script:TextTask = '#FF0F172A'
            $script:TextRowTitle = '#FF0F172A'
            $script:TextMuted = '#FF475569'
            $script:TextFaint = '#FF475569'
            $script:TextGhost = '#FF5B6B82'
            $script:RuleColor = '#1A0F172A'
            $script:VerdictText = '#FF1E293B'
            $script:MoreText = '#FF475569'
            $script:FooterText = '#FF475569'
            $script:FrameBg = '#FFE9ECF3'
            $script:EdgeFailed = '#290F172A'
            $script:EdgeChoice = '#290F172A'
            $script:ShadowOpacity = 0.16
        }
        default {
            $script:ThemeName = 'dark'
            $script:CardTop = '#F51E2431'
            $script:CardBottom = '#F6151923'
            $script:CardEdge = '#2EFFFFFF'
            $script:CardEdgeHover = '#52FFFFFF'
            $script:BadgeBg = '#1AFFFFFF'
            $script:BadgeEdge = '#26FFFFFF'
            $script:TrackColor = '#24FFFFFF'
            $script:TextPrimary = '#FFF5F7FB'
            $script:TextBody = '#FFF4F6FA'
            $script:TextProject = '#FFA5B0C2'
            $script:TextTask = '#FFF5F7FB'
            $script:TextRowTitle = '#FFF5F7FB'
            $script:TextMuted = '#FFA5B0C2'
            $script:TextFaint = '#FFB3BCCB'
            $script:TextGhost = '#FF98A4B8'
            $script:RuleColor = '#16FFFFFF'
            $script:VerdictText = '#FFF4F6FA'
            $script:MoreText = '#FF9BA6B8'
            $script:FooterText = '#FF9BA6B8'
            $script:FrameBg = '#FF222734'
            $script:EdgeFailed = '#3DFFFFFF'
            $script:EdgeChoice = '#3DFFFFFF'
            $script:ShadowOpacity = 0.5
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
    # Frozen brushes are immutable and cross-context safe: cache them so a resident helper
    # reuses dozens of brushes per card instead of parsing hex and allocating every time.
    $key = ([string]$Hex) + '|' + ([string]$Fallback)
    if ($null -eq $script:BrushCache) { $script:BrushCache = @{} }
    if ($script:BrushCache.Contains($key)) { return $script:BrushCache[$key] }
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
    if ($script:BrushCache.Count -ge 512) { $script:BrushCache.Clear() }
    $script:BrushCache[$key] = $brush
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
    if ($null -eq $script:FontFamilyObj) { $script:FontFamilyObj = New-Object System.Windows.Media.FontFamily $script:FontStack }
    $block.FontFamily = $script:FontFamilyObj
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

# Shared non-blocking playback body (MediaPlayer.Play / SAPI SpeakAsync). Kept separate from
# the wrapper so resident mode can call it without bouncing back through Start-ResidentSound.
function Start-CardSoundCore {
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

function Start-CardSound {
    if (-not $script:Sound.Enabled) { return }
    if ($script:residentMode) { Start-ResidentSound; return }
    Start-CardSoundCore
}

function Get-SoundKey {
    param($S)
    if ($null -eq $S) { return "none" }
    return ([string]$S.Enabled + "|" + [string]$S.Source + "|" + [string]$S.File + "|" + [string]$S.Voice + "|" + [string]$S.Rate + "|" + [string]$S.Volume + "|" + [string]$S.Text + "|" + [string]$S.PresetVoice + "|" + [string]$S.NeuralFile)
}

function Update-CardInPlace {
    param($Payload, $Window, [int]$KeepWidth = 0)
    if ($null -eq $Window -or $null -eq $Payload) { return }
    $width = $KeepWidth
    if ($width -le 0) {
        $width = [int][Math]::Round([double]$Window.ActualWidth - (2 * $script:ShadowPad))
    }
    if ($width -lt 260) { $width = 260 }
    try { Set-CardTheme (Resolve-Theme -Requested $Theme -FromPayload ([string]$Payload.theme)) } catch { }
    try { $script:Fonts = Resolve-Typography $Payload.typography } catch { }
    $next = New-Card $Payload -Width $width
    $size = Measure-Card $next
    # The rebuild carries new sound settings too: stop whatever is still talking, take
    # the new payload's voice config, and speak again. This is what makes the settings
    # page's preview card a "listen to it" button.
	$prevSoundKey = Get-SoundKey $script:Sound
	try { Stop-CardSound } catch { }
	$script:Sound = Resolve-Sound $Payload.sound
	$nextSoundKey = Get-SoundKey $script:Sound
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
$oldRect = $null
try {
    $h0 = (New-Object System.Windows.Interop.WindowInteropHelper $Window).Handle
    $or = New-Object "Native.Win+RECT"
    if ([Native.Win]::GetWindowRect($h0, [ref]$or)) { $oldRect = @($or.Left, $or.Top, $or.Right, $or.Bottom) }
} catch { }
try { $Window.MinHeight = 90 } catch { }
    try { $Window.Width = [double]$size.Width } catch { }
    try { $Window.Height = [double]$size.Height } catch { }
    try { Update-CardScale -Window $Window -Card $next } catch { }
	try { $Window.UpdateLayout() } catch { }
	# After an in-place resize keep the bottom edge pinned (for lower-half cards) and clamp inside the work area.
	try {
		if ($null -ne $oldRect) {
			$handle2 = (New-Object System.Windows.Interop.WindowInteropHelper $Window).Handle
			$nr = New-Object "Native.Win+RECT"
			if ([Native.Win]::GetWindowRect($handle2, [ref]$nr)) {
				$wPx = $nr.Right - $nr.Left
				$hPx = $nr.Bottom - $nr.Top
				$newLeft = [int]$oldRect[0]
				$newTop = [int]$oldRect[1]
				$oldBottom = [int]$oldRect[3]
				$midY = [int][Math]::Round(($script:targetArea[1] + $script:targetArea[3]) / 2)
				if ($oldBottom -gt $midY) { $newTop = $oldBottom - $hPx }
				if ($newTop -lt $script:targetArea[1]) { $newTop = $script:targetArea[1] }
				if ($newTop -gt ($script:targetArea[3] - $hPx + $script:padPx)) { $newTop = $script:targetArea[3] - $hPx + $script:padPx }
				if ($newLeft -lt $script:targetArea[0]) { $newLeft = $script:targetArea[0] }
				if ($newLeft -gt ($script:targetArea[2] - $wPx + $script:padPx)) { $newLeft = $script:targetArea[2] - $wPx + $script:padPx }
				[void][Native.Win]::SetWindowPos($handle2, [IntPtr]::Zero, $newLeft, $newTop, 0, 0, (0x0001 -bor 0x0004 -bor 0x0010))
			}
		}
	} catch { }
	# Re-speak only when voice/sound settings changed; pure visual edits must stay silent.
	if ($nextSoundKey -ne $prevSoundKey) {
		try { Start-CardSound } catch { }
	}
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

function Reset-DwellClock {
    $total = [double][Math]::Max(1, $StaySeconds)
    $script:dwellTotal = $total
    $script:dwellUntil = [DateTime]::UtcNow.AddSeconds($total)
}

function Update-DwellVisual {
    if ($null -eq $script:dwellBar -or $null -eq $script:dwellTrack) { return }
    if ($script:dwellTrack.Visibility -ne 'Visible') { return }
    $remain = ($script:dwellUntil - [DateTime]::UtcNow).TotalSeconds
    if ($remain -lt 0) { $remain = 0 }
    $frac = $remain / [double]$script:dwellTotal
    if ($frac -gt 1) { $frac = 1 }
    $trackWidth = [double]$script:dwellTrack.ActualWidth
    if ($trackWidth -gt 0) { $script:dwellBar.Width = [Math]::Max(0, $trackWidth * $frac) }
    if ($null -ne $script:countdownText) { $script:countdownText.Text = ([string][int][Math]::Ceiling($remain) + 's') }
}

function New-VectorIcon {
    param([string]$Name, [string]$Color, [double]$Size = 14, [double]$Stroke = 2)
    $geo = [string]$script:IconGeos[$Name]
    if ([string]::IsNullOrWhiteSpace($geo)) { $geo = $script:IconGeos.check }
    $path = New-Object System.Windows.Shapes.Path
    if ($null -eq $script:GeoCache) { $script:GeoCache = @{} }
    $geoObj = $null
    if ($script:GeoCache.Contains($geo)) { $geoObj = $script:GeoCache[$geo] }
    else {
        try { $geoObj = [System.Windows.Media.Geometry]::Parse($geo) } catch { $geoObj = [System.Windows.Media.Geometry]::Parse($script:IconGeos.check) }
        $geoObj.Freeze()
        if ($script:GeoCache.Count -lt 128) { $script:GeoCache[$geo] = $geoObj }
    }
    $path.Data = $geoObj
    $path.Stretch = [System.Windows.Media.Stretch]::Uniform
    $path.Width = $Size
    $path.Height = $Size
    $path.Stroke = New-Brush $Color
    $path.StrokeThickness = $Stroke
    $path.StrokeStartLineCap = [System.Windows.Media.PenLineCap]::Round
    $path.StrokeEndLineCap = [System.Windows.Media.PenLineCap]::Round
    $path.StrokeLineJoin = [System.Windows.Media.PenLineJoin]::Round
    return $path
}

# Re-wrap a #RRGGBB colour with a new alpha channel so tint plates follow accentColor.
function Get-AlphaColor {
    param([string]$Color, [string]$Alpha)
    $hex = ($Color -replace '#', '').ToUpperInvariant()
    if ($hex.Length -eq 8) { $hex = $hex.Substring(2) }
    if ($hex.Length -ne 6) { $hex = 'F59E0B' }
    return ('#' + $Alpha + $hex)
}

function Get-TagInk {
    param([string]$Kind)
    $dark = ($script:ThemeName -ne 'light')
    if ($Kind -eq 'failed') { if ($dark) { return '#FDA4AF' } else { return '#B91C1C' } }
    if ($Kind -eq 'needs_choice') { if ($dark) { return '#FCD34D' } else { return '#92400E' } }
    if ($dark) { return '#6EE7B7' } else { return '#065F46' }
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



# Layout tokens: 4pt spacing rhythm and a modular type ladder. The task title
# is the hero voice (17px SemiBold); project and eyebrow are quiet metadata.
# Gutters: 20 left/right, 16 top/bottom. Steps: 4, 8, 12, 16.
$script:PadX = 20
$script:PadTop = 16
$script:PadBottom = 8
$script:GapHead = 12
$script:GapBlock = 12
$script:GapTight = 8
$script:TypeLabel = 12.5
$script:TypeProjectSingle = 12
$script:TypeProjectRow = 12
$script:TypeRowTitle = 14
$script:TypeTask = 17
$script:TypeReason = 13
$script:TypeStatus = 11
$script:TypeTime = 11
$script:TypeMore = 11.5
$script:TypeFooter = 9

function New-Badge {
    param([string]$Accent, [string]$Kind = "completed", [string]$IconName = "", [double]$Scale = 1, [string]$IconColor = "")
    # Icon-only state marker (no tinted tile): keeps the eyebrow quiet so the
    # task headline below it owns the visual hierarchy. Colour stays semantic.
    if ($Scale -lt 0.85) { $Scale = 0.85 }
    if ($Scale -gt 2.0) { $Scale = 2.0 }
    $boxW = [Math]::Round(18 * $Scale, 1)
    $tile = New-Object System.Windows.Controls.Border
    $tile.Width = $boxW
    $tile.Height = $boxW
    $tile.Background = [System.Windows.Media.Brushes]::Transparent
    $tile.Margin = New-Object System.Windows.Thickness 0,0,6,0
    if ([string]::IsNullOrWhiteSpace($IconName)) {
        $iconName = Get-OutcomeIcon $Kind
    } else { $iconName = $IconName }
    $ink = Get-TagInk $Kind
    if (-not [string]::IsNullOrWhiteSpace($IconColor)) { $ink = $IconColor }
    # Render the Path at its final size without a Viewbox so stroke edges stay razor sharp.
    $tile.Child = (New-VectorIcon -Name $iconName -Color $ink -Size ([Math]::Round(15 * $Scale, 1)) -Stroke 2)
    return $tile
}

function Test-PartVisible {
    param($Payload, [string]$Name)
    if ($null -eq $Payload) { return $true }
    if ($null -eq $Payload.visible) { return $true }
    $flag = $Payload.visible.$Name
    if ($null -eq $flag) { return $true }
    return [bool]$flag
}

# Default outcome copy for the single-card result row. The helper is ASCII-only,
# so the words are composed from code points and stay readable in PS 5.1.
function New-OutcomeWord { param([int[]]$Codes) $s = ''; foreach ($c in $Codes) { $s += [char]$c }; return $s }

function Get-OutcomeCopy {
    param([string]$Kind, [string]$Label)
    # Card copy stays ASCII in this script; words are built from code points so
    # Windows PowerShell 5.1 (UTF-16 source) renders them without a BOM.
    switch ($Kind) {
        'completed' { return @{ Kind = 'completed'; Text = (New-OutcomeWord 20219,21153,24050,23436,25104); Hint = (New-OutcomeWord 21487,20197,32487,32493,20102); Title = (New-OutcomeWord 20219,21153,24050,23436,25104) } }
        'failed' { return @{ Kind = 'failed'; Text = (New-OutcomeWord 25191,34892,20986,38169); Hint = (New-OutcomeWord 25171,24320,21345,29255,26597,30475,35814,24773); Title = (New-OutcomeWord 25191,34892,22833,36133) } }
        'needs_choice' { return @{ Kind = 'needs_choice'; Text = (New-OutcomeWord 31561,20320,22788,29702); Hint = (New-OutcomeWord 38656,35201,20320,30340,22238,24212); Title = (New-OutcomeWord 38656,35201,20320,36873,25321) } }
    }
    if (-not [string]::IsNullOrWhiteSpace($Label)) { return @{ Kind = $Kind; Text = $Label; Hint = ''; Title = $Label } }
    return @{ Kind = $Kind; Text = (New-OutcomeWord 25552,37266); Hint = ''; Title = (New-OutcomeWord 20219,21153,25552,37266) }
}

# The outcome row repeats the state as a vector glyph so the reading order is
# icon -> word -> sentence, and colour is never the only carrier of meaning.
function Get-OutcomeIcon {
    param([string]$Kind)
    switch ($Kind) {
        'failed' { return 'fail' }
        'needs_choice' { return 'choice' }
        default { return 'check' }
    }
}

function New-CountPill {
    param([int]$Count, [string]$Accent)
    $pill = New-Object System.Windows.Controls.Border
    $pill.CornerRadius = New-Object System.Windows.CornerRadius 8
    $pill.Background = New-Brush $script:BadgeBg
    $pill.Padding = New-Object System.Windows.Thickness 6,1,6,1
    $pill.Margin = New-Object System.Windows.Thickness 6,0,0,0
    $pill.VerticalAlignment = 'Center'
    $pillText = New-Text -Text ([string]$Count) -Size (Get-FontSize 'status' $script:TypeStatus) -Color (Get-FontColor 'status' $script:TextMuted) -Weight (Get-FontWeight 'status' 'SemiBold')
    $pillText.LineHeight = 15
    $pill.Child = $pillText
    return $pill
}

# A list row: coloured dot + project name on the left, semantic chip + time on
# the right, then the task title and optional detail aligned under the name.
# The dot is the only decorative colour cue; the chip text always says the state.
function New-ItemRow {
    param($Item, [int]$Index = 0, [bool]$ShowStatus = $true)
    $rowAccent = Get-KindAccent ([string]$Item.kind)
    $chipInk = Get-TagInk ([string]$Item.kind)
    $rp = New-Object System.Windows.Controls.Border
    $rp.Padding = New-Object System.Windows.Thickness 0,0,0,12
    if ($Index -gt 0) {
        $rp.Margin = New-Object System.Windows.Thickness 0,12,0,0
        $rp.BorderBrush = New-Brush $script:RuleColor
        $rp.BorderThickness = New-Object System.Windows.Thickness 0,1,0,0
        $rp.Padding = New-Object System.Windows.Thickness 0,12,0,12
    }
    $row = New-Object System.Windows.Controls.Grid
    $colL = New-Object System.Windows.Controls.ColumnDefinition; $colL.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
    $colR = New-Object System.Windows.Controls.ColumnDefinition; $colR.Width = [System.Windows.GridLength]::Auto
    [void]$row.ColumnDefinitions.Add($colL)
    [void]$row.ColumnDefinitions.Add($colR)

    # Two-column grid: 14px dot gutter + text column, so title / project / detail
    # share one left edge and the dot aligns with the first line of the task title.
    $stack = New-Object System.Windows.Controls.Grid
    $gc0 = New-Object System.Windows.Controls.ColumnDefinition; $gc0.Width = [System.Windows.GridLength]::new(14)
    $gc1 = New-Object System.Windows.Controls.ColumnDefinition; $gc1.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
    [void]$stack.ColumnDefinitions.Add($gc0)
    [void]$stack.ColumnDefinitions.Add($gc1)
    for ($ri = 0; $ri -lt 3; $ri++) { $rd = New-Object System.Windows.Controls.RowDefinition; $rd.Height = [System.Windows.GridLength]::Auto; [void]$stack.RowDefinitions.Add($rd) }
    $dotBox = New-Object System.Windows.Controls.Border
    $dotBox.Margin = New-Object System.Windows.Thickness 0,8,0,0
    $dotBox.VerticalAlignment = 'Top'
    $dotBox.HorizontalAlignment = 'Left'
    $dot = New-Object System.Windows.Shapes.Ellipse
    $dot.Width = 6; $dot.Height = 6
    $dot.Fill = New-Brush $rowAccent
    $dotBox.Child = $dot
    [System.Windows.Controls.Grid]::SetColumn($dotBox, 0)
    [System.Windows.Controls.Grid]::SetRow($dotBox, 0)
    [void]$stack.Children.Add($dotBox)

    $suffix = ''
    if ([int]$Item.count -gt 1) { $suffix = "  x$([int]$Item.count)" }
    # Task name is the subject of a row: 14px SemiBold bright ink, up to 2 exact lines.
    $title = New-Text -Text ("$($Item.title)$suffix") -Size (Get-FontSize 'task' $script:TypeRowTitle) -Color (Get-FontColor 'task' $script:TextRowTitle) -Weight (Get-FontWeight 'task' 'SemiBold')
    $title.TextWrapping = 'Wrap'
    $title.TextTrimming = 'CharacterEllipsis'
    $title.LineHeight = 22
    $title.LineStackingStrategy = [System.Windows.LineStackingStrategy]::BlockLineHeight
    $title.MaxHeight = 44
    [System.Windows.Controls.Grid]::SetColumn($title, 1)
    [System.Windows.Controls.Grid]::SetRow($title, 0)
    [void]$stack.Children.Add($title)

    $rowProject = [string]$Item.rowProject
    if (-not [string]::IsNullOrWhiteSpace($rowProject)) {
        $projectLabel = New-Text -Text $rowProject -Size (Get-FontSize 'project' $script:TypeProjectRow) -Color (Get-FontColor 'project' $script:TextProject) -Weight (Get-FontWeight 'project' 'Normal')
        $projectLabel.LineHeight = 18
        $projectLabel.TextTrimming = 'CharacterEllipsis'
        $projectLabel.TextWrapping = 'NoWrap'
        $projectLabel.Margin = New-Object System.Windows.Thickness 0,3,0,0
        [System.Windows.Controls.Grid]::SetColumn($projectLabel, 1)
        [System.Windows.Controls.Grid]::SetRow($projectLabel, 1)
        [void]$stack.Children.Add($projectLabel)
    }

    $metaText = [string]$Item.detail
    if (-not [string]::IsNullOrWhiteSpace($metaText)) {
        $detail = New-Text -Text $metaText -Size (Get-FontSize 'reason' $script:TypeReason) -Color (Get-FontColor 'reason' $script:TextMuted) -Weight (Get-FontWeight 'reason' 'Normal')
        $detail.TextWrapping = 'Wrap'
        $detail.LineHeight = 18
        $detail.LineStackingStrategy = [System.Windows.LineStackingStrategy]::BlockLineHeight
        $detail.TextTrimming = [System.Windows.TextTrimming]::CharacterEllipsis
        $detail.MaxHeight = 36
        $detail.Margin = New-Object System.Windows.Thickness 0,2,0,0
        [System.Windows.Controls.Grid]::SetColumn($detail, 1)
        [System.Windows.Controls.Grid]::SetRow($detail, 2)
        [void]$stack.Children.Add($detail)
    }
    [System.Windows.Controls.Grid]::SetColumn($stack, 0)
    [void]$row.Children.Add($stack)

    $rightStack = New-Object System.Windows.Controls.StackPanel
    $rightStack.HorizontalAlignment = 'Right'
    $rightStack.VerticalAlignment = 'Top'
    $rightStack.Margin = New-Object System.Windows.Thickness 12,0,0,0
    $kindWord = [string]$Item.rowKind
    if ($ShowStatus -and -not [string]::IsNullOrWhiteSpace($kindWord)) {
        $chip = New-Object System.Windows.Controls.Border
        $chip.Height = 20
        $chip.CornerRadius = New-Object System.Windows.CornerRadius 5
        $chip.Background = New-Brush (Get-AlphaColor $rowAccent "1A")
        $chip.BorderBrush = New-Brush (Get-AlphaColor $rowAccent "2E")
        $chip.BorderThickness = New-Object System.Windows.Thickness 1
        $chip.Padding = New-Object System.Windows.Thickness 6,0,6,0
        $chip.HorizontalAlignment = 'Right'
        $chipText = New-Text -Text $kindWord -Size (Get-FontSize 'status' $script:TypeStatus) -Color (Get-FontColor 'status' $chipInk) -Weight (Get-FontWeight 'status' 'SemiBold')
        $chipText.LineHeight = 16
        $chipText.VerticalAlignment = 'Center'
        $chip.Child = $chipText
        [void]$rightStack.Children.Add($chip)
    }
    $time = New-Text -Text ([string]$Item.at) -Size (Get-FontSize 'time' $script:TypeTime) -Color (Get-FontColor 'time' $script:TextFaint) -Weight (Get-FontWeight 'time' 'Normal')
    $time.HorizontalAlignment = 'Right'
    $time.Margin = New-Object System.Windows.Thickness 0,4,0,0
    [void]$rightStack.Children.Add($time)
    [System.Windows.Controls.Grid]::SetColumn($rightStack, 1)
    [void]$row.Children.Add($rightStack)
    $rp.Child = $row
    return $rp
}

function Fill-CardBody {
    param($Payload, [string]$Accent, $Body, [double]$InnerWidth = 346)
    $items = @($Payload.items | Where-Object { $null -ne $_ })
    $isMulti = ($items.Count -gt 0)
    $firstCarrier = $null
    $kindName = [string]$Payload.kind
    # When the payload did not name a label, let the header echo the state as a
    # word: $kindName stays for the icon/ink, $titleWord carries the copy.
    # When the payload did not name a label, echo the state as a header word so
    # the card says what happened at a glance; the tinted badge still carries the state colour.
    # Default header word: a completed/failed/choice card says its state here so
    # the reader knows the result at a glance; a plain nudges falls back to
    # "task reminder" when there is a headline, otherwise just "reminder".
    $outcome = Get-OutcomeCopy -Kind $kindName -Label ([string]$Payload.label)
    # The host sends its own header word in payload.label (the README's Chinese kind
    # titles). Use it verbatim; only derive one from the kind when a payload has no label.
    $customLabel = [string]$Payload.label
    $titleIsCustom = -not [string]::IsNullOrWhiteSpace($customLabel)
    if ($titleIsCustom) { $titleWord = $customLabel }
    elseif ($kindName -eq 'completed' -or $kindName -eq 'failed' -or $kindName -eq 'needs_choice') { $titleWord = $outcome.Title }
    elseif (-not [string]::IsNullOrWhiteSpace([string]$Payload.headline)) { $titleWord = (New-OutcomeWord 20219,21153,25552,37266) }
    else { $titleWord = (New-OutcomeWord 25552,37266) }
    # A done card with no reason already says everything in its header, so no second
    # plate is drawn. Failure and choice cards keep their verdict block.
    $header = New-Object System.Windows.Controls.Grid
    $colBadge = New-Object System.Windows.Controls.ColumnDefinition; $colBadge.Width = [System.Windows.GridLength]::Auto
    $colLabel = New-Object System.Windows.Controls.ColumnDefinition; $colLabel.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
    $colHeadTime = New-Object System.Windows.Controls.ColumnDefinition; $colHeadTime.Width = [System.Windows.GridLength]::Auto
    [void]$header.ColumnDefinitions.Add($colBadge)
    [void]$header.ColumnDefinitions.Add($colLabel)
    [void]$header.ColumnDefinitions.Add($colHeadTime)

    # The tile is the card's state marker, so it carries the card's kind colour:
    # amber question for a choice, red cross for a failure, green check for done.
    $tSz = [double](Get-FontSize 'title' $script:TypeLabel)
    $bScale = $tSz / $script:TypeLabel
    if ($bScale -lt 0.85) { $bScale = 0.85 }
    if ($bScale -gt 1.8) { $bScale = 1.8 }
    $badgeColor = Get-TagInk $kindName
    $badge = New-Badge -Accent $Accent -Kind $kindName -Scale $bScale -IconColor $badgeColor
    $badge.VerticalAlignment = "Center"
    [System.Windows.Controls.Grid]::SetColumn($badge, 0)
    [void]$header.Children.Add($badge)

    # Middle column of the eyebrow: status word (left) + optional inline project meta
    # (right, star-sized so long project names ellipsize instead of colliding with time).
    $headLeft = New-Object System.Windows.Controls.Grid
    $hlc0 = New-Object System.Windows.Controls.ColumnDefinition; $hlc0.Width = [System.Windows.GridLength]::Auto
    $hlc1 = New-Object System.Windows.Controls.ColumnDefinition; $hlc1.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
    [void]$headLeft.ColumnDefinitions.Add($hlc0)
    [void]$headLeft.ColumnDefinitions.Add($hlc1)

    $headTextStack = New-Object System.Windows.Controls.StackPanel
    $headTextStack.Orientation = 'Horizontal'
    $headTextStack.VerticalAlignment = 'Center'
    $headTextStack.Margin = New-Object System.Windows.Thickness 0
    $labelText = New-Text -Text $titleWord -Size (Get-FontSize 'title' $script:TypeLabel) -Color (Get-FontColor 'title' (Get-TagInk $kindName)) -Weight (Get-FontWeight 'title' 'SemiBold')
    $labelText.TextTrimming = 'CharacterEllipsis'
    $labelText.TextWrapping = 'NoWrap'
    $labelText.LineHeight = 18
    $labelText.VerticalAlignment = 'Center'
    [void]$headTextStack.Children.Add($labelText)
    if ([int]$Payload.count -gt 1) {
        $pill = New-CountPill -Count ([int]$Payload.count) -Accent $Accent
        [void]$headTextStack.Children.Add($pill)
    }
    [System.Windows.Controls.Grid]::SetColumn($headTextStack, 0)
    [void]$headLeft.Children.Add($headTextStack)

    $newest = ''
    if ($items.Count -gt 0) {
        # Rows are ordered by severity first, not by time: pick the largest atMs.
        $bestStamp = [double]::NegativeInfinity
        foreach ($it in $items) {
            $st = 0.0
            try { if ($null -ne $it.atMs) { $st = [double]$it.atMs } } catch { }
            if ($st -ge $bestStamp -and -not [string]::IsNullOrWhiteSpace([string]$it.at)) { $bestStamp = $st; $newest = [string]$it.at }
        }
    }
    if ([string]::IsNullOrWhiteSpace($newest)) { $newest = [string]$Payload.at }
    $headRight = New-Object System.Windows.Controls.StackPanel
    $headRight.Orientation = 'Horizontal'
    $headRight.VerticalAlignment = 'Center'
    if (-not [string]::IsNullOrWhiteSpace($newest)) {
        $headTime = New-Text -Text $newest -Size (Get-FontSize 'time' 11) -Color (Get-FontColor 'time' $script:TextFaint) -Weight (Get-FontWeight 'time' 'Normal')
        $headTime.Margin = New-Object System.Windows.Thickness 0,0,8,0
        $headTime.VerticalAlignment = 'Center'
        [void]$headRight.Children.Add($headTime)
    }
    if (-not $Preview -and -not $script:clickThrough) {
        # The glyph stays 12px but the hit area is a comfortable 28x28.
        $closeBtn = New-Object System.Windows.Controls.Border
        $closeBtn.Width = 28; $closeBtn.Height = 28
        $closeBtn.CornerRadius = New-Object System.Windows.CornerRadius 6
        $closeBtn.Background = New-Brush "#00FFFFFF"
        $closeBtn.Cursor = [System.Windows.Input.Cursors]::Arrow
        $closeBtn.VerticalAlignment = 'Center'
        $closeBtn.Margin = New-Object System.Windows.Thickness 0,0,-4,0
        $closeBtn.Child = (New-VectorIcon -Name 'close' -Color $script:TextGhost -Size 12 -Stroke 2)
        $closeBtn.Add_MouseEnter({ param($s, $e) try { $script:overClose = $true; $s.Background = New-Brush $script:BadgeBg } catch { } })
        $closeBtn.Add_MouseLeave({ param($s, $e) try { $script:overClose = $false; $s.Background = New-Brush "#00FFFFFF" } catch { } })
        [void]$headRight.Children.Add($closeBtn)
    }
    [System.Windows.Controls.Grid]::SetColumn($headRight, 2)
    [void]$header.Children.Add($headRight)

    $contextText = [string]$Payload.context
    $contextRow = $null
    if (-not $isMulti -and -not [string]::IsNullOrWhiteSpace($contextText)) {
        # Project is quiet context inside the eyebrow, not a competing headline.
        $contextRow = New-Object System.Windows.Controls.Grid
        $contextRow.Margin = New-Object System.Windows.Thickness 12,0,8,0
        $cx0 = New-Object System.Windows.Controls.ColumnDefinition; $cx0.Width = [System.Windows.GridLength]::Auto
        $cx1 = New-Object System.Windows.Controls.ColumnDefinition; $cx1.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
        [void]$contextRow.ColumnDefinitions.Add($cx0)
        [void]$contextRow.ColumnDefinitions.Add($cx1)
        $folderBox = New-Object System.Windows.Controls.StackPanel
        $folderBox.Orientation = 'Horizontal'
        $sepBar = New-Object System.Windows.Controls.Border
        $sepBar.Width = 1; $sepBar.Height = 11
        $sepBar.Background = New-Brush $script:CardEdge
        $sepBar.Margin = New-Object System.Windows.Thickness 0,0,10,0
        $sepBar.VerticalAlignment = 'Center'
        [void]$folderBox.Children.Add($sepBar)
        $folderIconBox = New-Object System.Windows.Controls.Border
        $folderIconBox.Padding = New-Object System.Windows.Thickness 0,0,5,0
        $folderIconBox.VerticalAlignment = 'Center'
        $folderIconBox.Child = (New-VectorIcon -Name "folder" -Color $script:TextGhost -Size 12 -Stroke 2)
        [void]$folderBox.Children.Add($folderIconBox)
        [System.Windows.Controls.Grid]::SetColumn($folderBox, 0)
        [void]$contextRow.Children.Add($folderBox)
        $contextLabel = New-Text -Text $contextText -Size (Get-FontSize 'project' $script:TypeProjectSingle) -Color (Get-FontColor 'project' $script:TextProject) -Weight (Get-FontWeight 'project' 'Normal')
        $contextLabel.LineHeight = 18
        $contextLabel.TextTrimming = 'CharacterEllipsis'
        $contextLabel.TextWrapping = 'NoWrap'
        $contextLabel.VerticalAlignment = 'Center'
        [System.Windows.Controls.Grid]::SetColumn($contextLabel, 1)
        [void]$contextRow.Children.Add($contextLabel)
        [System.Windows.Controls.Grid]::SetColumn($contextRow, 1)
    }
    [System.Windows.Controls.Grid]::SetColumn($headLeft, 1)
    [void]$header.Children.Add($headLeft)
    if (Test-PartVisible $Payload 'title') {
        if ($null -ne $contextRow -and (Test-PartVisible $Payload 'project')) { [void]$headLeft.Children.Add($contextRow) }
        if ($null -eq $firstCarrier) { $firstCarrier = $header }
        [void]$Body.Children.Add($header)
    } elseif ($null -ne $contextRow -and (Test-PartVisible $Payload 'project')) {
        $contextRow.Margin = New-Object System.Windows.Thickness 0
        if ($null -eq $firstCarrier) { $firstCarrier = $contextRow }
        [void]$Body.Children.Add($contextRow)
    }
    $headlineText = [string]$Payload.headline
    if (-not [string]::IsNullOrWhiteSpace($headlineText)) {
        # Hero task headline: largest and brightest text on the card (17px SemiBold,
        # 24px line, exact 3-line budget). Sits 8px under its status eyebrow.
        $headlineBlock = New-Text -Text $headlineText -Size (Get-FontSize 'task' $script:TypeTask) -Color (Get-FontColor 'task' $script:TextPrimary) -Weight (Get-FontWeight 'task' 'SemiBold')
        $headlineBlock.TextWrapping = 'Wrap'
        $headlineBlock.TextTrimming = 'CharacterEllipsis'
        $headlineBlock.LineHeight = 24
        $headlineBlock.LineStackingStrategy = [System.Windows.LineStackingStrategy]::BlockLineHeight
        $headlineBlock.MaxHeight = 72
        $headlineBlock.HorizontalAlignment = 'Left'
        $headlineBlock.Margin = New-Object System.Windows.Thickness 0,$script:GapTight,0,0
        if (Test-PartVisible $Payload 'task') {
            if ($null -eq $firstCarrier) { $firstCarrier = $headlineBlock }
            [void]$Body.Children.Add($headlineBlock)
        }
    }

    # Single-card verdict block: the icon + state word and the concrete reason below
    # it. The header already carries the card's overall kind, so a state word that
    # only echoes the header (a completed card with no reason) is skipped.
    $verdictKind = [string]$Payload.verdictKind
    $verdictText = [string]$Payload.verdictText
    $rowName = $verdictKind
    if (-not $isMulti -and [string]::IsNullOrWhiteSpace($verdictText)) {
        if (-not [string]::IsNullOrWhiteSpace([string]$Payload.detail)) { $verdictText = [string]$Payload.detail }
    }
    # Never repeat text that is already on the card: copying the headline into the
    # reason plate (or a payload whose verdictText equals the headline/project)
    # printed the same sentence twice.
    $vtTrim = $verdictText.Trim()
    if (-not $isMulti -and -not [string]::IsNullOrWhiteSpace($vtTrim)) {
        if ($vtTrim -eq $headlineText.Trim() -or $vtTrim -eq $contextText.Trim()) { $verdictText = ""; $vtTrim = "" }
    }
    if (-not $isMulti -and $kindName -eq 'completed') { $completionEcho = $true }
    if (-not $isMulti -and -not [string]::IsNullOrWhiteSpace($verdictText) -and [string]::IsNullOrWhiteSpace($rowName)) { $rowName = $outcome.Text }
    # Single card: the header already states the outcome (icon + label + colour),
    # so only draw the verdict plate when there is a concrete reason to show. A
    # tag-only plate ("done" under a "task completed" header) is pure noise.
    $hideVerdictPlate = (-not $isMulti) -and ([string]::IsNullOrWhiteSpace($verdictText))
    $hasVerdict = (-not [string]::IsNullOrWhiteSpace($rowName)) -or (-not [string]::IsNullOrWhiteSpace($verdictText))
    if (-not $hideVerdictPlate -and $hasVerdict) {
        if (Test-PartVisible $Payload 'status') {
            # Old host / custom payload carries only the copy: give it the
            # semantic label + icon for its kind instead of a bare reason.
            $verdictKind = $rowName
            if ([string]::IsNullOrWhiteSpace($verdictKind)) { $verdictKind = $outcome.Text }
            $plate = New-Object System.Windows.Controls.Border
            $plate.CornerRadius = New-Object System.Windows.CornerRadius 8
            $plateAlpha = "12"; if ($script:ThemeName -eq 'light') { $plateAlpha = "10" }
            $plateEdgeAlpha = "24"; if ($script:ThemeName -eq 'light') { $plateEdgeAlpha = "1F" }
            $plate.Background = New-Brush (Get-AlphaColor $Accent $plateAlpha)
            $plate.BorderBrush = New-Brush (Get-AlphaColor $Accent $plateEdgeAlpha)
            $plate.BorderThickness = New-Object System.Windows.Thickness 1
            $plate.Margin = New-Object System.Windows.Thickness 0,$script:GapBlock,0,0
            $plate.Padding = New-Object System.Windows.Thickness 10,9,12,9
            $pg = New-Object System.Windows.Controls.Grid
            $pc0 = New-Object System.Windows.Controls.ColumnDefinition; $pc0.Width = [System.Windows.GridLength]::Auto
            $pc1 = New-Object System.Windows.Controls.ColumnDefinition; $pc1.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
            [void]$pg.ColumnDefinitions.Add($pc0)
            [void]$pg.ColumnDefinitions.Add($pc1)
            # Slim accent spine instead of a big icon block: subtle editorial callout.
            $accentSpine = New-Object System.Windows.Controls.Border
            $accentSpine.Width = 3
            $accentSpine.CornerRadius = New-Object System.Windows.CornerRadius 1.5
            $accentSpine.Background = New-Brush $Accent
            $accentSpine.Margin = New-Object System.Windows.Thickness 0,1,10,1
            [System.Windows.Controls.Grid]::SetColumn($accentSpine, 0)
            [void]$pg.Children.Add($accentSpine)
            # Compact status chip beside the reason on line 1: chip height (20px) matches
            # the reason LineHeight so chip and first text line share one optical band.
            $calloutGrid = New-Object System.Windows.Controls.Grid
            $cc0 = New-Object System.Windows.Controls.ColumnDefinition; $cc0.Width = [System.Windows.GridLength]::Auto
            $cc1 = New-Object System.Windows.Controls.ColumnDefinition; $cc1.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
            [void]$calloutGrid.ColumnDefinitions.Add($cc0)
            [void]$calloutGrid.ColumnDefinitions.Add($cc1)
            $tagChip = New-Object System.Windows.Controls.Border
            $tagChip.Height = 20
            $tagChip.CornerRadius = New-Object System.Windows.CornerRadius 5
            $tagChip.Background = New-Brush (Get-AlphaColor $Accent "1F")
            $tagChip.Padding = New-Object System.Windows.Thickness 6,0,6,0
            $tagChip.Margin = New-Object System.Windows.Thickness 0,0,9,0
            $tagText = New-Text -Text $rowName -Size (Get-FontSize 'status' $script:TypeStatus) -Color (Get-FontColor 'status' (Get-TagInk $kindName)) -Weight (Get-FontWeight 'status' 'SemiBold')
            $tagText.LineHeight = 15
            $tagText.VerticalAlignment = 'Center'
            $tagChip.Child = $tagText
            [System.Windows.Controls.Grid]::SetColumn($tagChip, 0)
            [void]$calloutGrid.Children.Add($tagChip)
            if (-not [string]::IsNullOrWhiteSpace($verdictText)) {
                $verdictFlow = New-Text -Text $verdictText -Size (Get-FontSize 'reason' $script:TypeReason) -Color (Get-FontColor 'reason' $script:VerdictText) -Weight (Get-FontWeight 'reason' 'Normal')
                $verdictFlow.TextWrapping = 'Wrap'
                $verdictFlow.LineHeight = 20
                $verdictFlow.MaxHeight = 60
                $verdictFlow.LineStackingStrategy = [System.Windows.LineStackingStrategy]::BlockLineHeight
                $verdictFlow.TextTrimming = [System.Windows.TextTrimming]::CharacterEllipsis
                $verdictFlow.Margin = New-Object System.Windows.Thickness 0
                [System.Windows.Controls.Grid]::SetColumn($verdictFlow, 1)
                [void]$calloutGrid.Children.Add($verdictFlow)
            }
            [System.Windows.Controls.Grid]::SetColumn($calloutGrid, 1)
            [void]$pg.Children.Add($calloutGrid)
            $plate.Child = $pg
            if ($null -eq $firstCarrier) { $firstCarrier = $plate }
            [void]$Body.Children.Add($plate)
        }
    }

    if ($items.Count -gt 0 -and (Test-PartVisible $Payload 'items')) {
        # Same 12px step as a single card's status plate: the list is the
        # card's body, not something glued to the header.
        $divider = New-Object System.Windows.Controls.StackPanel
        $divider.Margin = New-Object System.Windows.Thickness 0,$script:GapBlock,0,0
        for ($i = 0; $i -lt $items.Count; $i++) { [void]$divider.Children.Add((New-ItemRow -Item $items[$i] -Index $i -ShowStatus (Test-PartVisible $Payload 'status'))) }
        if ($null -eq $firstCarrier) { $firstCarrier = $divider }
        [void]$Body.Children.Add($divider)
    }

    $more = [string]$Payload.more
    if (-not [string]::IsNullOrWhiteSpace($more) -and (Test-PartVisible $Payload 'more')) {
        $moreRow = New-Object System.Windows.Controls.StackPanel
        $moreRow.Margin = New-Object System.Windows.Thickness 0,4,0,0
        $moreText = New-Text -Text $more -Size (Get-FontSize 'more' $script:TypeMore) -Color (Get-FontColor 'more' $script:MoreText) -Weight (Get-FontWeight 'more' 'Normal')
        $moreText.TextWrapping = 'Wrap'
        $moreText.LineHeight = 16
        [void]$moreRow.Children.Add($moreText)
        if ($null -eq $firstCarrier) { $firstCarrier = $moreRow }
        [void]$Body.Children.Add($moreRow)
    }

    $footerText = [string]$Payload.footer
    $showFooterText = (-not [string]::IsNullOrWhiteSpace($footerText) -and (Test-PartVisible $Payload 'footer'))
    if ($showFooterText) {
        # Micro secondary action line: 9px, 4px above/below the hairline,
        # a micro 24x2 dwell bar beside the text.
        $footer = New-Object System.Windows.Controls.Border
        $footer.BorderBrush = New-Brush $script:RuleColor
        $footer.BorderThickness = New-Object System.Windows.Thickness 0,1,0,0
        $footer.Padding = New-Object System.Windows.Thickness 0,4,0,0
        $footer.Margin = New-Object System.Windows.Thickness 0,4,0,0
        $ft = New-Object System.Windows.Controls.Grid
        $fc0 = New-Object System.Windows.Controls.ColumnDefinition; $fc0.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
        $fc1 = New-Object System.Windows.Controls.ColumnDefinition; $fc1.Width = [System.Windows.GridLength]::Auto
        [void]$ft.ColumnDefinitions.Add($fc0)
        [void]$ft.ColumnDefinitions.Add($fc1)
        $ftLeft = New-Object System.Windows.Controls.StackPanel
        $ftLeft.Orientation = 'Horizontal'
        $arrowBox = New-Object System.Windows.Controls.Border
        $arrowBox.Padding = New-Object System.Windows.Thickness 0,0,4,0
        $arrowBox.VerticalAlignment = 'Center'
        $arrowBox.Child = (New-VectorIcon -Name "arrow" -Color $script:FooterText -Size 9 -Stroke 1.6)
        [void]$ftLeft.Children.Add($arrowBox)
        $footerLine = New-Text -Text $footerText -Size (Get-FontSize 'footer' $script:TypeFooter) -Color (Get-FontColor 'footer' $script:FooterText) -Weight (Get-FontWeight 'footer' 'Normal')
        $footerLine.TextWrapping = 'Wrap'
        $footerLine.LineHeight = 12
        $footerLine.VerticalAlignment = 'Center'
        [void]$ftLeft.Children.Add($footerLine)
        [System.Windows.Controls.Grid]::SetColumn($ftLeft, 0)
        [void]$ft.Children.Add($ftLeft)
        $dwellTrack = New-Object System.Windows.Controls.Border
        $dwellTrack.Width = 24
        $dwellTrack.Height = 2
        $dwellTrack.CornerRadius = New-Object System.Windows.CornerRadius 1
        $dwellTrack.Background = New-Brush $script:TrackColor
        $dwellTrack.VerticalAlignment = 'Center'
        $dwellTrack.HorizontalAlignment = 'Right'
        $dwellBar = New-Object System.Windows.Controls.Border
        $dwellBar.Height = 2
        $dwellBar.Width = 16
        $dwellBar.HorizontalAlignment = 'Left'
        $dwellBar.CornerRadius = New-Object System.Windows.CornerRadius 1
        $dwellBar.Background = New-Brush $Accent
        $dwellTrack.Child = $dwellBar
        $script:dwellTrack = $dwellTrack
        $script:dwellBar = $dwellBar
        $script:countdownText = $null
        if ($Preview) { $dwellTrack.Visibility = 'Collapsed' }
        [System.Windows.Controls.Grid]::SetColumn($dwellTrack, 1)
        [void]$ft.Children.Add($dwellTrack)
        $footer.Child = $ft
        if ($null -eq $firstCarrier) { $firstCarrier = $footer }
        [void]$Body.Children.Add($footer)
    } else {
        # Footer hidden: there is no bar to draw, so drop the stale references
        # instead of leaving the previous card's bar updateable.
        $script:dwellTrack = $null
        $script:dwellBar = $null
        $script:countdownText = $null
    }

    if ($null -ne $firstCarrier) {
        # The first block does not keep a top margin: the body's top padding is
        # the only space above it, whether or not earlier blocks are hidden.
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
    $script:cardEdgeNow = $script:CardEdge
    $kindName = [string]$Payload.kind
    if ($kindName -eq 'failed') { $script:cardEdgeNow = $script:EdgeFailed }
    elseif ($kindName -eq 'needs_choice') { $script:cardEdgeNow = $script:EdgeChoice }
    $card.BorderBrush = New-Brush $script:cardEdgeNow
    $card.BorderThickness = New-Object System.Windows.Thickness 1
    $card.Margin = New-Object System.Windows.Thickness $script:ShadowPad
    $card.Cursor = [System.Windows.Input.Cursors]::Hand
    $card.SnapsToDevicePixels = $true
    $card.UseLayoutRounding = $true
    $shadow = New-Object System.Windows.Media.Effects.DropShadowEffect
    $shadow.BlurRadius = 28
    $shadow.ShadowDepth = 10
    $shadow.Direction = 270
    $shadow.Opacity = $script:ShadowOpacity
    $shadow.Color = [System.Windows.Media.Colors]::Black
    $card.Effect = $shadow
    $body = New-Object System.Windows.Controls.StackPanel
    # Gutter: 20 left/right, 16 top, 8 bottom (4px rhythm).
    # The content width subtracts exactly those horizontal gutters.
    $body.Margin = New-Object System.Windows.Thickness $script:PadX,$script:PadTop,$script:PadX,$script:PadBottom
    $innerW = 346.0
    if ($Width -gt 0) { $innerW = $Width - (2 * $script:PadX) }
    Fill-CardBody -Payload $Payload -Accent $accent -Body $body -InnerWidth $innerW
    $card.Child = $body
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
        $winRef = if ($null -ne $script:cardWindow) { $script:cardWindow } else { $window }
        if ($null -eq $winRef) { return }
        $handle = (New-Object System.Windows.Interop.WindowInteropHelper $winRef).Handle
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
        $script:ToastMessage.ExpirationTime = [DateTimeOffset]::UtcNow.AddSeconds([double][Math]::Max(5, $StaySeconds))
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
    if ($script:residentWarming) { $script:slotMutexHeld = $false; return @{ owned = $true; took = $false } }
    $script:slotMutexHeld = $false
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
        if ($null -eq $script:slotMutex) { $script:slotMutex = New-Object -TypeName System.Threading.Mutex -ArgumentList $false, ('Local\dsh-nudge-card' + $slotSuffix) }
        if ($null -eq $script:slotEvent) { $script:slotEvent = New-Object -TypeName System.Threading.EventWaitHandle -ArgumentList $false, ([System.Threading.EventResetMode]::AutoReset), ('Local\dsh-nudge-replace' + $slotSuffix) }
    } catch {
        $slot.owned = $true
        return $slot
    }
    $acquired = $false
    try { $acquired = [bool]$script:slotMutex.WaitOne(0) }
    catch [System.Threading.AbandonedMutexException] { $acquired = $true }
    if ($acquired) {
        $slot.owned = $true
        $script:slotMutexHeld = $true
        return $slot
    }
    try { [void]$script:slotEvent.Set() } catch { }
    try { $acquired = [bool]$script:slotMutex.WaitOne(1200) }
    catch [System.Threading.AbandonedMutexException] { $acquired = $true }
    $slot.owned = $acquired
    $slot.took = $acquired
    if ($acquired) { $script:slotMutexHeld = $true }
    return $slot
}

# Named mutexes are thread-affine. A resident STA thread stays alive between cards, so the
# owning card must release on Closed (otherwise another DSH instance stalls 1.2s and fails
# to take over, and the resident thread leaks recursion counts). One-shot cards also run
# Release-CardSlot on Closed on their own thread.
function Release-CardSlot {
    if ($script:slotMutexHeld -ne $true) { return }
    $script:slotMutexHeld = $false
    try { if ($null -ne $script:slotMutex) { $script:slotMutex.ReleaseMutex() } } catch { }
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
function Show-Card {
    param([object]$payload = $null)
    if ($null -eq $payload) {
        Write-Status @{ type = 'error'; message = 'no payload: pass -PayloadB64 or -PayloadFile' }
        return 2
    }
    if ($script:residentMode) {
        $script:residentAfterClose = $false
        $script:residentActive = $false
        if ($null -ne $script:residentCfgStay) { Set-Variable -Scope Local -Name StaySeconds -Value ([int]$script:residentCfgStay) }
        if ($null -ne $script:residentCfgMargin) { Set-Variable -Scope Local -Name Margin -Value ([int]$script:residentCfgMargin) }
        if (-not [string]::IsNullOrWhiteSpace([string]$script:residentCfgDs)) { Set-Variable -Scope Local -Name DsProcess -Value ([string]$script:residentCfgDs) }
        $pv = [System.Management.Automation.SwitchParameter]::new([bool]$script:residentCfgPreview)
        Set-Variable -Scope Local -Name Preview -Value $pv
        # Suppression and native-toast exits are handled safely by Invoke-ResidentCard before Show-Card;

        $off = [System.Management.Automation.SwitchParameter]::new($false)
        Set-Variable -Scope Local -Name SuppressWhenForeground -Value $off
        Set-Variable -Scope Local -Name SuppressWhenFullscreen -Value $off
        Set-Variable -Scope Local -Name NotificationOnly -Value $off
        if (-not [string]::IsNullOrWhiteSpace([string]$DsProcess)) { $script:DsExeName = [string]$DsProcess }
    }
$script:residentPayload = $payload
Write-Trace 'payload'
if ($null -ne $payload) {
    # Theme before the suppress checks: "shown"/"suppressed" both report it, and the
    # payload is the only place the plugin's config could say otherwise.
    Set-CardTheme (Resolve-Theme -Requested $Theme -FromPayload ([string]$payload.theme))
    $script:Fonts = Resolve-Typography $payload.typography
    $script:Sound = Resolve-Sound $payload.sound

    if ($SuppressWhenForeground -and (Test-ForegroundIsDs)) {
        Write-Status @{ type = 'suppressed'; reason = 'foreground'; state = 0; theme = $script:ThemeName }
        return
    }

    if ($NotificationOnly) {
        if ($payload.nativeNotice -eq $true -and -not $Preview) {
            if (-not (Test-ForegroundIsDs)) {
                try {
                    if ($null -eq (Get-NotificationMarkup $payload)) { exit 2 }
                    if (-not (Submit-FullscreenNotification -Kind ([string]$payload.kind))) { exit 2 }
                } catch { exit 2 }
                if ($payload.sound.enabled -eq $true) { Start-FullscreenSound -Payload $payload }
                return
            }
            # Foreground DSH with showWhenFocused on: nativeNoticeWhenBackground only
            # replaces background alerts, so fall through to the normal card below.
        } else {
            if ($SuppressWhenFullscreen) {
                if (Invoke-FullscreenFallback $payload) { exit 1 }
                Write-Status @{ type = 'notification'; status = 'unavailable'; reason = 'not-fullscreen' }
                return 2
            }
            Write-Status @{ type = 'notification'; status = 'unavailable'; reason = 'fullscreen-check-disabled' }
            return 2
        }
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

    $script:cardWindow = New-Object System.Windows.Window
    $script:cardIsPreview = [bool]$Preview
    $script:cardWindow.WindowStyle = 'None'
    $script:cardWindow.AllowsTransparency = $true
    $script:cardWindow.Background = [System.Windows.Media.Brushes]::Transparent
    $script:cardWindow.UseLayoutRounding = $true
    $script:cardWindow.SnapsToDevicePixels = $true
    $script:cardWindow.ShowInTaskbar = $false
    $script:cardWindow.Topmost = $true
    $script:cardWindow.ResizeMode = 'CanResize'
    $script:cardWindow.ShowActivated = $false
    $script:cardWindow.Focusable = $false
    $script:cardWindow.WindowStartupLocation = 'Manual'
    $script:cardWindow.SizeToContent = 'Manual'
    $script:cardWindow.MinWidth = 260
    $script:cardWindow.MinHeight = 118
    $script:cardWindow.Width = $size.Width
    $script:cardWindow.Height = $size.Height
    # The card follows the window from here on: no fixed width, content reflows
    # into whatever space the user drags out.
    $card.Width = [double]::NaN
    $card.HorizontalAlignment = 'Stretch'
    $card.VerticalAlignment = 'Stretch'
    $script:cardWindow.Content = $card
    # In-place rebuild swaps the current card; the handlers follow $script:card.
    if ($script:residentWarming) { $script:cardWindow.Opacity = 0 }
    if ($script:residentMode) { $script:residentWindow = $script:cardWindow; $script:residentActive = $true }
    $script:card = $card

    # Pure-hint mode: the card is a picture, not a control. WPF stops hit testing it
    # (the native WS_EX_TRANSPARENT above already does the same at the window level);
    # belt and braces, because a hover or a cursor change would still be a lie.
    if ($script:clickThrough) {
        try { $script:cardWindow.IsHitTestVisible = $false } catch { }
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
            $script:cardWindow.Width = [Math]::Round($wantWidth)
        }
        # Height is NOT: a reminder card's height is whatever its content needs. Honouring
        # a remembered height left the card taller than its text after blocks were switched
        # off in the settings page - empty space at the bottom that read as "the card did not
        # reflow". A preview card keeps the remembered height: the user is sizing that one
        # on purpose to judge the layout.
        if ($Preview -and $script:placement.ContainsKey('height')) {
            $wantHeight = [double]$script:placement.height / $scale
            $wantHeight = [Math]::Max(118, [Math]::Min(1400, $wantHeight))
            $script:cardWindow.Height = [Math]::Round($wantHeight)
        }
    }

    $edgeLeft = ($area[0] / $scale) + $Margin - $script:ShadowPad
    $edgeTop = ($area[1] / $scale) + $Margin - $script:ShadowPad
    $edgeRight = ($area[2] / $scale) - $script:cardWindow.Width - $Margin + $script:ShadowPad
    $edgeBottom = ($area[3] / $scale) - $script:cardWindow.Height - $Margin + $script:ShadowPad
    $middleX = [Math]::Round((($area[0] / $scale) + ($area[2] / $scale) - $script:cardWindow.Width) / 2)
    $middleY = [Math]::Round((($area[1] / $scale) + ($area[3] / $scale) - $script:cardWindow.Height) / 2)
    if ($script:anchorH -eq 'left') {
        $script:cardWindow.Left = $edgeLeft
    } elseif ($script:anchorH -eq 'center') {
        $script:cardWindow.Left = $middleX
    } else {
        $script:cardWindow.Left = $edgeRight
    }
    if ($script:anchorV -eq 'top') {
        $script:cardWindow.Top = $edgeTop
    } elseif ($script:anchorV -eq 'middle') {
        $script:cardWindow.Top = $middleY
    } else {
        $script:cardWindow.Top = $edgeBottom
    }

    # Preview cards are the exception to every timer below: they stay until the host
    # says otherwise, which is exactly what makes them usable as a size/position knob.
    $script:autoClose = -not $Preview
    Reset-DwellClock
    $script:overClose = $false
    $script:cardHovered = $false

    Write-Trace 'window'
    $script:shownAt = [DateTime]::UtcNow
    $slide = New-Object System.Windows.Media.TranslateTransform 0, 10
    $card.RenderTransform = $slide
    $script:cardWindow.Opacity = 0

    $script:cardHover = {
            $script:cardHovered = $true
            try { $script:card.BorderBrush = New-Brush $script:CardEdgeHover } catch { }
            # Looking at the card should not cost you the card: hovering restarts
            # the dwell instead of letting the original countdown run out mid-read.
            try {
                if ($script:autoClose) { $script:cardTimerMain.Stop(); $script:cardTimerMain.Start(); Reset-DwellClock }
            } catch { }
        }
    $script:cardLeave = {
        $script:cardHovered = $false
        try { $script:card.BorderBrush = New-Brush $script:cardEdgeNow } catch { }
        try { if ($script:autoClose -and -not $script:pressActive -and -not $script:dragging) { $script:cardTimerMain.Stop(); $script:cardTimerMain.Start(); Reset-DwellClock } } catch { }
    }
    [void]$card.Add_MouseEnter($script:cardHover)
    [void]$card.Add_MouseLeave($script:cardLeave)

    # A transparent window has no non-client area, so resize and move are done in
    # managed code: press on an edge -> live width/height and position while the
    # mouse is captured; press in the body -> live position. The native sizing loop
    # (WM_NCLBUTTONDOWN) is deliberately NOT used: when the user has turned off
    # "Show window contents while dragging", Windows draws a rubber-band frame around
    # the whole window rect (card + ShadowPad 14px on every side) while the card stays
    # put until release. That 14px ghost frame is the "reserved box does not match the
    # card" complaint. Updating WPF directly keeps the visible card glued to the
    # pointer in every Windows setting.
    $script:edgeHit = {
            param($point)
            # The card is inset by ShadowPad, so a band measured from the window
            # edge must reach past the halo to cover the visible border.
            $edge = $script:ShadowPad + 6
            $width = $script:cardWindow.ActualWidth
            $height = $script:cardWindow.ActualHeight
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
    $script:pressCursorPx = $null
    # Gesture geometry, all in physical pixels: window rect when the press landed,
    # cursor position then, and which edges were grabbed.
    $script:gestureRect = $null
    $script:gestureCursor = $null
    $script:gestureEdge = 0
    $script:lastCursorPx = $null

    # Current cursor position in physical pixels. GetCursorPos works even while
    # the mouse is captured by the window (the WPF event position can drift).
    $script:readCursorPx = {
            # GetCursorPos reports physical pixels while this process is per-monitor DPI
            # aware; WPF keeps Left/Top/Width/Height in device-independent units. Return
            # logical units so both sides of the gesture arithmetic agree.
            $pt = New-Object 'Native.Win+POINT'
            if (-not [Native.Win]::GetCursorPos([ref]$pt)) { return $null }
            $k = [double]$script:scale
            if ($k -le 0) { $k = 1.0 }
            return @(([double]$pt.X / $k), ([double]$pt.Y / $k))
        }

    # Which edges of $script:gestureEdge are being dragged.
    $script:gestureHas = {
            param([string]$Which, [int]$Code)
            switch ($Which) {
                'right'  { return ($Code -eq 11 -or $Code -eq 14 -or $Code -eq 17) }
                'left'   { return ($Code -eq 10 -or $Code -eq 13 -or $Code -eq 16) }
                'bottom' { return ($Code -eq 15 -or $Code -eq 16 -or $Code -eq 17) }
                'top'    { return ($Code -eq 12 -or $Code -eq 13 -or $Code -eq 14) }
            }
            return $false
        }

    # Applies the current cursor position to the window. Called on every mouse move
    # once a gesture is active: moves the whole window for a body drag, or resizes
    # the grabbed edge(s) in real time for a border drag. Everything is clamped so
    # the card never leaves the screen or drops below its minimum size.
    $script:applyGesture = {
            try {
                if ($null -eq $script:gestureRect -or $null -eq $script:gestureCursor) { return }
                $cur = & $script:readCursorPx
                if ($null -eq $cur) { return }
                $dx = [double]$cur[0] - [double]$script:gestureCursor[0]
                $dy = [double]$cur[1] - [double]$script:gestureCursor[1]
                $r = $script:gestureRect
                $wDip = [double]$r[2] - [double]$r[0]
                $hDip = [double]$r[3] - [double]$r[1]
                $newLeft = [double]$r[0]
                $newTop = [double]$r[1]
                $newW = $wDip
                $newH = $hDip
                # Everything below is in device-independent units (DIP), the same
                # space as WPF Left/Top/Width/Height and event positions.
                $minW = [Math]::Max(260.0, 120.0)
                $minH = [Math]::Max(118.0, 80.0)
                $maxW = [Math]::Max(1200.0, $minW)
                $maxH = 1400.0
                $edge = [int]$script:gestureEdge
                if ($edge -eq 0) {
                    # body drag: move the whole window
                    $newLeft = [double]$r[0] + $dx
                    $newTop = [double]$r[1] + $dy
                } else {
                    $hasRight = & $script:gestureHas 'right' $edge
                    $hasLeft = & $script:gestureHas 'left' $edge
                    $hasBottom = & $script:gestureHas 'bottom' $edge
                    $hasTop = & $script:gestureHas 'top' $edge
                    if ($hasRight) {
                        $newW = [Math]::Max($minW, [Math]::Min($maxW, $wDip + $dx))
                    } elseif ($hasLeft) {
                        $newW = [Math]::Max($minW, [Math]::Min($maxW, $wDip - $dx))
                        $newLeft = [double]$r[2] - $newW
                    }
                    if ($hasBottom) {
                        $newH = [Math]::Max($minH, [Math]::Min($maxH, $hDip + $dy))
                    } elseif ($hasTop) {
                        $newH = [Math]::Max($minH, [Math]::Min($maxH, $hDip - $dy))
                        $newTop = [double]$r[3] - $newH
                    }
                }
                # Keep the window inside the work area of the monitor it is on.
                # targetArea is stored in physical pixels; divide by the DPI scale
                # so the bounds compare against DIP values.
                $area = $script:targetArea
                $k = [double]$script:scale
                if ($k -le 0) { $k = 1.0 }
                $areaL = [double]$area[0] / $k
                $areaT = [double]$area[1] / $k
                $areaR = [double]$area[2] / $k
                $areaB = [double]$area[3] / $k
                if ($newLeft -lt $areaL) { $newLeft = $areaL }
                if ($newTop -lt $areaT) { $newTop = $areaT }
                if ($newLeft + $newW -gt $areaR) { $newLeft = $areaR - $newW }
                if ($newTop + $newH -gt $areaB) { $newTop = $areaB - $newH }
                # Set through WPF so the card re-lays out on the very same frame:
                # setting Width/Height fires SizeChanged synchronously, which runs
                # Update-CardScale (text reflow, MinHeight, bottom pin) while the
                # pointer is still down. No native sizing loop, so Windows never
                # draws its own rubber-band frame around the window rect.
                if ($edge -eq 0) {
                    $script:cardWindow.Left = $newLeft
                    $script:cardWindow.Top = $newTop
                } else {
                    if ($newW -ne $script:cardWindow.Width) { $script:cardWindow.Width = $newW }
                    if ($newH -ne $script:cardWindow.Height) { $script:cardWindow.Height = $newH }
                    if ($newLeft -ne $script:cardWindow.Left) { $script:cardWindow.Left = $newLeft }
                    if ($newTop -ne $script:cardWindow.Top) { $script:cardWindow.Top = $newTop }
                }
            } catch { }
        }
    $script:cardWindow.Add_PreviewMouseMove({
            param($sender, $eventArgs)
            if ($script:clickThrough) { return }
            try {
                $point = $eventArgs.GetPosition($script:cardWindow)
                # Gesture in progress: drag or resize follows the pointer live.
                if ($script:resizing) {
                    & $script:applyGesture
                    return
                }
                if ($script:dragging) {
                    & $script:applyGesture
                    return
                }
                $code = & $script:edgeHit $point
                $cursor = [System.Windows.Input.Cursors]::Arrow
                if ($code -eq 13 -or $code -eq 17) { $cursor = [System.Windows.Input.Cursors]::SizeNWSE }
                elseif ($code -eq 14 -or $code -eq 16) { $cursor = [System.Windows.Input.Cursors]::SizeNESW }
                elseif ($code -eq 10 -or $code -eq 11) { $cursor = [System.Windows.Input.Cursors]::SizeWE }
                elseif ($code -eq 12 -or $code -eq 15) { $cursor = [System.Windows.Input.Cursors]::SizeNS }
                if ($script:card.Cursor -ne $cursor) { $script:card.Cursor = $cursor }
                # Only a press that actually travels becomes a drag. A plain click
                # stays a click.
                if ($script:pressActive -and [System.Windows.Input.Mouse]::LeftButton -ne 'Pressed') { $script:pressActive = $false; $script:dragging = $false }
                if ($script:pressActive -and -not $script:dragging) {
                    if (([Math]::Abs($point.X - $script:pressX) + [Math]::Abs($point.Y - $script:pressY)) -gt 4) {
                        $script:dragging = $true
                        $script:gestureEdge = 0
                        $script:gestureRect = $null
                        if ($null -ne $script:pressCursorPx) { $script:gestureCursor = $script:pressCursorPx } else { $script:gestureCursor = & $script:readCursorPx }
                        $script:gestureRect = @([double]$script:cardWindow.Left, [double]$script:cardWindow.Top, ([double]$script:cardWindow.Left + [double]$script:cardWindow.ActualWidth), ([double]$script:cardWindow.Top + [double]$script:cardWindow.ActualHeight))
                        try { [void]$script:cardWindow.CaptureMouse() } catch { }
                        # Snap to the press point so the 4px threshold travel is not lost.
                        & $script:applyGesture
                        # The move is applied on the next mouse move; no native loop.
                    }
                }
            } catch { }
        })

    $script:cardWindow.Add_PreviewMouseLeftButtonDown({
            param($sender, $eventArgs)
            # Click-through: nothing here can ever receive a press, and a card that
            # cannot be hit must not start a drag either.
            if ($script:clickThrough) { return }
            try {
                if (([DateTime]::UtcNow - $script:shownAt).TotalMilliseconds -lt $script:pressGrace) {
                    $eventArgs.Handled = $true
                    return
                }
                if ($script:overClose) {
                    $script:pressActive = $false
                    $script:dragging = $false
                    return
                }
                $point = $eventArgs.GetPosition($script:cardWindow)
                $code = & $script:edgeHit $point
                if ($code -eq 0) {
                    $script:pressActive = $true
                    $script:dragging = $false
                    $script:pressX = $point.X
                    $script:pressY = $point.Y
                    $script:pressCursorPx = & $script:readCursorPx
                    # The dwell timer keeps running on purpose: stopping it here
                    # pinned the card forever whenever the button came up outside
                    # the window, because the mouse-up never reached us again.
                    return
                }
                # Edge press: start a live resize gesture (managed, not native).
                $eventArgs.Handled = $true
                $script:gestureEdge = $code
                $script:gestureCursor = & $script:readCursorPx
                $script:gestureRect = @([double]$script:cardWindow.Left, [double]$script:cardWindow.Top, ([double]$script:cardWindow.Left + [double]$script:cardWindow.ActualWidth), ([double]$script:cardWindow.Top + [double]$script:cardWindow.ActualHeight))
                $script:resizing = $true
                try { [void]$script:cardWindow.CaptureMouse() } catch { }
            } catch { }
        })

    # Ends an in-flight gesture: commits the new geometry as a placement and
    # resumes the dwell timer. Called on mouse up and on lost capture.
    $script:finishGesture = {
            param([switch]$Cancel)
            $wasResize = $script:resizing
            $wasMove = $script:dragging
            if (-not $wasResize -and -not $wasMove) { return }
            $script:resizing = $false
            $script:dragging = $false
            $script:pressActive = $false
            try { [void]$script:cardWindow.ReleaseMouseCapture() } catch { }
            if (-not $Cancel) {
                $script:placementDirty = $true
                if ($wasResize) {
                    try { Save-CurrentPlacement -Sized -Base $script:configWidth } catch { }
                } else {
                    try { Save-CurrentPlacement } catch { }
                }
            }
            $script:gestureRect = $null
            $script:gestureCursor = $null
            $script:gestureEdge = 0
            try {
                if ($script:autoClose) { $script:cardTimerMain.Stop(); $script:cardTimerMain.Start(); Reset-DwellClock }
            } catch { }
        }

    $script:cardWindow.Add_MouseLeftButtonUp({
            try {
                if ($Preview) {
                    # Preview cards still end a gesture, but stay on screen.
                    if ($script:resizing -or $script:dragging) { & $script:finishGesture }
                    $script:pressActive = $false
                    return
                }
                if ($script:clickThrough) { return }
                if ($script:overClose) {
                    $script:pressActive = $false
                    $script:dragging = $false
                    $script:overClose = $false
                    $script:closeReason = 'dismissed'
                    try { $script:cardWindow.Close() } catch { }
                    return
                }
                if ($script:resizing -or $script:dragging) { & $script:finishGesture; return }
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
                try { $script:cardWindow.Close() } catch { }
            } catch { }
        })

    # Right click just gets rid of the card: no focus change, no clipboard write.
    # A preview card is excluded: it must outlive clicks, and the host owns its end.
    $script:cardWindow.Add_MouseRightButtonUp({
            if ($Preview) { return }
            # A click-through card never receives this event; the guard keeps the intent
            # explicit for anyone reading the handlers in order.
            if ($script:clickThrough) { return }
            $script:closeReason = 'dismissed'
            try { $script:cardWindow.Close() } catch { }
        })
    # Capture can be lost without a mouse-up (Alt+Tab, focus steal, etc.). Treat it
    # as the end of the gesture so the card does not stay "resizing" forever.
    $script:cardWindow.Add_LostMouseCapture({
            try {
                if ($script:resizing -or $script:dragging) { & $script:finishGesture -Cancel }
            } catch { }
        })

    # Per-card timer bundle: Closed stops only THIS card's timers via local capture,
    # so a late Closed from a closing card can never stop a newer card's timers.
    $script:cardTimers = @()
    $script:watchdog = $null
    $script:stopPoll = $null
    $script:payloadPoll = $null
    $script:cardTimerMain = New-Object System.Windows.Threading.DispatcherTimer
    $script:cardTimerMain.Interval = [TimeSpan]::FromSeconds([Math]::Max(1, $StaySeconds))
    $script:cardTimerMain.Add_Tick({
            # Never close while the pointer is still down, but keep re-arming: a
            # lost mouse-up then just costs one more interval instead of leaving a
            # topmost card stuck on screen. A click-through card cannot be clicked at
            # all, so a button held down somewhere else must not pin it either.
            if (-not $script:clickThrough -and [System.Windows.Input.Mouse]::LeftButton -eq 'Pressed') {
                $script:cardTimerMain.Start()
                Reset-DwellClock
                return
        }
            if (-not $script:clickThrough -and $script:cardHovered) {
                $script:cardTimerMain.Start()
                Reset-DwellClock
                return
            }
            $script:cardTimerMain.Stop()
            $script:closeReason = 'timeout'
            try { $script:cardWindow.Close() } catch { }
        })

    $script:dwellTimer = New-Object System.Windows.Threading.DispatcherTimer
    $script:dwellTimer.Interval = [TimeSpan]::FromMilliseconds(100)
    $script:dwellTimer.Add_Tick({ Update-DwellVisual })

    # Absolute lifetime cap. Whatever happens to the mouse, the card goes away.
    # Preview cards opt out: they are a knob, not a notice.
    if ($script:autoClose) {
        $script:hardDeadline = [DateTime]::UtcNow.AddSeconds([Math]::Max(30, ($StaySeconds * 4) + 30))
        # Last resort when even Close() fails: stop every timer, close, shut the app
        # down, and finally leave the process. A topmost window that nobody can dismiss
        # is worse than an abrupt exit - it sits over everything until the user kills
        # powershell by hand. $app is created later on purpose: the timer only fires
        # seconds after the window is up, so the variable is bound by then.
        $script:watchdogTimer = New-Object System.Windows.Threading.DispatcherTimer
        $script:watchdog = $script:watchdogTimer
        $script:forceQuit = {
            try { $script:closeReason = 'watchdog' } catch { }
            try { $script:watchdogTimer.Stop() } catch { }
            foreach ($t in $script:cardTimers) { try { if ($null -ne $t) { $t.Stop() } } catch { } }
            try { Stop-CardSound } catch { }
            try { $script:cardWindow.Close() } catch { }
            if (-not $script:residentMode) {
                try { $script:appRef.Shutdown() } catch { }
                # Shutdown is queued on the dispatcher; if that is wedged too, leave hard.
                try { [System.Environment]::Exit(0) } catch { }
            }
        }
        $script:watchdogTimer.Interval = [TimeSpan]::FromSeconds(5)
        $script:watchdogTimer.Add_Tick({
                $script:watchdogTimer.Stop()
                if ([DateTime]::UtcNow -ge $script:hardDeadline) { & $script:forceQuit }
                else { $script:watchdogTimer.Start() }
            })
        $script:watchdogTimer.Start()
    }

    # A newer helper asks this card to step aside through the slot event. Poll it on
    # the UI thread so the close happens on the same thread as every other close.
    $script:replaceTimer = New-Object System.Windows.Threading.DispatcherTimer
    $script:replacePoll = $script:replaceTimer
    $script:replaceTimer.Interval = [TimeSpan]::FromMilliseconds(200)
    $script:replaceTimer.Add_Tick({
            if (Test-CardSlotTakenOver) {
                $script:replacePoll.Stop()
                $script:closeReason = 'replaced'
                try { $script:cardWindow.Close() } catch { }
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
                        try { $script:cardWindow.Close() } catch { }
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
        $script:payloadFailCount = 0
        try { $script:payloadSeen = [System.IO.File]::ReadAllText($script:payloadPath, [System.Text.Encoding]::UTF8) } catch { }
        $script:payloadPoll = New-Object System.Windows.Threading.DispatcherTimer
        $script:payloadPoll.Interval = [TimeSpan]::FromMilliseconds(250)
        $script:payloadPoll.Add_Tick({
                try {
					$text = [System.IO.File]::ReadAllText($script:payloadPath, [System.Text.Encoding]::UTF8)
					if ($text -eq $script:payloadSeen) { return }
					# Mark payloadSeen only after parse + redraw succeed, otherwise one bad payload is skipped forever.
					$next = $text | ConvertFrom-Json
					if ($null -ne $next -and -not ($next -is [System.Array])) {
					Write-Trace 'inplace'
					Update-CardInPlace -Payload $next -Window $script:cardWindow
					}
					$script:payloadSeen = $text
					$script:payloadFailCount = 0
					} catch {
					$script:payloadFailCount = [int]$script:payloadFailCount + 1
					if ($script:payloadFailCount -ge 4 -and $null -ne $text) { $script:payloadSeen = $text; $script:payloadFailCount = 0 }
					Write-Trace ('inplace-failed ' + $_.Exception.Message)
					}
            })
        try { $script:payloadPoll.Start() } catch { }
    }

    $script:cardTimers = @($script:cardTimerMain, $script:dwellTimer, $script:watchdog, $script:replacePoll, $script:stopPoll, $script:payloadPoll) | Where-Object { $null -ne $_ }
    if ($script:residentApp) { $app = $script:residentApp } else { $app = New-Object System.Windows.Application }
    $app.ShutdownMode = 'OnExplicitShutdown'
    # The watchdog's last-resort exit needs the app object; bind it as soon as it exists.
    $script:appRef = $app

    $script:cardWindow.Add_SizeChanged({
            if (-not [bool]$script:cardReady) { return }
            # Widen/narrow reflows the text, so the card may need more height than
            # the window has. Lift MinHeight instead of clipping or scrolling.
            try { Update-CardScale -Window $script:cardWindow -Card $script:card } catch { }
            try {
                if ($script:autoClose) { $script:cardTimerMain.Stop(); $script:cardTimerMain.Start(); Reset-DwellClock }
            } catch { }
        })

    $script:cardWindow.Add_Loaded({
            Show-CardWindow -Window $script:cardWindow
            # A remembered size can be wider or narrower than the natural one:
            # scale the type before the final placement is computed, so the
            # height used for the bottom-right pin is already right.
            try { Update-CardScale -Window $script:cardWindow -Card $card } catch { }
            # Final placement in physical pixels. WPF positioned the window through
            # DIPs, which can disagree with the monitor's work area once scaling is in
            # play; re-pin it to the spot the anchor picked and let the system do the
            # arithmetic. On a 100% single screen this is a no-op.
            try {
                $handle = (New-Object System.Windows.Interop.WindowInteropHelper $script:cardWindow).Handle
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
                    if ($targetTop -gt ($script:targetArea[3] - $cardHeightPx + $script:padPx)) { $targetTop = $script:targetArea[3] - $cardHeightPx + $script:padPx }
                    if ($targetLeft -lt $script:targetArea[0]) { $targetLeft = $script:targetArea[0] }
                    if ($targetLeft -gt ($script:targetArea[2] - $cardWidthPx + $script:padPx)) { $targetLeft = $script:targetArea[2] - $cardWidthPx + $script:padPx }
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
                $script:cardWindow.BeginAnimation([System.Windows.Window]::OpacityProperty, $fade)
                $ease = New-Object System.Windows.Media.Animation.QuadraticEase
                $ease.EasingMode = 'EaseOut'
                $move = New-Object System.Windows.Media.Animation.DoubleAnimation 10, 0, ([System.Windows.Duration]::new([TimeSpan]::FromMilliseconds(220)))
                $move.EasingFunction = $ease
                if (-not $script:residentWarming) { $slide.BeginAnimation([System.Windows.Media.TranslateTransform]::YProperty, $move) }
            } catch { }
            if ($script:autoClose) { Reset-DwellClock; $script:cardTimerMain.Start(); if ($null -ne $script:dwellTimer) { $script:dwellTimer.Start() } }; Update-DwellVisual
            # Resolve the owner once here so a click never pays the lookup cost, and so
            # the status line can prove which process the card would focus.
            [void](Resolve-OwnerWindow)
            if ($script:residentMode) { $script:residentShown = $script:residentShown + 1 }
            Write-Trace 'shown'
            if (-not $script:residentWarming) { Write-Status @{ type = 'shown'; preview = [bool]$script:cardIsPreview; count = [int]$payload.count; theme = $script:ThemeName; left = [int]$script:cardWindow.Left; top = [int]$script:cardWindow.Top; placedLeft = [int]$script:placedLeft; placedTop = [int]$script:placedTop; placement = $(if ($script:placementUsed) { 'remembered' } else { 'corner' }); width = [int]$script:cardWindow.Width; height = [int]$script:cardWindow.Height; dpi = $script:DpiMode; scale = [double]$script:scale; marginPx = [int]$script:marginPx; padPx = [int]$script:padPx; owner = [int]$script:ownerPid; ownerSrc = $script:ownerSource; clickThrough = [bool]$script:clickThrough; clickToFocus = [bool]$script:clickToFocus; slot = $(if ($script:slotState.took) { 'replaced' } elseif ($script:slotState.owned) { 'owner' } else { 'parallel' }) } }
            # Speak / play once the card is actually on screen: a suppressed or failed
            # card must stay silent.
            if (-not $script:residentWarming) { try { Start-CardSound } catch { } }
        })
    # By the time Closed runs the window handle is gone, so GetWindowRect cannot read
    # the final geometry: save once here, where the handle still works.
    $script:cardWindow.Add_Closing({
            try { Save-CurrentPlacement } catch { }
        })

    $script:cardWindow.Add_Closed({
            if ($script:residentWindow -eq $script:cardWindow) { $script:residentWindow = $null; $script:residentActive = $false }
            foreach ($t in $script:cardTimers) { try { if ($null -ne $t) { $t.Stop() } } catch { } }
            try { Stop-CardSound } catch { }
            try { Release-CardSlot } catch { }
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
                if (-not $script:residentWarming) { Write-Status @{ type = 'closed'; reason = $reason; clipboard = [bool]$script:clipboardOk; width = [int]$script:cardWindow.Width; height = [int]$script:cardWindow.Height; preview = [bool]$script:cardIsPreview } }
            } else {
                if (-not $script:residentWarming) { Write-Status @{ type = 'closed'; reason = $reason; width = [int]$script:cardWindow.Width; height = [int]$script:cardWindow.Height; preview = [bool]$script:cardIsPreview; clickThrough = [bool]$script:clickThrough } }
        }
            if ($script:residentMode) { $script:residentAfterClose = $true } else { try { $app.Shutdown() } catch { } }
        })

    try {
        if ($script:residentWarming) { $script:cardWindow.Opacity = 0 }
        if ($script:residentMode) { $script:residentWindow = $script:cardWindow; $script:residentActive = $true }
        [void]$script:cardWindow.Show()
        if (-not $script:residentMode) { [void]$app.Run() }
    } catch {
        Write-Status @{ type = 'error'; message = $_.Exception.Message }
        return 1
    }
    return
}
}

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

if (-not $Resident) {
    $rc = Show-Card (Resolve-Payload -B64 $PayloadB64 -File $PayloadFile)
    if ($null -ne $rc -and [int]$rc -ne 0) { exit ([int]$rc) }
    exit 0
}
