# Builds the release binaries, stages them, compiles the Inno Setup
# installer and packs the portable ZIP into ..\dist.
# Requires: Rust (rust-toolchain.toml pins the gnullvm toolchain) and
# Inno Setup 6 (ISCC.exe) for the installer.
param(
    [string]$Version = "0.1.0"
)

$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$stage = Join-Path $PSScriptRoot "stage"
$dist = Join-Path $root "dist"

Write-Host "==> cargo build --release"
Push-Location $root
try {
    cargo build --release
    if ($LASTEXITCODE -ne 0) { throw "cargo build failed" }

    Write-Host "==> staging binaries"
    New-Item -ItemType Directory -Force -Path $stage, $dist | Out-Null
    Copy-Item (Join-Path $root "target\release\rx-app.exe") $stage -Force
    Copy-Item (Join-Path $root "target\release\rx-mcp.exe") $stage -Force
    $loader = Get-ChildItem (Join-Path $root "target\release\build\webview2-com-sys") -Recurse -Filter "WebView2Loader.dll" |
        Where-Object { $_.FullName -match "\\x64\\" } |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1
    if (-not $loader) { throw "WebView2Loader.dll (x64) not found in build output" }
    Copy-Item $loader.FullName $stage -Force
    Copy-Item (Join-Path $PSScriptRoot "download-ffmpeg.ps1") $stage -Force

    Write-Host "==> portable zip"
    $zipName = "XRplorer-v$Version-windows-x64.zip"
    $zipPath = Join-Path $dist $zipName
    if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
    Compress-Archive -Path (Join-Path $stage "rx-app.exe"), (Join-Path $stage "rx-mcp.exe"), (Join-Path $stage "WebView2Loader.dll") -DestinationPath $zipPath

    Write-Host "==> Inno Setup"
    $iscc = @(
        "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
        "C:\Program Files\Inno Setup 6\ISCC.exe",
        (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe")
    ) | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $iscc) { throw "ISCC.exe (Inno Setup 6) not found - install it from https://jrsoftware.org/isdl.php" }
    & $iscc (Join-Path $PSScriptRoot "XRplorer.iss")
    if ($LASTEXITCODE -ne 0) { throw "Inno Setup compile failed" }

    Write-Host "==> checksums"
    $hashLines = Get-ChildItem $dist -File | Where-Object { $_.Name -ne "SHA256SUMS.txt" } | ForEach-Object {
        $h = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower()
        "$h  $($_.Name)"
    }
    $hashLines | Set-Content (Join-Path $dist "SHA256SUMS.txt") -Encoding ascii

    Write-Host "`nDone:"
    Get-ChildItem $dist | Select-Object Name, @{N = "MB"; E = { [math]::Round($_.Length / 1MB, 1) } } | Format-Table -AutoSize
}
finally {
    Pop-Location
}
