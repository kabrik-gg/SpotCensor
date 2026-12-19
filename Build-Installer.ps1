param(
    [string]$VendorBundle = (Join-Path $PSScriptRoot 'installer\bundle'),
    [string]$OutputDirectory = $PSScriptRoot
)

$ErrorActionPreference = "Stop"

$cargoCandidates = @()
if ($env:CARGO_HOME) {
    $cargoCandidates += (Join-Path $env:CARGO_HOME "bin\cargo.exe")
}
$cargoCandidates += (Join-Path $env:USERPROFILE ".cargo\bin\cargo.exe")

$cargoExe = $null
$cargoCmd = Get-Command cargo.exe -ErrorAction SilentlyContinue
if ($cargoCmd) {
    $cargoExe = $cargoCmd.Source
} else {
    foreach ($candidate in $cargoCandidates) {
        if ($candidate -and (Test-Path $candidate)) {
            $cargoExe = $candidate
            break
        }
    }
}
if (-not $cargoExe) {
    throw "cargo.exe not found"
}

$cargoBin = Split-Path -Parent $cargoExe
if (($env:PATH -split ";") -notcontains $cargoBin) {
    $env:PATH = "$cargoBin;$env:PATH"
}

$mingwCandidates = @()
if ($env:CARGO_HOME) {
    $mingwCandidates += (Join-Path (Split-Path -Parent $env:CARGO_HOME) "mingw64\bin")
}
$mingwCandidates += (Join-Path (Split-Path -Parent (Split-Path -Parent $cargoBin)) "mingw64\bin")
foreach ($mingwBin in $mingwCandidates) {
    if ($mingwBin -and (Test-Path $mingwBin)) {
        if (($env:PATH -split ";") -notcontains $mingwBin) {
            $env:PATH = "$mingwBin;$env:PATH"
        }
        break
    }
}

$version = $null
$cargoToml = Join-Path $PSScriptRoot "Cargo.toml"
if (Test-Path $cargoToml) {
    $match = Select-String -Path $cargoToml -Pattern '^\s*version\s*=\s*"([^"]+)"' | Select-Object -First 1
    if ($match -and $match.Matches[0].Groups[1].Value) {
        $version = $match.Matches[0].Groups[1].Value.Trim()
    }
}
if (!$version) { throw "Missing Cargo version" }
$numericVersion = ($version -split '[-+]')[0]

Write-Host "[Build] Building SpotCensor $version (release)..." -ForegroundColor Cyan
Push-Location $PSScriptRoot
try {
    & $cargoExe build --release --locked
    if ($LASTEXITCODE -ne 0) {
        throw "cargo build --release --locked failed ($LASTEXITCODE)"
    }
} finally {
    Pop-Location
}
# Only these vendor files are copied. The user's Spicetify profile is never a build input.
$bundleDir = Join-Path $PSScriptRoot ("target\installer-" + [guid]::NewGuid().ToString("N"))
$allowed = @(
    'spicetify/spicetify.exe',
    'spicetify/css-map.json',
    'spicetify/jsHelper/expFeatures.js',
    'spicetify/jsHelper/homeConfig.js',
    'spicetify/jsHelper/sidebarConfig.js',
    'spicetify/jsHelper/spicetifyWrapper.js',
    'spicetify/Themes/SpicetifyDefault/color.ini',
    'spicetify/Themes/SpicetifyDefault/user.css',
    'spicetify/CustomApps/lyrics-plus/conversion.png',
    'spicetify/CustomApps/lyrics-plus/genius.png',
    'spicetify/CustomApps/lyrics-plus/index.js',
    'spicetify/CustomApps/lyrics-plus/kara.png',
    'spicetify/CustomApps/lyrics-plus/lockin.png',
    'spicetify/CustomApps/lyrics-plus/Lyricsfile.js',
    'spicetify/CustomApps/lyrics-plus/manifest.json',
    'spicetify/CustomApps/lyrics-plus/OptionsMenu.js',
    'spicetify/CustomApps/lyrics-plus/Pages.js',
    'spicetify/CustomApps/lyrics-plus/PlaybarButton.js',
    'spicetify/CustomApps/lyrics-plus/ProviderGenius.js',
    'spicetify/CustomApps/lyrics-plus/ProviderLRCLIB.js',
    'spicetify/CustomApps/lyrics-plus/ProviderLRCRed.js',
    'spicetify/CustomApps/lyrics-plus/ProviderNetease.js',
    'spicetify/CustomApps/lyrics-plus/Providers.js',
    'spicetify/CustomApps/lyrics-plus/search.png',
    'spicetify/CustomApps/lyrics-plus/Settings.js',
    'spicetify/CustomApps/lyrics-plus/style.css',
    'spicetify/CustomApps/lyrics-plus/TabBar.js',
    'spicetify/CustomApps/lyrics-plus/Translator.js',
    'spicetify/CustomApps/lyrics-plus/Utils.js',
    '404Lyrics/extension.js',
    '404Lyrics/index.js',
    '404Lyrics/LICENSE',
    '404Lyrics/manifest.json',
    '404Lyrics/sidebar-lyrics.js',
    '404Lyrics/src/colors.js',
    '404Lyrics/src/net.js',
    '404Lyrics/src/player.js',
    '404Lyrics/src/providers.js',
    '404Lyrics/src/settings.js',
    '404Lyrics/src/sharecard.js',
    '404Lyrics/src/sync.js',
    '404Lyrics/src/translate.js',
    '404Lyrics/src/ui.js',
    '404Lyrics/src/visualizer.js',
    '404Lyrics/style.css'
)
$sourceRoot = (Resolve-Path -LiteralPath $VendorBundle).Path
if ((Get-Item -LiteralPath $sourceRoot -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'Vendor bundle must be a real directory.'
}
try {
    foreach ($name in $allowed) {
        $source = Join-Path $sourceRoot $name
        $item = Get-Item -LiteralPath $source -Force
        if ($item.PSIsContainer) { throw "Expected a vendor file: $name" }
        for ($entry = $item; $entry.FullName -ne $sourceRoot;) {
            if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "Vendor file traverses a reparse point: $name"
            }
            $entry = Get-Item -LiteralPath (Split-Path -Parent $entry.FullName) -Force
        }
        $target = Join-Path $bundleDir $name
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
        Copy-Item -LiteralPath $source -Destination $target
    }
    Write-Host "[Build] Staged $($allowed.Count) vendor files from the build bundle."

    $iscc = $null
    $isccCmd = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    if ($isccCmd) {
        $iscc = $isccCmd.Source
    } else {
        foreach ($candidate in @(
            "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
            "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
            "C:\Program Files\Inno Setup 6\ISCC.exe"
        )) {
            if ($candidate -and (Test-Path $candidate)) {
                $iscc = $candidate
                break
            }
        }
    }
    if (-not $iscc) {
        throw "ISCC.exe (Inno Setup 6) not found"
    }

    $issPath = Join-Path $PSScriptRoot "installer\SpotCensor.iss"
    # Ensure SpotCensor.iss has UTF-8 BOM so Inno Setup parses Cyrillic messages cleanly
    $issBytes = [System.IO.File]::ReadAllBytes($issPath)
    if ($issBytes.Length -lt 3 -or $issBytes[0] -ne 0xEF -or $issBytes[1] -ne 0xBB -or $issBytes[2] -ne 0xBF) {
        $text = [System.Text.Encoding]::UTF8.GetString($issBytes)
        [System.IO.File]::WriteAllText($issPath, $text, [System.Text.UTF8Encoding]::new($true))
    }

    Write-Host "[Build] Compiling installer with $iscc..." -ForegroundColor Cyan
    New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
    $OutputDirectory = (Resolve-Path -LiteralPath $OutputDirectory).Path
    & $iscc "/O$OutputDirectory" "/DSpotBundle=$BundleDir" "/DMyAppVersion=$version" "/DMyAppNumericVersion=$numericVersion" $issPath
    if ($LASTEXITCODE -ne 0) {
        throw "ISCC.exe failed ($LASTEXITCODE)"
    }
} finally {
    if (Test-Path -LiteralPath $bundleDir) {
        Remove-Item -LiteralPath $bundleDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$setupExe = Join-Path $OutputDirectory "SpotCensor_Setup_$version.exe"
if (-not (Test-Path $setupExe)) {
    throw "Output installer missing: $setupExe"
}

$item = Get-Item $setupExe
$sizeMb = [math]::Round($item.Length / 1MB, 2)
$hash = (Get-FileHash $setupExe -Algorithm SHA256).Hash
Write-Host "Done! Installer: $($item.FullName)" -ForegroundColor Green
Write-Host "Size: $sizeMb MB ($($item.Length) bytes)"
Write-Host "SHA256: $hash"
