<#
.SYNOPSIS
    Ajoute Oh My Pi (omp) comme fournisseur dans T3 Code sous Windows, via le shim omp-t3.
.DESCRIPTION
    T3 Code n'a pas de pilote Oh My Pi. Il a un pilote "Pi" (RPC JSONL) et omp-t3
    (https://github.com/hashangit/omp-t3) adapte omp a ce pilote. Ce script :
      1. Verifie omp (>= 19.0.0, executable autonome ou paquet Bun) et previent si plusieurs omp sont
         dans le PATH ; s'il est absent ou casse, le (re)installe avec Bun (>= 1.4.4, exige par omp 19.x).
      2. Installe omp-t3 a la version epinglee (npm -g) s'il est absent, ou si -OmpT3Version est donne.
         Un omp-t3 deja installe n'est jamais retrograde.
      3. Rend opt-in la creation automatique d'issues GitHub de omp-t3 (par defaut il utilise
         votre `gh` connecte pour publier une issue publique en votre nom) en patchant la valeur par
         defaut de src/doctor.js. Seules les versions d'omp-t3 auditees ($AuditedOmpT3) sont acceptees.
         Sans verification complete, le script desactive les instances Oh My Pi existantes et s'arrete.
         Ne faites pas `npm update -g omp-t3` a l'aveugle : revenez avec -OmpT3Version 1.8.0.
      4. Lance `omp-t3 --check` avec le lanceur du meme prefixe npm que le paquet patche.
      5. Installe le profil leger par defaut (eco.yml + slim-t3.ts dans %LOCALAPPDATA%\t3code-enhanced\oh-my-pi)
         qui garde les outils essentiels (fichiers, terminal, recherche web gratuite, handoff, delegation,
         visuels HTML, planification) et coupe le surplus qui gonfle la facture API (~-55 a -60 % de tokens
         au Tour 1). Passez -Full pour garder tous les outils d'origine.
      6. Ecrit le fournisseur dans settings.json de T3 Code (cle `config`, sinon T3 ignore
         binaryPath et lance `pi`) en fusionnant avec une instance existante, plus les favoris.
         Ecriture atomique, UTF-8 sans BOM, sauvegarde .bak, rien n'est reecrit si rien ne change,
         uniquement si T3 Code est ferme (sauf -Force : T3 recharge le fichier a chaud).
.PARAMETER InstanceId
    Identifiant de l'instance dans T3 Code (defaut : ohmypi).
.PARAMETER DisplayName
    Nom affiche dans T3 Code (defaut : Oh My Pi). Applique seulement a la creation.
.PARAMETER Favorites
    Modeles a mettre en favoris, au format <fournisseur omp>/<id modele> (voir `omp models ls`).
.PARAMETER OmpT3Version
    Version de omp-t3 a installer quand il est absent (defaut : 1.8.0, testee avec omp 19.1.1 et
    T3 Code 0.1.17). Donnee explicitement, elle est installee meme si une autre version est presente :
    pour passer de 1.5.0 a 1.8.0, relancez avec -OmpT3Version 1.8.0.
.PARAMETER Full
    Desactive le profil leger par defaut : retire nos launchArgs geres pour revenir a tous les outils
    omp + tous les ~70 outils MCP de T3 Code.
.PARAMETER KeepMcpTools
    Liste d'outils MCP T3 Code a conserver (separes par des virgules), ecrivant OMP_T3_KEEP_MCP_TOOLS
    dans l'environnement de l'instance. Exemple : "t3_thread_read" (minimal), "none", ou "*".
.PARAMETER SkipInstall
    N'installe ni Bun, ni omp, ni omp-t3. Le patch des issues et `omp-t3 --check` sont quand meme
    appliques/lances sur le omp-t3 deja installe.
.PARAMETER Force
    Ecrit settings.json meme si T3 Code est ouvert. Sans lui, T3 ouvert : installation et patch faits,
    settings.json intact, code de sortie 2.
.PARAMETER AllowUnverifiedOmpT3
    Accepte une version d'omp-t3 non auditee (lisez d'abord son code de creation d'issues).
.PARAMETER Remove
    Retire l'instance (seulement si c'est bien une instance Pi pointant vers omp-t3) et ses favoris.
    Ne desinstalle rien.
#>
# No positional binding: with `-File`, `-Favorites "a", "b"` would otherwise bind "b" to another parameter.
[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$InstanceId = "ohmypi",
    [string]$DisplayName = "Oh My Pi",
    [string[]]$Favorites = @(),
    [string]$OmpT3Version = "1.8.0",
    [switch]$Full,
    [string]$KeepMcpTools,
    [switch]$SkipInstall,
    [switch]$Force,
    [switch]$Remove,
    # Accept an omp-t3 version whose issue-filing code has not been audited (see $AuditedOmpT3).
    [switch]$AllowUnverifiedOmpT3,
    # `powershell -File x.ps1 -Favorites "a", "b"` delivers "b" as a stray argument: collect it as a favorite.
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$MoreFavorites = @()
)

$ErrorActionPreference = "Stop"
$MinBun = [version]"1.4.4"
$MinOmp = [version]"19.0.0"   # setup tested with omp 19.1.0 (Bun package and standalone omp.exe both fine)
$VerifyError = $null
# omp-t3 versions whose whole issue-filing path was read and checked. Another version may add a new way
# to file issues that no pattern check can see: it is refused unless -AllowUnverifiedOmpT3.
$AuditedOmpT3 = @("1.5.0", "1.8.0")   # last one = version recommended in error messages
$MaxJsonDepth = 30  # ConvertTo-Json -Depth 32 below; deeper settings would be stringified silently
# Single default for every ContractDoctor (src/doctor.js); call sites that pass nothing get "off".
# The line differs between audited versions: one Old/New pair each.
$IssuePatches = @(
    @{  # 1.5.0
        Old = "this.issuesEnabled = options.issuesEnabled !== false;"
        New = "this.issuesEnabled = options.issuesEnabled === true || (options.issuesEnabled !== false && process.env.OMPT3_FILE_ISSUES === '1');"
    },
    @{  # 1.8.0: upstream's own OMPT3_ISSUES=0 off switch still wins
        Old = "this.issuesEnabled = options.issuesEnabled !== false && process.env.OMPT3_ISSUES !== '0';"
        New = "this.issuesEnabled = (options.issuesEnabled === true || (options.issuesEnabled !== false && process.env.OMPT3_FILE_ISSUES === '1')) && process.env.OMPT3_ISSUES !== '0';"
    }
)

if ($InstanceId -notmatch '^[A-Za-z][A-Za-z0-9_-]{0,63}$') { throw "InstanceId invalide (lettre puis lettres, chiffres, _ ou -, 64 caracteres max) : $InstanceId" }

# `powershell -File` passes "a","b" as ONE string: split on commas and strip quotes.
foreach ($a in $MoreFavorites) {
    if ($a -match '^-') { throw "Parametre inconnu : $a" }
}
$Favorites = @(@($Favorites) + @($MoreFavorites) | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim().Trim('"', "'").Trim() } | Where-Object { $_ })

$t3Home = if (-not [string]::IsNullOrWhiteSpace($env:T3CODE_HOME)) { [System.IO.Path]::GetFullPath($env:T3CODE_HOME.Trim().Trim('"')) } else { Join-Path $env:USERPROFILE ".t3" }
$settingsPath = Join-Path (Join-Path $t3Home "userdata") "settings.json"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Invoke-Native {
    # Runs a native command without letting stderr noise (warnings) abort the script.
    param([string]$File, [string[]]$Arguments)
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $out = (& $File @Arguments 2>&1 | Out-String).Trim()
        return [pscustomobject]@{ Code = $LASTEXITCODE; Output = $out }
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Get-CommandPath([string]$Name) {
    $cmd = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { return $cmd.Source }
    return $null
}

function Write-FileAtomic([string]$Path, [string]$Content, [string]$Backup) {
    $tmp = "$Path.tmp.$([guid]::NewGuid().ToString('N'))"
    try {
        [System.IO.File]::WriteAllText($tmp, $Content, $utf8NoBom)
        if (Test-Path -LiteralPath $Path) { [System.IO.File]::Replace($tmp, $Path, $Backup) }
        else { [System.IO.File]::Move($tmp, $Path) }   # Replace needs an existing target
    } finally {
        if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
    }
}

function Get-NpmPath([string]$Npm, [string]$What, [switch]$AllowMissing) {
    # stdout only: npm warnings on stderr must not end up in the path.
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try { $lines = @(& $Npm $What "-g" 2>$null) } finally { $ErrorActionPreference = $prev }
    $path = @($lines | ForEach-Object { "$_".Trim() } | Where-Object { $_ }) | Select-Object -Last 1
    # Before the first global install, `npm root -g` can name a folder that does not exist yet.
    $ok = ($LASTEXITCODE -eq 0 -and $path -and [System.IO.Path]::IsPathRooted($path) -and ($AllowMissing -or (Test-Path -LiteralPath $path)))
    if (-not $ok) { throw "npm $What -g a echoue ou renvoie un chemin invalide : '$path'." }
    return $path
}

function Assert-Omp {
    # Standalone omp.exe (official installer, bundles its own runtime) and the Bun package both work;
    # what matters is the version of the omp found first on PATH, and that no second omp competes with it.
    $all = @(Get-Command omp -All -CommandType Application -ErrorAction SilentlyContinue |
        ForEach-Object { [System.IO.Path]::GetFullPath($_.Source) } | Select-Object -Unique)
    if ($all.Count -eq 0) { throw "omp est introuvable dans le PATH." }
    $first = $all[0]
    $r = Invoke-Native $first @("--version")
    $m = [regex]::Match($r.Output, 'omp/(\d+\.\d+\.\d+)')
    if ($r.Code -ne 0 -or -not $m.Success) { throw "omp ($first) ne repond pas a --version : $($r.Output)" }
    $ver = [version]$m.Groups[1].Value
    $kind = if ($first -match '\\\.bun\\') { "paquet Bun" } else { "executable autonome" }
    $standalone = Join-Path $env:LOCALAPPDATA "omp\omp.exe"
    $others = @($all | Select-Object -Skip 1)
    if ((Test-Path -LiteralPath $standalone) -and -not ($all -contains [System.IO.Path]::GetFullPath($standalone))) {
        $others += "$standalone (hors du PATH)"
    }
    if ($others.Count -gt 0) {
        Write-Warning ("Plusieurs omp sur ce PC. T3 Code lancera le premier du PATH : $first ($kind, $ver). Autre(s) : " + ($others -join " ; ") +
            ". Gardez-en un seul (supprimez l'autre ou retirez son dossier du PATH) pour eviter les surprises apres une mise a jour.")
    }
    if ($ver -lt $MinOmp) {
        $how = if ($kind -eq "paquet Bun") { "bun install -g @oh-my-pi/pi-coding-agent (Bun >= $MinBun)" } else { "omp update" }
        throw "omp $ver ($kind, $first) est trop ancien : $MinOmp minimum, teste avec 19.1.0. Mettez-le a jour avec : $how, puis relancez."
    }
    Write-Host "[OK] omp $ver ($kind : $first)" -ForegroundColor Green
}

function Get-BunVersion([string]$Bun) {
    $r = Invoke-Native $Bun @("--version")
    $m = [regex]::Match($r.Output, '\d+\.\d+\.\d+')
    if ($r.Code -ne 0 -or -not $m.Success) { throw "bun --version a echoue : $($r.Output)" }
    return [version]$m.Value
}

function Get-JsonDepth($Node) {
    if ($Node -is [System.Management.Automation.PSCustomObject]) {
        $max = 0
        foreach ($p in $Node.PSObject.Properties) { $d = Get-JsonDepth $p.Value; if ($d -gt $max) { $max = $d } }
        return 1 + $max
    }
    if ($Node -is [System.Collections.IList]) {
        $max = 0
        foreach ($v in $Node) { $d = Get-JsonDepth $v; if ($d -gt $max) { $max = $d } }
        return 1 + $max
    }
    return 0
}

function Test-IsOmpT3Instance($Instance) {
    if ($null -eq $Instance -or $Instance.driver -ne "pi") { return $false }
    $cfg = $Instance.PSObject.Properties["config"]
    if ($null -eq $cfg -or $null -eq $cfg.Value) { return $false }
    $bp = $cfg.Value.PSObject.Properties["binaryPath"]
    return ($null -ne $bp -and (Test-IsOmpT3Launcher ([string]$bp.Value)))
}

function Test-IsOmpT3Launcher([string]$Path) {
    # Whole file name, not a suffix: "custom-omp-t3.cmd" is someone else's launcher.
    if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
    return @("omp-t3", "omp-t3.cmd") -contains [System.IO.Path]::GetFileName($Path.Trim().Trim('"')).ToLowerInvariant()
}

function Format-LaunchPath([string]$Path) {
    # Forward slashes avoid backslash-escape mangling in T3 Code's CLI arg tokenizer.
    $normalized = ($Path -replace '\\', '/')
    if ($normalized -match '\s') { return '"' + $normalized + '"' }
    return $normalized
}

function Test-IsManagedLeanArgs([string]$LaunchArgs) {
    if ([string]::IsNullOrWhiteSpace($LaunchArgs)) { return $false }
    return ($LaunchArgs -match 't3code-enhanced[/\\]oh-my-pi[/\\]slim-t3\.ts')
}

function Install-LeanProfileFiles {
    $srcDir = Join-Path $PSScriptRoot "oh-my-pi"
    $srcEco = Join-Path $srcDir "eco.yml"
    $srcSlim = Join-Path $srcDir "slim-t3.ts"
    if (-not (Test-Path -LiteralPath $srcEco) -or -not (Test-Path -LiteralPath $srcSlim)) {
        throw "Fichiers du profil leger introuvables dans $srcDir (eco.yml et slim-t3.ts requis)."
    }
    $destDir = Join-Path $env:LOCALAPPDATA "t3code-enhanced\oh-my-pi"
    New-Item -ItemType Directory -Force -Path $destDir | Out-Null
    $destEco = Join-Path $destDir "eco.yml"
    $destSlim = Join-Path $destDir "slim-t3.ts"
    foreach ($pair in @(@($srcEco, $destEco), @($srcSlim, $destSlim))) {
        $want = [System.IO.File]::ReadAllText($pair[0], $utf8NoBom)
        $cur = if (Test-Path -LiteralPath $pair[1]) { [System.IO.File]::ReadAllText($pair[1], $utf8NoBom) } else { $null }
        if ($cur -cne $want) {
            Write-FileAtomic $pair[1] $want ($pair[1] + ".bak")
        }
    }
    # No `ask`: since omp 19.1 it sends an HTML form that T3 Code ignores, so the turn would hang forever.
    $leanTools = "read,bash,edit,write,grep,glob,web_search"
    return "--no-lsp --tools $leanTools --config $(Format-LaunchPath $destEco) --extension $(Format-LaunchPath $destSlim)"
}

# ---------------------------------------------------------------- 1..5 install, patch, check, lean profile
$ompT3Cmd = $null
$managedLaunchArgs = $null
if (-not $Remove) {
    $npm = Get-CommandPath "npm.cmd"
    if (-not $npm) { throw "npm est introuvable (Node.js requis par omp-t3)." }

    if (-not $SkipInstall) {
        # A working omp is enough; Bun is only needed (and upgraded) to (re)install it.
        $omp = Get-CommandPath "omp"
        $ompOk = $false
        if ($omp) { $r = Invoke-Native $omp @("--version"); $ompOk = ($r.Code -eq 0 -and $r.Output -match 'omp/') }
        if (-not $ompOk) {
            $bun = Get-CommandPath "bun"
            if (-not $bun) { throw "omp est absent ou ne demarre pas, et Bun est introuvable pour l'installer. Installez Bun (https://bun.sh) puis relancez." }
            $bunVer = Get-BunVersion $bun
            if ($bunVer -lt $MinBun) {
                Write-Host "[..] Bun $bunVer < $MinBun : bun upgrade" -ForegroundColor Cyan
                $r = Invoke-Native $bun @("upgrade")
                if ($r.Code -ne 0) { throw "bun upgrade a echoue : $($r.Output)" }
                $bunVer = Get-BunVersion $bun
                if ($bunVer -lt $MinBun) { throw "Bun reste en $bunVer apres bun upgrade (minimum $MinBun)." }
            }
            Write-Host "[OK] Bun $bunVer" -ForegroundColor Green
            Write-Host "[..] omp absent ou casse : bun install -g @oh-my-pi/pi-coding-agent" -ForegroundColor Cyan
            $r = Invoke-Native $bun @("install", "-g", "@oh-my-pi/pi-coding-agent")
            if ($r.Code -ne 0) { throw "Installation de omp echouee : $($r.Output)" }
            $omp = Get-CommandPath "omp"
            if (-not $omp) { throw "omp reste introuvable apres installation (PATH ?)." }
        }
        # Never downgrade an installed omp-t3 unless a version was asked for explicitly.
        $installedPkg = Join-Path (Get-NpmPath $npm "root" -AllowMissing) "omp-t3\package.json"
        $installedVer = $null
        if (Test-Path -LiteralPath $installedPkg) { $installedVer = ([System.IO.File]::ReadAllText($installedPkg, $utf8NoBom) | ConvertFrom-Json).version }
        if ($installedVer -and -not $PSBoundParameters.ContainsKey("OmpT3Version")) {
            Write-Host "[OK] omp-t3 $installedVer deja installe (conserve ; -OmpT3Version pour changer)." -ForegroundColor Cyan
        } elseif ($installedVer -eq $OmpT3Version) {
            Write-Host "[OK] omp-t3 $installedVer deja installe." -ForegroundColor Cyan
        } else {
            $r = Invoke-Native $npm @("install", "-g", "omp-t3@$OmpT3Version")
            if ($r.Code -ne 0) { throw "npm install -g omp-t3@$OmpT3Version a echoue : $($r.Output)" }
            Write-Host "[OK] omp-t3@$OmpT3Version installe" -ForegroundColor Green
        }
    }

    # omp itself, in both modes: omp-t3 launches the FIRST omp on PATH, so check that one.
    Assert-Omp

    # The package and its launcher must come from the SAME npm prefix (several Node installs are common).
    $npmRoot = Get-NpmPath $npm "root"
    $npmPrefix = Get-NpmPath $npm "prefix"
    $pkgDir = Join-Path $npmRoot "omp-t3"
    $doctorJs = Join-Path $pkgDir "src\doctor.js"
    $ompT3Cmd = Join-Path $npmPrefix "omp-t3.cmd"
    if (-not (Test-Path -LiteralPath $doctorJs)) { throw "omp-t3 introuvable ($pkgDir). Relancez sans -SkipInstall." }
    if (-not (Test-Path -LiteralPath $ompT3Cmd)) { throw "Lanceur introuvable : $ompT3Cmd (prefixe npm $npmPrefix)." }
    $onPath = Get-CommandPath "omp-t3.cmd"
    if ($onPath -and ([System.IO.Path]::GetFullPath($onPath) -ne [System.IO.Path]::GetFullPath($ompT3Cmd))) {
        Write-Warning "Un autre omp-t3 passe avant dans le PATH ($onPath). T3 Code utilisera $ompT3Cmd."
    }

    # Patch: issue filing becomes opt-in (OMPT3_FILE_ISSUES=1) at its single default in src/doctor.js.
    $src = [System.IO.File]::ReadAllText($doctorJs, $utf8NoBom)
    $patched = $src
    foreach ($p in $IssuePatches) { $patched = $patched.Replace($p.Old, $p.New) }
    $optInForms = @($IssuePatches | ForEach-Object { $_.New })
    $defaults = [regex]::Matches($patched, 'this\.issuesEnabled\s*=[^;]*;')
    # No call site may force it on, in any shipped JS file. Filter on the path RELATIVE to the package:
    # the absolute path of a global install always contains \node_modules\.
    $pkgFull = [System.IO.Path]::GetFullPath($pkgDir).TrimEnd('\') + '\'
    # No -Include: Windows PowerShell 5.1 ignores it with -LiteralPath. bin\ holds extension-less Node scripts.
    $shipped = @(Get-ChildItem -LiteralPath $pkgDir -Recurse -File -ErrorAction Stop | Where-Object {
        $rel = $_.FullName.Substring($pkgFull.Length)
        (@('.js', '.cjs', '.mjs') -contains $_.Extension.ToLowerInvariant() -or $rel -match '^bin\\[^\\.]+$') -and
        $rel -notmatch '^(node_modules|test|tests)\\|\\(node_modules|test|tests)\\'
    })
    # Whole-file match (\s spans newlines), and doctor.js checked in its patched form like the others.
    $forcedRx = [regex]'issuesEnabled\s*:\s*(true|!0|1)\b'
    $doctorFull = [System.IO.Path]::GetFullPath($doctorJs)
    $forcedOn = @($shipped | Where-Object {
        $body = if ($_.FullName -eq $doctorFull) { $patched } else { [System.IO.File]::ReadAllText($_.FullName) }
        $forcedRx.IsMatch($body)
    })
    if ($shipped.Count -eq 0 -or @($shipped | Where-Object { $_.Name -eq 'proxy.js' }).Count -eq 0) {
        throw "omp-t3 : aucun fichier source examine ($pkgDir). Fournisseur NON active."
    }
    # Outside doctor.js, issuesEnabled may only appear in the opt-in form, and nothing else may run `gh issue create`.
    $otherIssueCode = @($shipped | Where-Object { $_.FullName -ne $doctorFull } | Where-Object {
        $body = [System.IO.File]::ReadAllText($_.FullName)
        $stripped = $body.Replace("issuesEnabled: process.env.OMPT3_FILE_ISSUES === '1'", "")
        ($stripped -match 'issuesEnabled') -or ($body -match "['""]issue['""]\s*,\s*['""]create['""]|gh\s+issue\s+create|/issues/new|api\.github\.com/repos/[^""'']*/issues")
    })
    $pkgVersion = ([System.IO.File]::ReadAllText((Join-Path $pkgDir "package.json"), $utf8NoBom) | ConvertFrom-Json).version
    if (-not ($AuditedOmpT3 -contains $pkgVersion) -and -not $AllowUnverifiedOmpT3) {
        $VerifyError = "omp-t3 $pkgVersion n'a pas ete audite (versions verifiees : $($AuditedOmpT3 -join ', ')). Revenez a omp-t3@$($AuditedOmpT3[-1]) (-OmpT3Version $($AuditedOmpT3[-1])), ou relancez avec -AllowUnverifiedOmpT3 apres avoir relu son code."
    } elseif ($defaults.Count -ne 1 -or $optInForms -cnotcontains $defaults[0].Value -or $forcedOn.Count -gt 0 -or $otherIssueCode.Count -gt 0) {
        # Do not stop here: an instance from an earlier run would keep launching the unverified omp-t3.
        # The settings step below disables it, then the script fails.
        $VerifyError = "omp-t3 a change : impossible de verifier que les issues GitHub automatiques sont coupees (src/doctor.js). Verifiez src/doctor.js et src/proxy.js, ou revenez a omp-t3@$($AuditedOmpT3[-1]) (-OmpT3Version $($AuditedOmpT3[-1]))."
    }
    if ($VerifyError) {
        Write-Host "[ERREUR] $VerifyError" -ForegroundColor Red
    } elseif ($patched -ne $src) {
        Write-FileAtomic $doctorJs $patched "$doctorJs.orig"
        Write-Host "[OK] Issues GitHub automatiques desactivees (opt-in OMPT3_FILE_ISSUES=1 ; original : doctor.js.orig)." -ForegroundColor Green
    } else {
        Write-Host "[OK] Issues GitHub automatiques deja desactivees (opt-in OMPT3_FILE_ISSUES=1)." -ForegroundColor Cyan
    }

  if (-not $VerifyError) {
    $r = Invoke-Native $ompT3Cmd @("--check")
    # Windows PowerShell wraps native stderr in error records: keep only the message part, once.
    $warnings = @($r.Output -split "`r?`n" | Where-Object { $_ -notmatch 'CategoryInfo|FullyQualifiedErrorId' } |
        ForEach-Object { [regex]::Match($_, '(\[(WARN|FAIL)\].*|Existing path at .*Skipping overwrite\.|Failed to create session symlink.*)').Value } |
        Where-Object { $_ } | Select-Object -Unique)
    if ($r.Code -ne 0 -or $r.Output -notmatch 'All checks passed') {
        Write-Host $r.Output
        throw "omp-t3 --check a echoue (code $($r.Code))."
    }
    foreach ($w in $warnings) { Write-Host "[WARN] omp-t3 --check : $(($w -replace '^\[(WARN|FAIL)\]\s*', '').Trim())" -ForegroundColor Yellow }
    Write-Host "[OK] omp-t3 --check reussi ($ompT3Cmd)" -ForegroundColor Green
    if (-not $Full) {
        $managedLaunchArgs = Install-LeanProfileFiles
        Write-Host "[OK] Profil leger installe (%LOCALAPPDATA%\t3code-enhanced\oh-my-pi)" -ForegroundColor Green
    }
  }
}

# ---------------------------------------------------------------- 5 settings.json
$settingsExists = Test-Path -LiteralPath $settingsPath
if ($VerifyError -and -not $settingsExists) { throw $VerifyError }
$running = @(Get-Process | Where-Object { $_.ProcessName -match '^T3 Code' })
if ($running.Count -gt 0 -and -not $Force) {
    if ($VerifyError) { throw "$VerifyError Fermez T3 Code (ou -Force) pour que ce script desactive l'instance Oh My Pi existante." }
    Write-Host "[SKIP] settings.json non modifie car T3 Code est ouvert : fermez-le ou relancez avec -Force." -ForegroundColor Yellow
    exit 2
}

if ($settingsExists) {
    $origWriteTime = (Get-Item -LiteralPath $settingsPath).LastWriteTimeUtc
    $json = [System.IO.File]::ReadAllText($settingsPath, $utf8NoBom) | ConvertFrom-Json
} else {
    # T3 Code only writes settings.json once something differs from its defaults: start from an empty object.
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $settingsPath) | Out-Null
    $origWriteTime = $null
    $json = "{}" | ConvertFrom-Json
}
if ($null -eq $json -or $json -isnot [System.Management.Automation.PSCustomObject]) { throw "settings.json est vide ou n'est pas un objet JSON : $settingsPath" }
$depth = Get-JsonDepth $json
if ($depth -gt $MaxJsonDepth) { throw "settings.json est trop imbrique ($depth niveaux > $MaxJsonDepth) pour une reecriture sure sous PowerShell ; rien n'a ete modifie." }
$before = $json | ConvertTo-Json -Depth 32 -Compress

$hasInstances = ($null -ne $json.PSObject.Properties["providerInstances"] -and $null -ne $json.providerInstances)
if (-not $hasInstances -and -not $Remove) {
    $json | Add-Member -NotePropertyName "providerInstances" -NotePropertyValue ([pscustomobject]@{}) -Force
    $hasInstances = $true
}
$existing = if ($hasInstances) { $json.providerInstances.PSObject.Properties[$InstanceId] } else { $null }
# PowerShell finds "OhMyPi" for "ohmypi"; T3 keys are case-sensitive, so reuse the existing spelling.
if ($null -ne $existing) { $InstanceId = $existing.Name }
$favs = @()
if ($null -ne $json.PSObject.Properties["favorites"]) { $favs = @($json.favorites | Where-Object { $null -ne $_ }) }

$disabled = @()
if ($VerifyError) {
    # Unverified omp-t3: switch off every enabled instance that launches it, then fail.
    if ($hasInstances) {
        foreach ($p in @($json.providerInstances.PSObject.Properties)) {
            if ((Test-IsOmpT3Instance $p.Value) -and $p.Value.enabled -ne $false) {
                $p.Value | Add-Member -NotePropertyName "enabled" -NotePropertyValue $false -Force
                $disabled += $p.Name
            }
        }
    }
} elseif ($Remove) {
    if ($null -eq $existing) {
        Write-Host "[OK] Aucune instance '$InstanceId' : rien a retirer." -ForegroundColor Cyan
    } elseif (-not (Test-IsOmpT3Instance $existing.Value)) {
        throw "L'instance '$InstanceId' n'est pas une instance Pi pointant vers omp-t3 ; refus de la retirer."
    } else {
        $json.providerInstances.PSObject.Properties.Remove($InstanceId)
        # Only the removed instance's favorites, matched on the exact (case-sensitive) key.
        if ($null -ne $json.PSObject.Properties["favorites"]) {
            $json.favorites = @($favs | Where-Object { $_.provider -cne $InstanceId })
        }
    }
} else {
    if ($null -ne $existing -and $existing.Value.driver -ne "pi") {
        throw "L'instance '$InstanceId' existe deja avec le pilote '$($existing.Value.driver)'. Choisissez un autre -InstanceId."
    }
    if ($null -ne $existing) {
        # A Pi instance pointing at another launcher (upstream pi, a custom wrapper) is not ours to convert.
        $cfgProp = $existing.Value.PSObject.Properties["config"]
        $bpProp = if ($null -ne $cfgProp -and $null -ne $cfgProp.Value) { $cfgProp.Value.PSObject.Properties["binaryPath"] } else { $null }
        # A top-level binaryPath (ignored by T3 Code) pointing at omp-t3 is a broken earlier attempt: migrate it.
        $topBp = $existing.Value.PSObject.Properties["binaryPath"]
        $isOurs = (Test-IsOmpT3Launcher $(if ($null -ne $bpProp) { [string]$bpProp.Value } else { "" })) -or
                  ($null -eq $bpProp -and $null -ne $topBp -and (Test-IsOmpT3Launcher ([string]$topBp.Value)))
        if (-not $isOurs) {
            # Includes a stock Pi instance without binaryPath, which runs `pi` from PATH.
            $what = if ($null -ne $bpProp -and -not [string]::IsNullOrWhiteSpace([string]$bpProp.Value)) { "'$($bpProp.Value)'" } else { "pi (instance Pi standard)" }
            throw "L'instance '$InstanceId' est une instance Pi qui lance $what. Choisissez un autre -InstanceId."
        }
    }
    if ($null -eq $existing) {
        $instance = [pscustomobject]@{ driver = "pi"; displayName = $DisplayName; enabled = $true; config = [pscustomobject]@{} }
        $json.providerInstances | Add-Member -NotePropertyName $InstanceId -NotePropertyValue $instance
    } else {
        # Merge: keep environment, accentColor, displayName and other config fields untouched.
        $instance = $existing.Value
        # `enabled` is left as the user set it: a re-run must not switch a disabled instance back on.
        if ($null -eq $instance.PSObject.Properties["displayName"] -or [string]::IsNullOrWhiteSpace([string]$instance.displayName)) {
            $instance | Add-Member -NotePropertyName "displayName" -NotePropertyValue $DisplayName -Force
        }
        if ($null -eq $instance.PSObject.Properties["config"] -or $null -eq $instance.config) {
            $instance | Add-Member -NotePropertyName "config" -NotePropertyValue ([pscustomobject]@{}) -Force
        }
    }
    # Driver settings MUST live under `config`; top-level binaryPath is silently ignored by T3 Code.
    $instance.config | Add-Member -NotePropertyName "binaryPath" -NotePropertyValue $ompT3Cmd -Force
    if ($null -ne $instance.PSObject.Properties["binaryPath"]) { $instance.PSObject.Properties.Remove("binaryPath") }

    $existingLaunchProp = $instance.config.PSObject.Properties["launchArgs"]
    $existingLaunch = if ($null -ne $existingLaunchProp) { [string]$existingLaunchProp.Value } else { "" }
    if ($Full) {
        if (Test-IsManagedLeanArgs $existingLaunch) {
            $instance.config.PSObject.Properties.Remove("launchArgs")
        } elseif (-not [string]::IsNullOrWhiteSpace($existingLaunch)) {
            Write-Warning "launchArgs personnalises conserves malgre -Full : $existingLaunch"
        }
        if ($null -ne $instance.PSObject.Properties["environment"] -and $null -ne $instance.environment) {
            $filteredEnv = @($instance.environment | Where-Object { $_.name -ne "OMP_T3_KEEP_MCP_TOOLS" })
            if ($filteredEnv.Count -eq 0) {
                $instance.PSObject.Properties.Remove("environment")
            } else {
                $instance.environment = $filteredEnv
            }
        }
    } elseif ($managedLaunchArgs) {
        if ([string]::IsNullOrWhiteSpace($existingLaunch) -or (Test-IsManagedLeanArgs $existingLaunch)) {
            $instance.config | Add-Member -NotePropertyName "launchArgs" -NotePropertyValue $managedLaunchArgs -Force
        } else {
            Write-Warning "launchArgs personnalises deja presents sur '$InstanceId' ; profil leger non applique automatiquement. Videz launchArgs ou ajoutez : $managedLaunchArgs"
        }
        if ($PSBoundParameters.ContainsKey("KeepMcpTools")) {
            $envList = @()
            if ($null -ne $instance.PSObject.Properties["environment"] -and $null -ne $instance.environment) {
                $envList = @($instance.environment | Where-Object { $_.name -ne "OMP_T3_KEEP_MCP_TOOLS" })
            }
            $envList += [pscustomobject]@{ name = "OMP_T3_KEEP_MCP_TOOLS"; value = $KeepMcpTools }
            $instance | Add-Member -NotePropertyName "environment" -NotePropertyValue @($envList) -Force
        }
    }

    foreach ($m in $Favorites) {
        if ($m -notmatch '^[A-Za-z0-9._-]+/[A-Za-z0-9._:/@+-]+$') { Write-Warning "Favori ignore (format <fournisseur>/<modele>) : $m"; continue }
        if (-not ($favs | Where-Object { $_.provider -eq $InstanceId -and $_.model -eq $m })) {
            $favs += [pscustomobject]@{ provider = $InstanceId; model = $m }
        }
    }
    if ($null -eq $json.PSObject.Properties["favorites"]) {
        if ($favs.Count -gt 0) { $json | Add-Member -NotePropertyName "favorites" -NotePropertyValue @($favs) }
    } elseif ($null -ne $json.favorites -or $favs.Count -gt 0) {
        $json.favorites = @($favs)
    }
}

if (-not $VerifyError -and -not $Remove -and $null -ne $instance -and $instance.enabled -eq $false) {
    Write-Host "[WARN] L'instance '$InstanceId' est desactivee (par vous, ou par ce script apres un omp-t3 non verifie). Reactivez-la dans T3 Code si vous voulez l'utiliser." -ForegroundColor Yellow
}
$after = $json | ConvertTo-Json -Depth 32 -Compress
if ($after -ceq $before -and ($settingsExists -or $Remove)) {
    if ($VerifyError) { throw "$VerifyError Aucune instance Oh My Pi active a desactiver." }
    Write-Host "[OK] settings.json deja a jour : aucune reecriture (la sauvegarde .bak existante est conservee)." -ForegroundColor Cyan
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
Write-FileAtomic $settingsPath ($serialized + "`n") "$settingsPath.bak"

if ($VerifyError) {
    throw "$VerifyError Instance(s) desactivee(s) dans T3 Code par precaution : $($disabled -join ', '). Une fois omp-t3 corrige et ce script relance sans erreur, reactivez-la dans T3 Code."
}
if ($Remove) {
    Write-Host "[OK] Instance '$InstanceId' et ses favoris retires de settings.json (sauvegarde : settings.json.bak)." -ForegroundColor Yellow
} else {
    $profileNote = if ($Full) { "profil complet (-Full)" } else { "profil leger par defaut" }
    Write-Host "[OK] '$($instance.displayName)' ($InstanceId) -> $ompT3Cmd ($profileNote) ; $(@($favs | Where-Object { $_.provider -eq $InstanceId }).Count) favori(s). Sauvegarde : settings.json.bak" -ForegroundColor Green
    Write-Host "     Si T3 Code etait ouvert, il recharge settings.json tout seul ; sinon ouvrez-le et choisissez '$($instance.displayName)'." -ForegroundColor Cyan
}