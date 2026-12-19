param(
    [switch]$PurgeData,
    [switch]$RemoveLyricsApps
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot 'installer\components.ps1')
Write-Host "[SpotCensor] Uninstalling..." -ForegroundColor Cyan

Get-Process -Name "SpotCensor" -ErrorAction SilentlyContinue | Stop-Process -Force
Get-Process -Name "Spotify" -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 400

$RunKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
if (Get-ItemProperty -Path $RunKey -Name "SpotCensor" -ErrorAction SilentlyContinue) {
    Remove-ItemProperty -Path $RunKey -Name "SpotCensor" -Force
    Write-Host "[SpotCensor] Removed Windows autostart entry."
}

$SpicetifyBin = $null
$cmd = Get-Command "spicetify" -ErrorAction SilentlyContinue
if ($cmd) {
    $SpicetifyBin = $cmd.Source
} elseif (Test-Path (Join-Path $env:LOCALAPPDATA "spicetify\spicetify.exe")) {
    $SpicetifyBin = Join-Path $env:LOCALAPPDATA "spicetify\spicetify.exe"
} elseif (Test-Path (Join-Path $env:APPDATA "spicetify\spicetify.exe")) {
    $SpicetifyBin = Join-Path $env:APPDATA "spicetify\spicetify.exe"
}

$ExtDir = Join-Path $env:APPDATA "spicetify\Extensions"
if ($SpicetifyBin) {
    $ErrorActionPreference = "Continue"
    & $SpicetifyBin config extensions spotcensor.js- | Out-Null
    & $SpicetifyBin config extensions spotcensor-wave.js- | Out-Null
    if ($RemoveLyricsApps) { Undo-SpotComponents }
    & $SpicetifyBin -n apply | Out-Null
    $ErrorActionPreference = "Stop"
    Write-Host "[SpotCensor] Removed extensions from Spicetify config and re-applied."
}
foreach ($extName in @("spotcensor.js", "spotcensor-wave.js")) {
    $ExtTarget = Join-Path $ExtDir $extName
    if (Test-Path $ExtTarget) {
        Remove-Item $ExtTarget -Force
    }
}

$LocalAppDir = Join-Path $env:LOCALAPPDATA "SpotCensor"
$InstalledExe = Join-Path $LocalAppDir "SpotCensor.exe"
if (Test-Path $InstalledExe) {
    Remove-Item $InstalledExe -Force
}
$InstalledExtDir = Join-Path $LocalAppDir "extension"
if (Test-Path -LiteralPath $InstalledExtDir) {
    Remove-Item -LiteralPath $InstalledExtDir -Recurse -Force
}
if ($PurgeData -and (Test-Path $LocalAppDir)) {
    foreach ($name in @('Automatic','Tracks','Staging','Lyrics','settings.json','stats.json','overrides.json','db_cache.json','downloaded.json','index-v1.json','ipc-key','wave.json','spotcensor.log','spotcensor.log.1','xpui.spa.pre-spicetify.bak','installer.log','components.txt')) {
        $path = Join-Path $LocalAppDir $name
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
    }
    Write-Host "[SpotCensor] Cache removed. Personal files in Custom preserved."
} else {
    Write-Host "[SpotCensor] Data preserved at $LocalAppDir (use -PurgeData to remove)."
}

Write-Host "[SpotCensor] Uninstall complete." -ForegroundColor Green
