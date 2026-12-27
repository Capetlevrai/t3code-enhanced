#!/usr/bin/env node
// Adds an "OpenClaw" provider to T3 Code, going through openclaw-t3code-bridge.
// Same script on Windows, Linux and inside WSL. No dependency.
//
//   node openclaw/setup.mjs                         agent on this machine
//   node openclaw/setup.mjs --url wss://host.tailnet.ts.net --cwd /home/agent/.openclaw/workspace
//   node openclaw/setup.mjs --remove
//
// What it does:
//   1. copies the bridge to ~/.t3code-enhanced/ (a stable path, outside this clone)
//   2. checks that the bridge finds the openclaw command (--bridge-check)
//   3. writes the provider in T3 Code's settings.json (backup of the first state: settings.json.bak-openclaw)

import { spawnSync } from "node:child_process";
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE_NAME = "openclaw-t3code-bridge.mjs";
const SOURCE = join(HERE, BRIDGE_NAME);
const IS_WINDOWS = process.platform === "win32";

const HELP = `Ajoute le fournisseur OpenClaw a T3 Code (pont openclaw-t3code-bridge).

Usage : node openclaw/setup.mjs [options] [-- arguments en plus pour "openclaw acp"]

  --url <adresse>        adresse de l'agent s'il tourne sur une autre machine (wss://...)
  --token-file <chemin>  fichier qui contient le jeton d'acces de l'agent, si besoin
  --cwd <dossier>        dossier de travail de l'agent, sur SA machine (necessaire avec --url)
  --openclaw <chemin>    chemin de la commande openclaw si elle n'est pas trouvee toute seule
  --log <fichier>        fait tenir un journal au pont
  --name <nom>           nom affiche dans T3 Code (defaut : OpenClaw)
  --id <identifiant>     identifiant de l'instance (defaut : openclaw)
  --t3-home <dossier>    dossier de T3 Code (defaut : T3CODE_HOME, sinon ~/.t3)
  --install-dir <dossier> ou copier le pont (defaut : ~/.t3code-enhanced)
  --force                ecrit settings.json meme si T3 Code est ouvert
  --skip-check           n'exige pas que la commande openclaw reponde
  --remove               retire le fournisseur et le pont
  --dry-run              montre ce qui serait fait, sans rien ecrire
  --help                 affiche cette aide

Codes de sortie : 0 fait, 1 erreur, 2 T3 Code est ouvert (fermez-le ou ajoutez --force).
`;

function fail(message, code = 1) {
  console.error(`[ERREUR] ${message}`);
  process.exit(code);
}

// Git Bash rewrites /home/x to <Git folder>/home/x before Node sees it. Looking
// for the Git folder itself finds it wherever it is installed, and leaves
// alone a project that merely sits in a folder called "Git".
function isInsideGitForWindows(path) {
  if (!IS_WINDOWS || !/^[A-Za-z]:[\\/]/.test(path)) return false;
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "git-bash.exe"))) return true;
    if (dir === dirname(dir)) return false;
  }
}

const options = {
  url: null, tokenFile: null, cwd: null, openclaw: null, log: null,
  name: "OpenClaw", id: "openclaw", t3Home: null, installDir: null,
  force: false, skipCheck: false, remove: false, dryRun: false, extra: [],
};
const VALUE_OPTIONS = {
  "--url": "url", "--token-file": "tokenFile", "--cwd": "cwd", "--openclaw": "openclaw", "--log": "log",
  "--name": "name", "--id": "id", "--t3-home": "t3Home", "--install-dir": "installDir",
};
const FLAG_OPTIONS = { "--force": "force", "--skip-check": "skipCheck", "--remove": "remove", "--dry-run": "dryRun" };

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--help" || arg === "-h") {
    process.stdout.write(HELP);
    process.exit(0);
  } else if (arg === "--") {
    options.extra = argv.slice(i + 1);
    break;
  } else if (Object.hasOwn(VALUE_OPTIONS, arg)) {
    const value = argv[++i];
    // "--cwd --force": the value was forgotten, do not swallow the next option.
    if (value === undefined || value === "" || value.startsWith("--")) fail(`l'option ${arg} attend une valeur.`);
    options[VALUE_OPTIONS[arg]] = value;
  } else if (Object.hasOwn(FLAG_OPTIONS, arg)) options[FLAG_OPTIONS[arg]] = true;
  else {
    // PowerShell removes a bare -- when a .ps1 is called directly.
    const hint = IS_WINDOWS ? " Pour un argument destine a openclaw acp, placez-le apres -- ; avec .\\setup-openclaw.ps1, ecrivez '--' entre apostrophes." : "";
    fail(`option inconnue : ${arg} (voir --help).${hint}`);
  }
}

if (!/^[A-Za-z0-9_-]{1,64}$/.test(options.id)) fail("--id : lettres, chiffres, tirets et tirets bas seulement.");
// These names reach the prototype of the object instead of adding a key to it.
if (["__proto__", "constructor", "prototype"].includes(options.id)) fail(`--id : '${options.id}' est un nom reserve, choisissez-en un autre.`);
if (Number(process.versions.node.split(".")[0]) < 20) fail(`Node.js 20 ou plus recent est necessaire (ici : ${process.version}).`);
if (options.url && !/^wss?:\/\//i.test(options.url)) fail("--url doit commencer par wss:// (ou ws:// en local).");
if (options.cwd && isInsideGitForWindows(options.cwd)) {
  fail(`--cwd vaut '${options.cwd}' : Git Bash a transforme le chemin Linux en chemin Windows. Relancez depuis PowerShell, ou avec MSYS_NO_PATHCONV=1 devant la commande.`);
}
if (options.url && !options.cwd && !options.remove) {
  console.warn("[WARN] --url sans --cwd : si l'agent refuse le dossier de vos projets, relancez avec --cwd <dossier de travail de l'agent sur sa machine>.");
}

const t3Home = resolve(options.t3Home || process.env.T3CODE_HOME || join(homedir(), ".t3"));
const settingsPath = join(t3Home, "userdata", "settings.json");
const installDir = resolve(options.installDir || join(homedir(), ".t3code-enhanced"));
const bridgePath = join(installDir, BRIDGE_NAME);
// Absolute local paths: T3 Code does not start the bridge from this folder.
const absolute = (path) => resolve(path);
// A bare name ("openclaw") is looked up on the PATH by the bridge: keep it.
const commandOrPath = (value) => (/[\\/]/.test(value) ? absolute(value) : value);

// Ours = started through the bridge. Other acpRegistry providers are not.
function isOurs(instance) {
  const args = instance?.config?.commandArgs;
  return instance?.driver === "acpRegistry" && Array.isArray(args) && args.some((arg) => typeof arg === "string" && arg.endsWith(BRIDGE_NAME));
}

function findInstance(json) {
  const instances = json.providerInstances;
  return instances && typeof instances === "object" && Object.hasOwn(instances, options.id) ? { value: instances[options.id] } : null;
}

function t3IsRunning() {
  try {
    const runtime = JSON.parse(readFileSync(join(t3Home, "userdata", "server-runtime.json"), "utf8"));
    if (!Number.isInteger(runtime.pid)) return false;
    process.kill(runtime.pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error?.code === "EPERM";
  }
}

// T3 Code does not always see the same PATH as this shell (nvm, fnm, a GUI
// start): write the full path of the Node that runs this script, the one the
// check below was made with. Run the setup again after moving or removing it.
function nodeCommand() {
  return process.execPath;
}

function readSettings() {
  if (!existsSync(settingsPath)) return { json: {}, mtimeMs: null };
  // Date first: a change made while reading is then seen by writeSettings.
  let mtimeMs;
  let text;
  try {
    mtimeMs = statSync(settingsPath).mtimeMs;
    text = readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, "");
  } catch (error) {
    fail(`lecture de settings.json impossible (${error.code || error.message}) ; rien n'a ete modifie : ${settingsPath}`);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch (error) {
    fail(`settings.json n'est pas du JSON valide (${error.message}) : ${settingsPath}`);
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) fail(`settings.json n'est pas un objet JSON : ${settingsPath}`);
  return { json, mtimeMs };
}

// Returns what to tell the user about the backup.
function writeSettings(json, mtimeMs) {
  const currentMtime = () => (existsSync(settingsPath) ? statSync(settingsPath).mtimeMs : null);
  const changed = "settings.json a change pendant l'operation ; rien n'a ete modifie. Relancez.";
  if (currentMtime() !== mtimeMs) fail(changed);
  if (mtimeMs === null && lstatSync(settingsPath, { throwIfNoEntry: false })) fail(`settings.json est un lien vers un fichier absent ; rien n'a ete modifie : ${settingsPath}`);
  const backup = `${settingsPath}.bak-openclaw`;
  let temporary = null;
  let backupMade = false;
  let note = "";
  let problem = null;
  try {
    mkdirSync(dirname(settingsPath), { recursive: true });
    // Write next to the real file, so that a symbolic link stays a link.
    const target = mtimeMs === null ? settingsPath : realpathSync(settingsPath);
    const mode = mtimeMs === null || IS_WINDOWS ? null : statSync(target).mode & 0o777;
    if (mtimeMs !== null) {
      // The first backup is the state before OpenClaw: never replace it.
      if (existsSync(backup)) note = " (sauvegarde d'origine conservee : settings.json.bak-openclaw)";
      else {
        copyFileSync(settingsPath, backup, constants.COPYFILE_EXCL);
        backupMade = true;
        note = " (sauvegarde : settings.json.bak-openclaw)";
      }
    }
    temporary = `${target}.tmp-openclaw-${process.pid}`;
    writeFileSync(temporary, `${JSON.stringify(json, null, 2)}\n`, mode === null ? {} : { mode });
    // The umask may have removed rights the original file had.
    if (mode !== null) chmodSync(temporary, mode);
    JSON.parse(readFileSync(temporary, "utf8"));
    // Windows: an antivirus or T3 Code can hold the file for a moment.
    for (let attempt = 1; ; attempt++) {
      if (currentMtime() !== mtimeMs) {
        problem = changed;
        break;
      }
      try {
        renameSync(temporary, target);
        return note;
      } catch (error) {
        if (!IS_WINDOWS || !["EPERM", "EACCES", "EBUSY"].includes(error.code) || attempt >= 15) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      }
    }
  } catch (error) {
    problem = `ecriture de settings.json impossible (${error.code || error.message}) : fichier verrouille par un autre programme ou protege en ecriture. Rien n'a ete modifie. Fermez T3 Code et tout editeur ouvert sur ce fichier, puis relancez : ${settingsPath}`;
  }
  // Nothing was written: leave no trace, not even a backup that would be stale next time.
  try {
    if (temporary) rmSync(temporary, { force: true });
    if (backupMade) rmSync(backup, { force: true });
  } catch {
    // The message below matters more than a leftover file.
  }
  fail(problem);
}

const running = t3IsRunning();
const { json, mtimeMs } = readSettings();
const before = JSON.stringify(json);

if (options.remove) {
  const existing = findInstance(json);
  const had = existing !== null;
  let backupNote = "";
  if (had) {
    if (!isOurs(existing.value)) fail(`'${options.id}' n'est pas un fournisseur ajoute par ce script (${existing.value?.driver}) ; rien n'a ete modifie.`);
    if (running && !options.force) {
      console.log("[SKIP] settings.json non modifie car T3 Code est ouvert : fermez-le ou relancez avec --force.");
      process.exit(2);
    }
    delete json.providerInstances[options.id];
    if (Array.isArray(json.favorites)) json.favorites = json.favorites.filter((favorite) => favorite?.provider !== options.id);
    if (!options.dryRun) backupNote = writeSettings(json, mtimeMs);
  }
  console.log(had ? `[OK] Fournisseur '${options.id}' retire de ${settingsPath}${backupNote}.` : `[OK] Aucun fournisseur '${options.id}' dans ${settingsPath}.`);
  // Another instance (second agent, other --id) may still use the bridge.
  const stillUsed = Object.values(json.providerInstances || {}).some((instance) => instance?.config?.commandArgs?.includes?.(bridgePath));
  if (stillUsed) console.log(`[OK] Pont conserve dans ${installDir} : un autre fournisseur s'en sert.`);
  else {
    if (!options.dryRun && existsSync(bridgePath)) rmSync(bridgePath);
    console.log(`[OK] Pont retire de ${installDir}.`);
  }
  if (options.dryRun) console.log("     Essai a blanc : rien n'a ete ecrit.");
  process.exit(0);
}

if (!existsSync(SOURCE)) fail(`pont introuvable a cote de ce script : ${SOURCE}`);

// Checked before the bridge is copied: a refusal must change nothing.
if (json.providerInstances !== undefined && (typeof json.providerInstances !== "object" || Array.isArray(json.providerInstances) || json.providerInstances === null)) {
  fail("settings.json : providerInstances n'est pas un objet ; rien n'a ete modifie.");
}
const existing = findInstance(json);
if (existing && !isOurs(existing.value)) fail(`l'identifiant '${options.id}' est deja pris par un autre fournisseur (${existing.value?.driver}) ; rien n'a ete modifie. Choisissez-en un autre avec --id.`);
const previous = existing?.value;

const bridgeArgs = [];
if (options.openclaw) bridgeArgs.push("--bridge-openclaw", commandOrPath(options.openclaw));
if (options.cwd) bridgeArgs.push("--bridge-cwd", options.cwd);
if (options.log) bridgeArgs.push("--bridge-log", absolute(options.log));
if (options.url) bridgeArgs.push("--url", options.url);
if (options.tokenFile) {
  if (!existsSync(options.tokenFile)) fail(`fichier de jeton introuvable : ${options.tokenFile}`);
  bridgeArgs.push("--token-file", absolute(options.tokenFile));
}
bridgeArgs.push(...options.extra);

// 1. Bridge copy.
if (!options.dryRun) {
  mkdirSync(installDir, { recursive: true });
  copyFileSync(SOURCE, bridgePath);
}
console.log(`[OK] Pont ${options.dryRun ? "a copier" : "copie"} dans ${bridgePath}`);

// 2. Does the bridge find openclaw? The variable only shortens the wait in tests.
const checkTimeout = Number(process.env.OPENCLAW_T3_SETUP_CHECK_TIMEOUT_MS) || 30000;
const check = spawnSync(process.execPath, [options.dryRun ? SOURCE : bridgePath, ...(options.openclaw ? ["--bridge-openclaw", commandOrPath(options.openclaw)] : []), "--bridge-check"], {
  encoding: "utf8",
  windowsHide: true,
  timeout: checkTimeout,
});
const checkLine = check.error?.code === "ETIMEDOUT" ? `la commande openclaw n'a pas repondu en ${checkTimeout / 1000} s` : `${check.stdout || ""}`.trim();
if (check.status === 0) console.log(`[OK] ${checkLine}`);
else if (options.skipCheck) console.warn(`[WARN] ${checkLine || "la commande openclaw ne repond pas"} (--skip-check : on continue).`);
else fail(`${checkLine || "la commande openclaw ne repond pas"}\n         Installez OpenClaw sur cette machine (https://docs.openclaw.ai/install), indiquez --openclaw <chemin>, ou ajoutez --skip-check.`);

// 3. Provider in settings.json.
json.providerInstances = json.providerInstances || {};
json.providerInstances[options.id] = {
  ...(previous || {}),
  driver: "acpRegistry",
  displayName: options.name,
  enabled: previous?.enabled ?? true,
  config: { ...(previous?.config || {}), source: "local", commandPath: nodeCommand(), commandArgs: [bridgePath, ...bridgeArgs] },
};

if (JSON.stringify(json) === before) {
  console.log(`[OK] settings.json deja a jour : aucune reecriture (${settingsPath}).`);
} else if (options.dryRun) {
  console.log(`[OK] Essai a blanc : le fournisseur '${options.id}' serait ecrit dans ${settingsPath} :`);
  console.log(JSON.stringify(json.providerInstances[options.id], null, 2));
} else if (running && !options.force) {
  console.log("[SKIP] settings.json non modifie car T3 Code est ouvert : fermez-le ou relancez avec --force.");
  process.exit(2);
} else {
  const backupNote = writeSettings(json, mtimeMs);
  console.log(`[OK] Fournisseur '${options.name}' (${options.id}) ecrit dans ${settingsPath}${backupNote}.`);
}
if (json.providerInstances[options.id].enabled === false) console.warn(`[WARN] L'instance '${options.id}' est desactivee dans T3 Code : reactivez-la dans Settings -> Providers.`);
console.log(`     Dans T3 Code : ouvrez un nouveau fil et choisissez '${options.name}'. ${running ? "T3 Code recharge settings.json tout seul." : "Lancez T3 Code."}`);
