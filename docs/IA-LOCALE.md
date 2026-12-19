# Fournisseur « IA locale » (CapetLocal) dans T3 Code

Intègre vos modèles locaux **CapetLocal** (`http://127.0.0.1:8190/v1`) dans **T3 Code** sous un fournisseur dédié **« IA locale »**, complètement isolé de votre instance cloud « Oh My Pi » :

- **Isolation complète** : `ia-locale-hook.cjs` redirige `PI_CODING_AGENT_DIR` et `XDG_CACHE_HOME` vers `<CapetLocal>/t3code-omp/`, supprime les clés API cloud de l'environnement du sous-processus et démarre automatiquement la passerelle standalone CapetLocal (`127.0.0.1:8190`) lors d'une session RPC si Paseo n'est pas ouvert.
- **Écriture sûre** : `settings.json` est mis à jour de façon atomique avec sauvegarde (`settings.json.bak-ia-locale`), en préservant tous vos autres fournisseurs (Claude, Codex, OpenCode, Oh My Pi, Antigravity…).
- **Contrôle GPU en 1 clic** : libérez la VRAM instantanément (`stop`) ou activez le **mode jeu** (`pause`) qui bloque le réveil automatique du modèle.

---

## Prérequis

1. **CapetLocal** installé avec au moins un modèle GGUF téléchargé dans `<CapetLocal>/models/`.
2. **Node.js** et **omp-t3** installés globalement :
   ```bash
   npm install -g omp-t3
   ```

---

## Installation

### Windows (PowerShell + pastille dans la barre de titre)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-ia-locale.ps1
```

- Ajoutez `-Force` si T3 Code est déjà ouvert (T3 Code recharge `settings.json` à chaud).
- Une **pastille GPU** légère dans la barre de titre de T3 Code affiche en temps réel l'état du moteur, le modèle actif, la VRAM utilisée et propose les actions **Stop** (libérer le GPU) et **Pause** (mode jeu).
- Pour retirer l'instance : `.\setup-ia-locale.ps1 -Remove`.

### Linux (`setup-ia-locale.sh` + `ia-locale-ctl` + Waybar)

```bash
chmod +x ./setup-ia-locale.sh
./setup-ia-locale.sh
```

Le script :
1. Résout `<CapetLocal>` via `$CAPET_LOCAL_HOME`, `${XDG_DATA_HOME:-~/.local/share}/CapetLocal/home.txt` ou `~/.local/share/CapetLocal`.
2. Copie `ia-locale-hook.cjs`, `ia-locale-t3` et `ia-locale-ctl` dans `<CapetLocal>/t3code-omp/` et crée un lien `~/.local/bin/ia-locale-ctl`.
3. Génère `<CapetLocal>/t3code-omp/models.yml` à partir des modèles présents dans `<CapetLocal>/models/`.
4. Enregistre `providerInstances["ia-locale"]` et les favoris Muse Glimmer 1.5 dans `~/.t3/userdata/settings.json`.

#### Intégration Waybar (Hyprland / Sway / wlroots)

Ajoutez ce module dans `~/.config/waybar/config.jsonc` :

```jsonc
"custom/ia-locale": {
  "exec": "ia-locale-ctl --waybar",
  "return-type": "json",
  "interval": 5,
  "on-click": "ia-locale-ctl stop",
  "on-click-right": "ia-locale-ctl pause",
  "on-click-middle": "ia-locale-ctl start"
}
```

Classes CSS émises : `ready`, `starting`, `paused`, `stopped`, `offline`, `error`.

### macOS (`setup-ia-locale.sh` + `ia-locale-ctl` + SwiftBar)

```bash
chmod +x ./setup-ia-locale.sh
./setup-ia-locale.sh
```

Le dossier CapetLocal par défaut sur macOS est `~/Library/Application Support/CapetLocal` (avec prise en charge de `CAPET_LOCAL_HOME` et `home.txt`).

#### Intégration SwiftBar / xbar (barre de menus macOS)

Créez un plugin exécutable dans votre dossier SwiftBar, par exemple `ia-locale.5s.sh` :

```bash
#!/usr/bin/env bash
exec "$HOME/.local/bin/ia-locale-ctl" --swiftbar
```

```bash
chmod +x ~/SwiftBar/ia-locale.5s.sh
```

Le menu affiche l'état, le modèle actif, le contexte, la VRAM, DFlash/Vision et des boutons 1-clic **Démarrer**, **Libérer le GPU (Stop)** et **Mode jeu (Pause / Reprendre)**.

---

## Contrôle GPU (`ia-locale-ctl`)

| Commande | Endpoint passerelle | Effet |
| --- | --- | --- |
| `ia-locale-ctl status` | `GET /capet/status` | Affiche l'état, le modèle, le contexte, la VRAM et DFlash/Vision |
| `ia-locale-ctl stop` | `POST /capet/stop` | Décharge le modèle immédiatement et libère la VRAM |
| `ia-locale-ctl start` | `POST /capet/resume` + `POST /capet/apply` | Quitte la pause si besoin et charge le modèle sur le GPU |
| `ia-locale-ctl pause` | `POST /capet/pause` | **Mode jeu** : libère le GPU et bloque tout réveil automatique |
| `ia-locale-ctl resume` | `POST /capet/resume` | Quitte le mode jeu et réautorise le réveil automatique |
| `ia-locale-ctl --waybar` | `GET /capet/status` | JSON 1 ligne `{ text, tooltip, class }` pour Waybar |
| `ia-locale-ctl --swiftbar` | `GET /capet/status` | Format menu SwiftBar / xbar |
| `ia-locale-ctl --json` | `GET /capet/status` | JSON brut de la passerelle |

---

## Modèles pris en charge

Le générateur `models.yml` détecte automatiquement les fichiers GGUF présents dans `<CapetLocal>/models/` :

### Muse Glimmer 1.5 (favoris par défaut)

| ID modèle | Nom affiché | Fichier GGUF | Contexte |
| --- | --- | --- | ---: |
| `muse-glimmer-1.5-30b-24` | Muse Glimmer 1.5 30B — 24 Go | `Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf` | 128k |
| `muse-glimmer-1.5-30b-uncensored-24` | Muse Glimmer 1.5 30B non censuré — 24 Go | `Muse-Glimmer-1.5-30B-Uncensored-Q4_K_M.gguf` | 128k |
| `muse-glimmer-1.5-30b-16` | Muse Glimmer 1.5 30B — 16 Go | `Muse-Glimmer-1.5-30B-UD-IQ3_XXS.gguf` | 32k |
| `muse-glimmer-1.5-30b-uncensored-16` | Muse Glimmer 1.5 30B non censuré — 16 Go | `Muse-Glimmer-1.5-30B-Uncensored-IQ3_XXS.gguf` | 32k |

### Autres modèles du catalogue détectés automatiquement

- **Qwen4 35B-A3B** (24 Go, 12-16 Go, et variantes non censurées 16-24 Go / 12 Go)
- **Swift 1.5** (24 Go, 16 Go, et variante non censurée 16 Go)
- **Mistral 5 (NemoChonk 95B-A7B)** (24 Go)

---

## Options & désinstallation

```bash
# Forcer la mise a jour si T3 Code est ouvert
./setup-ia-locale.sh --force

# Retirer l'instance "ia-locale" et ses favoris (ne supprime pas vos modeles)
./setup-ia-locale.sh --remove --force
```
