# Build Universal Plug-In for Windows (V8 JIT engine + uprender.exe + UniversalPlugin.vst3 + validator.exe)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Invoke-Checked {
    param([string]$Label, [scriptblock]$Cmd)
    & $Cmd
    if ($LASTEXITCODE -ne 0) {
        Write-Error "$Label failed with exit code $LASTEXITCODE"
        exit $LASTEXITCODE
    }
}

$vst3Cmake = Join-Path $PSScriptRoot "third_party\vst3sdk\CMakeLists.txt"
$wv2Lib    = Join-Path $PSScriptRoot "third_party\webview2\build\native\x64\WebView2LoaderStatic.lib"
$jsonHdr   = Join-Path $PSScriptRoot "third_party\include\json.hpp"
if (-not ((Test-Path $vst3Cmake) -and (Test-Path $wv2Lib) -and (Test-Path $jsonHdr))) {
    Write-Host "==> 0/4 Fetching Windows third-party dependencies (VST3 SDK, WebView2, headers)"
    Invoke-Checked "fetch-deps" { & (Join-Path $PSScriptRoot "fetch-deps.ps1") }
}

Write-Host "==> 1/4 Building V8 JS engine staticlib (Rust)"
Invoke-Checked "cargo build" { & cargo build --release --manifest-path Windows/jsengine-v8/Cargo.toml }

if (Test-Path "$root\Windows\ui\package.json") {
    if (-not (Test-Path "$root\Windows\ui\node_modules")) {
        Write-Host "==> 2a/4 Installing Studio UI npm packages"
        Invoke-Checked "npm ci" { & npm ci --prefix Windows/ui }
    }
    Write-Host "==> 2/4 Building Studio UI bundle (Vite + React + @ui-sdk/react)"
    Invoke-Checked "Studio UI build" { & npm run build --prefix Windows/ui }
}

Write-Host "==> 3/4 Configuring & building uprender.exe, up_win_tests.exe, UniversalPlugin.vst3, and validator.exe"
Invoke-Checked "cmake configure" { & cmake -S Windows -B build/win-cmake -G "Visual Studio 17 2022" -A x64 }
Invoke-Checked "cmake build" { & cmake --build build/win-cmake --config Release --target uprender up_win_tests UniversalPlugin validator -j }

$vst3 = "$root\build\win-cmake\VST3\Release\UniversalPlugin.vst3"
$validator = "$root\build\win-cmake\bin\Release\validator.exe"
Write-Host "==> 4/4 Running Steinberg VST3 validator"
Invoke-Checked "VST3 validator" { & $validator $vst3 }

Write-Host ""
Write-Host "Build & validation succeeded!"
Write-Host "  VST3 bundle: $vst3"
Write-Host "  Run Windows\install.ps1 (as Administrator) to copy into C:\Program Files\Common Files\VST3\"
