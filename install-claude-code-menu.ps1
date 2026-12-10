param(
    [switch]$Uninstall,
    [string]$Label = "Ouvrir dans Claude Code"
)

$ErrorActionPreference = "Stop"

$installDir = Join-Path $env:LOCALAPPDATA "claude-code-context-menu"
$sourceVbs  = Join-Path $PSScriptRoot "open-in-claude-code.vbs"
$targetVbs  = Join-Path $installDir "open-in-claude-code.vbs"
$targetIco  = Join-Path $installDir "claude.ico"

$entries = @(
    @{ Key = "HKCU:\Software\Classes\Directory\shell\OpenInClaudeCode";            Arg = "%1\." },
    @{ Key = "HKCU:\Software\Classes\Directory\Background\shell\OpenInClaudeCode"; Arg = "%V\." },
    @{ Key = "HKCU:\Software\Classes\Drive\shell\OpenInClaudeCode";                Arg = "%V\." }
)

if ($Uninstall) {
    foreach ($entry in $entries) {
        if (Test-Path $entry.Key) {
            Remove-Item -Path $entry.Key -Recurse -Force
        }
    }
    if (Test-Path -LiteralPath $installDir) {
        try {
            Remove-Item -LiteralPath $installDir -Recurse -Force -ErrorAction Stop
        } catch {
            Write-Warning "Impossible de supprimer completement $installDir : $($_.Exception.Message)"
        }
    }
    Write-Host "Raccourci 'Ouvrir dans Claude Code' desinstalle proprement." -ForegroundColor Yellow
    return
}

if (-not (Test-Path -LiteralPath $sourceVbs)) {
    throw "Lanceur introuvable : $sourceVbs"
}

function Build-MultiPngIco {
    param(
        [Parameter(Mandatory)][string]$AssetsDir,
        [Parameter(Mandatory)][string]$OutputPath
    )

    $sizes = @(16, 20, 24, 32, 48, 64, 256)
    $images = New-Object System.Collections.ArrayList

    foreach ($sz in $sizes) {
        $candidates = @(
            (Join-Path $AssetsDir "Square44x44Logo.targetsize-${sz}_altform-unplated.png"),
            (Join-Path $AssetsDir "Square44x44Logo.targetsize-${sz}.png")
        )
        $pngPath = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
        if ($pngPath) {
            $bytes = [System.IO.File]::ReadAllBytes($pngPath)
            [void]$images.Add(@{ Size = $sz; Bytes = $bytes })
        }
    }

    if ($images.Count -eq 0) {
        return $false
    }

    $ms = New-Object System.IO.MemoryStream
    $bw = New-Object System.IO.BinaryWriter($ms)
    try {
        # ICONDIR header (6 bytes)
        $bw.Write([UInt16]0)
        $bw.Write([UInt16]1)
        $bw.Write([UInt16]$images.Count)

        # ICONDIRENTRY table (16 bytes per image)
        [UInt32]$offset = 6 + (16 * $images.Count)
        foreach ($img in $images) {
            $dim = if ($img.Size -ge 256) { [Byte]0 } else { [Byte]$img.Size }
            $bw.Write($dim)
            $bw.Write($dim)
            $bw.Write([Byte]0)
            $bw.Write([Byte]0)
            $bw.Write([UInt16]1)
            $bw.Write([UInt16]32)
            $bw.Write([UInt32]$img.Bytes.Length)
            $bw.Write($offset)
            $offset += [UInt32]$img.Bytes.Length
        }

        foreach ($img in $images) {
            $bw.Write($img.Bytes)
        }

        $bw.Flush()
        [System.IO.File]::WriteAllBytes($OutputPath, $ms.ToArray())
        return $true
    } finally {
        $bw.Dispose()
        $ms.Dispose()
    }
}

function Save-ExeIcon {
    param(
        [Parameter(Mandatory)][string]$ExePath,
        [Parameter(Mandatory)][string]$OutputPath
    )

    try {
        Add-Type -AssemblyName System.Drawing
        $icon = [System.Drawing.Icon]::ExtractAssociatedIcon($ExePath)
        if (-not $icon) { return $false }
        $fs = [System.IO.File]::Create($OutputPath)
        try {
            $icon.Save($fs)
        } finally {
            $fs.Dispose()
            $icon.Dispose()
        }
        return (Test-Path -LiteralPath $OutputPath)
    } catch {
        return $false
    }
}

# Verify Claude Desktop installation / claude:// protocol
$appx = Get-AppxPackage -Name "Claude" -ErrorAction SilentlyContinue | Select-Object -First 1
$squirrelDir = Join-Path $env:LOCALAPPDATA "AnthropicClaude"
$squirrelExe = @(
    (Join-Path $squirrelDir "claude.exe"),
    (Join-Path $squirrelDir "Claude.exe")
) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1

if (-not $squirrelExe -and (Test-Path -LiteralPath $squirrelDir)) {
    $squirrelExe = Get-ChildItem -LiteralPath $squirrelDir -Directory -Filter "app-*" -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending |
        ForEach-Object { Join-Path $_.FullName "claude.exe" } |
        Where-Object { Test-Path -LiteralPath $_ } |
        Select-Object -First 1
}

$hasProtocol = (Test-Path "Registry::HKEY_CLASSES_ROOT\claude") -or (Test-Path "HKCU:\Software\Classes\claude")
if (-not $hasProtocol -and -not $appx -and -not $squirrelExe) {
    throw "Claude Desktop est introuvable (protocole claude:// absent). Installe Claude Desktop avant d'executer ce script."
}
if (-not $hasProtocol) {
    Write-Warning "Le protocole claude:// n'est pas encore enregistre dans le registre. Lance Claude Desktop une fois si le raccourci ne s'ouvre pas."
}

New-Item -ItemType Directory -Path $installDir -Force | Out-Null

# Install VBScript launcher
Copy-Item -LiteralPath $sourceVbs -Destination $targetVbs -Force

# Build a local copy of Claude's icon so Windows Store / MSIX version updates never break the icon path
$iconValue = $null
if ($appx -and $appx.InstallLocation) {
    $assetsDir = Join-Path $appx.InstallLocation "Assets"
    if ((Test-Path -LiteralPath $assetsDir) -and (Build-MultiPngIco -AssetsDir $assetsDir -OutputPath $targetIco)) {
        $iconValue = "$targetIco,0"
    } else {
        $msixExe = Join-Path $appx.InstallLocation "app\claude.exe"
        $msixTray = Join-Path $appx.InstallLocation "app\resources\Tray-Win32.ico"
        if ((Test-Path -LiteralPath $msixExe) -and (Save-ExeIcon -ExePath $msixExe -OutputPath $targetIco)) {
            $iconValue = "$targetIco,0"
        } elseif (Test-Path -LiteralPath $msixTray) {
            Copy-Item -LiteralPath $msixTray -Destination $targetIco -Force
            $iconValue = "$targetIco,0"
        }
    }
}

if (-not $iconValue -and $squirrelExe) {
    if (Save-ExeIcon -ExePath $squirrelExe -OutputPath $targetIco) {
        $iconValue = "$targetIco,0"
    } else {
        $iconValue = "`"$squirrelExe`",0"
    }
}

foreach ($entry in $entries) {
    $key = $entry.Key
    $cmdKey = "$key\command"
    $cmdValue = "wscript.exe //NoLogo `"$targetVbs`" `"$($entry.Arg)`""

    New-Item -Path $key -Force | Out-Null
    Set-ItemProperty -Path $key -Name "(Default)" -Value $Label
    if ($iconValue) {
        Set-ItemProperty -Path $key -Name "Icon" -Value $iconValue
    } else {
        Remove-ItemProperty -Path $key -Name "Icon" -ErrorAction SilentlyContinue
    }

    New-Item -Path $cmdKey -Force | Out-Null
    Set-ItemProperty -Path $cmdKey -Name "(Default)" -Value $cmdValue
}

Write-Host "Raccourci '$Label' installe avec succes !" -ForegroundColor Green
Write-Host "Lanceur : $targetVbs (protocole claude://code/new?folder=...)" -ForegroundColor Green
if ($iconValue) {
    Write-Host "Icone   : $iconValue" -ForegroundColor Green
} else {
    Write-Warning "Icone Claude introuvable : le raccourci est installe sans icone."
}
