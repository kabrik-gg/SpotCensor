# Track only registrations added by this installation. Never remove shared app folders.
$ComponentLog = Join-Path $env:LOCALAPPDATA 'SpotCensor\components.txt'
function Enable-SpotComponent([string]$Group, [string]$Name) {
    $ini = Join-Path $env:APPDATA 'spicetify\config-xpui.ini'
    $known = Test-Path -LiteralPath $ini
    if ($known) {
        $setting = Get-Content -LiteralPath $ini | Where-Object { $_ -match "^\s*$Group\s*=" }
        foreach ($line in $setting) {
            if ((($line -split '=', 2)[1].Trim() -split '\s*\|\s*') -contains $Name) { return }
        }
    }
    & $SpicetifyBin config $Group $Name | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Cannot enable $Name" }
    if ($known) {
        New-Item -ItemType Directory -Force -Path (Split-Path $ComponentLog) | Out-Null
        Add-Content -LiteralPath $ComponentLog -Value "$Group $Name" -Encoding ASCII
    }
}
function Undo-SpotComponents {
    if (!(Test-Path -LiteralPath $ComponentLog)) { return }
    $failed = $false
    foreach ($entry in (Get-Content -LiteralPath $ComponentLog | Sort-Object -Unique)) {
        if ($entry -notin @('custom_apps 404Lyrics','custom_apps lyrics-plus','extensions spicy-lyrics.mjs')) { continue }
        $group, $name = $entry -split ' '
        & $SpicetifyBin config $group "$name-" | Out-Null
        if ($LASTEXITCODE -ne 0) { $failed = $true }
    }
    if (!$failed) { Remove-Item -LiteralPath $ComponentLog -Force }
}
