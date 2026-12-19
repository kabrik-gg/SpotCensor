param(
    [switch]$SkipLyricsPlus,
    [switch]$IncludeSpicyLyrics,
    [switch]$Skip404Lyrics,
    [switch]$SkipBuild,
    [string]$SpicyLyricsRef = "main",
    [string]$Lyrics404Ref = "main"
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $Root 'installer\components.ps1')
$ReleaseExe = Join-Path $Root "target\release\SpotCensor.exe"
$LocalAppDir = Join-Path $env:LOCALAPPDATA "SpotCensor"
$InstalledExe = Join-Path $LocalAppDir "SpotCensor.exe"
$ExtSrc = Join-Path $Root "extension\spotcensor.js"
$WaveExtSrc = Join-Path $Root "extension\spotcensor-wave.js"

$SpotifyAppsDir = Join-Path $env:APPDATA "Spotify\Apps"
$XpuiSpa = Join-Path $SpotifyAppsDir "xpui.spa"
$XpuiBackup = Join-Path $LocalAppDir "xpui.spa.pre-spicetify.bak"

Write-Host "[SpotCensor] Installing..." -ForegroundColor Cyan
if (!(Test-Path -LiteralPath (Join-Path $env:APPDATA 'Spotify\prefs') -PathType Leaf)) {
    throw 'Open desktop Spotify, wait for it to load, then close it and retry installation.'
}

if (-not $SkipBuild -or -not (Test-Path $ReleaseExe)) {
    Write-Host "[SpotCensor] Building release binary..."
    Push-Location $Root
    try {
        cargo build --release --locked
        if ($LASTEXITCODE -ne 0) {
            throw "cargo build --release --locked failed with exit code $LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }
}

Get-Process -Name "SpotCensor" -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 400

New-Item -ItemType Directory -Force -Path $LocalAppDir | Out-Null
Copy-Item $ReleaseExe $InstalledExe -Force
$repairDir = Join-Path $LocalAppDir 'extension'
New-Item -ItemType Directory -Path $repairDir -Force | Out-Null
Copy-Item -LiteralPath $ExtSrc,$WaveExtSrc -Destination $repairDir -Force
Write-Host "[SpotCensor] Deployed $InstalledExe"

if (Test-Path $XpuiSpa) {
    Copy-Item $XpuiSpa $XpuiBackup -Force
    Write-Host "[SpotCensor] Backed up xpui.spa to $XpuiBackup"
}

function Find-Spicetify {
    $cmd = Get-Command "spicetify" -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $localExe = Join-Path $env:LOCALAPPDATA "spicetify\spicetify.exe"
    if (Test-Path $localExe) { return $localExe }
    $roamingExe = Join-Path $env:APPDATA "spicetify\spicetify.exe"
    if (Test-Path $roamingExe) { return $roamingExe }
    return $null
}

$SpicetifyBin = Find-Spicetify
if (-not $SpicetifyBin) {
    Write-Host "[SpotCensor] Spicetify CLI not found. Installing official Spicetify release..." -ForegroundColor Yellow
    $spicetifyFolder = Join-Path $env:LOCALAPPDATA "spicetify"
    New-Item -ItemType Directory -Force -Path $spicetifyFolder | Out-Null

    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "AMD64") { "x64" } elseif ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "x32" }
    $latest = Invoke-RestMethod -Uri "https://api.github.com/repos/spicetify/cli/releases/latest" -Headers @{ "User-Agent" = "SpotCensor-Installer" }
    $ver = $latest.tag_name -replace "^v", ""
    $zipUrl = "https://github.com/spicetify/cli/releases/download/v$ver/spicetify-$ver-windows-$arch.zip"
    $zipPath = Join-Path ([System.IO.Path]::GetTempPath()) "spicetify-$ver.zip"

    Write-Host "[SpotCensor] Downloading Spicetify v$ver ($arch)..."
    Invoke-WebRequest -Uri $zipUrl -UseBasicParsing -OutFile $zipPath
    Expand-Archive -Path $zipPath -DestinationPath $spicetifyFolder -Force
    Remove-Item $zipPath -Force -ErrorAction SilentlyContinue

    $userPath = [Environment]::GetEnvironmentVariable("PATH", [EnvironmentVariableTarget]::User)
    $userParts = @()
    if (-not [string]::IsNullOrWhiteSpace($userPath)) {
        $userParts = $userPath -split ";" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    }
    if ($userParts -notcontains $spicetifyFolder) {
        [Environment]::SetEnvironmentVariable("PATH", (($userParts + $spicetifyFolder) -join ";"), [EnvironmentVariableTarget]::User)
    }
    if (($env:PATH -split ";") -notcontains $spicetifyFolder) {
        $env:PATH = "$env:PATH;$spicetifyFolder"
    }

    $SpicetifyBin = Find-Spicetify
    if (-not $SpicetifyBin) {
        throw "Failed to install or locate spicetify.exe"
    }
}

$SpicetifyDataDir = Join-Path $env:APPDATA "spicetify"
$SpicetifyExtDir = Join-Path $SpicetifyDataDir "Extensions"
$SpicetifyCustomAppsDir = Join-Path $SpicetifyDataDir "CustomApps"
$SpicetifyBackupDir = Join-Path $SpicetifyDataDir "Backup"
New-Item -ItemType Directory -Force -Path $SpicetifyExtDir | Out-Null
New-Item -ItemType Directory -Force -Path $SpicetifyCustomAppsDir | Out-Null
if (-not (Test-Path $ExtSrc) -or -not (Test-Path $WaveExtSrc)) {
    throw "Missing SpotCensor extension files in $Root\extension"
}
$patch = Start-Process -FilePath $InstalledExe -ArgumentList '--provision-extensions' -WindowStyle Hidden -Wait -PassThru
if ($patch.ExitCode -ne 0) { throw 'SpotCensor could not provision Spotify extensions.' }

if ($IncludeSpicyLyrics) {
    Write-Host "[SpotCensor] Downloading Spicy Lyrics ($SpicyLyricsRef)..."
    if ($SpicyLyricsRef -eq "main") {
        Write-Warning "[SpotCensor] Using floating 'main' ref for Spicy Lyrics; pass -SpicyLyricsRef <commit> to pin."
    }
    $spicyTarget = Join-Path $SpicetifyExtDir "spicy-lyrics.mjs"
    if (!(Test-Path -LiteralPath $spicyTarget)) {
        Invoke-WebRequest -Uri "https://raw.githubusercontent.com/Spikerko/spicy-lyrics/$SpicyLyricsRef/builds/spicy-lyrics.mjs" -UseBasicParsing -OutFile $spicyTarget
    }
    Write-Host "[SpotCensor] Installed Spicy Lyrics to $spicyTarget"
}

if (-not $Skip404Lyrics -and !(Test-Path -LiteralPath (Join-Path $SpicetifyCustomAppsDir '404Lyrics'))) {
    Write-Host "[SpotCensor] Downloading 404Lyrics ($Lyrics404Ref)..."
    if ($Lyrics404Ref -eq "main") {
        Write-Warning "[SpotCensor] Using floating 'main' ref for 404Lyrics; pass -Lyrics404Ref <commit> to pin."
    }
    $zip404 = Join-Path ([System.IO.Path]::GetTempPath()) "404Lyrics-main.zip"
    $tmpExtract404 = Join-Path ([System.IO.Path]::GetTempPath()) "404Lyrics-extract"
    $dest404 = Join-Path $SpicetifyCustomAppsDir "404Lyrics"
    if (Test-Path $tmpExtract404) { Remove-Item $tmpExtract404 -Recurse -Force }
    $archiveUrl = if ($Lyrics404Ref -eq "main") {
        "https://github.com/Chrisss666/404Lyrics/archive/refs/heads/main.zip"
    } else {
        "https://github.com/Chrisss666/404Lyrics/archive/$Lyrics404Ref.zip"
    }
    Invoke-WebRequest -Uri $archiveUrl -UseBasicParsing -OutFile $zip404
    Expand-Archive -Path $zip404 -DestinationPath $tmpExtract404 -Force
    $inner404 = Join-Path $tmpExtract404 "404Lyrics-main"
    if (-not (Test-Path $inner404)) {
        $inner404 = (Get-ChildItem $tmpExtract404 -Directory | Select-Object -First 1).FullName
    }
    Move-Item -Path $inner404 -Destination $dest404 -Force
    Remove-Item $zip404 -Force -ErrorAction SilentlyContinue
    Remove-Item $tmpExtract404 -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "[SpotCensor] Installed 404Lyrics to $dest404"
}

# Close Spotify cleanly if running before patching xpui.spa
$spotifyRunning = Get-Process -Name "Spotify" -ErrorAction SilentlyContinue
if ($spotifyRunning) {
    Write-Host "[SpotCensor] Closing Spotify before applying Spicetify patch..."
    $spotifyRunning | Stop-Process -Force
    Start-Sleep -Milliseconds 800
}

try {
    $ErrorActionPreference = "Continue"

    foreach ($extName in @("spotcensor.js", "spotcensor-wave.js")) {
        & $SpicetifyBin config extensions $extName
        if ($LASTEXITCODE -ne 0) {
            throw "spicetify config extensions $extName failed"
        }
    }

    if ($IncludeSpicyLyrics) { Enable-SpotComponent extensions spicy-lyrics.mjs }
    if (!$SkipLyricsPlus) { Enable-SpotComponent custom_apps lyrics-plus }
    if (!$Skip404Lyrics) { Enable-SpotComponent custom_apps 404Lyrics }


    $hasBackup = (Test-Path $SpicetifyBackupDir) -and ((Get-ChildItem $SpicetifyBackupDir -ErrorAction SilentlyContinue | Measure-Object).Count -gt 0)
    if ((Test-Path $XpuiSpa) -or (-not $hasBackup)) {
        & $SpicetifyBin -n backup apply
    } else {
        & $SpicetifyBin -n apply
    }
    if ($LASTEXITCODE -ne 0) {
        throw "spicetify apply failed with exit code $LASTEXITCODE"
    }
} catch {
    $ErrorActionPreference = "Stop"
    Write-Warning "[SpotCensor] Spicetify apply failed: $_"
    if (Test-Path $XpuiBackup) {
        Copy-Item $XpuiBackup $XpuiSpa -Force
        Write-Warning "[SpotCensor] Restored pre-spicetify xpui.spa backup."
    }
    throw
} finally {
    $ErrorActionPreference = "Stop"
}

$RunKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
Set-ItemProperty -Path $RunKey -Name "SpotCensor" -Value "`"$InstalledExe`"" -Type String
Write-Host "[SpotCensor] Enabled Windows autostart for `"$InstalledExe`""

Write-Host "[SpotCensor] Launching SpotCensor.exe..." -ForegroundColor Green
Start-Process -FilePath $InstalledExe
Write-Host "[SpotCensor] Installation complete!" -ForegroundColor Green
