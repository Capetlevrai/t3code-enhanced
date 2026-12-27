#!/usr/bin/env node
// Live check without T3 Code: behaves like T3 Code (declares a "t3-code" MCP
// server in session/new), sends a message, then a second one in the same
// session. Needs a real OpenClaw agent, unlike tests/bridge.test.mjs.
//
// Usage: node test-acp.mjs <command> [arguments...]
//   node test-acp.mjs openclaw acp                       -> must be refused
//   node test-acp.mjs node openclaw-t3code-bridge.mjs    -> the agent answers
// TEST_CWD sets the project folder sent to the agent (default: current folder).

import { spawn } from "node:child_process";

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error("Usage : node test-acp.mjs <commande> [arguments...]");
  process.exit(2);
}

const quote = (arg) => `"${String(arg).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
const options = { stdio: ["pipe", "pipe", "inherit"], windowsHide: true };
const child =
  command === "node"
    ? spawn(process.execPath, args, options)
    : process.platform === "win32" && !/\.exe$/i.test(command)
      ? spawn([command, ...args].map(quote).join(" "), [], { ...options, shell: true })
      : spawn(command, args, options);

// Splits a stream on \n only: readline also splits on U+2028 and U+2029, which
// JSON leaves unescaped inside strings.
function readLines(stream, onLine, onEnd = () => {}) {
  let rest = "";
  stream.setEncoding("utf8").on("data", (chunk) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    for (const line of lines) onLine(line.replace(/\r$/, ""));
  });
  stream.on("end", () => {
    if (rest !== "") onLine(rest);
    onEnd();
  });
}

const pending = new Map();
let nextId = 1;
let reply = "";

function send(method, params) {
  const id = nextId++;
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

readLines(child.stdout, (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id !== undefined && pending.has(message.id) && !message.method) {
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(`${message.error.code} ${message.error.message}`));
    else resolve(message.result);
    return;
  }
  if (message.method === "session/update") {
    const update = message.params?.update;
    if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") reply += update.content.text;
    return;
  }
  if (message.method && message.id !== undefined) {
    // A request from the agent to the client (permission, file...): refuse it.
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "non pris en charge par le test" } })}\n`);
  }
});

child.on("error", (error) => {
  console.log(`RESULTAT : lancement impossible (${error.message})`);
  process.exit(1);
});
child.on("close", (code) => {
  for (const { reject } of pending.values()) reject(new Error(`la commande s'est arretee (code ${code})`));
  pending.clear();
});

const timer = setTimeout(() => {
  console.log("RESULTAT : delai depasse");
  child.kill();
  process.exit(1);
}, Number(process.env.TEST_TIMEOUT_MS) || 240_000);

async function prompt(sessionId, text) {
  reply = "";
  const result = await send("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  return { stopReason: result.stopReason, text: reply.trim() };
}

let exitCode = 0;
try {
  const init = await send("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "test-acp", version: "0.3.0" },
  });
  console.log(`initialize : protocole ${init.protocolVersion}, agent ${init.agentInfo?.name ?? "?"} ${init.agentInfo?.version ?? ""}`);
  const session = await send("session/new", {
    cwd: process.env.TEST_CWD || process.cwd(),
    mcpServers: [{ name: "t3-code", command: "t3-mcp", args: [], env: [] }],
  });
  console.log(`session/new : accepte (session ${String(session.sessionId).slice(0, 8)}...)`);
  const word = `pont-${Math.random().toString(36).slice(2, 8)}`;
  const first = await prompt(session.sessionId, process.env.TEST_PROMPT || `Retiens ce mot de passe d'essai : ${word}. Reponds seulement : note`);
  console.log(`message 1 : ${first.stopReason} | ${first.text.slice(0, 200)}`);
  if (!process.env.TEST_PROMPT) {
    const second = await prompt(session.sessionId, "Quel etait le mot de passe d'essai ? Reponds seulement par ce mot.");
    console.log(`message 2 : ${second.stopReason} | ${second.text.slice(0, 200)}`);
    if (!second.text.includes(word)) throw new Error("le deuxieme message n'a pas retrouve le contexte du premier");
  }
  console.log("RESULTAT : OK");
} catch (error) {
  console.log(`RESULTAT : refuse (${error.message})`);
  exitCode = 1;
} finally {
  clearTimeout(timer);
  child.stdin.end();
  setTimeout(() => {
    child.kill();
    process.exit(exitCode);
  }, 1500);
}
