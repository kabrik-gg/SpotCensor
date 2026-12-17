$ErrorActionPreference = "SilentlyContinue"
. (Join-Path $PSScriptRoot 'components.ps1')
Get-Process -Name "SpotCensor" | Stop-Process -Force
Get-Process -Name "Spotify" | Stop-Process -Force
Start-Sleep -Milliseconds 500

$SpicetifyBin = Join-Path $env:LOCALAPPDATA "spicetify\spicetify.exe"
if (-not (Test-Path $SpicetifyBin)) {
    $cmd = Get-Command "spicetify" -ErrorAction SilentlyContinue
    if ($cmd) { $SpicetifyBin = $cmd.Source } else { $SpicetifyBin = $null }
}

if ($SpicetifyBin) {
    & $SpicetifyBin config extensions spotcensor.js- | Out-Null
    & $SpicetifyBin config extensions spotcensor-wave.js- | Out-Null
    Undo-SpotComponents
    & $SpicetifyBin -n apply | Out-Null
}

foreach ($extName in @("spotcensor.js", "spotcensor-wave.js")) {
    $ExtTarget = Join-Path $env:APPDATA "spicetify\Extensions\$extName"
    if (Test-Path $ExtTarget) { Remove-Item $ExtTarget -Force }
}
