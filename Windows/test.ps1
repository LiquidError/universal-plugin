# Windows test runner equivalent of tests/run.sh
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

New-Item -ItemType Directory -Force -Path "$root\tests\out\media" | Out-Null

$uprender = "$root\build\uprender.exe"
if (-not (Test-Path $uprender)) {
    Write-Error "Missing $uprender - build it first."
    exit 1
}

$pass = 0
$fail = 0

# A program that can't be started leaves $LASTEXITCODE as it was, so it is set to a failure first.
function Invoke-Suite {
    param([scriptblock]$Cmd)
    $global:LASTEXITCODE = 1
    & $Cmd
    if ($LASTEXITCODE -ne 0) { $script:fail++ }
}

function Run-UprenderTest {
    param([string]$File, [string]$ArgLine, [int]$WantExit = 0)
    $argList = @($File)
    if ($ArgLine.Trim().Length -gt 0) {
        # Simple shell-like split preserving quoted strings
        $matches = [regex]::Matches($ArgLine, '(?:"([^"]*)")|(\S+)')
        foreach ($m in $matches) {
            if ($m.Groups[1].Success) { $argList += $m.Groups[1].Value }
            else { $argList += $m.Groups[2].Value }
        }
    }
    $out = & $uprender @argList 2>&1
    $got = $LASTEXITCODE
    if ($got -eq $WantExit) {
        $script:pass++
        Write-Host "PASS  $File"
    } else {
        $script:fail++
        Write-Host "FAIL  $File  (exit $got, wanted $WantExit)"
        $out | ForEach-Object { Write-Host "      $_" }
    }
}

Write-Host "==> Running tests/dsp/*.js"
Get-ChildItem "$root\tests\dsp\*.js" | Sort-Object Name | ForEach-Object {
    $rel = "tests/dsp/$($_.Name)"
    $lines = Get-Content $_.FullName
    $argLine = ""
    $want = 0
    foreach ($l in $lines) {
        if (-not $argLine -and $l -match '@uprender:\s*(.+)$') { $argLine = $Matches[1].Trim() }
        if ($l -match '@expect-exit:\s*(\d+)') { $want = [int]$Matches[1] }
    }
    Run-UprenderTest -File $rel -ArgLine $argLine -WantExit $want
}

Write-Host "==> Running bundled examples"
Get-ChildItem "$root\Extension\Resources\default-library\examples\*.js" | Sort-Object Name | ForEach-Object {
    $rel = "Extension/Resources/default-library/examples/$($_.Name)"
    if ($_.Name -match '^(05|10|11)-') {
        $argLine = "--blocks 50"
    } else {
        $argLine = "--midi 0:903C64 --blocks 200 --expect-rms 0:0.01:1"
    }
    Run-UprenderTest -File $rel -ArgLine $argLine -WantExit 0
}

Write-Host "==> Running empty-library starters"
Run-UprenderTest -File "Extension/Resources/empty-library/new-sound.js" -ArgLine "--library none --blocks 50 --expect-rms 0:0.05:1"
Run-UprenderTest -File "Extension/Resources/empty-library/new-synth.js" -ArgLine "--library none --midi 0:903C64 --blocks 200 --expect-rms 0:0.01:1"
Run-UprenderTest -File "Extension/Resources/empty-library/new-effect.js" -ArgLine "--library none --input sine --blocks 50 --expect-rms 0:0.1:1"

Write-Host "==> uprender: $pass passed, $fail failed"

Write-Host "==> JS runtime tests (node --test)"
Invoke-Suite { & node --test (Get-ChildItem "$root\tests\js" -Filter *.test.js).FullName }

$presetTest = "$root\Windows\tests\test_presets.mjs"
if (Test-Path $presetTest) {
    Write-Host "==> Inspiration Gallery preset DSP tests (test_presets.mjs)"
    Invoke-Suite { & node $presetTest }
}

$canvasTest = "$root\Windows\tests\test_canvas_dsp.mjs"
if (Test-Path $canvasTest) {
    Write-Host "==> Sound Canvas DSP & Cycles compiler tests (test_canvas_dsp.mjs)"
    Invoke-Suite { & node $canvasTest }
}

Write-Host "==> Audio engine tests (cargo test)"
# One at a time: each engine has a top-priority thread, and with few cores several of them starve the rest.
Invoke-Suite { & cargo test --release --manifest-path "$root\Windows\jsengine-v8\Cargo.toml" -- --test-threads=1 }

$winTests = "$root\build\up_win_tests.exe"
if (Test-Path $winTests) {
    Write-Host "==> Native Windows C++ module tests (up_win_tests.exe)"
    Invoke-Suite { & $winTests }
} else {
    Write-Error "Missing $winTests - build up_win_tests target first."
    $fail++
}

$mcpTest = "$root\Windows\tests\test_mcp.py"
if (Test-Path $mcpTest) {
    Write-Host "==> MCP server unit tests (test_mcp.py)"
    Invoke-Suite { & python $mcpTest }
}

if ($fail -ne 0) { exit 1 }
exit 0
