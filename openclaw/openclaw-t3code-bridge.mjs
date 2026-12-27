#!/usr/bin/env node
// openclaw-t3code-bridge: unofficial bridge between T3 Code and an OpenClaw agent.
//
// T3 Code adds its own MCP server ("t3-code") to every ACP session, and
// `openclaw acp` rejects any session that declares MCP servers. This bridge sits
// between the two: it starts `openclaw acp`, relays everything as is, and only
// empties `mcpServers` in session requests.
//
// Second obstacle: a sandboxed OpenClaw agent rejects a project folder outside
// its own workspace, and a remote agent cannot use a folder of this machine. In
// both cases the bridge asks for the session again in the agent's workspace.
//
// In T3 Code: Settings -> Providers -> Add provider -> Set up manually -> Run a
// local command. Command: node. Arguments (one per row):
//   /absolute/path/openclaw-t3code-bridge.mjs
//   [--bridge-cwd /folder/valid/on/the/gateway/machine]
//   [anything else goes to `openclaw acp` untouched, e.g. --url, --token-file]
//
// No dependency: Node.js 20 or newer is enough. Works on Windows, Linux, WSL.

import { spawn } from "node:child_process";
import { accessSync, appendFileSync, constants, existsSync, statSync } from "node:fs";
import { homedir, release } from "node:os";
import { delimiter, dirname, extname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";

const VERSION = "0.3.0";
const IS_WINDOWS = process.platform === "win32";
const SESSION_METHODS = new Set(["session/new", "session/load", "session/resume", "session/fork"]);
const CWD_PROBLEM = /outside the sandboxed agent workspace|requires an absolute cwd|cwd must be absolute/i;
const PAIRING_TIP =
  " Approuvez cet appareil sur la machine de l'agent : openclaw devices list, puis openclaw devices approve <requestId>.";
const CWD_TIP =
  " Astuce : ajoutez l'argument --bridge-cwd suivi du dossier de travail de l'agent sur la machine d'OpenClaw.";

const HELP = `openclaw-t3code-bridge ${VERSION}
Pont non officiel entre T3 Code et un agent OpenClaw (protocole ACP).

Usage : node openclaw-t3code-bridge.mjs [options du pont] [arguments de "openclaw acp"]

Options du pont :
  --bridge-cwd <dossier>     dossier de travail de l'agent, a la place de celui du projet T3 Code
  --bridge-openclaw <chemin> chemin de la commande openclaw (ou de son fichier .mjs)
  --bridge-log <fichier>     journal de ce que le pont modifie
  --bridge-check             verifie que la commande openclaw repond, puis quitte
  --bridge-version           affiche la version du pont
  --bridge-help              affiche cette aide

Variables d'environnement : OPENCLAW_T3_BRIDGE_CWD, OPENCLAW_BIN, OPENCLAW_T3_BRIDGE_LOG,
OPENCLAW_WORKSPACE (dossier de repli quand l'agent refuse le dossier du projet).
`;

// --- Bridge options (all prefixed with --bridge-); the rest goes to openclaw.
const passthrough = [];
let cwdOverride = process.env.OPENCLAW_T3_BRIDGE_CWD || null;
let openclawBin = process.env.OPENCLAW_BIN || null;
let logFile = process.env.OPENCLAW_T3_BRIDGE_LOG || null;
let checkOnly = false;

function usageError(message) {
  process.stderr.write(`openclaw-t3code-bridge : ${message}\n`);
  process.exit(2);
}

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  const value = () => {
    const next = argv[++i];
    if (next === undefined || next === "") usageError(`l'option ${arg} attend une valeur.`);
    return next;
  };
  if (arg === "--bridge-cwd") cwdOverride = value();
  else if (arg === "--bridge-openclaw") openclawBin = value();
  else if (arg === "--bridge-log") logFile = value();
  else if (arg === "--bridge-check") checkOnly = true;
  else if (arg === "--bridge-version") {
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
  } else if (arg === "--bridge-help") {
    process.stdout.write(HELP);
    process.exit(0);
  } else if (arg.startsWith("--bridge-")) usageError(`option inconnue : ${arg} (voir --bridge-help).`);
  else passthrough.push(arg);
}

function log(message) {
  if (!logFile) return;
  try {
    appendFileSync(logFile, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // The log is a convenience: a write error must not break anything.
  }
}

// Hides secrets given as arguments, for the log.
const SECRET_FLAG = /^--?(?:[\w-]+-)?(?:token|password)$/i;
function maskSecrets(args) {
  return args.map((arg, i) => {
    if (i > 0 && SECRET_FLAG.test(args[i - 1])) return "***";
    const equals = arg.indexOf("=");
    if (equals > 0 && SECRET_FLAG.test(arg.slice(0, equals))) return `${arg.slice(0, equals)}=***`;
    return arg.replace(/([?&#](?:token|password)=)[^&#]*/gi, "$1***").replace(/(:\/\/[^/@:]*:)[^/@]+@/g, "$1***@");
  });
}

// Splits a stream on \n only. readline also splits on U+2028 and U+2029, which
// JSON leaves unescaped inside strings: it would cut such a message in two.
function readLines(stream, onLine, onEnd = () => {}) {
  const decoder = new StringDecoder("utf8");
  let parts = [];
  let ended = false;
  const emit = () => {
    const line = parts.join("");
    parts = [];
    onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  };
  const end = () => {
    if (ended) return;
    ended = true;
    parts.push(decoder.end());
    if (parts.some((part) => part !== "")) emit();
    onEnd();
  };
  stream.on("data", (chunk) => {
    decoder.write(chunk).split("\n").forEach((piece, i) => {
      if (i > 0) emit();
      if (piece !== "") parts.push(piece);
    });
  });
  for (const event of ["end", "close", "error"]) stream.on(event, end);
}

// A client that stops reading must not crash the bridge (EPIPE).
for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});

const isRequest = (message) => Boolean(message) && typeof message.method === "string" && message.id !== undefined;
const sendError = (id, message, done) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } })}\n`, done);

// --- Finding and starting the openclaw command -----------------------------

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isRunnable(path) {
  if (!isFile(path)) return false;
  if (IS_WINDOWS) return true;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Looks a command up like the shell would, without starting a shell.
function findExecutable(name, extraDirs = []) {
  const hasDir = /[\\/]/.test(name);
  const pathDirs = (process.env.PATH || "").split(delimiter);
  // Windows accepts quoted entries in PATH.
  const cleanDirs = (IS_WINDOWS ? pathDirs.map((dir) => dir.replace(/"/g, "")) : pathDirs).filter(Boolean);
  const dirs = hasDir ? [null] : [...cleanDirs, ...extraDirs];
  for (const dir of dirs) {
    const base = dir === null ? name : join(dir, name);
    if (IS_WINDOWS) {
      // npm puts an extension-less shell script next to openclaw.cmd: try the
      // Windows extensions first so that the .cmd wins. PATHEXT is not used: it
      // also lists .JS or .VBS, which cannot be started as programs.
      for (const ext of [".com", ".exe", ".bat", ".cmd"]) if (isFile(base + ext)) return base + ext;
      if (extname(base) !== "" && isFile(base)) return base;
    } else if (isRunnable(base)) return base;
  }
  return null;
}

// Returns how to start openclaw: { kind: "node" | "shell" | "direct", file }.
function resolveOpenclaw() {
  const wanted = openclawBin || "openclaw";
  if (/\.(mjs|cjs|js)$/i.test(wanted)) return isFile(wanted) ? { kind: "node", file: wanted } : null;
  // The official installers do not always put openclaw on the PATH of the
  // process that starts the bridge: also look where they install it.
  const extraDirs = openclawBin
    ? []
    : [join(homedir(), ".openclaw", "bin"), ...(process.env.APPDATA ? [join(process.env.APPDATA, "npm")] : [])];
  const file = findExecutable(wanted, extraDirs);
  if (!file) return null;
  if (IS_WINDOWS && /\.(cmd|bat)$/i.test(file)) return { kind: "shell", file };
  return { kind: "direct", file };
}

// Quotes one word of a cmd.exe command line that starts a .cmd file. Quotes
// alone do not stop %VAR%, nor & after an inner quote: ^ does. The arguments
// are parsed twice (by cmd.exe, then by %* inside the .cmd), the command once.
function quoteForCmd(word, index) {
  const quoted = `"${String(word).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  const escape = (text) => text.replace(/([()\][%!^"`<>&|;, *?])/g, "^$1");
  return index === 0 ? escape(quoted) : escape(escape(quoted));
}

// The openclaw command is itself a Node script: give it a "node" to run with
// when there is none on the PATH (added last, so it never takes over).
function childEnv() {
  const env = { ...process.env, OPENCLAW_HIDE_BANNER: "1", OPENCLAW_SUPPRESS_NOTES: "1" };
  const key = Object.keys(env).find((name) => (IS_WINDOWS ? name.toUpperCase() : name) === "PATH") ?? "PATH";
  env[key] = `${env[key] || (IS_WINDOWS ? "" : "/usr/local/bin:/usr/bin:/bin")}${delimiter}${dirname(process.execPath)}`;
  return env;
}

// Throws when openclaw cannot be started at all.
function startOpenclaw(target, args) {
  // Own process group on Linux and macOS, so that stopTree can stop everything
  // openclaw started, not only its launcher script.
  const options = { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: !IS_WINDOWS, env: childEnv() };
  if (target.kind === "node") return spawn(process.execPath, [target.file, ...args], options);
  if (target.kind === "shell") {
    // cmd.exe drops everything after a line break, silently.
    if (args.some((arg) => /[\r\n]/.test(arg))) throw new Error("un argument contient un saut de ligne, impossible avec un fichier .cmd");
    // A .cmd file cannot be started without a shell on Windows, and Node does
    // not quote arguments in shell mode: build the command line ourselves.
    return spawn([target.file, ...args].map(quoteForCmd).join(" "), [], { ...options, shell: true });
  }
  return spawn(target.file, args, options);
}

// Stops openclaw and whatever it started. On Windows the direct child can be
// cmd.exe, so the whole tree is taken down.
function stopTree(child, signal = "SIGTERM") {
  if (!child.pid) return;
  if (IS_WINDOWS) {
    const taskkill = process.env.SystemRoot ? join(process.env.SystemRoot, "System32", "taskkill.exe") : "taskkill";
    spawn(taskkill, ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The whole group is already gone.
  }
}

const target = resolveOpenclaw();
const notFoundMessage = `commande "${openclawBin || "openclaw"}" introuvable sur cette machine. Installez OpenClaw ici, ou indiquez son chemin avec --bridge-openclaw.`;

if (checkOnly) runCheck(target);
else if (!target) refuseEverything(notFoundMessage);
else runBridge(target);

// --bridge-check: does `openclaw --version` answer?
function runCheck(openclaw) {
  const report = (text, code) => process.stdout.write(`openclaw-t3code-bridge ${VERSION} ${text}\n`, () => process.exit(code));
  if (!openclaw) return report(`: ${notFoundMessage}`, 1);
  let stdout = "";
  let done = false;
  const conclude = (code) => {
    if (done) return;
    done = true;
    const version = stdout.trim().split(/\r?\n/).pop() || "";
    const ok = code === 0 && version !== "";
    report(`| node ${process.version} | ${openclaw.file} | ${ok ? version : "ne repond pas a --version"}`, ok ? 0 : 1);
  };
  let child;
  try {
    child = startOpenclaw(openclaw, ["--version"]);
  } catch {
    return conclude(null);
  }
  child.stdin.on("error", () => {});
  child.stdin.end();
  child.stderr.resume();
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.on("error", () => conclude(null));
  child.on("close", conclude);
  setTimeout(() => {
    child.on("exit", () => conclude(null));
    setTimeout(() => conclude(null), 3000);
    stopTree(child, "SIGKILL");
  }, Number(process.env.OPENCLAW_T3_BRIDGE_CHECK_TIMEOUT_MS) || 20_000);
}

// openclaw cannot be started. Stay alive long enough to answer the first
// request with a readable error: the client shows it instead of a bare
// "provider failed to start".
function refuseEverything(reason) {
  const text = `openclaw-t3code-bridge : ${reason}`;
  process.stderr.write(`${text}\n`);
  log(reason);
  const leave = () => setTimeout(() => process.exit(127), 100);
  const onLine = (line) => {
    try {
      for (const message of [JSON.parse(line)].flat()) if (isRequest(message)) sendError(message.id, text, leave);
    } catch {
      // Not JSON: nothing to answer.
    }
  };
  readLines(process.stdin, onLine, leave);
}

// --- The bridge itself ------------------------------------------------------

function runBridge(openclaw) {
  // Folder used when the agent refuses the project folder (sandbox, remote).
  const defaultWorkspace = process.env.OPENCLAW_WORKSPACE || join(homedir(), ".openclaw", "workspace");
  const fallbackCwd = existsSync(defaultWorkspace) ? defaultWorkspace : null;
  const inWsl = process.platform === "linux" && (Boolean(process.env.WSL_DISTRO_NAME) || /microsoft/i.test(release()));
  // Client requests waiting for their answer: id -> { request, retried }, with
  // `request` only set for session requests. If openclaw stops first (pairing,
  // wrong address, crash...), they get a readable error.
  const pending = new Map();
  let stderrTail = "";
  let failure = null; // set once openclaw is gone: every later request is refused with it
  let clientGone = false;
  let stopping = false;

  log(`pont ${VERSION} (${process.platform}, node ${process.version}) -> ${openclaw.file} acp ${maskSecrets(passthrough).join(" ")}`.trim());

  let child;
  try {
    child = startOpenclaw(openclaw, ["acp", ...passthrough]);
  } catch (error) {
    return refuseEverything(`impossible de lancer "${openclaw.file} acp" : ${error.message}`);
  }

  // T3 Code on Windows starting the bridge through wsl.exe sends Windows paths:
  // give the Linux side the same folder.
  function toWslPath(path) {
    const drive = /^([A-Za-z]):[\\/](.*)$/s.exec(path);
    const share = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)(.*)$/is.exec(path);
    let translated;
    if (drive) translated = `/mnt/${drive[1].toLowerCase()}/${drive[2]}`;
    // Another distribution's files are not reachable from this one.
    else if (share && (process.env.WSL_DISTRO_NAME || share[1]).toLowerCase() === share[1].toLowerCase()) translated = share[2];
    else return path;
    return translated.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  }

  // Empties mcpServers (and adjusts cwd) in a session request. Returns true
  // when the message is a session request, so only those are re-serialized.
  function rewrite(message) {
    if (!message || typeof message !== "object" || !SESSION_METHODS.has(message.method)) return false;
    const params = message.params;
    if (!params || typeof params !== "object") return false;
    if (Array.isArray(params.mcpServers) && params.mcpServers.length > 0) {
      const names = params.mcpServers.map((server) => server?.name ?? "?");
      log(`${message.method} : ${names.length} serveur(s) MCP retire(s) (${names.join(", ")})`);
    }
    params.mcpServers = [];
    if (typeof params.cwd === "string") {
      if (cwdOverride) {
        log(`${message.method} : cwd ${params.cwd} remplace par ${cwdOverride}`);
        params.cwd = cwdOverride;
      } else if (inWsl) {
        const translated = toWslPath(params.cwd);
        if (translated !== params.cwd) log(`${message.method} : cwd ${params.cwd} traduit en ${translated} (WSL)`);
        params.cwd = translated;
      }
    }
    if (message.id !== undefined) pending.set(message.id, { request: message, retried: false });
    return true;
  }

  child.stderr.on("data", (chunk) => {
    process.stderr.write(chunk);
    stderrTail = (stderrTail + chunk).slice(-2000);
  });

  let finished = false;
  function finish(code) {
    if (finished) return;
    finished = true;
    // Let the last relayed lines reach the client before leaving, even a slow
    // one; the timer is only there for a client that never reads them.
    process.stdout.write("", () => process.exit(code));
    setTimeout(() => process.exit(code), 30_000).unref();
  }

  function stopChild(signal = "SIGTERM") {
    if (stopping || child.exitCode !== null || child.signalCode !== null) return;
    stopping = true;
    stopTree(child, signal);
    // On Windows the first call already forces the stop.
    if (!IS_WINDOWS) setTimeout(() => stopTree(child, "SIGKILL"), 2000);
  }

  // openclaw is gone: tell the client why, including for a request that is
  // still on its way.
  function giveUp(reason, code) {
    if (failure) return;
    failure = reason;
    if (pending.size > 0) log(failure);
    for (const id of pending.keys()) sendError(id, failure);
    pending.clear();
    if (clientGone) finish(code);
    else setTimeout(() => finish(code), 300);
  }

  child.on("error", (error) => {
    if (child.pid) return; // it did start: "close" will tell the rest
    const reason = `impossible de lancer "${openclaw.file} acp" : ${error.message}`;
    process.stderr.write(`openclaw-t3code-bridge : ${reason}\n`);
    log(reason);
    giveUp(`openclaw-t3code-bridge : ${reason}`, 127);
  });

  // Looks at one answer of the agent. Returns the message to relay (the same
  // object when nothing changed), or null when the client must not see it.
  function handleAnswer(message) {
    if (!message || typeof message !== "object" || message.method !== undefined) return message;
    const waiting = pending.get(message.id);
    if (!waiting) return message;
    const request = waiting.request;
    if (!request || !message.error) {
      pending.delete(message.id);
      return message;
    }
    // OpenClaw often keeps the real reason in data.details: bring it up.
    const details = message.error.data?.details;
    let reason = typeof message.error.message === "string" ? message.error.message : "";
    if (typeof details === "string" && details !== "" && (reason === "" || reason === "Internal error")) reason = details;
    const canRetry = !waiting.retried && fallbackCwd && !cwdOverride && request.params.cwd !== fallbackCwd && child.stdin.writable;
    if (CWD_PROBLEM.test(reason) && canRetry) {
      // The project folder is not usable by the agent: try once more in the
      // agent's own workspace, without showing the error to the client.
      log(`${request.method} : ${request.params.cwd} refuse (${reason}), nouvel essai dans ${fallbackCwd}`);
      waiting.retried = true;
      request.params.cwd = fallbackCwd;
      child.stdin.write(`${JSON.stringify(request)}\n`);
      return null;
    }
    pending.delete(message.id);
    if (CWD_PROBLEM.test(reason)) reason += CWD_TIP;
    if (reason === message.error.message) return message;
    log(`${request.method} refuse : ${reason}`);
    return { ...message, error: { ...message.error, message: reason } };
  }

  // Agent -> client: relayed line by line, exactly as received unless an answer
  // to a session request had to change.
  function handleAgentLine(line) {
    if (pending.size === 0 || line.trim() === "") return line;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return line;
    }
    if (!Array.isArray(parsed)) {
      const out = handleAnswer(parsed);
      return out === parsed ? line : out && JSON.stringify(out);
    }
    const out = parsed.map(handleAnswer);
    if (out.every((message, i) => message === parsed[i])) return line;
    const kept = out.filter((message) => message !== null);
    return kept.length > 0 ? JSON.stringify(kept) : null;
  }

  let agentSpoke = false;
  readLines(child.stdout, (line) => {
    const out = handleAgentLine(line);
    if (out !== null) process.stdout.write(`${out}\n`);
  });
  child.stdout.on("data", () => (agentSpoke = true));

  // Client -> agent: one JSON-RPC line at a time. A line that is not a session
  // request is forwarded exactly as received.
  function handleClientLine(line) {
    let out = line;
    if (line.trim() !== "") {
      try {
        const parsed = JSON.parse(line);
        const messages = Array.isArray(parsed) ? parsed : [parsed];
        for (const message of messages) {
          if (!isRequest(message)) continue;
          if (failure) sendError(message.id, failure);
          else pending.set(message.id, { request: null, retried: false });
        }
        if (messages.map(rewrite).some(Boolean)) out = JSON.stringify(parsed);
      } catch {
        // Not JSON: let it through untouched.
      }
    }
    if (child.stdin.writable) child.stdin.write(`${out}\n`);
  }
  readLines(process.stdin, handleClientLine, () => {
    // The client is gone: close openclaw's input, and stop it if it lingers.
    clientGone = true;
    child.stdin.end();
    const grace = Number(process.env.OPENCLAW_T3_BRIDGE_EXIT_TIMEOUT_MS) || 5000;
    setTimeout(() => {
      log("openclaw acp ne s'arrete pas tout seul : arret force");
      stopChild();
    }, grace).unref();
  });
  child.stdin.on("error", () => {});
  process.stdout.on("error", () => stopChild());

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => stopChild(signal));
  }

  // "close" waits for every holder of openclaw's output, including a background
  // process it left behind: once openclaw is gone, stop listening after 2 s of
  // silence. A slow client can delay reading, hence silence and not a deadline.
  child.on("exit", () => {
    agentSpoke = false;
    setInterval(() => {
      if (!agentSpoke) {
        child.stdout.destroy();
        child.stderr.destroy();
      }
      agentSpoke = false;
    }, 2000).unref();
  });

  child.on("close", (code, signal) => {
    if (failure) return;
    log(`openclaw acp termine (code ${code ?? "aucun"}, signal ${signal ?? "aucun"})`);
    // The launcher is gone; so must be what it started, if we were stopping it.
    if (stopping && !IS_WINDOWS) stopTree(child, "SIGKILL");
    const said = stderrTail.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-2).join(" | ");
    let reason = `openclaw acp s'est arrete avant de repondre (code ${code ?? "aucun"})${said ? ` : ${said}` : "."}`;
    if (/pairing required/i.test(said)) reason += PAIRING_TIP;
    giveUp(reason, code ?? (signal ? 1 : 0));
  });
}
