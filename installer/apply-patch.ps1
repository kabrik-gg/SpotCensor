param(
    [Parameter(Mandatory = $true)]
    [string]$AppDir,
    [switch]$EnableLyricsPlus,
    [switch]$Enable404Lyrics
)

. (Join-Path $PSScriptRoot 'components.ps1')
$ErrorActionPreference = "Stop"
$LogPath = Join-Path $AppDir "installer.log"

function Write-Log {
    param([string]$Message)
    $ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    $safe = $Message
    if ($env:LOCALAPPDATA) { $safe = $safe.Replace($env:LOCALAPPDATA, "%LOCALAPPDATA%") }
    if ($env:APPDATA) { $safe = $safe.Replace($env:APPDATA, "%APPDATA%") }
    if ($AppDir) { $safe = $safe.Replace($AppDir, "%SpotCensorDir%") }
    $line = "[$ts] $safe"
    Add-Content -Path $LogPath -Value $line -Encoding UTF8
}

Set-Content -Path $LogPath -Value "" -Encoding UTF8
Write-Log "Applying SpotCensor extensions."
if ((Test-Path -LiteralPath "$env:APPDATA\Spotify\Spotify.exe") -and
    !(Test-Path -LiteralPath "$env:APPDATA\Spotify\prefs" -PathType Leaf)) {
    Write-Log "ERROR: Spotify prefs missing. Open Spotify once, close it and retry."
    exit 2
}

$SpicetifyDir = Join-Path $env:LOCALAPPDATA "spicetify"
$SpicetifyBin = Join-Path $SpicetifyDir "spicetify.exe"
if (-not (Test-Path $SpicetifyBin)) {
    $cmd = Get-Command "spicetify" -ErrorAction SilentlyContinue
    if ($cmd) {
        $SpicetifyBin = $cmd.Source
    } else {
        Write-Log "ERROR: spicetify.exe not found at $SpicetifyBin"
        exit 1
    }
}

$userPath = [Environment]::GetEnvironmentVariable("PATH", [EnvironmentVariableTarget]::User)
$userParts = @()
if (-not [string]::IsNullOrWhiteSpace($userPath)) {
    $userParts = $userPath -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
}
if ($userParts -notcontains $SpicetifyDir) {
    $newUserPath = ($userParts + $SpicetifyDir) -join ';'
    [Environment]::SetEnvironmentVariable("PATH", $newUserPath, [EnvironmentVariableTarget]::User)
    Write-Log "Added $SpicetifyDir to User PATH"
}

$SpotifyExe = Join-Path $env:APPDATA "Spotify\Spotify.exe"
if (-not (Test-Path $SpotifyExe)) {
    Write-Log "WARN: Desktop Spotify.exe not found at $SpotifyExe; skipping Spicetify patch."
    exit 0
}

$XpuiSpa = Join-Path $env:APPDATA "Spotify\Apps\xpui.spa"
$XpuiBackup = Join-Path $AppDir "xpui.spa.pre-spicetify.bak"
if (Test-Path $XpuiSpa) {
    Copy-Item $XpuiSpa $XpuiBackup -Force
    Write-Log "Backed up xpui.spa to $XpuiBackup"
}

try {
    $ErrorActionPreference = "Continue"

    $patch = Start-Process -FilePath (Join-Path $AppDir 'SpotCensor.exe') -ArgumentList '--provision-extensions' -WindowStyle Hidden -Wait -PassThru
    if ($patch.ExitCode -ne 0) { throw "SpotCensor could not provision Spotify extensions ($($patch.ExitCode))." }

    $spotifyProcs = Get-Process -Name "Spotify" -ErrorAction SilentlyContinue |
        Where-Object { $_.SessionId -eq [Diagnostics.Process]::GetCurrentProcess().SessionId -and $_.Path -eq $SpotifyExe }
    if ($spotifyProcs) {
        Write-Log "Stopping running Spotify processes..."
        $spotifyProcs | Stop-Process -Force
        Start-Sleep -Milliseconds 800
    }

    foreach ($extName in @("spotcensor.js", "spotcensor-wave.js")) {
        & $SpicetifyBin config extensions $extName *> $null
        if ($LASTEXITCODE -ne 0) { throw "spicetify config extensions $extName failed ($LASTEXITCODE)" }
    }

    if ($EnableLyricsPlus) { Enable-SpotComponent custom_apps lyrics-plus }
    $l404Src = Join-Path $AppDir 'optional\404Lyrics'
    $l404Dest = Join-Path $env:APPDATA 'spicetify\CustomApps\404Lyrics'
    if ($Enable404Lyrics -or ((Test-Path -LiteralPath $l404Src) -and (Test-Path -LiteralPath $l404Dest))) {
        New-Item -ItemType Directory -Force -Path $l404Dest | Out-Null
        Copy-Item -Path (Join-Path $l404Src '*') -Destination $l404Dest -Recurse -Force -ErrorAction Stop
        if ($Enable404Lyrics) { Enable-SpotComponent custom_apps 404Lyrics }
    }

    $SpicetifyBackupDir = Join-Path $env:APPDATA "spicetify\Backup"
    $hasBackup = (Test-Path $SpicetifyBackupDir) -and ((Get-ChildItem $SpicetifyBackupDir -ErrorAction SilentlyContinue | Measure-Object).Count -gt 0)
    if ((Test-Path $XpuiSpa) -or (-not $hasBackup)) {
        Write-Log "Running spicetify -n backup apply..."
        & $SpicetifyBin -n backup apply *> $null
    } else {
        Write-Log "Running spicetify -n apply..."
        & $SpicetifyBin -n apply *> $null
    }
    if ($LASTEXITCODE -ne 0) {
        throw "spicetify apply exited with code $LASTEXITCODE"
    }

    $XpuiDirIndex = Join-Path $env:APPDATA "Spotify\Apps\xpui\index.html"
    if ((Test-Path $XpuiDirIndex) -and (Test-Path $XpuiSpa)) {
        Remove-Item $XpuiSpa -Force -ErrorAction SilentlyContinue
    }

    Write-Log "Patch applied successfully."
} catch {
    $ErrorActionPreference = "Stop"
    Write-Log "ERROR: Spicetify patch failed."
    if (Test-Path $XpuiBackup) {
        Copy-Item $XpuiBackup $XpuiSpa -Force
        Write-Log "Restored xpui.spa from $XpuiBackup"
    }
    exit 1
}
