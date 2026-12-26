#!/usr/bin/env bash
set -euo pipefail

# Installe ou met a jour le fournisseur "IA locale" (CapetLocal) dans T3 Code
# sous Linux et macOS, via omp-t3 isole dans <CapetLocal>/t3code-omp/.

INSTANCE_ID="ia-locale"
DISPLAY_NAME="IA locale"
FORCE=0
REMOVE=0

usage() {
  cat <<'EOF'
Usage : ./setup-ia-locale.sh [options]

Options :
  --instance-id <id>     Identifiant de l'instance dans T3 Code (defaut : ia-locale)
  --display-name <nom>   Nom affiche dans T3 Code (defaut : IA locale)
  --force                Modifie settings.json meme si T3 Code est ouvert
  --remove               Retire l'instance et ses favoris de settings.json (conserve les modeles)
  -h, --help             Affiche cette aide
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --instance-id)
      [ $# -ge 2 ] || { echo "Erreur : --instance-id attend une valeur." >&2; exit 2; }
      INSTANCE_ID="$2"
      shift 2
      ;;
    --display-name)
      [ $# -ge 2 ] || { echo "Erreur : --display-name attend une valeur." >&2; exit 2; }
      DISPLAY_NAME="$2"
      shift 2
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --remove)
      REMOVE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Option inconnue : $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! printf '%s' "$INSTANCE_ID" | grep -Eq '^[A-Za-z][A-Za-z0-9_-]{0,63}$'; then
  echo "Erreur : --instance-id invalide (lettre puis lettres, chiffres, _ ou -, 64 car. max) : $INSTANCE_ID" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Erreur : Node.js est requis mais introuvable dans le PATH." >&2
  exit 1
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
OS_NAME=$(uname -s)

if [ "$OS_NAME" = "Darwin" ]; then
  DEFAULT_APP_DATA="$HOME/Library/Application Support"
else
  DEFAULT_APP_DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
fi

DEFAULT_CAPET_HOME="$DEFAULT_APP_DATA/CapetLocal"
CAPET_LOCAL_HOME_RESOLVED=""

if [ -n "${CAPET_LOCAL_HOME:-}" ]; then
  CAPET_LOCAL_HOME_RESOLVED="${CAPET_LOCAL_HOME}"
elif [ -f "$DEFAULT_CAPET_HOME/home.txt" ]; then
  POINTER_TARGET=$(node -e '
    const fs = require("node:fs");
    const raw = fs.readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, "").trim();
    process.stdout.write(raw);
  ' "$DEFAULT_CAPET_HOME/home.txt")
  if [ -n "$POINTER_TARGET" ]; then
    CAPET_LOCAL_HOME_RESOLVED="$POINTER_TARGET"
  fi
fi
if [ -z "$CAPET_LOCAL_HOME_RESOLVED" ]; then
  CAPET_LOCAL_HOME_RESOLVED="$DEFAULT_CAPET_HOME"
fi

AGENT_DIR="$CAPET_LOCAL_HOME_RESOLVED/t3code-omp"
MODELS_DIR="$CAPET_LOCAL_HOME_RESOLVED/models"
LAUNCHER_PATH="$AGENT_DIR/ia-locale-t3"
CTL_PATH="$AGENT_DIR/ia-locale-ctl"
LEAN_DIR="$DEFAULT_APP_DATA/t3code-enhanced/oh-my-pi"

T3_HOME="${T3CODE_HOME:-$HOME/.t3}"
SETTINGS_PATH="$T3_HOME/userdata/settings.json"

# ---------------------------------------------------------------- 1. Install hook, launcher, ctl & models.yml
if [ "$REMOVE" -eq 0 ]; then
  SRC_DIR="$SCRIPT_DIR/ia-locale"
  SRC_HOOK="$SRC_DIR/ia-locale-hook.cjs"
  SRC_LAUNCHER="$SRC_DIR/ia-locale-t3"
  SRC_CTL="$SRC_DIR/ia-locale-ctl"
  SRC_ADVICE="$SRC_DIR/raisonnement.js"

  if [ ! -f "$SRC_HOOK" ] || [ ! -f "$SRC_LAUNCHER" ] || [ ! -f "$SRC_CTL" ] || [ ! -f "$SRC_ADVICE" ]; then
    echo "Erreur : fichiers IA locale introuvables dans $SRC_DIR (ia-locale-hook.cjs, ia-locale-t3, ia-locale-ctl, raisonnement.js requis)." >&2
    exit 1
  fi

  # Verify omp-t3 is reachable (env override, npm global root, PATH, or standard global paths).
  OMP_FOUND=""
  if [ -n "${OMP_T3_BIN:-}" ] && [ -f "$OMP_T3_BIN" ]; then
    OMP_FOUND="$OMP_T3_BIN"
  elif command -v npm >/dev/null 2>&1; then
    NPM_ROOT=$(npm root -g 2>/dev/null || true)
    if [ -n "$NPM_ROOT" ] && [ -f "$NPM_ROOT/omp-t3/bin/omp-t3" ]; then
      OMP_FOUND="$NPM_ROOT/omp-t3/bin/omp-t3"
    fi
  fi
  if [ -z "$OMP_FOUND" ] && command -v omp-t3 >/dev/null 2>&1; then
    OMP_FOUND=$(command -v omp-t3)
  fi
  if [ -z "$OMP_FOUND" ]; then
    echo "Erreur : omp-t3 est introuvable. Installez-le d'abord : npm install -g omp-t3" >&2
    exit 1
  fi

  mkdir -p "$AGENT_DIR"

  copy_if_changed() {
    local src="$1"
    local dst="$2"
    if [ ! -f "$dst" ] || ! cmp -s "$src" "$dst"; then
      local tmp="${dst}.tmp.$$"
      cp "$src" "$tmp"
      mv -f "$tmp" "$dst"
    fi
  }

  copy_if_changed "$SRC_HOOK" "$AGENT_DIR/ia-locale-hook.cjs"
  copy_if_changed "$SRC_LAUNCHER" "$LAUNCHER_PATH"
  copy_if_changed "$SRC_CTL" "$CTL_PATH"
  # Oh My Pi charge tout seul les extensions .js et .ts de ce dossier.
  mkdir -p "$AGENT_DIR/extensions"
  copy_if_changed "$SRC_ADVICE" "$AGENT_DIR/extensions/raisonnement.js"
  chmod +x "$LAUNCHER_PATH" "$CTL_PATH"

  # Symlink ia-locale-ctl into ~/.local/bin if available or creatable.
  LOCAL_BIN="$HOME/.local/bin"
  if mkdir -p "$LOCAL_BIN" 2>/dev/null; then
    ln -sf "$CTL_PATH" "$LOCAL_BIN/ia-locale-ctl"
    echo "[OK] Hook, lanceur et ia-locale-ctl installes dans $AGENT_DIR (lien : $LOCAL_BIN/ia-locale-ctl)"
  else
    echo "[OK] Hook, lanceur et ia-locale-ctl installes dans $AGENT_DIR"
  fi
fi

# ---------------------------------------------------------------- 2. Check running T3 Code process
if [ "$FORCE" -eq 0 ] && command -v pgrep >/dev/null 2>&1; then
  if pgrep -if 'T3 Code' >/dev/null 2>&1; then
    echo "[SKIP] settings.json non modifie car T3 Code est ouvert : fermez-le ou relancez avec --force."
    exit 2
  fi
fi

# ---------------------------------------------------------------- 3. Generate models.yml + update settings.json (via Node)
node - "$REMOVE" "$INSTANCE_ID" "$DISPLAY_NAME" "$AGENT_DIR" "$MODELS_DIR" "$LAUNCHER_PATH" "$LEAN_DIR" "$SETTINGS_PATH" <<'NODE_EOF'
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const [
  removeFlag,
  instanceIdArg,
  displayName,
  agentDir,
  modelsDir,
  launcherPath,
  leanDir,
  settingsPath,
] = process.argv.slice(2);

const isRemove = removeFlag === '1';
const MAX_JSON_DEPTH = 30;

function writeFileAtomic(filePath, content, backupPath) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    if (backupPath && fs.existsSync(filePath)) {
      fs.copyFileSync(filePath, backupPath);
    }
    fs.renameSync(tmp, filePath);
  } finally {
    if (fs.existsSync(tmp)) {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
}

function getJsonDepth(node) {
  if (node === null || typeof node !== 'object') return 0;
  let max = 0;
  const values = Array.isArray(node) ? node : Object.values(node);
  for (const v of values) {
    const d = getJsonDepth(v);
    if (d > max) max = d;
  }
  return 1 + max;
}

function formatLaunchPath(p) {
  const normalized = p.replace(/\\/g, '/');
  return /\s/.test(normalized) ? `"${normalized}"` : normalized;
}

function isIaLocaleLauncher(bp) {
  if (typeof bp !== 'string' || !bp.trim()) return false;
  const base = path.basename(bp.trim().replace(/^"|"$/g, '')).toLowerCase();
  return base === 'ia-locale-t3' || base === 'ia-locale-t3.cmd';
}

function isIaLocaleInstance(inst) {
  return Boolean(
    inst &&
    typeof inst === 'object' &&
    inst.driver === 'pi' &&
    inst.config &&
    typeof inst.config === 'object' &&
    isIaLocaleLauncher(inst.config.binaryPath)
  );
}

// 1. Generate models.yml when installing
if (!isRemove) {
  const catalog = [
    {
      id: 'muse-glimmer-1.5-30b-24',
      name: 'Muse Glimmer 1.5 30B \u2014 24 Go',
      file: 'Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf',
      contextWindow: 131072,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultLevel: 'high',
    },
    {
      id: 'muse-glimmer-1.5-30b-uncensored-24',
      name: 'Muse Glimmer 1.5 30B non censur\u00e9 \u2014 24 Go',
      file: 'Muse-Glimmer-1.5-30B-Uncensored-Q4_K_M.gguf',
      contextWindow: 131072,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultLevel: 'high',
    },
    {
      id: 'muse-glimmer-1.5-30b-16',
      name: 'Muse Glimmer 1.5 30B \u2014 16 Go',
      file: 'Muse-Glimmer-1.5-30B-UD-IQ3_XXS.gguf',
      contextWindow: 32768,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultLevel: 'high',
    },
    {
      id: 'muse-glimmer-1.5-30b-uncensored-16',
      name: 'Muse Glimmer 1.5 30B non censur\u00e9 \u2014 16 Go',
      file: 'Muse-Glimmer-1.5-30B-Uncensored-IQ3_XXS.gguf',
      contextWindow: 32768,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultLevel: 'high',
    },
    {
      id: 'qwen4-35b-a3b-24',
      name: 'Qwen4 35B-A3B \u2014 24 Go',
      file: 'Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf',
      contextWindow: 131072,
      efforts: ['low', 'high', 'xhigh'],
      defaultLevel: 'high',
    },
    {
      id: 'qwen4-35b-a3b-16',
      name: 'Qwen4 35B-A3B \u2014 12 et 16 Go',
      file: 'Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf',
      contextWindow: 32768,
      efforts: ['low', 'high', 'xhigh'],
      defaultLevel: 'high',
    },
    {
      id: 'qwen4-35b-a3b-uncensored-16-24',
      name: 'Qwen4 35B-A3B non censur\u00e9 \u2014 16 et 24 Go',
      file: 'Qwen4-35B-A3B-Uncensored-AD-IQ4_XS-r2.gguf',
      contextWindow: 131072,
      efforts: ['low', 'high', 'xhigh'],
      defaultLevel: 'high',
    },
    {
      id: 'qwen4-35b-a3b-uncensored-12',
      name: 'Qwen4 35B-A3B non censur\u00e9 \u2014 12 Go',
      file: 'Qwen4-35B-A3B-Uncensored-AD-IQ3_S-r2.gguf',
      contextWindow: 32768,
      efforts: ['low', 'high', 'xhigh'],
      defaultLevel: 'high',
    },
    {
      id: 'swift15-27b-iq4',
      name: 'Swift 1.5 \u2014 24 Go',
      file: 'Swift-1.5-Qwen3.8-27B-IQ4_XS.gguf',
      contextWindow: 131072,
      efforts: ['low', 'medium', 'xhigh'],
      defaultLevel: 'medium',
    },
    {
      id: 'swift15-27b-iq3',
      name: 'Swift 1.5 \u2014 16 Go',
      file: 'Swift-1.5-Qwen3.8-27B-GSQ-RCO-IQ3_XXS-mtp.gguf',
      contextWindow: 32768,
      efforts: ['low', 'medium', 'xhigh'],
      defaultLevel: 'medium',
    },
    {
      id: 'swift15-27b-uncensored-16',
      name: 'Swift 1.5 non censur\u00e9 \u2014 16 Go',
      file: 'Swift-1.5-Qwen3.8-27B-Uncensored-Dynamic-MTP-RCO-IQ3_XXS.gguf',
      contextWindow: 32768,
      efforts: ['low', 'medium', 'xhigh'],
      defaultLevel: 'medium',
    },
    {
      id: 'mistral5-nemochonk-95b-24-q3km',
      name: 'Mistral 5 (NemoChonk 95B-A7B) \u2014 24 Go',
      file: 'NemoChonk-Nano-95B-A7B-Preview-Q3_K_M.gguf',
      contextWindow: 65536,
      efforts: ['low', 'high', 'max'],
      defaultLevel: 'high',
    },
  ];

  const compat = {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: true,
    maxTokensField: 'max_tokens',
    thinkingFormat: 'qwen-chat-template',
    qwenTemplateReasoningEffort: true,
    reasoningContentField: 'reasoning_content',
    requiresReasoningContentForToolCalls: true,
  };

  const modelsList = [];
  const installedIds = [];

  for (const entry of catalog) {
    const modelFile = path.join(modelsDir, entry.file);
    if (fs.existsSync(modelFile)) {
      installedIds.push(entry.id);
      modelsList.push({
        id: entry.id,
        name: entry.name,
        reasoning: true,
        input: ['text', 'image'],
        imageInputDecoder: 'stb',
        contextWindow: entry.contextWindow,
        maxTokens: 16384,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        compat,
        thinking: {
          mode: 'effort',
          efforts: entry.efforts,
          defaultLevel: entry.defaultLevel,
        },
      });
    }
  }

  if (modelsList.length === 0) {
    console.error(`Erreur : aucun modele CapetLocal trouve dans ${modelsDir}. Telechargez au moins un modele avant de lancer ce script.`);
    process.exit(1);
  }

  const modelsDoc = {
    providers: {
      'ia-locale': {
        baseUrl: 'http://127.0.0.1:8190/v1',
        api: 'openai-completions',
        apiKey: 'capet-local',
        models: modelsList,
      },
    },
  };

  // OMP accepts JSON inside models.yml (valid YAML) and preserves UTF-8 names cleanly.
  const modelsJson = `${JSON.stringify(modelsDoc, null, 2)}\n`;
  const modelsYmlPath = path.join(agentDir, 'models.yml');
  const curModelsYml = fs.existsSync(modelsYmlPath) ? fs.readFileSync(modelsYmlPath, 'utf8') : null;
  if (curModelsYml !== modelsJson) {
    writeFileAtomic(modelsYmlPath, modelsJson, null);
    const cachedModelsPath = path.join(agentDir, 'cache', 'omp-t3', 'models.json');
    if (fs.existsSync(cachedModelsPath)) {
      try { fs.unlinkSync(cachedModelsPath); } catch {}
    }
  }
  console.log(`[OK] models.yml genere (${modelsList.length} modele(s) : ${installedIds.join(', ')})`);
}

// 2. Update T3 Code settings.json atomically
const settingsExists = fs.existsSync(settingsPath);
let origMtimeMs = null;
let json;

if (settingsExists) {
  origMtimeMs = fs.statSync(settingsPath).mtimeMs;
  const raw = fs.readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '');
  json = JSON.parse(raw);
} else {
  json = {};
}

if (!json || typeof json !== 'object' || Array.isArray(json)) {
  console.error(`Erreur : settings.json est vide ou n'est pas un objet JSON : ${settingsPath}`);
  process.exit(1);
}

const depth = getJsonDepth(json);
if (depth > MAX_JSON_DEPTH) {
  console.error(`Erreur : settings.json est trop imbrique (${depth} niveaux > ${MAX_JSON_DEPTH}) ; rien n'a ete modifie.`);
  process.exit(1);
}

const before = JSON.stringify(json);
const hasInstances = Boolean(json.providerInstances && typeof json.providerInstances === 'object' && !Array.isArray(json.providerInstances));
if (!hasInstances && !isRemove) {
  json.providerInstances = {};
}

let instanceId = instanceIdArg;
if (json.providerInstances && typeof json.providerInstances === 'object') {
  const matchedKey = Object.keys(json.providerInstances).find((k) => k.toLowerCase() === instanceId.toLowerCase());
  if (matchedKey) instanceId = matchedKey;
}
const existing = json.providerInstances ? json.providerInstances[instanceId] : undefined;

let favs = Array.isArray(json.favorites) ? json.favorites.filter((f) => f != null) : [];

if (isRemove) {
  if (existing === undefined) {
    console.log(`[OK] Aucune instance '${instanceId}' : rien a retirer.`);
  } else if (!isIaLocaleInstance(existing)) {
    console.error(`Erreur : l'instance '${instanceId}' n'est pas une instance Pi pointant vers ia-locale-t3 ; refus de la retirer.`);
    process.exit(1);
  } else {
    delete json.providerInstances[instanceId];
    if (Array.isArray(json.favorites)) {
      json.favorites = favs.filter((f) => f.provider !== instanceId);
    }
  }
} else {
  if (existing !== undefined && existing.driver !== 'pi') {
    console.error(`Erreur : l'instance '${instanceId}' existe deja avec le pilote '${existing.driver}'. Choisissez un autre --instance-id.`);
    process.exit(1);
  }
  if (existing !== undefined && !isIaLocaleInstance(existing)) {
    console.error(`Erreur : l'instance '${instanceId}' pointe deja vers un autre lanceur. Choisissez un autre --instance-id.`);
    process.exit(1);
  }

  let instance;
  if (existing === undefined) {
    instance = {
      driver: 'pi',
      displayName,
      enabled: true,
      usageAccess: 'allowed',
      config: {},
    };
    json.providerInstances[instanceId] = instance;
  } else {
    instance = existing;
    if (typeof instance.displayName !== 'string' || !instance.displayName.trim()) {
      instance.displayName = displayName;
    }
    if (instance.usageAccess === undefined) {
      instance.usageAccess = 'allowed';
    }
    if (!instance.config || typeof instance.config !== 'object') {
      instance.config = {};
    }
  }

  instance.config.binaryPath = launcherPath;

  const ecoPath = path.join(leanDir, 'eco.yml');
  const slimPath = path.join(leanDir, 'slim-t3.ts');
  // No `ask`: since omp 19.1 it sends an HTML form that T3 Code ignores, so the turn would hang forever.
  let launchArgs = '--no-lsp --tools read,bash,edit,write,grep,glob,web_search';
  if (fs.existsSync(ecoPath) && fs.existsSync(slimPath)) {
    launchArgs = `${launchArgs} --config ${formatLaunchPath(ecoPath)} --extension ${formatLaunchPath(slimPath)}`;
  }
  instance.config.launchArgs = launchArgs;

  const defaultFavorites = [
    'ia-locale/muse-glimmer-1.5-30b-24',
    'ia-locale/muse-glimmer-1.5-30b-uncensored-24',
  ];
  for (const favModel of defaultFavorites) {
    if (!favs.some((f) => f.provider === instanceId && f.model === favModel)) {
      favs.push({ provider: instanceId, model: favModel });
    }
  }
  if (json.favorites !== undefined || favs.length > 0) {
    json.favorites = favs;
  }
}

const after = JSON.stringify(json);
if (after === before && (settingsExists || isRemove)) {
  console.log('[OK] settings.json deja a jour : aucune reecriture.');
  process.exit(0);
}

const serialized = `${JSON.stringify(json, null, 2)}\n`;
JSON.parse(serialized); // sanity check before write

if (settingsExists && fs.statSync(settingsPath).mtimeMs !== origMtimeMs) {
  console.error('Erreur : settings.json a change pendant l\'operation ; modification annulee.');
  process.exit(1);
}
if (!settingsExists && fs.existsSync(settingsPath)) {
  console.error('Erreur : settings.json a ete cree pendant l\'operation ; modification annulee.');
  process.exit(1);
}

writeFileAtomic(settingsPath, serialized, `${settingsPath}.bak-ia-locale`);

if (isRemove) {
  console.log(`[OK] Instance '${instanceId}' et ses favoris retires de settings.json (sauvegarde : settings.json.bak-ia-locale).`);
} else {
  const favCount = favs.filter((f) => f.provider === instanceId).length;
  console.log(`[OK] '${json.providerInstances[instanceId].displayName}' (${instanceId}) -> ${launcherPath} ; ${favCount} favori(s). Sauvegarde : settings.json.bak-ia-locale`);
}
NODE_EOF
