<#
.SYNOPSIS
    Ajoute le fournisseur "IA locale" (CapetLocal) dans T3 Code sous Windows, via omp-t3 isole.
.DESCRIPTION
    Configure un environnement Oh My Pi dedie dans %LOCALAPPDATA%\CapetLocal\t3code-omp pour que
    T3 Code expose uniquement vos modeles locaux CapetLocal sous un fournisseur "IA locale" separe
    de "Oh My Pi" :
      1. Copie ia-locale-hook.cjs et ia-locale-t3.cmd dans %LOCALAPPDATA%\CapetLocal\t3code-omp\.
      2. Genere models.yml pointant vers http://127.0.0.1:8190/v1 (fournisseur ia-locale) pour
         tous les modeles du catalogue presents dans %LOCALAPPDATA%\CapetLocal\models\.
      3. Ajoute l'instance providerInstances["ia-locale"] (pilote "pi") et les favoris Muse
         Glimmer 1.5 dans settings.json de T3 Code (ecriture atomique, UTF-8 sans BOM,
         sauvegarde settings.json.bak-ia-locale, toutes les autres instances preservees).
.PARAMETER InstanceId
    Identifiant de l'instance dans T3 Code (defaut : ia-locale).
.PARAMETER DisplayName
    Nom affiche dans T3 Code (defaut : IA locale). Applique seulement a la creation.
.PARAMETER Force
    Ecrit settings.json meme si T3 Code est ouvert.
.PARAMETER NoPill
    Ignore la compilation du compagnon de barre de titre.
.PARAMETER AutoStartPill
    Lance le compagnon a chaque ouverture de session Windows (HKCU Run).
.PARAMETER Remove
    Retire l'instance "ia-locale" et ses favoris de settings.json. Ne supprime pas les modeles.
#>
[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$InstanceId = "ia-locale",
    [string]$DisplayName = "IA locale",
    [switch]$Force,
    [switch]$NoPill,
    [switch]$AutoStartPill,
    [switch]$Remove
)

$ErrorActionPreference = "Stop"
$MaxJsonDepth = 30
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

if ($InstanceId -notmatch '^[A-Za-z][A-Za-z0-9_-]{0,63}$') {
    throw "InstanceId invalide (lettre puis lettres, chiffres, _ ou -, 64 caracteres max) : $InstanceId"
}

$defaultHome = Join-Path $env:LOCALAPPDATA "CapetLocal"
$pointer = Join-Path $defaultHome "home.txt"
$capetLocalHome = if (-not [string]::IsNullOrWhiteSpace($env:CAPET_LOCAL_HOME)) {
    [System.IO.Path]::GetFullPath($env:CAPET_LOCAL_HOME.Trim().Trim('"'))
} elseif (Test-Path -LiteralPath $pointer -PathType Leaf) {
    $targetHome = [System.IO.File]::ReadAllText($pointer).Trim()
    if ($targetHome) { [System.IO.Path]::GetFullPath($targetHome) } else { $defaultHome }
} else {
    $defaultHome
}
$agentDir = Join-Path $capetLocalHome "t3code-omp"
$modelsDir = Join-Path $capetLocalHome "models"
$launcherCmd = Join-Path $agentDir "ia-locale-t3.cmd"

$t3Home = if (-not [string]::IsNullOrWhiteSpace($env:T3CODE_HOME)) {
    [System.IO.Path]::GetFullPath($env:T3CODE_HOME.Trim().Trim('"'))
} else {
    Join-Path $env:USERPROFILE ".t3"
}
$settingsPath = Join-Path (Join-Path $t3Home "userdata") "settings.json"

function Write-FileAtomic([string]$Path, [string]$Content, [string]$Backup) {
    $tmp = "$Path.tmp.$([guid]::NewGuid().ToString('N'))"
    try {
        [System.IO.File]::WriteAllText($tmp, $Content, $utf8NoBom)
        if (Test-Path -LiteralPath $Path) {
            if ([string]::IsNullOrEmpty($Backup)) {
                [System.IO.File]::Copy($tmp, $Path, $true)
                Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
            } else {
                [System.IO.File]::Replace($tmp, $Path, $Backup)
            }
        } else {
            [System.IO.File]::Move($tmp, $Path)
        }
    } finally {
        if (Test-Path -LiteralPath $tmp) {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    }
}

function Get-JsonDepth($Node) {
    if ($Node -is [System.Management.Automation.PSCustomObject]) {
        $max = 0
        foreach ($p in $Node.PSObject.Properties) {
            $d = Get-JsonDepth $p.Value
            if ($d -gt $max) { $max = $d }
        }
        return 1 + $max
    }
    if ($Node -is [System.Collections.IList]) {
        $max = 0
        foreach ($v in $Node) {
            $d = Get-JsonDepth $v
            if ($d -gt $max) { $max = $d }
        }
        return 1 + $max
    }
    return 0
}

function Format-LaunchPath([string]$Path) {
    $normalized = ($Path -replace '\\', '/')
    if ($normalized -match '\s') { return '"' + $normalized + '"' }
    return $normalized
}

function Test-IsIaLocaleLauncher([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
    return [System.IO.Path]::GetFileName($Path.Trim().Trim('"')).ToLowerInvariant() -eq "ia-locale-t3.cmd"
}

function Test-IsIaLocaleInstance($Instance) {
    if ($null -eq $Instance -or $Instance.driver -ne "pi") { return $false }
    $cfg = $Instance.PSObject.Properties["config"]
    if ($null -eq $cfg -or $null -eq $cfg.Value) { return $false }
    $bp = $cfg.Value.PSObject.Properties["binaryPath"]
    return ($null -ne $bp -and (Test-IsIaLocaleLauncher ([string]$bp.Value)))
}

function Install-IaLocalePill {
    $framework = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319"
    $compiler = Join-Path $framework "csc.exe"
    $source = Join-Path $PSScriptRoot "ia-locale\ia-locale-pill.cs"
    $pillDir = Join-Path $defaultHome "t3code-omp"
    $exe = Join-Path $pillDir "ia-locale-pill.exe"
    New-Item -ItemType Directory -Force -Path $pillDir | Out-Null
    $tmp = Join-Path $pillDir ("pill-" + [guid]::NewGuid().ToString("N") + ".exe")
    $refs = @("PresentationFramework", "PresentationCore", "WindowsBase", "System.Xaml",
              "System.Net.Http", "System.Web.Extensions", "System.Windows.Forms", "System.Drawing")
    $argsCsc = @("/nologo", "/target:winexe", "/optimize+", "/warn:4", "/warnaserror+",
                 "/codepage:65001", "/lib:$framework\WPF", "/out:$tmp")
    $argsCsc += @($refs | ForEach-Object { "/reference:$_.dll" })
    try {
        & $compiler @argsCsc $source
        if ($LASTEXITCODE -ne 0) { throw "Compilation de ia-locale-pill.exe impossible (code $LASTEXITCODE)." }
        if (Test-Path -LiteralPath $exe) {
            [IO.File]::Replace($tmp, $exe, "$tmp.bak")
            Remove-Item -LiteralPath "$tmp.bak" -Force
        } else {
            [IO.File]::Move($tmp, $exe)
        }
        Write-Host "[OK] Compagnon compile : $exe" -ForegroundColor Green
        if ($AutoStartPill) {
            $runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
            if (-not (Test-Path -LiteralPath $runKey)) { New-Item -Path $runKey -Force | Out-Null }
            New-ItemProperty -Path $runKey -Name "CapetLocal_T3Code_Pill" -Value ('"' + $exe + '"') -PropertyType String -Force | Out-Null
        }
    } finally {
        if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
    }
}

# ---------------------------------------------------------------- 1. Install hook, launcher & models.yml
$installedModelIds = @()
if (-not $Remove) {
    $srcDir = Join-Path $PSScriptRoot "ia-locale"
    $srcHook = Join-Path $srcDir "ia-locale-hook.cjs"
    $srcCmd = Join-Path $srcDir "ia-locale-t3.cmd"
    $srcAdvice = Join-Path $srcDir "raisonnement.js"
    if (-not (Test-Path -LiteralPath $srcHook) -or -not (Test-Path -LiteralPath $srcCmd) -or -not (Test-Path -LiteralPath $srcAdvice)) {
        throw "Fichiers IA locale introuvables dans $srcDir (ia-locale-hook.cjs, ia-locale-t3.cmd et raisonnement.js requis)."
    }

    $ompT3Bin = Join-Path $env:APPDATA "npm\node_modules\omp-t3\bin\omp-t3"
    if (-not (Test-Path -LiteralPath $ompT3Bin)) {
        throw "omp-t3 est introuvable ($ompT3Bin). Lancez d'abord setup-oh-my-pi.ps1 ou installez omp-t3 (npm install -g omp-t3@1.8.0)."
    }

    New-Item -ItemType Directory -Force -Path $agentDir | Out-Null

    $destHook = Join-Path $agentDir "ia-locale-hook.cjs"
    $destCmd = $launcherCmd
    # Oh My Pi charge tout seul les extensions de ce dossier.
    $destAdvice = Join-Path $agentDir "extensions\raisonnement.js"
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destAdvice) | Out-Null
    foreach ($pair in @(@($srcHook, $destHook), @($srcCmd, $destCmd), @($srcAdvice, $destAdvice))) {
        $want = [System.IO.File]::ReadAllText($pair[0], $utf8NoBom)
        $cur = if (Test-Path -LiteralPath $pair[1]) { [System.IO.File]::ReadAllText($pair[1], $utf8NoBom) } else { $null }
        if ($cur -cne $want) {
            Write-FileAtomic $pair[1] $want $null
        }
    }
    Write-Host "[OK] Hook et lanceur installes dans $agentDir" -ForegroundColor Green

    # Pure ASCII source with Unicode escapes so Windows PowerShell 5.1 never mangles accents/dashes.
    $emDash = [char]0x2014
    $eAcute = [char]0x00E9

    $catalog = @(
        @{
            id            = "muse-glimmer-1.5-30b-24"
            name          = "Muse Glimmer 1.5 30B $emDash 24 Go"
            file          = "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf"
            contextWindow = 131072
            efforts       = @("low", "medium", "high", "xhigh")
            defaultLevel  = "high"
        },
        @{
            id            = "muse-glimmer-1.5-30b-uncensored-24"
            name          = "Muse Glimmer 1.5 30B non censur$eAcute $emDash 24 Go"
            file          = "Muse-Glimmer-1.5-30B-Uncensored-Q4_K_M.gguf"
            contextWindow = 131072
            efforts       = @("low", "medium", "high", "xhigh")
            defaultLevel  = "high"
        },
        @{
            id            = "muse-glimmer-1.5-30b-16"
            name          = "Muse Glimmer 1.5 30B $emDash 16 Go"
            file          = "Muse-Glimmer-1.5-30B-UD-IQ3_XXS.gguf"
            contextWindow = 32768
            efforts       = @("low", "medium", "high", "xhigh")
            defaultLevel  = "high"
        },
        @{
            id            = "muse-glimmer-1.5-30b-uncensored-16"
            name          = "Muse Glimmer 1.5 30B non censur$eAcute $emDash 16 Go"
            file          = "Muse-Glimmer-1.5-30B-Uncensored-IQ3_XXS.gguf"
            contextWindow = 32768
            efforts       = @("low", "medium", "high", "xhigh")
            defaultLevel  = "high"
        },
        @{
            id            = "qwen4-35b-a3b-24"
            name          = "Qwen4 35B-A3B $emDash 24 Go"
            file          = "Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf"
            contextWindow = 131072
            efforts       = @("low", "high", "xhigh")
            defaultLevel  = "high"
        },
        @{
            id            = "qwen4-35b-a3b-16"
            name          = "Qwen4 35B-A3B $emDash 12 et 16 Go"
            file          = "Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf"
            contextWindow = 32768
            efforts       = @("low", "high", "xhigh")
            defaultLevel  = "high"
        },
        @{
            id            = "qwen4-35b-a3b-uncensored-16-24"
            name          = "Qwen4 35B-A3B non censur$eAcute $emDash 16 et 24 Go"
            file          = "Qwen4-35B-A3B-Uncensored-AD-IQ4_XS-r2.gguf"
            contextWindow = 131072
            efforts       = @("low", "high", "xhigh")
            defaultLevel  = "high"
        },
        @{
            id            = "qwen4-35b-a3b-uncensored-12"
            name          = "Qwen4 35B-A3B non censur$eAcute $emDash 12 Go"
            file          = "Qwen4-35B-A3B-Uncensored-AD-IQ3_S-r2.gguf"
            contextWindow = 32768
            efforts       = @("low", "high", "xhigh")
            defaultLevel  = "high"
        },
        @{
            id            = "swift15-27b-iq4"
            name          = "Swift 1.5 $emDash 24 Go"
            file          = "Swift-1.5-Qwen3.8-27B-IQ4_XS.gguf"
            contextWindow = 131072
            efforts       = @("low", "medium", "xhigh")
            defaultLevel  = "medium"
        },
        @{
            id            = "swift15-27b-iq3"
            name          = "Swift 1.5 $emDash 16 Go"
            file          = "Swift-1.5-Qwen3.8-27B-GSQ-RCO-IQ3_XXS-mtp.gguf"
            contextWindow = 32768
            efforts       = @("low", "medium", "xhigh")
            defaultLevel  = "medium"
        },
        @{
            id            = "swift15-27b-uncensored-16"
            name          = "Swift 1.5 non censur$eAcute $emDash 16 Go"
            file          = "Swift-1.5-Qwen3.8-27B-Uncensored-Dynamic-MTP-RCO-IQ3_XXS.gguf"
            contextWindow = 32768
            efforts       = @("low", "medium", "xhigh")
            defaultLevel  = "medium"
        },
        @{
            id            = "mistral5-nemochonk-95b-ortaria-24"
            name          = "Mistral 5 Turbo (Ortaria 128K + Vision) $emDash 24 Go"
            file          = "NemoChonk-Nano-95B-Q3K-GPTQ-Ortaria.gguf"
            visionFile    = "mistral5-nano-vision-q8_0-Ortaria.gguf"
            contextWindow = 131072
            efforts       = @("low", "high", "max")
            defaultLevel  = "high"
            requiresOrtaria = $true
        },
        @{
            id            = "mistral5-nemochonk-95b-24-q3km"
            name          = "Mistral 5 (NemoChonk 95B-A7B) $emDash 24 Go"
            file          = "NemoChonk-Nano-95B-A7B-Preview-Q3_K_M.gguf"
            contextWindow = 65536
            efforts       = @("low", "high", "max")
            defaultLevel  = "high"
        }
    )

    $compat = [ordered]@{
        supportsStore                        = $false
        supportsDeveloperRole                = $false
        supportsReasoningEffort              = $true
        maxTokensField                       = "max_tokens"
        thinkingFormat                       = "qwen-chat-template"
        qwenTemplateReasoningEffort          = $true
        reasoningContentField                = "reasoning_content"
        requiresReasoningContentForToolCalls = $true
    }

    $ortariaDir = Join-Path (Join-Path $capetLocalHome "runtime") "ortaria-win-v2"
    $hasOrtariaRuntime = (
        (Test-Path -LiteralPath (Join-Path $ortariaDir "ds4-server.exe")) -and
        (Test-Path -LiteralPath (Join-Path $ortariaDir "cublas64_13.dll")) -and
        (Test-Path -LiteralPath (Join-Path $ortariaDir "cublasLt64_13.dll")) -and
        (Test-Path -LiteralPath (Join-Path $ortariaDir "assets\hotlist.txt"))
    )

    $modelsList = New-Object System.Collections.ArrayList
    foreach ($entry in $catalog) {
        if ($entry.requiresOrtaria -and -not $hasOrtariaRuntime) { continue }
        $modelFile = Join-Path $modelsDir $entry.file
        $hasPointer = (Test-Path -LiteralPath "$modelFile.path") -and (Test-Path -LiteralPath ([System.IO.File]::ReadAllText("$modelFile.path").Trim()))
        if ((Test-Path -LiteralPath $modelFile) -or $hasPointer) {
            $installedModelIds += $entry.id
            $inputModalities = New-Object System.Collections.ArrayList
            [void]$inputModalities.Add("text")
            $hasVision = $true
            if ($entry.textOnly) {
                $hasVision = $false
            } elseif ($entry.visionFile) {
                $vFile = Join-Path $modelsDir $entry.visionFile
                $hasVPtr = (Test-Path -LiteralPath "$vFile.path") -and (Test-Path -LiteralPath ([System.IO.File]::ReadAllText("$vFile.path").Trim()))
                $hasVision = (Test-Path -LiteralPath $vFile) -or $hasVPtr
            }
            if ($hasVision) { [void]$inputModalities.Add("image") }
            $item = [ordered]@{
                id                = $entry.id
                name              = $entry.name
                reasoning         = $true
                input             = $inputModalities
                imageInputDecoder = "stb"
                contextWindow     = $entry.contextWindow
                maxTokens         = 16384
                cost              = [ordered]@{
                    input      = 0
                    output     = 0
                    cacheRead  = 0
                    cacheWrite = 0
                }
                compat            = $compat
                thinking          = [ordered]@{
                    mode         = "effort"
                    efforts      = $entry.efforts
                    defaultLevel = $entry.defaultLevel
                }
            }
            [void]$modelsList.Add($item)
        }
    }

    if ($modelsList.Count -eq 0) {
        throw "Aucun modele CapetLocal trouve dans $modelsDir. Telechargez au moins un modele avant de lancer ce script."
    }

    $modelsDoc = [ordered]@{
        providers = [ordered]@{
            "ia-locale" = [ordered]@{
                baseUrl = "http://127.0.0.1:8190/v1"
                api     = "openai-completions"
                apiKey  = "capet-local"
                models  = @($modelsList)
            }
        }
    }

    # OMP accepts JSON in .yml files (valid YAML) and JSON preserves UTF-8 names cleanly.
    $modelsJson = ($modelsDoc | ConvertTo-Json -Depth 10) + "`n"
    $modelsYmlPath = Join-Path $agentDir "models.yml"
    $curModelsYml = if (Test-Path -LiteralPath $modelsYmlPath) { [System.IO.File]::ReadAllText($modelsYmlPath, $utf8NoBom) } else { $null }
    if ($curModelsYml -cne $modelsJson) {
        Write-FileAtomic $modelsYmlPath $modelsJson $null
        # Drop any stale omp-t3 cached catalog so discovery reflects the updated models.yml immediately.
        $cachedModelsPath = Join-Path $agentDir "cache\omp-t3\models.json"
        if (Test-Path -LiteralPath $cachedModelsPath) {
            Remove-Item -LiteralPath $cachedModelsPath -Force -ErrorAction SilentlyContinue
        }
    }
    Write-Host "[OK] models.yml genere ($($modelsList.Count) modele(s) : $($installedModelIds -join ', '))" -ForegroundColor Green
}

if (-not $Remove -and -not $NoPill) {
    try { Install-IaLocalePill }
    catch {
        if ($AutoStartPill) { throw }
        Write-Warning "Compagnon IA locale ignore : $_"
    }
}

# ---------------------------------------------------------------- 2. Update T3 Code settings.json
$settingsExists = Test-Path -LiteralPath $settingsPath
$running = @(Get-Process | Where-Object { $_.ProcessName -match '^T3 Code' })
if ($running.Count -gt 0 -and -not $Force) {
    Write-Host "[SKIP] settings.json non modifie car T3 Code est ouvert : fermez-le ou relancez avec -Force." -ForegroundColor Yellow
    exit 2
}

if ($settingsExists) {
    $origWriteTime = (Get-Item -LiteralPath $settingsPath).LastWriteTimeUtc
    $json = [System.IO.File]::ReadAllText($settingsPath, $utf8NoBom) | ConvertFrom-Json
} else {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $settingsPath) | Out-Null
    $origWriteTime = $null
    $json = "{}" | ConvertFrom-Json
}
if ($null -eq $json -or $json -isnot [System.Management.Automation.PSCustomObject]) {
    throw "settings.json est vide ou n'est pas un objet JSON : $settingsPath"
}
$depth = Get-JsonDepth $json
if ($depth -gt $MaxJsonDepth) {
    throw "settings.json est trop imbrique ($depth niveaux > $MaxJsonDepth) pour une reecriture sure ; rien n'a ete modifie."
}
$before = $json | ConvertTo-Json -Depth 32 -Compress

$hasInstances = ($null -ne $json.PSObject.Properties["providerInstances"] -and $null -ne $json.providerInstances)
if (-not $hasInstances -and -not $Remove) {
    $json | Add-Member -NotePropertyName "providerInstances" -NotePropertyValue ([pscustomobject]@{}) -Force
    $hasInstances = $true
}
$existing = if ($hasInstances) { $json.providerInstances.PSObject.Properties[$InstanceId] } else { $null }
if ($null -ne $existing) { $InstanceId = $existing.Name }

$favs = @()
if ($null -ne $json.PSObject.Properties["favorites"]) {
    $favs = @($json.favorites | Where-Object { $null -ne $_ })
}

if ($Remove) {
    if ($null -eq $existing) {
        Write-Host "[OK] Aucune instance '$InstanceId' : rien a retirer." -ForegroundColor Cyan
    } elseif (-not (Test-IsIaLocaleInstance $existing.Value)) {
        throw "L'instance '$InstanceId' n'est pas une instance Pi pointant vers ia-locale-t3.cmd ; refus de la retirer."
    } else {
        $json.providerInstances.PSObject.Properties.Remove($InstanceId)
        if ($null -ne $json.PSObject.Properties["favorites"]) {
            $json.favorites = @($favs | Where-Object { $_.provider -cne $InstanceId })
        }
    }
} else {
    if ($null -ne $existing -and $existing.Value.driver -ne "pi") {
        throw "L'instance '$InstanceId' existe deja avec le pilote '$($existing.Value.driver)'. Choisissez un autre -InstanceId."
    }
    if ($null -ne $existing -and -not (Test-IsIaLocaleInstance $existing.Value)) {
        throw "L'instance '$InstanceId' pointe deja vers un autre lanceur. Choisissez un autre -InstanceId."
    }

    if ($null -eq $existing) {
        $instance = [pscustomobject]@{
            driver      = "pi"
            displayName = $DisplayName
            enabled     = $true
            usageAccess = "allowed"
            config      = [pscustomobject]@{}
        }
        $json.providerInstances | Add-Member -NotePropertyName $InstanceId -NotePropertyValue $instance
    } else {
        $instance = $existing.Value
        if ($null -eq $instance.PSObject.Properties["displayName"] -or [string]::IsNullOrWhiteSpace([string]$instance.displayName)) {
            $instance | Add-Member -NotePropertyName "displayName" -NotePropertyValue $DisplayName -Force
        }
        if ($null -eq $instance.PSObject.Properties["usageAccess"]) {
            $instance | Add-Member -NotePropertyName "usageAccess" -NotePropertyValue "allowed" -Force
        }
        if ($null -eq $instance.PSObject.Properties["config"] -or $null -eq $instance.config) {
            $instance | Add-Member -NotePropertyName "config" -NotePropertyValue ([pscustomobject]@{}) -Force
        }
    }

    $instance.config | Add-Member -NotePropertyName "binaryPath" -NotePropertyValue $launcherCmd -Force

    $leanDir = Join-Path $env:LOCALAPPDATA "t3code-enhanced\oh-my-pi"
    $ecoPath = Join-Path $leanDir "eco.yml"
    $slimPath = Join-Path $leanDir "slim-t3.ts"
    # No `ask`: since omp 19.1 it sends an HTML form that T3 Code ignores, so the turn would hang forever.
    $launchArgs = "--no-lsp --tools read,bash,edit,write,grep,glob,web_search"
    if ((Test-Path -LiteralPath $ecoPath) -and (Test-Path -LiteralPath $slimPath)) {
        $launchArgs = "$launchArgs --config $(Format-LaunchPath $ecoPath) --extension $(Format-LaunchPath $slimPath)"
    }
    $instance.config | Add-Member -NotePropertyName "launchArgs" -NotePropertyValue $launchArgs -Force

    $defaultFavorites = @(
        "ia-locale/muse-glimmer-1.5-30b-24",
        "ia-locale/muse-glimmer-1.5-30b-uncensored-24"
    )
    foreach ($favModel in $defaultFavorites) {
        if (-not ($favs | Where-Object { $_.provider -ceq $InstanceId -and $_.model -ceq $favModel })) {
            $favs += [pscustomobject]@{ provider = $InstanceId; model = $favModel }
        }
    }
    if ($null -eq $json.PSObject.Properties["favorites"]) {
        if ($favs.Count -gt 0) {
            $json | Add-Member -NotePropertyName "favorites" -NotePropertyValue @($favs)
        }
    } elseif ($null -ne $json.favorites -or $favs.Count -gt 0) {
        $json.favorites = @($favs)
    }
}

$after = $json | ConvertTo-Json -Depth 32 -Compress
if ($after -ceq $before -and ($settingsExists -or $Remove)) {
    Write-Host "[OK] settings.json deja a jour : aucune reecriture." -ForegroundColor Cyan
    return
}

$serialized = $json | ConvertTo-Json -Depth 32
$null = $serialized | ConvertFrom-Json
if ($settingsExists -and (Get-Item -LiteralPath $settingsPath).LastWriteTimeUtc -ne $origWriteTime) {
    throw "settings.json a change pendant l'operation ; modification annulee."
}
if (-not $settingsExists -and (Test-Path -LiteralPath $settingsPath)) {
    throw "settings.json a ete cree pendant l'operation ; modification annulee."
}
Write-FileAtomic $settingsPath ($serialized + "`n") "$settingsPath.bak-ia-locale"

if ($Remove) {
    Write-Host "[OK] Instance '$InstanceId' et ses favoris retires de settings.json (sauvegarde : settings.json.bak-ia-locale)." -ForegroundColor Yellow
} else {
    Write-Host "[OK] '$($instance.displayName)' ($InstanceId) -> $launcherCmd ; $(@($favs | Where-Object { $_.provider -ceq $InstanceId }).Count) favori(s). Sauvegarde : settings.json.bak-ia-locale" -ForegroundColor Green
}
