<#
.SYNOPSIS
    Ajoute un agent OpenClaw comme fournisseur dans T3 Code (pont openclaw-t3code-bridge).

.DESCRIPTION
    T3 Code ajoute son serveur MCP a chaque session ACP et `openclaw acp` refuse toute session
    qui en declare un : sans pont, le fil ne s'ouvre jamais. Ce script lance openclaw\setup.mjs,
    qui copie le pont dans ~\.t3code-enhanced, verifie que la commande openclaw repond, puis ecrit
    le fournisseur dans settings.json de T3 Code (sauvegarde : settings.json.bak-openclaw).

    Tous les parametres sont transmis tels quels a openclaw\setup.mjs. Les principaux :
      --url <wss://...>     agent sur une autre machine
      --cwd <dossier>       dossier de travail de l'agent, sur sa machine (necessaire avec --url)
      --openclaw <chemin>   chemin de la commande openclaw si elle n'est pas sur le PATH
      --force               ecrit meme si T3 Code est ouvert
      --remove              retire le fournisseur et le pont
      --dry-run             montre ce qui serait fait
      --help                toutes les options

    Arguments en plus pour `openclaw acp` : PowerShell retire un -- nu quand le script est appele
    directement (.\setup-openclaw.ps1). Ecrivez-le entre apostrophes ('--'), ou passez par
    powershell -File, ou lancez node openclaw\setup.mjs.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-openclaw.ps1

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-openclaw.ps1 --url wss://mon-serveur.mon-reseau.ts.net --cwd /home/agent/.openclaw/workspace

.EXAMPLE
    .\setup-openclaw.ps1 --url wss://mon-serveur.mon-reseau.ts.net '--' --session agent:main:main
#>
$ErrorActionPreference = "Stop"
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Write-Host "[ERREUR] Node.js est introuvable. Installez Node.js 20 ou plus recent (https://nodejs.org), puis relancez." -ForegroundColor Red
    exit 1
}
& $node.Source (Join-Path $PSScriptRoot "openclaw\setup.mjs") @args
exit $LASTEXITCODE
