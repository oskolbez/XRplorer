# Downloads the portable ffmpeg build (gyan.dev essentials) and drops
# ffmpeg.exe next to the XRplorer executable, where the app looks for it
# before falling back to PATH. Failures are silent on purpose: ffmpeg is
# optional and the installer must never fail because of it.
param(
    [Parameter(Mandatory = $true)][string]$DestDir,
    [Parameter(Mandatory = $true)][string]$TmpDir
)

$ErrorActionPreference = "Stop"
try {
    $zip = Join-Path $TmpDir "ffmpeg.zip"
    Invoke-WebRequest -Uri "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip" -OutFile $zip -UseBasicParsing
    $extract = Join-Path $TmpDir "ffmpeg-extract"
    Expand-Archive -Path $zip -DestinationPath $extract -Force
    $ff = Get-ChildItem -Path $extract -Recurse -Filter "ffmpeg.exe" | Select-Object -First 1
    if ($ff) {
        Copy-Item $ff.FullName (Join-Path $DestDir "ffmpeg.exe") -Force
    }
}
catch {
    # Optional component: swallow every failure (offline, blocked, ...)
}
