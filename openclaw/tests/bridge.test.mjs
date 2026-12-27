// Automated tests of openclaw-t3code-bridge. No OpenClaw, no model, no network:
// the bridge talks to tests/fake-openclaw.mjs, which refuses what the real
// `openclaw acp` refuses. Run on Windows, Linux and WSL with:
//   node --test openclaw/tests/
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, "..", "openclaw-t3code-bridge.mjs");
const FAKE = join(HERE, "fake-openclaw.mjs");
const IS_WINDOWS = process.platform === "win32";
// A project folder the fake agent accepts as absolute on this platform.
const PROJECT = IS_WINDOWS ? "C:\\projets\\site" : "/projets/site";
const T3_MCP = [{ name: "t3-code", command: "t3-mcp", args: [], env: [] }];

const tmpRoot = mkdtempSync(join(tmpdir(), "openclaw bridge tests "));
process.on("exit", () => rmSync(tmpRoot, { recursive: true, force: true }));
let counter = 0;
const tmpPath = (name) => join(tmpRoot, `${++counter}-${name}`);
const tmpDir = (name) => {
  const dir = tmpPath(name);
  mkdirSync(dir, { recursive: true });
  return dir;
};

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(OPENCLAW_|FAKE_|WSL_DISTRO_NAME$)/i.test(key)) delete env[key];
  }
  // No fallback workspace unless a test asks for one.
  env.OPENCLAW_WORKSPACE = join(tmpRoot, "no-such-workspace");
  return { ...env, ...extra };
}

// Starts a command and speaks newline-delimited JSON-RPC with it.
const started = [];
// A failed assertion must not leave a bridge running behind the test.
afterEach(() => {
  for (const child of started.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

function start(command, args, env = {}) {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: cleanEnv(env), windowsHide: true });
  started.push(child);
  const lines = [];
  const waiters = [];
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  // Not readline: it also splits on U+2028, which this file tests.
  let rest = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    const received = (rest + chunk).split("\n");
    rest = received.pop();
    lines.push(...received.map((line) => line.replace(/\r$/, "")));
    for (const waiter of [...waiters]) waiter();
  });
  const exited = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
  const api = {
    child,
    lines,
    exited,
    stderr: () => stderr,
    sendRaw: (text) => child.stdin.write(text),
    // Waits for the first line (from `from` on) matching the predicate.
    waitLine(predicate, from = 0, timeoutMs = 10_000) {
      return new Promise((resolve, reject) => {
        let index = from;
        const check = () => {
          for (; index < lines.length; index++) {
            let parsed = null;
            try {
              parsed = JSON.parse(lines[index]);
            } catch {
              // raw line
            }
            if (predicate(parsed, lines[index])) {
              clearTimeout(timer);
              waiters.splice(waiters.indexOf(check), 1);
              return resolve({ parsed, raw: lines[index], index });
            }
          }
        };
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(check), 1);
          reject(new Error(`no matching line after ${timeoutMs} ms. Lines: ${JSON.stringify(lines)} stderr: ${stderr}`));
        }, timeoutMs);
        waiters.push(check);
        check();
      });
    },
    // Sends a request and returns its answer (a line with this id and no method).
    async request(method, params, id) {
      const from = lines.length;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      const { parsed } = await api.waitLine((m) => m && m.id === id && m.method === undefined, from);
      return parsed;
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.stdin.end();
      return exited;
    },
  };
  return api;
}

const bridge = (args = [], env = {}) => start(process.execPath, [BRIDGE, "--bridge-openclaw", FAKE, ...args], env);
const run = (args, env = {}) => spawnSync(process.execPath, [BRIDGE, ...args], { encoding: "utf8", env: cleanEnv(env), windowsHide: true });
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (condition, timeoutMs = 8000) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return condition();
};

// Creates a folder (with a space in its name) holding an `openclaw` command
// like the ones the installers create: a .cmd on Windows, a script elsewhere.
function makeShim(name = "openclaw") {
  const dir = tmpDir("bin with space");
  if (IS_WINDOWS) writeFileSync(join(dir, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "${FAKE}" %*\r\n`);
  else {
    writeFileSync(join(dir, name), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
}

test("the fake agent refuses a session that declares MCP servers, like openclaw acp", async () => {
  const direct = start(process.execPath, [FAKE, "acp"]);
  const answer = await direct.request("session/new", { cwd: PROJECT, mcpServers: T3_MCP }, 1);
  assert.match(answer.error.data.details, /does not support per-session MCP servers/);
  await direct.stop();
});

test("the bridge empties mcpServers on the four session methods", async () => {
  const b = bridge();
  const init = await b.request("initialize", { protocolVersion: 1 }, 0);
  assert.equal(init.result.protocolVersion, 1);
  let id = 1;
  for (const method of ["session/new", "session/load", "session/resume", "session/fork"]) {
    const answer = await b.request(method, { cwd: PROJECT, mcpServers: T3_MCP, sessionId: `s-${id}` }, id);
    assert.equal(answer.error, undefined, `${method} should be accepted`);
    assert.equal(answer.result._meta.method, method);
    assert.equal(answer.result._meta.cwd, PROJECT);
    id += 1;
  }
  assert.equal((await b.stop()).code, 0);
});

test("a session without mcpServers gets an empty list and still opens", async () => {
  const b = bridge();
  const answer = await b.request("session/new", { cwd: PROJECT }, "abc");
  assert.equal(answer.result._meta.cwd, PROJECT);
  await b.stop();
});

test("arguments go to `openclaw acp` untouched, bridge options are removed", async () => {
  const argvFile = tmpPath("argv.json");
  const logFile = tmpPath("bridge.log");
  const tokenFile = join(tmpDir("dir with space"), "gateway token.txt");
  const b = bridge(["--url", "wss://agent.example.ts.net", "--bridge-log", logFile, "--token-file", tokenFile, "--session", "agent:main:main"], { FAKE_ARGV_FILE: argvFile });
  await b.request("initialize", {}, 1);
  await b.stop();
  assert.deepEqual(JSON.parse(readFileSync(argvFile, "utf8")), ["acp", "--url", "wss://agent.example.ts.net", "--token-file", tokenFile, "--session", "agent:main:main"]);
  assert.match(readFileSync(logFile, "utf8"), /pont \d+\.\d+\.\d+/);
});

test("--bridge-cwd replaces the project folder", async () => {
  const b = bridge(["--bridge-cwd", "/home/atlas/.openclaw/workspace"]);
  const answer = await b.request("session/new", { cwd: "C:\\Users\\membre\\projets\\site", mcpServers: T3_MCP }, 1);
  assert.equal(answer.result._meta.cwd, "/home/atlas/.openclaw/workspace");
  await b.stop();
});

test("OPENCLAW_T3_BRIDGE_CWD does the same as --bridge-cwd", async () => {
  const b = bridge([], { OPENCLAW_T3_BRIDGE_CWD: "/srv/agent" });
  const answer = await b.request("session/new", { cwd: PROJECT, mcpServers: T3_MCP }, 1);
  assert.equal(answer.result._meta.cwd, "/srv/agent");
  await b.stop();
});

test("sandboxed agent: the session is retried once in the agent workspace", async () => {
  const workspace = tmpDir("workspace");
  const logFile = tmpPath("bridge.log");
  const b = bridge(["--bridge-log", logFile], { FAKE_SANDBOX_ROOT: workspace, OPENCLAW_WORKSPACE: workspace });
  const answer = await b.request("session/new", { cwd: PROJECT, mcpServers: T3_MCP }, 7);
  assert.equal(answer.result._meta.cwd, workspace);
  // The client must see one answer only: the refusal is swallowed.
  assert.equal(b.lines.filter((line) => line.includes('"id":7')).length, 1);
  await b.stop();
  assert.match(readFileSync(logFile, "utf8"), /nouvel essai dans/);
});

test("sandboxed agent without a known workspace: readable error with a tip", async () => {
  const b = bridge([], { FAKE_SANDBOX_ROOT: "/somewhere/else" });
  const answer = await b.request("session/new", { cwd: PROJECT, mcpServers: T3_MCP }, 1);
  assert.match(answer.error.message, /outside the sandboxed agent workspace/);
  assert.match(answer.error.message, /--bridge-cwd/);
  assert.equal(answer.error.code, -32603);
  await b.stop();
});

test("a wrong --bridge-cwd is not retried: the refusal is shown", async () => {
  const workspace = tmpDir("workspace");
  const b = bridge(["--bridge-cwd", "/wrong/place"], { FAKE_SANDBOX_ROOT: workspace, OPENCLAW_WORKSPACE: workspace });
  const answer = await b.request("session/new", { cwd: PROJECT, mcpServers: T3_MCP }, 1);
  assert.match(answer.error.message, /outside the sandboxed agent workspace/);
  await b.stop();
});

test("a folder the agent cannot use is retried in the workspace, or refused with a tip", async () => {
  // Not absolute on any system: what a remote agent sees of a folder of this machine.
  const foreign = "projets\\site";
  const workspace = tmpDir("workspace");
  const retried = bridge([], { OPENCLAW_WORKSPACE: workspace });
  const ok = await retried.request("session/new", { cwd: foreign, mcpServers: T3_MCP }, 1);
  assert.equal(ok.result._meta.cwd, workspace);
  await retried.stop();
  const refused = bridge();
  const ko = await refused.request("session/new", { cwd: foreign, mcpServers: T3_MCP }, 1);
  assert.match(ko.error.message, /requires an absolute cwd/);
  assert.match(ko.error.message, /--bridge-cwd/);
  await refused.stop();
});

test("remote Linux agent: a folder of this machine is refused with a tip, --bridge-cwd fixes it", async () => {
  const env = { FAKE_REMOTE_LINUX: "1" };
  // What a Linux gateway receives when the project lives on another system.
  const foreign = "projets\\site";
  const refused = bridge([], env);
  const ko = await refused.request("session/new", { cwd: foreign, mcpServers: T3_MCP }, 1);
  assert.match(ko.error.message, /cwd must be absolute/);
  assert.match(ko.error.message, /--bridge-cwd/);
  await refused.stop();
  const fixed = bridge(["--bridge-cwd", "/home/atlas/.openclaw/workspace"], env);
  const ok = await fixed.request("session/new", { cwd: foreign, mcpServers: T3_MCP }, 1);
  assert.equal(ok.result._meta.cwd, "/home/atlas/.openclaw/workspace");
  await fixed.stop();
});

test("openclaw stops at startup (device not paired): the client gets the reason", async () => {
  const b = bridge([], { FAKE_FAIL_START: "device pairing required (requestId: 1234)" });
  const answer = await b.request("initialize", { protocolVersion: 1 }, 1);
  assert.equal(answer.error.code, -32000);
  assert.match(answer.error.message, /device pairing required \(requestId: 1234\)/);
  assert.match(answer.error.message, /openclaw devices approve/);
  assert.equal((await b.exited).code, 1);
  assert.match(b.stderr(), /gateway connect failed/);
});

test("inside WSL, a Windows project path is translated to /mnt/<drive>", { skip: process.platform !== "linux" && "Linux only" }, async () => {
  const b = bridge([], { WSL_DISTRO_NAME: "Test" });
  const answer = await b.request("session/new", { cwd: "C:\\Users\\membre\\Mes projets\\site\\", mcpServers: T3_MCP }, 1);
  assert.equal(answer.result._meta.cwd, "/mnt/c/Users/membre/Mes projets/site");
  await b.stop();
});

test("inside WSL, \\\\wsl.localhost and \\\\wsl$ paths of this distribution become Linux paths", { skip: process.platform !== "linux" && "Linux only" }, async () => {
  const b = bridge([], { WSL_DISTRO_NAME: "Ubuntu" });
  const cwdOf = async (cwd, id) => (await b.request("session/new", { cwd, mcpServers: T3_MCP }, id)).result?._meta.cwd;
  assert.equal(await cwdOf("\\\\wsl.localhost\\Ubuntu\\home\\membre\\mon site", 1), "/home/membre/mon site");
  assert.equal(await cwdOf("\\\\wsl$\\ubuntu\\home\\membre\\", 2), "/home/membre");
  assert.equal(await cwdOf("//wsl.localhost/Ubuntu/srv", 3), "/srv");
  assert.equal(await cwdOf("\\\\wsl.localhost\\Ubuntu", 4), "/");
  assert.equal(await cwdOf("/home/membre/site/", 5), "/home/membre/site/", "a Linux path is left alone");
  assert.equal(await cwdOf("\\\\wsl.localhost\\Debian\\home\\x", 6), undefined, "another distribution is not reachable");
  await b.stop();
});

test("a prompt goes through: notifications, agent requests and accents are untouched", async () => {
  const b = bridge();
  const session = await b.request("session/new", { cwd: PROJECT, mcpServers: T3_MCP }, 1);
  const text = "Bonjour à tous, ça marche ? 日本語 🚀";
  const from = b.lines.length;
  const answer = await b.request("session/prompt", { sessionId: session.result.sessionId, prompt: [{ type: "text", text }] }, 1);
  assert.equal(answer.result.stopReason, "end_turn");
  const update = await b.waitLine((m) => m?.method === "session/update", from);
  assert.equal(update.parsed.params.update.content.text, `echo:${text}`);
  // The agent asked the client something with the same id as a client request.
  const permission = await b.waitLine((m) => m?.method === "session/request_permission", from);
  assert.equal(permission.parsed.id, 1);
  await b.stop();
});

test("lines that are not session requests are forwarded byte for byte", async () => {
  const b = bridge();
  const raw = '{"jsonrpc":"2.0",  "id":12345678901234567890, "method":"test/raw","params":{"n":1.0,"s":"\\u00e9"}}';
  b.sendRaw(`${raw}\n`);
  const echoed = await b.waitLine((_, line) => line.includes("test/raw"));
  assert.equal(echoed.raw, raw);
  await b.stop();
});

test("Windows line endings, empty lines and non-JSON lines do not break the bridge", async () => {
  const b = bridge([], { FAKE_BANNER: "OpenClaw is starting..." });
  await b.waitLine((_, line) => line === "OpenClaw is starting...");
  b.sendRaw("\r\n\n");
  b.sendRaw("this is not json\r\n");
  const parseError = await b.waitLine((m) => m?.error?.code === -32700);
  assert.equal(parseError.parsed.error.data.raw, "this is not json");
  b.sendRaw(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "session/new", params: { cwd: PROJECT, mcpServers: T3_MCP } })}\r\n`);
  const answer = await b.waitLine((m) => m?.id === 5);
  assert.equal(answer.parsed.result._meta.cwd, PROJECT);
  await b.stop();
});

test("a 2 MB message goes through in both directions", async () => {
  const b = bridge();
  const big = "é".repeat(1_000_000);
  b.sendRaw(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "test/raw", params: { big } })}\n`);
  const echoed = await b.waitLine((m) => m?.method === "test/raw", 0, 20_000);
  assert.equal(echoed.parsed.params.big.length, big.length);
  await b.stop();
});

test("several sessions opened at once are each answered once", async () => {
  const workspace = tmpDir("workspace");
  const b = bridge([], { FAKE_SANDBOX_ROOT: workspace, OPENCLAW_WORKSPACE: workspace });
  const answers = await Promise.all([1, 2, 3, 4, 5].map((id) => b.request("session/new", { cwd: PROJECT, mcpServers: T3_MCP }, id)));
  for (const answer of answers) assert.equal(answer.result._meta.cwd, workspace);
  assert.equal(b.lines.length, 5);
  await b.stop();
});

test("the exit code of openclaw is passed on", async () => {
  const b = bridge([], { FAKE_EXIT_CODE: "7" });
  await b.request("initialize", {}, 1);
  assert.equal((await b.stop()).code, 7);
});

test("openclaw is found on the PATH, in a folder with a space, with arguments that have spaces", async () => {
  const dir = makeShim();
  const argvFile = tmpPath("argv.json");
  const env = { PATH: `${dir}${IS_WINDOWS ? ";" : ":"}${process.env.PATH}`, FAKE_ARGV_FILE: argvFile };
  const b = start(process.execPath, [BRIDGE, "--token-file", "C:\\Mes documents\\jeton agent.txt", "--label", 'a "quoted" word', "--tail", "ends with backslash\\"], env);
  const answer = await b.request("session/new", { cwd: PROJECT, mcpServers: T3_MCP }, 1);
  assert.equal(answer.result._meta.cwd, PROJECT);
  await b.stop();
  assert.deepEqual(JSON.parse(readFileSync(argvFile, "utf8")), ["acp", "--token-file", "C:\\Mes documents\\jeton agent.txt", "--label", 'a "quoted" word', "--tail", "ends with backslash\\"]);
});

test("openclaw is found in ~/.openclaw/bin when it is not on the PATH", async () => {
  const home = tmpDir("home");
  const binDir = join(home, ".openclaw", "bin");
  mkdirSync(binDir, { recursive: true });
  const shimDir = makeShim();
  const name = IS_WINDOWS ? "openclaw.cmd" : "openclaw";
  writeFileSync(join(binDir, name), readFileSync(join(shimDir, name)));
  if (!IS_WINDOWS) chmodSync(join(binDir, name), 0o755);
  const emptyDir = tmpDir("empty");
  const b = start(process.execPath, [BRIDGE], { PATH: emptyDir, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData") });
  const answer = await b.request("initialize", {}, 1);
  assert.equal(answer.result.agentInfo.name, "fake-openclaw-acp");
  await b.stop();
});

test("--bridge-openclaw accepts the path of the command itself", async () => {
  const dir = makeShim();
  const b = start(process.execPath, [BRIDGE, "--bridge-openclaw", join(dir, IS_WINDOWS ? "openclaw.cmd" : "openclaw")]);
  const answer = await b.request("initialize", {}, 1);
  assert.equal(answer.result.agentInfo.name, "fake-openclaw-acp");
  await b.stop();
});

test("openclaw missing: the first request gets a readable error and the bridge exits with 127", async () => {
  const b = start(process.execPath, [BRIDGE, "--bridge-openclaw", join(tmpRoot, "nowhere", "openclaw")]);
  const answer = await b.request("initialize", {}, 1);
  assert.equal(answer.error.code, -32000);
  assert.match(answer.error.message, /introuvable/);
  const { code } = await b.exited;
  assert.equal(code, 127);
  assert.match(b.stderr(), /introuvable/);
});

test("openclaw missing and the client leaves at once: the bridge still exits", async () => {
  const b = start(process.execPath, [BRIDGE, "--bridge-openclaw", join(tmpRoot, "nowhere", "openclaw")]);
  assert.equal((await b.stop()).code, 127);
});

test("--bridge-check, --bridge-version, --bridge-help and unknown options", () => {
  const check = run(["--bridge-openclaw", FAKE, "--bridge-check"]);
  assert.equal(check.status, 0);
  assert.match(check.stdout, /OpenClaw 0\.0\.0-fake/);
  const shim = run(["--bridge-openclaw", join(makeShim(), IS_WINDOWS ? "openclaw.cmd" : "openclaw"), "--bridge-check"]);
  assert.equal(shim.status, 0);
  assert.match(shim.stdout, /OpenClaw 0\.0\.0-fake/);
  const missing = run(["--bridge-openclaw", join(tmpRoot, "nowhere", "openclaw"), "--bridge-check"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /introuvable/);
  assert.match(run(["--bridge-version"]).stdout, /^\d+\.\d+\.\d+\s*$/);
  assert.match(run(["--bridge-help"]).stdout, /--bridge-cwd/);
  const typo = run(["--bridge-cdw", "/x"]);
  assert.equal(typo.status, 2);
  assert.match(typo.stderr, /option inconnue/);
  assert.equal(run(["--bridge-cwd"]).status, 2);
});

test("when the client closes its side, openclaw is not left running", async () => {
  const pidFile = tmpPath("pid");
  const b = bridge([], { FAKE_PID_FILE: pidFile });
  await b.request("initialize", {}, 1);
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(alive(pid));
  assert.equal((await b.stop()).code, 0);
  assert.ok(await until(() => !alive(pid)), "the agent process should be gone");
});

test("when the bridge is killed, openclaw is not left running", async () => {
  for (const viaShim of [false, true]) {
    const pidFile = tmpPath("pid");
    const env = { FAKE_PID_FILE: pidFile };
    const b = viaShim
      ? start(process.execPath, [BRIDGE, "--bridge-openclaw", join(makeShim(), IS_WINDOWS ? "openclaw.cmd" : "openclaw")], env)
      : bridge([], env);
    await b.request("initialize", {}, 1);
    const pid = Number(readFileSync(pidFile, "utf8"));
    b.child.kill("SIGKILL");
    await b.exited;
    assert.ok(await until(() => !alive(pid)), `the agent process should be gone (shim: ${viaShim})`);
  }
});

test("an openclaw that does not stop by itself is stopped by the bridge", async () => {
  for (const viaShim of [false, true]) {
    const pidFile = tmpPath("pid");
    const env = { FAKE_PID_FILE: pidFile, FAKE_HANG: "1", OPENCLAW_T3_BRIDGE_EXIT_TIMEOUT_MS: "300" };
    const b = viaShim
      ? start(process.execPath, [BRIDGE, "--bridge-openclaw", join(makeShim(), IS_WINDOWS ? "openclaw.cmd" : "openclaw")], env)
      : bridge([], env);
    await b.request("initialize", {}, 1);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const result = await Promise.race([b.stop(), new Promise((resolve) => setTimeout(() => resolve("timeout"), 8000))]);
    assert.notEqual(result, "timeout", "the bridge should exit");
    assert.ok(await until(() => !alive(pid)), `the agent process should be gone (shim: ${viaShim})`);
    assert.ok(existsSync(pidFile));
  }
});

const pidIn = (file) => Number(readFileSync(file, "utf8"));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("U+2028 and U+2029 inside a text do not cut the message, in either direction", async () => {
  const b = bridge();
  const text = "avant\u2028milieu\u2029apres";
  const raw = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "test/raw", params: { text } });
  assert.ok(raw.includes("\u2028"), "JSON.stringify leaves it unescaped");
  b.sendRaw(`${raw}\n`);
  const echoed = await b.waitLine((_, line) => line.includes("avant"));
  assert.equal(echoed.raw, raw);
  assert.equal(b.lines.length, 1);
  await b.stop();
});

test("Linux: an openclaw that ignores SIGTERM, or sits behind a script without exec, is killed", { skip: IS_WINDOWS && "process groups, not on Windows" }, async () => {
  const dir = tmpDir("sh");
  const script = join(dir, "openclaw");
  writeFileSync(script, `#!/bin/sh\n"${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(script, 0o755);
  for (const [command, bySignal] of [[FAKE, false], [script, false], [script, true]]) {
    const pidFile = tmpPath("pid");
    const env = { FAKE_PID_FILE: pidFile, FAKE_HANG: "1", FAKE_IGNORE_TERM: "1", OPENCLAW_T3_BRIDGE_EXIT_TIMEOUT_MS: "200" };
    const b = start(process.execPath, [BRIDGE, "--bridge-openclaw", command], env);
    await b.request("initialize", {}, 1);
    const pid = pidIn(pidFile);
    if (bySignal) b.child.kill("SIGTERM");
    else b.child.stdin.end();
    const result = await Promise.race([b.exited, wait(8000).then(() => "timeout")]);
    if (result === "timeout") process.kill(pid, "SIGKILL");
    assert.notEqual(result, "timeout", "the bridge should exit");
    assert.ok(await until(() => !alive(pid)), "the agent should be gone");
  }
});

test("a client that reads slowly still gets everything openclaw said before leaving", async () => {
  const count = 5000;
  const child = spawn(process.execPath, [BRIDGE, "--bridge-openclaw", FAKE], { stdio: ["pipe", "pipe", "ignore"], env: cleanEnv({ FAKE_FLOOD: String(count) }), windowsHide: true });
  started.push(child);
  const closed = new Promise((resolve) => child.on("close", resolve));
  // Read a little, then nothing for longer than any short exit delay.
  let received = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (received += chunk));
  await until(() => received !== "");
  child.stdout.pause();
  await wait(3000);
  child.stdout.resume();
  assert.equal(await closed, 0);
  const lines = received.trimEnd().split("\n");
  assert.equal(lines.length, count + 1);
  assert.equal(lines.at(-1), '{"last":true}');
});

test("a client that closes stderr does not take the bridge down", async () => {
  const b = bridge([], { FAKE_DIE_ON: "test/die" });
  await b.request("initialize", {}, 1);
  b.child.stderr.destroy();
  await wait(100);
  // The agent writes on stderr here; the bridge must survive to answer.
  const answer = await b.request("test/die", {}, 2);
  assert.match(answer.error.message, /dying on test\/die/);
  assert.equal((await b.exited).code, 0);
});

test("arguments with %VAR%, quotes and cmd.exe symbols arrive intact through a .cmd", async () => {
  const dir = makeShim();
  const argvFile = tmpPath("argv.json");
  const tricky = ["a%BRIDGE_VAR%b", "100%", 'q"x & echo INJECTED & rem "', "a^b!c|d>e<f", "(x)", "", "é à", 'fin\\"', "fin\\"];
  const b = start(process.execPath, [BRIDGE, "--bridge-openclaw", join(dir, IS_WINDOWS ? "openclaw.cmd" : "openclaw"), ...tricky], { FAKE_ARGV_FILE: argvFile, BRIDGE_VAR: "EXPANDED" });
  await b.request("initialize", {}, 1);
  await b.stop();
  assert.deepEqual(JSON.parse(readFileSync(argvFile, "utf8")), ["acp", ...tricky]);
  assert.ok(!b.lines.some((line) => line.includes("INJECTED")));
});

test("a .cmd in the shape npm writes works, with tricky arguments and %VAR% in its folder", { skip: !IS_WINDOWS && "Windows only" }, async () => {
  // No & nor ^ in the folder: npm's own file breaks on those, with or without the bridge.
  const dir = tmpDir("100%BRIDGE_VAR% (x86)");
  mkdirSync(join(dir, "node_modules", "openclaw"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "openclaw", "openclaw.mjs"), readFileSync(FAKE));
  writeFileSync(
    join(dir, "openclaw.cmd"),
    [
      "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
      'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\openclaw\\openclaw.mjs" %*', "",
    ].join("\r\n"),
  );
  const argvFile = tmpPath("argv.json");
  const args = ["--url", "wss://a.example/x?y=1&z=%20", "a%BRIDGE_VAR%b", 'q"x&y', "fin\\"];
  const b = start(process.execPath, [BRIDGE, "--bridge-openclaw", join(dir, "openclaw.cmd"), ...args], { FAKE_ARGV_FILE: argvFile, BRIDGE_VAR: "EXPANDED" });
  await b.request("initialize", {}, 1);
  await b.stop();
  assert.deepEqual(JSON.parse(readFileSync(argvFile, "utf8")), ["acp", ...args]);
});

test("a line break in an argument is refused with a .cmd instead of being cut", { skip: !IS_WINDOWS && "Windows only" }, async () => {
  const b = start(process.execPath, [BRIDGE, "--bridge-openclaw", join(makeShim(), "openclaw.cmd"), "--label", "a\nb"]);
  const answer = await b.request("initialize", {}, 1);
  assert.match(answer.error.message, /saut de ligne/);
  assert.equal((await b.exited).code, 127);
});

test("secrets given as arguments are not written in the log", async () => {
  const logFile = tmpPath("bridge.log");
  const b = bridge(["--bridge-log", logFile, "--token", "SECRET1", "--password=SECRET2", "--gateway-token", "SECRET3", "--url", "wss://u:SECRET4@a.example/?token=SECRET5&x=1", "--token-file", "/visible/path"]);
  await b.request("initialize", {}, 1);
  await b.stop();
  const text = readFileSync(logFile, "utf8");
  assert.doesNotMatch(text, /SECRET/);
  assert.match(text, /--token \*\*\* --password=\*\*\* .*--token-file \/visible\/path/);
});

test("a background process that keeps the output open does not hold the answer back", async () => {
  const helperFile = tmpPath("helper");
  const b = bridge([], { FAKE_FAIL_START: "device pairing required", FAKE_HELPER_PID_FILE: helperFile });
  try {
    const answer = await b.request("initialize", {}, 1);
    assert.match(answer.error.message, /device pairing required/);
    assert.equal((await b.exited).code, 1);
    assert.ok(alive(pidIn(helperFile)), "the helper was still holding the output");
  } finally {
    if (existsSync(helperFile) && alive(pidIn(helperFile))) process.kill(pidIn(helperFile), "SIGKILL");
  }
});

test("openclaw stops later on, or with code 0: each waiting request gets the reason, once", async () => {
  for (const code of ["0", "3"]) {
    const atOnce = bridge([], { FAKE_DIE_ON: "initialize", FAKE_EXIT_CODE: code });
    const first = await atOnce.request("initialize", {}, 0);
    assert.match(first.error.message, new RegExp(`code ${code}\\) : dying on initialize`));
    assert.equal((await atOnce.exited).code, Number(code));

    const later = bridge([], { FAKE_DIE_ON: "session/new", FAKE_EXIT_CODE: code });
    await later.request("initialize", {}, 0);
    const answer = await later.request("session/new", { cwd: PROJECT, mcpServers: T3_MCP }, "s");
    assert.match(answer.error.message, /dying on session\/new/);
    assert.equal((await later.exited).code, Number(code));
    assert.equal(later.lines.length, 2);
  }
});

test("batches: mcpServers emptied, cwd retried, one answer per request even if openclaw stops", async () => {
  const workspace = tmpDir("workspace");
  const b = bridge([], { FAKE_SANDBOX_ROOT: workspace, OPENCLAW_WORKSPACE: workspace, FAKE_DIE_ON: "test/die", FAKE_EXIT_CODE: "1" });
  b.sendRaw(`${JSON.stringify([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: PROJECT, mcpServers: T3_MCP } },
  ])}\n`);
  await b.waitLine((m) => m?.id === 2);
  await b.request("test/die", {}, 3);
  await b.exited;
  const answers = b.lines.flatMap((line) => JSON.parse(line));
  assert.deepEqual(answers.map((answer) => answer.id).sort(), [1, 2, 3]);
  assert.equal(answers.find((answer) => answer.id === 2).result._meta.cwd, workspace);
});

test("a command that needs node works when node is not on the PATH", async () => {
  const dir = tmpDir("bin");
  const file = join(dir, IS_WINDOWS ? "openclaw.cmd" : "openclaw");
  writeFileSync(file, IS_WINDOWS ? `@echo off\r\nnode "${FAKE}" %*\r\n` : `#!/bin/sh\nexec node "${FAKE}" "$@"\n`);
  if (!IS_WINDOWS) chmodSync(file, 0o755);
  const env = { ...cleanEnv(), PATH: tmpDir("empty") };
  const check = spawnSync(process.execPath, [BRIDGE, "--bridge-openclaw", file, "--bridge-check"], { encoding: "utf8", env, windowsHide: true });
  assert.equal(check.status, 0, check.stdout);
  const b = start(process.execPath, [BRIDGE, "--bridge-openclaw", file], { PATH: env.PATH });
  assert.equal((await b.request("initialize", {}, 1)).result.protocolVersion, 1);
  await b.stop();
});

test("a file that cannot be started: readable error for the client, exit code 127", async () => {
  // Fails at once on Windows, a moment later on Linux: two paths in the bridge.
  const file = join(tmpDir("broken"), IS_WINDOWS ? "openclaw.exe" : "openclaw");
  writeFileSync(file, IS_WINDOWS ? "not a program" : "#!/no/such/interpreter\n");
  if (!IS_WINDOWS) chmodSync(file, 0o755);
  const b = start(process.execPath, [BRIDGE, "--bridge-openclaw", file]);
  const answer = await b.request("initialize", {}, 1);
  assert.match(answer.error.message, /impossible de lancer/);
  assert.equal((await b.exited).code, 127);
  assert.equal(b.lines.length, 1);
  assert.doesNotMatch(b.stderr(), /node:internal/);
  assert.equal(run(["--bridge-openclaw", file, "--bridge-check"]).status, 1);
});

test("PATH lookup on Windows: openclaw.js is skipped, quoted entries are read", { skip: !IS_WINDOWS && "Windows only" }, () => {
  const scripts = tmpDir("scripts");
  writeFileSync(join(scripts, "openclaw.js"), "");
  const check = run(["--bridge-check"], { PATH: `${scripts};"${makeShim()}";${process.env.PATH}`, PATHEXT: ".JS;.CMD" });
  assert.equal(check.status, 0, check.stdout);
  assert.match(check.stdout, /openclaw\.cmd/);
});

test("the client leaves before the folder is refused: the refusal is relayed, not lost in a retry", async () => {
  const workspace = tmpDir("workspace");
  const b = bridge([], { FAKE_SANDBOX_ROOT: workspace, OPENCLAW_WORKSPACE: workspace, FAKE_DELAY_MS: "300" });
  b.sendRaw(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: PROJECT, mcpServers: T3_MCP } })}\n`);
  await b.stop();
  assert.equal(b.lines.length, 1);
  assert.match(JSON.parse(b.lines[0]).error.message, /outside the sandboxed agent workspace/);
});

test("--bridge-check gives up on a command that never answers, and stops it", async () => {
  const pidFile = tmpPath("pid");
  const check = run(["--bridge-openclaw", join(makeShim(), IS_WINDOWS ? "openclaw.cmd" : "openclaw"), "--bridge-check"], { FAKE_SLOW_VERSION: "1", FAKE_PID_FILE: pidFile, OPENCLAW_T3_BRIDGE_CHECK_TIMEOUT_MS: "1500" });
  assert.equal(check.status, 1);
  assert.match(check.stdout, /ne repond pas a --version/);
  assert.ok(await until(() => !alive(pidIn(pidFile))), "the command should be gone");
});
