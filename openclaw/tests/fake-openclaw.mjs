#!/usr/bin/env node
// Stand-in for `openclaw acp`, used by the automated tests. It reproduces the
// two refusals of the real command (MCP servers, cwd) so the bridge can be
// tested on any machine, without OpenClaw and without a model.
//
// Driven by environment variables:
//   FAKE_ARGV_FILE     write the received arguments there (JSON)
//   FAKE_PID_FILE      write this process id there
//   FAKE_SANDBOX_ROOT  refuse any cwd outside this folder, like a sandboxed agent
//   FAKE_EXIT_CODE     exit with this code when stdin closes
//   FAKE_HANG          never exit by itself, even when stdin closes
//   FAKE_BANNER        print this non-JSON line first
//   FAKE_REMOTE_LINUX  refuse a cwd that is not a Linux path, like a remote Linux gateway
//   FAKE_FAIL_START    print this on stderr and exit with code 1 at once
//   FAKE_HELPER_PID_FILE  leave a background process behind that keeps the output
//                      open for 20 s, and write its process id there
//   FAKE_DIE_ON        exit with FAKE_EXIT_CODE when this method is received
//   FAKE_IGNORE_TERM   ignore SIGTERM
//   FAKE_FLOOD         print this many 1 KB messages, then exit
//   FAKE_DELAY_MS      wait before handling each line
//   FAKE_SLOW_VERSION  never answer --version
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  if (process.env.FAKE_PID_FILE) writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
  if (process.env.FAKE_SLOW_VERSION) await new Promise((resolve) => setTimeout(resolve, 60_000));
  console.log("OpenClaw 0.0.0-fake");
  process.exit(0);
}
if (process.env.FAKE_ARGV_FILE) writeFileSync(process.env.FAKE_ARGV_FILE, JSON.stringify(args));
if (process.env.FAKE_PID_FILE) writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
if (process.env.FAKE_BANNER) console.log(process.env.FAKE_BANNER);
if (process.env.FAKE_IGNORE_TERM) process.on("SIGTERM", () => {});
if (process.env.FAKE_HELPER_PID_FILE) {
  const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true, windowsHide: true });
  writeFileSync(process.env.FAKE_HELPER_PID_FILE, String(helper.pid));
  helper.unref();
}
if (process.env.FAKE_FAIL_START) {
  console.error(`gateway connect failed: ${process.env.FAKE_FAIL_START}`);
  console.error(`ACP bridge failed: ${process.env.FAKE_FAIL_START}`);
  process.exit(1);
}

if (process.env.FAKE_FLOOD) {
  const line = `${JSON.stringify({ jsonrpc: "2.0", method: "test/flood", params: "x".repeat(1000) })}\n`;
  await new Promise((resolve) => process.stdout.write(`${line.repeat(Number(process.env.FAKE_FLOOD))}{"last":true}\n`, resolve));
  process.exit(0);
}

let batch = null; // answers to a batch of requests, sent back as one array
const send = (message) => {
  const full = { jsonrpc: "2.0", ...message };
  if (batch) batch.push(full);
  else process.stdout.write(`${JSON.stringify(full)}\n`);
};
const refuse = (id, message, details) =>
  send({ id, error: { code: -32603, message, ...(details ? { data: { details } } : {}) } });
let sessions = 0;

function openSession(message) {
  const { id, method, params = {} } = message;
  if (Array.isArray(params.mcpServers) && params.mcpServers.length > 0) {
    return refuse(id, "Internal error", `ACP bridge mode does not support per-session MCP servers. Remove mcpServers from ${method}.`);
  }
  if (process.env.FAKE_REMOTE_LINUX && !String(params.cwd).startsWith("/")) {
    return refuse(id, "sessions.create cwd must be absolute");
  }
  if (typeof params.cwd !== "string" || !params.cwd.startsWith("/")) {
    if (!(process.platform === "win32" && /^[A-Za-z]:[\\/]/.test(params.cwd ?? ""))) {
      return refuse(id, `ACP ${method} requires an absolute cwd.`);
    }
  }
  const root = process.env.FAKE_SANDBOX_ROOT;
  if (root && params.cwd !== root && !params.cwd.startsWith(`${root}/`) && !params.cwd.startsWith(`${root}\\`)) {
    return refuse(id, "Internal error", "sessions.create cwd is outside the sandboxed agent workspace");
  }
  sessions += 1;
  send({ id, result: { sessionId: params.sessionId ?? `fake-session-${sessions}`, _meta: { cwd: params.cwd, method } } });
}

function handleLine(line) {
  if (line.trim() === "") return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return send({ id: null, error: { code: -32700, message: "Parse error", data: { raw: line } } });
  }
  if (Array.isArray(message)) {
    batch = [];
    for (const one of message) handleMessage(one, line);
    process.stdout.write(`${JSON.stringify(batch)}\n`);
    batch = null;
  } else handleMessage(message, line);
}

function handleMessage(message, line) {
  const { id, method, params = {} } = message;
  if (method === undefined) return; // an answer from the client to one of our requests
  if (method === process.env.FAKE_DIE_ON) {
    console.error(`dying on ${method}`);
    process.exit(Number(process.env.FAKE_EXIT_CODE) || 0);
  }
  if (method === "initialize") {
    return send({ id, result: { protocolVersion: 1, agentInfo: { name: "fake-openclaw-acp", version: "0.0.0" } } });
  }
  if (["session/new", "session/load", "session/resume", "session/fork"].includes(method)) return openSession(message);
  if (method === "session/prompt") {
    const text = params.prompt?.[0]?.text ?? "";
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `echo:${text}` } } } });
    // A request from the agent to the client, reusing the client's own id.
    send({ id, method: "session/request_permission", params: { sessionId: params.sessionId } });
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (method === "test/raw") return process.stdout.write(`${line}\n`); // sends the line back as received
  if (id !== undefined) send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
}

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

const delay = Number(process.env.FAKE_DELAY_MS) || 0;
readLines(
  process.stdin,
  (line) => (delay ? setTimeout(handleLine, delay, line) : handleLine(line)),
  () => {
    if (process.env.FAKE_HANG) return setInterval(() => {}, 1000);
    setTimeout(() => process.exit(Number(process.env.FAKE_EXIT_CODE) || 0), delay * 2);
  },
);
