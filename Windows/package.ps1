# Package UniversalPlugin.vst3 into a clean distributable Windows release .zip + .sha256
param(
    [string]$Version = "v0.1.0-win",
    [string]$OutDir  = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$src  = Join-Path $root "build\win-cmake\VST3\Release\UniversalPlugin.vst3"
if (-not $OutDir) { $OutDir = Join-Path $root "dist" }

if (-not (Test-Path $src)) {
    Write-Error "VST3 bundle not found at $src. Run .\Windows\build.ps1 first."
    exit 1
}

$safeVer  = ($Version -replace '[^A-Za-z0-9._-]', '-')
$pkgName  = "UniversalPlugin-Windows-x64-$safeVer"
$stageDir = Join-Path $OutDir $pkgName
$zipPath  = Join-Path $OutDir "$pkgName.zip"
$shaPath  = Join-Path $OutDir "$pkgName.zip.sha256"

New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
if (Test-Path $stageDir) { Remove-Item -Recurse -Force $stageDir }
if (Test-Path $zipPath)  { Remove-Item -Force $zipPath }
if (Test-Path $shaPath)  { Remove-Item -Force $shaPath }

New-Item -ItemType Directory -Path $stageDir -Force | Out-Null

# Copy VST3 bundle + installer + license notices
Copy-Item -Recurse -Force $src (Join-Path $stageDir "UniversalPlugin.vst3")
Copy-Item -Force (Join-Path $PSScriptRoot "install.ps1") (Join-Path $stageDir "install.ps1")
Copy-Item -Force (Join-Path $root "LICENSE") (Join-Path $stageDir "LICENSE")
Copy-Item -Force (Join-Path $root "THIRD_PARTY_LICENSES.md") (Join-Path $stageDir "THIRD_PARTY_LICENSES.md")

$quickstart = @"
Universal Plug-In for Windows (VST3 + Universal Studio)
=======================================================
Version: $Version
Upstream: https://github.com/inkandswitch/universal-plugin (Alex Warth @ Ink & Switch)
Windows VST3 port & Universal Studio: https://github.com/LiquidError/universal-plugin

QUICK INSTALL (Recommended)
---------------------------
1. Unzip this entire folder anywhere (do not run from inside the .zip preview).
2. Close Ableton Live (or your DAW).
3. Open PowerShell as Administrator in this folder and run:
       powershell -ExecutionPolicy Bypass -File .\install.ps1
   (The installer copies UniversalPlugin.vst3 into C:\Program Files\Common Files\VST3\.)
4. Reopen Ableton Live -> Plug-Ins -> VST3 -> Ink & Switch (unofficial Windows port).

MANUAL INSTALL
--------------
Copy the entire UniversalPlugin.vst3 folder into:
    C:\Program Files\Common Files\VST3\UniversalPlugin.vst3

REQUIREMENTS
------------
- Windows 10/11 (64-bit)
- Microsoft Edge WebView2 Runtime (pre-installed on Windows 11 and modern Windows 10)
- Any 64-bit VST3 host (tested on Ableton Live 12 + Ableton Move)

UNINSTALL
---------
Delete C:\Program Files\Common Files\VST3\UniversalPlugin.vst3.
Your patches, libraries, and media stay safe in %USERPROFILE%\Music\Universal Plug-In\.
The plug-in's own files are in %LOCALAPPDATA%\UniversalPlugin\: the editor's browser
data (WebView2), your settings (prefs.json, ui-mode.txt), your agent API keys (encrypted for your Windows account), and a
server-<number>.json for each DAW that has the plug-in open (the MCP server reads it).
Delete that folder too to remove everything, your API keys included.

LICENSE
-------
MIT License. See LICENSE and THIRD_PARTY_LICENSES.md in this folder.
"@

Set-Content -Path (Join-Path $stageDir "README-Windows.txt") -Value $quickstart -Encoding UTF8

# Create zip containing the folder contents cleanly at root of archive
Compress-Archive -Path (Join-Path $stageDir "*") -DestinationPath $zipPath -CompressionLevel Optimal
$hash = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
Set-Content -Path $shaPath -Value "$hash  $pkgName.zip" -Encoding ASCII

# Clean staging folder
Remove-Item -Recurse -Force $stageDir

$zipSize = "{0:N1} MB" -f ((Get-Item $zipPath).Length / 1MB)
Write-Host ""
Write-Host "Packaged Windows VST3 release:" -ForegroundColor Cyan
Write-Host "  ZIP:    $zipPath ($zipSize)" -ForegroundColor Gray
Write-Host "  SHA256: $hash" -ForegroundColor DarkGray
Write-Host ""
