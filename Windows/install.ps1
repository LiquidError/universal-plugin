# Install UniversalPlugin.vst3 into the standard Windows VST3 folder for Ableton Live.
# Run in an elevated (Administrator) PowerShell prompt when installing to C:\Program Files\Common Files\VST3\.
param(
    [string]$Dest = "C:\Program Files\Common Files\VST3\UniversalPlugin.vst3",
    [switch]$NoWait
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
# A relative -Dest is where PowerShell is; the .NET calls below would read it from the process's own
# working directory, which Set-Location doesn't move.
$Dest = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Dest)

# Support both:
#   1) Unzipped GitHub Release folder (UniversalPlugin.vst3 sits right beside install.ps1)
#   2) Developer repo checkout (build\win-cmake\VST3\Release\UniversalPlugin.vst3)
$localBundle = Join-Path $PSScriptRoot "UniversalPlugin.vst3"
$repoBundle  = Join-Path $root "build\win-cmake\VST3\Release\UniversalPlugin.vst3"
$src = if (Test-Path $localBundle) { $localBundle } else { $repoBundle }

# Construct Unicode glyphs via codepoints so both Windows PowerShell 5.1 and pwsh 7 render cleanly
$hr    = ([string][char]0x2500) * 60
$arrow = [string][char]0x2192
$dot   = [string][char]0x00B7
$dash  = [string][char]0x2014

function Write-Header {
    Write-Host ""
    Write-Host "  UNIVERSAL STUDIO" -ForegroundColor Cyan -NoNewline
    Write-Host "  $dot  VST3 Installer" -ForegroundColor DarkGray
    Write-Host "  $hr" -ForegroundColor DarkGray
}

function Write-Step {
    param([string]$Tag, [string]$Message, [ConsoleColor]$TagColor = [ConsoleColor]::Cyan)
    Write-Host ("  [{0}] " -f $Tag.PadRight(4)) -ForegroundColor $TagColor -NoNewline
    Write-Host $Message -ForegroundColor Gray
}

function Write-NoticeBox {
    param(
        [string]$Title,
        [string[]]$Lines,
        [ConsoleColor]$Accent = [ConsoleColor]::Yellow
    )
    Write-Host ""
    Write-Host "  ! $Title" -ForegroundColor $Accent
    foreach ($line in $Lines) {
        Write-Host "    $line" -ForegroundColor Gray
    }
    Write-Host ""
}

function Test-IsAdmin {
    $identity  = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Test-RequiresAdmin {
    param([string]$Path)
    $full = [System.IO.Path]::GetFullPath($Path)
    $pf   = [Environment]::GetFolderPath("ProgramFiles")
    $pf86 = [Environment]::GetFolderPath("ProgramFilesX86")
    return ($pf -and $full.StartsWith($pf, [StringComparison]::OrdinalIgnoreCase)) -or
           ($pf86 -and $full.StartsWith($pf86, [StringComparison]::OrdinalIgnoreCase))
}

function Get-RunningDaws {
    $pattern = '^(Ableton Live|REAPER|FL64|FL|Bitwig|Studio One|Cubase|Nuendo|Reason|Cakewalk)'
    $procs = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match $pattern }
    if (-not $procs) { return @() }
    return @($procs | Select-Object -ExpandProperty ProcessName -Unique)
}

function Test-BundleLocked {
    param([string]$BundlePath)
    $bin = Join-Path $BundlePath "Contents\x86_64-win\UniversalPlugin.vst3"
    if (-not (Test-Path $bin)) { return $false }
    try {
        $fs = [System.IO.File]::Open(
            $bin,
            [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::ReadWrite,
            [System.IO.FileShare]::None
        )
        $fs.Close()
        $fs.Dispose()
        return $false
    } catch {
        return $true
    }
}

Write-Header

# 1. Verify Release build exists
if (-not (Test-Path $src)) {
    Write-NoticeBox -Title "VST3 build not found" -Lines @(
        "Expected: $src",
        "Run .\Windows\build.ps1 first, then re-run .\Windows\install.ps1."
    ) -Accent Yellow
    exit 1
}

$srcBin = Join-Path $src "Contents\x86_64-win\UniversalPlugin.vst3"
$binInfo = if (Test-Path $srcBin) { Get-Item $srcBin } else { $null }
$sizeMb  = if ($binInfo) { "{0:N1} MB" -f ($binInfo.Length / 1MB) } else { "?" }
$builtAt = if ($binInfo) { $binInfo.LastWriteTime.ToString("yyyy-MM-dd HH:mm") } else { "?" }

Write-Step "SRC"  "$src ($sizeMb, built $builtAt)" Cyan
Write-Step "DEST" $Dest Cyan

# 2. Verify elevation before touching Program Files
if ((Test-RequiresAdmin $Dest) -and (-not (Test-IsAdmin))) {
    Write-NoticeBox -Title "Administrator permission required" -Lines @(
        "Installing into Program Files requires an elevated PowerShell window.",
        "Open Terminal as Administrator and run:  .\Windows\install.ps1"
    ) -Accent Yellow
    exit 1
}

# 3. Detect if Ableton Live (or another DAW) currently locks the installed VST3
if ((Test-Path $Dest) -and (Test-BundleLocked $Dest)) {
    $daws = Get-RunningDaws
    $hostLine = if ($daws.Count -gt 0) {
        "$($daws -join ', ') is currently open and has UniversalPlugin.vst3 loaded."
    } else {
        "Another audio host currently has UniversalPlugin.vst3 loaded."
    }

    $canPrompt = (-not $NoWait) -and [Environment]::UserInteractive -and (-not [Console]::IsInputRedirected)
    if (-not $canPrompt) {
        Write-NoticeBox -Title "Plugin is currently in use" -Lines @(
            $hostLine,
            "Close your DAW so Windows can replace the VST3 binary, then re-run .\Windows\install.ps1."
        ) -Accent Yellow
        exit 2
    }

    Write-NoticeBox -Title "Plugin is currently in use" -Lines @(
        $hostLine,
        "Close your DAW now $arrow install will continue automatically.",
        "Press Q or Esc to cancel."
    ) -Accent Yellow

    $spinner = @('|', '/', '-', '\')
    $tick = 0
    while (Test-BundleLocked $Dest) {
        if ([Console]::KeyAvailable) {
            $key = [Console]::ReadKey($true)
            if ($key.Key -eq [ConsoleKey]::Q -or $key.Key -eq [ConsoleKey]::Escape) {
                Write-Host "`r  [STOP] Cancelled $dash existing plugin was not modified.            " -ForegroundColor DarkGray
                Write-Host ""
                exit 2
            }
        }
        $ch = $spinner[$tick % $spinner.Length]
        $tick++
        Write-Host ("`r  [WAIT] Waiting for DAW to release UniversalPlugin.vst3 ... {0}  " -f $ch) -ForegroundColor Yellow -NoNewline
        Start-Sleep -Milliseconds 350
    }
    Start-Sleep -Milliseconds 250
    Write-Host "`r  [OK  ] Plugin released $dash continuing install.                    " -ForegroundColor Green
}

# 4. Replace bundle cleanly: the new one is copied next to it first, and the old one is put back if the
# replacement fails, so a full disk or a locked file never leaves no plug-in at all.
$destPath = $Dest.TrimEnd('\', '/')
$staged = "$destPath.new"
$previous = "$destPath.old"
try {
    $parent = Split-Path -Parent $destPath
    if ($parent -and (-not (Test-Path $parent))) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    if (Test-Path $staged) { Remove-Item -Recurse -Force $staged }
    # A .old is the installation an earlier run moved aside. Without a bundle in its place that run
    # stopped before the new one went in: it is put back, so there is always one to fall back on.
    # Beside an installed bundle it is a leftover.
    if (Test-Path $previous) {
        if (Test-Path $destPath) {
            Remove-Item -Recurse -Force $previous
        } else {
            [System.IO.Directory]::Move($previous, $destPath)
        }
    }
    Copy-Item -Recurse -Force $src $staged
    if (Test-Path $destPath) {
        Write-Step "STEP" "Replacing previous installation..." DarkGray
        [System.IO.Directory]::Move($destPath, $previous)
    }
    try {
        [System.IO.Directory]::Move($staged, $destPath)
    } catch {
        if (Test-Path $previous) { [System.IO.Directory]::Move($previous, $destPath) }
        throw
    }
    if (Test-Path $previous) { Remove-Item -Recurse -Force $previous -ErrorAction SilentlyContinue }  # installed: a leftover is harmless
} catch {
    if (Test-Path $staged) { Remove-Item -Recurse -Force $staged -ErrorAction SilentlyContinue }
    Write-NoticeBox -Title "Could not replace UniversalPlugin.vst3" -Lines @(
        $_.Exception.Message,
        "Make sure Ableton Live (and any plugin scanner) is fully closed, then try again."
    ) -Accent Yellow
    exit 1
}

# 5. Summary
$openDaws = Get-RunningDaws
Write-Host "  $hr" -ForegroundColor DarkGray
Write-Step "DONE" "Installed Universal Plug-In ($sizeMb)" Green
if ($openDaws.Count -gt 0) {
    Write-Step "NEXT" "Restart $($openDaws -join ', ') (or Rescan in Settings $arrow Plug-Ins) to load the update." Cyan
} else {
    Write-Step "NEXT" "Open Ableton Live $arrow Plug-Ins $arrow VST3 $arrow Ink & Switch (unofficial Windows port)" Cyan
}
Write-Host ""
