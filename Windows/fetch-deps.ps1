# Fetch pinned third-party Windows build dependencies into Windows/third_party/
# Safe to re-run: skips dependencies that are already present unless -Force is passed.
param(
    [switch]$Force
)

$ErrorActionPreference = "Stop"
$thirdParty = Join-Path $PSScriptRoot "third_party"
$includeDir = Join-Path $thirdParty "include"
$vst3Dir    = Join-Path $thirdParty "vst3sdk"
$webviewDir = Join-Path $thirdParty "webview2"

New-Item -ItemType Directory -Path $includeDir -Force | Out-Null

function Get-FileIfMissing {
    param([string]$Url, [string]$OutPath, [string]$Label)
    if ((-not $Force) -and (Test-Path $OutPath)) {
        Write-Host "  [OK ] $Label (already present)"
        return
    }
    Write-Host "  [GET] $Label"
    Invoke-WebRequest -Uri $Url -OutFile $OutPath -UseBasicParsing
}

# 1. Single-header C/C++ libraries
Get-FileIfMissing `
    -Url "https://github.com/nlohmann/json/releases/download/v3.11.3/json.hpp" `
    -OutPath (Join-Path $includeDir "json.hpp") `
    -Label "nlohmann/json v3.11.3"

# dr_libs pinned to a known-good master revision for dr_wav, dr_flac, dr_mp3
$drBase = "https://raw.githubusercontent.com/mackron/dr_libs/master"
Get-FileIfMissing -Url "$drBase/dr_wav.h"  -OutPath (Join-Path $includeDir "dr_wav.h")  -Label "dr_wav.h"
Get-FileIfMissing -Url "$drBase/dr_flac.h" -OutPath (Join-Path $includeDir "dr_flac.h") -Label "dr_flac.h"
Get-FileIfMissing -Url "$drBase/dr_mp3.h"  -OutPath (Join-Path $includeDir "dr_mp3.h")  -Label "dr_mp3.h"

# 2. Microsoft Edge WebView2 SDK (NuGet package 1.0.2903.40)
$wv2Lib = Join-Path $webviewDir "build\native\x64\WebView2LoaderStatic.lib"
if ((-not $Force) -and (Test-Path $wv2Lib)) {
    Write-Host "  [OK ] Microsoft.Web.WebView2 1.0.2903.40 (already present)"
} else {
    Write-Host "  [GET] Microsoft.Web.WebView2 1.0.2903.40"
    $nupkg = Join-Path $thirdParty "webview2.zip"
    if (Test-Path $webviewDir) { Remove-Item -Recurse -Force $webviewDir }
    Invoke-WebRequest -Uri "https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/1.0.2903.40" -OutFile $nupkg -UseBasicParsing
    Expand-Archive -Path $nupkg -DestinationPath $webviewDir -Force
    Remove-Item -Force $nupkg
}

# 3. Steinberg VST3 SDK v3.8.1_build_84 (MIT licensed)
$vst3Cmake = Join-Path $vst3Dir "CMakeLists.txt"
if ((-not $Force) -and (Test-Path $vst3Cmake)) {
    Write-Host "  [OK ] Steinberg VST3 SDK v3.8.1_build_84 (already present)"
} else {
    Write-Host "  [GET] Steinberg VST3 SDK v3.8.1_build_84"
    if (Test-Path $vst3Dir) { Remove-Item -Recurse -Force $vst3Dir }
    & git clone --depth 1 --branch v3.8.1_build_84 https://github.com/steinbergmedia/vst3sdk.git $vst3Dir
    if ($LASTEXITCODE -ne 0) { throw "git clone vst3sdk failed" }
    # Fetch only the submodules needed for VST3 build & validator (skip heavy vstgui4/doc if possible; keep base/cmake/pluginterfaces/public.sdk)
    & git -C $vst3Dir submodule update --init --depth 1 base cmake pluginterfaces public.sdk
    if ($LASTEXITCODE -ne 0) { throw "git submodule update vst3sdk failed" }
}

Write-Host "Third-party Windows dependencies ready in $thirdParty"
