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

# A header is used only when its SHA-256 is the one given: a download that was cut off, or a changed file at
# the URL, stops the build instead of compiling something else. A present file with another hash is fetched again.
# (The WebView2 package is not checked this way. The VST3 SDK is checked by its commit, below.)
function Get-FileIfMissing {
    param([string]$Url, [string]$OutPath, [string]$Label, [string]$Sha256)
    if ((-not $Force) -and (Test-Path $OutPath) -and ((Get-FileHash -Algorithm SHA256 $OutPath).Hash -eq $Sha256)) {
        Write-Host "  [OK ] $Label (already present)"
        return
    }
    Write-Host "  [GET] $Label"
    $part = "$OutPath.download"
    Invoke-WebRequest -Uri $Url -OutFile $part -UseBasicParsing
    $got = (Get-FileHash -Algorithm SHA256 $part).Hash
    if ($got -ne $Sha256) {
        Remove-Item -Force $part
        throw "$Label from $Url has SHA-256 $got, expected $Sha256"
    }
    Move-Item -Force $part $OutPath
}

# 1. Single-header C/C++ libraries
Get-FileIfMissing `
    -Url "https://github.com/nlohmann/json/releases/download/v3.11.3/json.hpp" `
    -OutPath (Join-Path $includeDir "json.hpp") `
    -Label "nlohmann/json v3.11.3" `
    -Sha256 "9bea4c8066ef4a1c206b2be5a36302f8926f7fdc6087af5d20b417d0cf103ea6"

# dr_libs at one commit, so every build compiles the same code
$drBase = "https://raw.githubusercontent.com/mackron/dr_libs/dfbebc36e7a17a0f9511798c1bd77d96f0e74413"
Get-FileIfMissing -Url "$drBase/dr_wav.h"  -OutPath (Join-Path $includeDir "dr_wav.h")  -Label "dr_wav.h" `
    -Sha256 "b5e762adf507b1d7ed02bc479475b5520a80522f32fa8e25701c4279e50f5969"
Get-FileIfMissing -Url "$drBase/dr_flac.h" -OutPath (Join-Path $includeDir "dr_flac.h") -Label "dr_flac.h" `
    -Sha256 "bd569c910a7c465e481fd50af84e2871e81e2154e30ac510d98f953cc0d5a546"
Get-FileIfMissing -Url "$drBase/dr_mp3.h"  -OutPath (Join-Path $includeDir "dr_mp3.h")  -Label "dr_mp3.h" `
    -Sha256 "bd539c0cafee96a73b6075607aa3caae375ca1eda7eeb8479b87b33b16212570"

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
# All of the parts the build uses: a fetch that was cut off leaves some of them out.
$vst3Parts = "CMakeLists.txt", "base\source", "cmake\modules", "pluginterfaces\vst", "public.sdk\source"
$vst3Missing = $vst3Parts | Where-Object { -not (Test-Path (Join-Path $vst3Dir $_)) }
if ((-not $Force) -and (-not $vst3Missing)) {
    Write-Host "  [OK ] Steinberg VST3 SDK v3.8.1_build_84 (already present)"
} else {
    Write-Host "  [GET] Steinberg VST3 SDK v3.8.1_build_84"
    if (Test-Path $vst3Dir) { Remove-Item -Recurse -Force $vst3Dir }
    & git clone --depth 1 --branch v3.8.1_build_84 https://github.com/steinbergmedia/vst3sdk.git $vst3Dir
    if ($LASTEXITCODE -ne 0) { throw "git clone vst3sdk failed" }
    # A tag can be moved: this is the commit it named when it was pinned, which also pins the submodules.
    $vst3Commit = "3cdf9ca5d1f5b1b21e0a86832aa4abe55607bd96"
    $got = (& git -C $vst3Dir rev-parse HEAD).Trim()
    if ($got -ne $vst3Commit) { throw "vst3sdk tag v3.8.1_build_84 is at $got, expected $vst3Commit" }
    # Fetch only the submodules needed for VST3 build & validator (skip heavy vstgui4/doc if possible; keep base/cmake/pluginterfaces/public.sdk)
    & git -C $vst3Dir submodule update --init --depth 1 base cmake pluginterfaces public.sdk
    if ($LASTEXITCODE -ne 0) { throw "git submodule update vst3sdk failed" }
}

Write-Host "Third-party Windows dependencies ready in $thirdParty"
