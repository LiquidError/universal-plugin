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

Write-Host "==> 0/4 Checking Windows third-party dependencies (VST3 SDK, WebView2, headers)"
& (Join-Path $PSScriptRoot "fetch-deps.ps1")

Write-Host "==> 1/4 Building V8 JS engine staticlib (Rust)"
Invoke-Checked "cargo build" { & cargo build --release --manifest-path Windows/jsengine-v8/Cargo.toml }

if (Test-Path "$root\Windows\ui\package.json") {
    # Installed again when package-lock.json differs from the one the installed packages came from
    $lockHash = (Get-FileHash -Algorithm SHA256 "$root\Windows\ui\package-lock.json").Hash
    $stamp = "$root\Windows\ui\node_modules\.package-lock.sha256"
    $installed = if (Test-Path $stamp) { (Get-Content -Raw $stamp).Trim() } else { "" }
    if (-not (Test-Path "$root\Windows\ui\node_modules") -or $installed -ne $lockHash) {
        Write-Host "==> 2a/4 Installing Studio UI npm packages"
        Invoke-Checked "npm ci" { & npm ci --prefix Windows/ui }
        Set-Content -NoNewline -Path $stamp -Value $lockHash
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
