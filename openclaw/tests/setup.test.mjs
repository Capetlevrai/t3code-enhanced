// Automated tests of openclaw/setup.mjs. Everything happens in temporary
// folders: no real T3 Code settings are read or written.
//   node --test openclaw/tests/setup.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const HERE = dirname(fileURLToPath(import.meta.url));
const SETUP = join(HERE, "..", "setup.mjs");
const FAKE = join(HERE, "fake-openclaw.mjs");
const tmpRoot = mkdtempSync(join(tmpdir(), "openclaw setup tests "));
process.on("exit", () => rmSync(tmpRoot, { recursive: true, force: true }));
let counter = 0;
const IS_WINDOWS = process.platform === "win32";
const windowsOnly = { skip: IS_WINDOWS ? false : "propre a Windows" };
const posixOnly = { skip: IS_WINDOWS ? "droits et liens POSIX : Linux et macOS seulement" : false };

// A fresh, empty T3 Code home and install folder for each test.
function sandbox(settings) {
  const root = join(tmpRoot, `case ${++counter}`);
  const t3Home = join(root, "t3 home");
  const installDir = join(root, "install dir");
  mkdirSync(join(t3Home, "userdata"), { recursive: true });
  const settingsPath = join(t3Home, "userdata", "settings.json");
  if (settings !== undefined) writeFileSync(settingsPath, typeof settings === "string" ? settings : JSON.stringify(settings, null, 2));
  const runWith = (extraEnv, ...args) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(OPENCLAW_|T3CODE_|FAKE_)/i.test(key)) delete env[key];
    Object.assign(env, extraEnv);
    return spawnSync(process.execPath, [SETUP, "--t3-home", t3Home, "--install-dir", installDir, ...args], { encoding: "utf8", env, windowsHide: true });
  };
  return {
    t3Home,
    installDir,
    settingsPath,
    bridgePath: join(installDir, "openclaw-t3code-bridge.mjs"),
    run: (...args) => runWith({}, ...args),
    runWith,
    leftovers: () => readdirSync(join(t3Home, "userdata")).filter((name) => name !== "settings.json"),
    read: () => JSON.parse(readFileSync(settingsPath, "utf8")),
    markRunning: () => writeFileSync(join(t3Home, "userdata", "server-runtime.json"), JSON.stringify({ pid: process.pid })),
  };
}

test("fresh install: copies the bridge and writes the provider", () => {
  const s = sandbox();
  const result = s.run("--openclaw", FAKE);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.ok(existsSync(s.bridgePath));
  const instance = s.read().providerInstances.openclaw;
  assert.equal(instance.driver, "acpRegistry");
  assert.equal(instance.displayName, "OpenClaw");
  assert.equal(instance.enabled, true);
  assert.equal(instance.config.source, "local");
  assert.deepEqual(instance.config.commandArgs, [s.bridgePath, "--bridge-openclaw", FAKE]);
  assert.match(result.stdout, /OpenClaw 0\.0\.0-fake/);
  assert.ok(!existsSync(`${s.settingsPath}.bak-openclaw`), "no backup when there was no file");
});

test("the provider it writes really opens a session, like T3 Code would start it", async () => {
  const s = sandbox();
  assert.equal(s.run("--openclaw", FAKE, "--cwd", "/home/atlas/.openclaw/workspace", "--url", "wss://agent.example.ts.net").status, 0);
  const { commandPath, commandArgs } = s.read().providerInstances.openclaw.config;
  const child = spawn(commandPath === "node" ? process.execPath : commandPath, commandArgs, { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const answer = await new Promise((resolve, reject) => {
    createInterface({ input: child.stdout }).on("line", (line) => resolve(JSON.parse(line)));
    child.on("error", reject);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "C:\\projets\\site", mcpServers: [{ name: "t3-code" }] } })}\n`);
  });
  child.stdin.end();
  assert.equal(answer.result._meta.cwd, "/home/atlas/.openclaw/workspace");
});

test("existing settings are kept, a backup is made, a second run changes nothing", () => {
  const original = { theme: "dark", favorites: [{ provider: "codex", model: "x" }], providerInstances: { codex: { driver: "codex" }, grok_cli: { driver: "acpRegistry", displayName: "Grok", config: { commandPath: "grok.exe" } } } };
  const s = sandbox(original);
  assert.equal(s.run("--openclaw", FAKE, "--name", "Atlas", "--id", "atlas").status, 0);
  const after = s.read();
  assert.equal(after.theme, "dark");
  assert.deepEqual(after.favorites, original.favorites);
  assert.deepEqual(after.providerInstances.codex, original.providerInstances.codex);
  assert.deepEqual(after.providerInstances.grok_cli, original.providerInstances.grok_cli);
  assert.equal(after.providerInstances.atlas.displayName, "Atlas");
  assert.deepEqual(JSON.parse(readFileSync(`${s.settingsPath}.bak-openclaw`, "utf8")), original);
  const text = readFileSync(s.settingsPath, "utf8");
  const again = s.run("--openclaw", FAKE, "--name", "Atlas", "--id", "atlas");
  assert.equal(again.status, 0);
  assert.match(again.stdout, /deja a jour/);
  assert.equal(readFileSync(s.settingsPath, "utf8"), text);
});

test("a second run updates the arguments and keeps what the user changed in T3 Code", () => {
  const s = sandbox();
  s.run("--openclaw", FAKE);
  const edited = s.read();
  edited.providerInstances.openclaw.enabled = false;
  edited.providerInstances.openclaw.config.environment = { FOO: "bar" };
  writeFileSync(s.settingsPath, JSON.stringify(edited));
  const result = s.run("--openclaw", FAKE, "--cwd", "/srv/agent");
  assert.equal(result.status, 0);
  const instance = s.read().providerInstances.openclaw;
  assert.equal(instance.enabled, false);
  assert.deepEqual(instance.config.environment, { FOO: "bar" });
  assert.deepEqual(instance.config.commandArgs, [s.bridgePath, "--bridge-openclaw", FAKE, "--bridge-cwd", "/srv/agent"]);
  assert.match(result.stderr, /desactivee/);
});

test("all options end up in the right order, extra arguments after --", () => {
  const s = sandbox();
  const token = join(s.t3Home, "jeton agent.txt");
  writeFileSync(token, "x");
  const log = join(s.t3Home, "pont.log");
  assert.equal(s.run("--openclaw", FAKE, "--url", "wss://a.ts.net", "--token-file", token, "--cwd", "/w", "--log", log, "--", "--session", "agent:main:main").status, 0);
  assert.deepEqual(s.read().providerInstances.openclaw.config.commandArgs, [s.bridgePath, "--bridge-openclaw", FAKE, "--bridge-cwd", "/w", "--bridge-log", log, "--url", "wss://a.ts.net", "--token-file", token, "--session", "agent:main:main"]);
});

test("--dry-run writes nothing", () => {
  const s = sandbox({ providerInstances: {} });
  const text = readFileSync(s.settingsPath, "utf8");
  const result = s.run("--openclaw", FAKE, "--dry-run");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Essai a blanc/);
  assert.equal(readFileSync(s.settingsPath, "utf8"), text);
  assert.ok(!existsSync(s.bridgePath));
});

test("T3 Code open: exit code 2 and nothing written, unless --force", () => {
  const s = sandbox({ providerInstances: {} });
  s.markRunning();
  const text = readFileSync(s.settingsPath, "utf8");
  const refused = s.run("--openclaw", FAKE);
  assert.equal(refused.status, 2);
  assert.match(refused.stdout, /T3 Code est ouvert/);
  assert.equal(readFileSync(s.settingsPath, "utf8"), text);
  assert.equal(s.run("--openclaw", FAKE, "--force").status, 0);
  assert.ok(s.read().providerInstances.openclaw);
  assert.equal(s.run("--remove").status, 2);
  assert.equal(s.run("--remove", "--force").status, 0);
  assert.equal(s.read().providerInstances.openclaw, undefined);
});

test("--remove takes out the provider, its favorites and the bridge, nothing else", () => {
  const s = sandbox({ favorites: [{ provider: "codex", model: "x" }], providerInstances: { codex: { driver: "codex" } } });
  s.run("--openclaw", FAKE);
  const withFavorite = s.read();
  withFavorite.favorites.push({ provider: "openclaw", model: "default" });
  writeFileSync(s.settingsPath, JSON.stringify(withFavorite));
  const result = s.run("--remove");
  assert.equal(result.status, 0, result.stderr);
  const after = s.read();
  assert.deepEqual(after.providerInstances, { codex: { driver: "codex" } });
  assert.deepEqual(after.favorites, [{ provider: "codex", model: "x" }]);
  assert.ok(!existsSync(s.bridgePath));
  assert.equal(s.run("--remove").status, 0, "removing twice is fine");
});

test("--remove keeps the bridge while another instance uses it", () => {
  const s = sandbox();
  s.run("--openclaw", FAKE);
  s.run("--openclaw", FAKE, "--id", "second", "--name", "Second agent");
  assert.equal(s.run("--remove").status, 0);
  assert.ok(existsSync(s.bridgePath));
  assert.ok(s.read().providerInstances.second);
  assert.equal(s.run("--remove", "--id", "second").status, 0);
  assert.ok(!existsSync(s.bridgePath));
});

test("refuses to take the identifier of another kind of provider", () => {
  const s = sandbox({ providerInstances: { openclaw: { driver: "codex" } } });
  const text = readFileSync(s.settingsPath, "utf8");
  const result = s.run("--openclaw", FAKE);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /deja pris/);
  assert.equal(readFileSync(s.settingsPath, "utf8"), text);
});

test("broken or odd settings.json: error, file untouched", () => {
  for (const content of ["{ not json", "[]", '{"providerInstances": []}']) {
    const s = sandbox(content);
    const result = s.run("--openclaw", FAKE);
    assert.equal(result.status, 1, content);
    assert.equal(readFileSync(s.settingsPath, "utf8"), content);
  }
});

test("a settings.json saved with a BOM is read", () => {
  const s = sandbox(`\uFEFF${JSON.stringify({ theme: "light" })}`);
  assert.equal(s.run("--openclaw", FAKE).status, 0);
  assert.equal(s.read().theme, "light");
});

test("openclaw missing: error with what to do, or a warning with --skip-check", () => {
  const s = sandbox();
  const missing = join(tmpRoot, "nowhere", "openclaw");
  const refused = s.run("--openclaw", missing);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /introuvable/);
  assert.ok(!existsSync(s.settingsPath));
  const forced = s.run("--openclaw", missing, "--skip-check");
  assert.equal(forced.status, 0);
  assert.ok(s.read().providerInstances.openclaw);
});

test("wrong options are refused before anything is written", () => {
  const s = sandbox();
  assert.equal(s.run("--url", "https://agent.example").status, 1);
  assert.equal(s.run("--id", "bad id").status, 1);
  assert.equal(s.run("--nope").status, 1);
  assert.equal(s.run("--cwd").status, 1);
  assert.equal(s.run("--openclaw", FAKE, "--token-file", join(tmpRoot, "no-token")).status, 1);
  assert.ok(!existsSync(s.settingsPath));
  assert.match(s.run("--help").stdout, /--token-file/);
});

// Not ours: another acpRegistry provider, another driver, odd values.
const FOREIGN = {
  codex: { driver: "codex" },
  grok_cli: { driver: "acpRegistry", config: { commandPath: "grok.exe", commandArgs: ["acp"] } },
  wrong_driver: { driver: "codex", config: { commandArgs: ["/x/openclaw-t3code-bridge.mjs"] } },
  no_args: { driver: "acpRegistry" },
  empty: null,
};

test("--remove refuses a provider this script did not add", () => {
  const s = sandbox({ favorites: Object.keys(FOREIGN).map((provider) => ({ provider, model: "x" })), providerInstances: FOREIGN });
  const text = readFileSync(s.settingsPath, "utf8");
  mkdirSync(s.installDir, { recursive: true });
  writeFileSync(s.bridgePath, "bridge");
  for (const id of Object.keys(FOREIGN)) {
    const result = s.run("--remove", "--id", id, "--force");
    assert.equal(result.status, 1, id);
    assert.match(result.stderr, /\[ERREUR\].*n'est pas un fournisseur ajoute par ce script/);
    assert.equal(readFileSync(s.settingsPath, "utf8"), text);
  }
  assert.equal(readFileSync(s.bridgePath, "utf8"), "bridge");
  assert.deepEqual(s.leftovers(), []);
});

test("installing refuses the identifier of any provider this script did not add", () => {
  const s = sandbox({ providerInstances: FOREIGN });
  const text = readFileSync(s.settingsPath, "utf8");
  for (const id of Object.keys(FOREIGN)) {
    const result = s.run("--openclaw", FAKE, "--id", id, "--force");
    assert.equal(result.status, 1, id);
    assert.match(result.stderr, /deja pris/);
    assert.equal(readFileSync(s.settingsPath, "utf8"), text);
  }
  assert.ok(!existsSync(s.bridgePath), "refused before the bridge is copied");
  assert.deepEqual(s.leftovers(), []);
});

test("--cwd rewritten by Git Bash is refused, a folder merely called Git is not", windowsOnly, () => {
  const s = sandbox();
  const gitRoot = join(tmpRoot, "Programmes", "Git");
  mkdirSync(gitRoot, { recursive: true });
  writeFileSync(join(gitRoot, "git-bash.exe"), "");
  const rewritten = `${gitRoot.replace(/\\/g, "/")}/home/atlas/.openclaw/workspace`;
  const refused = s.runWith({ MSYSTEM: "MINGW64" }, "--openclaw", FAKE, "--cwd", rewritten);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /PowerShell.*MSYS_NO_PATHCONV=1/);
  assert.ok(!existsSync(s.settingsPath));
  assert.ok(!existsSync(s.bridgePath));
  const project = join(tmpRoot, "ailleurs", "Git", "projet");
  assert.equal(s.runWith({ MSYSTEM: "MINGW64" }, "--openclaw", FAKE, "--cwd", project).status, 0);
  assert.equal(s.runWith({ MSYSTEM: "MINGW64" }, "--openclaw", FAKE, "--cwd", "/home/atlas").status, 0);
});

test("settings.json keeps its permissions", posixOnly, () => {
  for (const mode of [0o600, 0o664]) {
    const s = sandbox({ theme: "dark" });
    chmodSync(s.settingsPath, mode);
    assert.equal(s.run("--openclaw", FAKE).status, 0);
    assert.equal(statSync(s.settingsPath).mode & 0o777, mode);
    assert.equal(statSync(`${s.settingsPath}.bak-openclaw`).mode & 0o077 & ~mode, 0, "the backup is not more open");
    assert.equal(s.run("--remove").status, 0);
    assert.equal(statSync(s.settingsPath).mode & 0o777, mode);
  }
});

test("a symbolic link stays a link and its target is updated", posixOnly, () => {
  const s = sandbox();
  const real = join(s.t3Home, "real settings.json");
  writeFileSync(real, JSON.stringify({ theme: "dark" }));
  symlinkSync(real, s.settingsPath);
  assert.equal(s.run("--openclaw", FAKE).status, 0);
  assert.ok(lstatSync(s.settingsPath).isSymbolicLink());
  const written = JSON.parse(readFileSync(real, "utf8"));
  assert.equal(written.theme, "dark");
  assert.ok(written.providerInstances.openclaw);
  rmSync(real);
  const dangling = s.run("--openclaw", FAKE);
  assert.equal(dangling.status, 1);
  assert.match(dangling.stderr, /lien vers un fichier absent/);
  assert.ok(lstatSync(s.settingsPath).isSymbolicLink());
});

// Another program holding the file: readable, but not replaceable.
async function lockFile(path, seconds) {
  const script = "$f = [IO.File]::Open($env:LOCK_PATH, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('locked'); Start-Sleep -Milliseconds $env:LOCK_MS; $f.Close()";
  const child = spawn("powershell", ["-NoProfile", "-Command", script], { env: { ...process.env, LOCK_PATH: path, LOCK_MS: String(seconds * 1000) }, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  const closed = new Promise((resolve) => child.on("close", resolve));
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("error", reject);
    child.once("close", () => reject(new Error("the lock was not taken")));
  });
  return async () => {
    child.kill();
    await closed;
  };
}

test("settings.json locked: readable error, original intact, nothing left behind", windowsOnly, async () => {
  const s = sandbox({ theme: "dark" });
  const text = readFileSync(s.settingsPath, "utf8");
  const release = await lockFile(s.settingsPath, 25);
  try {
    const result = s.run("--openclaw", FAKE);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /^\[ERREUR\] ecriture de settings\.json impossible .*verrouille/);
    assert.doesNotMatch(result.stderr, /node:fs|    at /);
    assert.equal(readFileSync(s.settingsPath, "utf8"), text);
    assert.deepEqual(s.leftovers(), []);
  } finally {
    await release();
  }
  assert.equal(s.run("--openclaw", FAKE).status, 0, "works once the file is free");
});

test("settings.json locked for a moment only: the write is retried", windowsOnly, async () => {
  const s = sandbox({ theme: "dark" });
  const release = await lockFile(s.settingsPath, 1.5);
  try {
    const result = s.run("--openclaw", FAKE);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(s.read().providerInstances.openclaw);
    assert.deepEqual(s.leftovers(), ["settings.json.bak-openclaw"]);
  } finally {
    await release();
  }
});

test("the first backup is never replaced", () => {
  const original = { theme: "dark" };
  const s = sandbox(original);
  const backup = `${s.settingsPath}.bak-openclaw`;
  assert.match(s.run("--openclaw", FAKE).stdout, /\(sauvegarde : /);
  const second = s.run("--openclaw", FAKE, "--cwd", "/srv/agent");
  assert.match(second.stdout, /sauvegarde d'origine conservee/);
  assert.deepEqual(JSON.parse(readFileSync(backup, "utf8")), original);
  assert.match(s.run("--remove").stdout, /sauvegarde d'origine conservee/);
  assert.deepEqual(JSON.parse(readFileSync(backup, "utf8")), original);
});

test("a value starting with -- is refused for every option that takes one", () => {
  const s = sandbox();
  for (const option of ["--url", "--token-file", "--cwd", "--openclaw", "--log", "--name", "--id", "--t3-home", "--install-dir"]) {
    const result = s.run("--openclaw", FAKE, option, "--force");
    assert.equal(result.status, 1, option);
    assert.match(result.stderr, new RegExp(`l'option ${option} attend une valeur`));
  }
  assert.ok(!existsSync(s.settingsPath));
  assert.ok(!existsSync(s.bridgePath));
});

test("reserved names are refused, inherited ones are ordinary", () => {
  const s = sandbox({ providerInstances: {} });
  const text = readFileSync(s.settingsPath, "utf8");
  for (const id of ["__proto__", "constructor", "prototype"]) {
    for (const action of [[], ["--remove"]]) {
      const result = s.run("--openclaw", FAKE, "--id", id, ...action);
      assert.equal(result.status, 1, id);
      assert.match(result.stderr, /nom reserve/);
    }
    assert.match(s.run(id).stderr, /option inconnue/);
  }
  assert.equal(readFileSync(s.settingsPath, "utf8"), text);
  assert.match(s.run("--remove", "--id", "toString").stdout, /Aucun fournisseur/);
  assert.equal(s.run("--openclaw", FAKE, "--id", "toString").status, 0);
  assert.ok(Object.hasOwn(s.read().providerInstances, "toString"));
});

test("--openclaw: a bare name is kept, a path becomes absolute", () => {
  const s = sandbox();
  assert.equal(s.run("--openclaw", "openclaw", "--skip-check").status, 0);
  assert.deepEqual(s.read().providerInstances.openclaw.config.commandArgs, [s.bridgePath, "--bridge-openclaw", "openclaw"]);
  assert.equal(s.run("--openclaw", "./bin/openclaw", "--skip-check").status, 0);
  assert.deepEqual(s.read().providerInstances.openclaw.config.commandArgs, [s.bridgePath, "--bridge-openclaw", resolve("bin/openclaw")]);
});

test("settings.json changed while the script runs: refused, the change is kept", () => {
  // The fake openclaw command edits the file, between the read and the write.
  const s = sandbox({ theme: "dark" });
  const meddler = join(s.t3Home, "meddler.mjs");
  writeFileSync(meddler, `import { writeFileSync } from "node:fs";
setTimeout(() => { writeFileSync(${JSON.stringify(s.settingsPath)}, '{"theme":"light"}'); console.log("OpenClaw 0"); }, 50);`);
  const result = s.run("--openclaw", meddler);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /a change pendant l'operation/);
  assert.deepEqual(s.read(), { theme: "light" });
  assert.deepEqual(s.leftovers(), []);
});

test("the date of settings.json is read before its content", () => {
  // The window is too short to hit from outside: check the order in the source.
  const source = readFileSync(SETUP, "utf8");
  const body = source.slice(source.indexOf("function readSettings("), source.indexOf("function writeSettings("));
  assert.ok(body.indexOf("statSync(settingsPath)") > 0);
  assert.ok(body.indexOf("statSync(settingsPath)") < body.indexOf("readFileSync(settingsPath"));
});

test("an openclaw command that never answers: readable failure, not a freeze", () => {
  const s = sandbox();
  const slow = join(s.t3Home, "slow.mjs");
  writeFileSync(slow, "setTimeout(() => {}, 10000);"); // leaves by itself
  const env = { OPENCLAW_T3_SETUP_CHECK_TIMEOUT_MS: "1000" };
  const started = Date.now();
  const refused = s.runWith(env, "--openclaw", slow);
  assert.ok(Date.now() - started < 8000);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /n'a pas repondu en 1 s/);
  assert.ok(!existsSync(s.settingsPath));
  const forced = s.runWith(env, "--openclaw", slow, "--skip-check");
  assert.equal(forced.status, 0);
  assert.match(forced.stderr, /\[WARN\].*n'a pas repondu/);
});

test("setup-openclaw.ps1 passes the arguments after a quoted '--'", windowsOnly, (t) => {
  const script = join(HERE, "..", "..", "setup-openclaw.ps1");
  if (!existsSync(script)) return t.skip("setup-openclaw.ps1 absent de cette copie");
  const quote = (value) => `'${value.replace(/'/g, "''")}'`;
  for (const shell of ["powershell", "pwsh"]) {
    const s = sandbox();
    const call = (dashes) => spawnSync(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `& ${quote(script)} --t3-home ${quote(s.t3Home)} --install-dir ${quote(s.installDir)} --openclaw ${quote(FAKE)} ${dashes} --session agent:main:main; exit $LASTEXITCODE`], { encoding: "utf8", windowsHide: true });
    const result = call("'--'");
    if (shell === "pwsh" && result.error?.code === "ENOENT") continue; // PowerShell 7 is optional
    assert.equal(result.status, 0, `${shell}: ${result.stderr}`);
    const written = readFileSync(s.settingsPath, "utf8");
    assert.deepEqual(JSON.parse(written).providerInstances.openclaw.config.commandArgs, [s.bridgePath, "--bridge-openclaw", FAKE, "--session", "agent:main:main"]);
    // Without the quotes PowerShell drops it: a clear error, nothing written.
    const bare = call("--");
    assert.equal(bare.status, 1);
    assert.match(bare.stderr, /'--' entre apostrophes/);
    assert.equal(readFileSync(s.settingsPath, "utf8"), written);
  }
});
