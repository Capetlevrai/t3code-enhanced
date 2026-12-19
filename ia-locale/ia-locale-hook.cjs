'use strict';

// Preloaded via `node --require` before omp-t3/bin/omp-t3.
// Isolates omp-t3 into <CapetLocal>/t3code-omp so T3 Code's
// "IA locale" provider exposes only local CapetLocal models, never collides
// with the "Oh My Pi" provider cache, and auto-starts the standalone gateway
// on 127.0.0.1:8190 when Paseo is not already running.

const childProcess = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

function defaultCapetLocalHome() {
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'CapetLocal');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'CapetLocal');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'CapetLocal');
}

const rawHome = (process.env.CAPET_LOCAL_HOME || '').trim().replace(/^"|"$/g, '');
const defaultHome = defaultCapetLocalHome();
const pointer = path.join(defaultHome, 'home.txt');
const pointerHome = fs.existsSync(pointer)
  ? fs.readFileSync(pointer, 'utf8').replace(/^\uFEFF/, '').trim()
  : '';
const capetLocalHome = path.resolve(rawHome || pointerHome || defaultHome);
process.env.CAPET_LOCAL_HOME = capetLocalHome;
const agentDir = path.join(capetLocalHome, 't3code-omp');
const cacheDir = path.join(agentDir, 'cache');

// Ambient cloud provider keys that would cause `omp models --json` to expose
// cloud models alongside our local `ia-locale` models.
const CLOUD_API_KEYS = [
  'GROQ_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_OAUTH_TOKEN',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENROUTER_API_KEY',
  'XAI_API_KEY',
  'MISTRAL_API_KEY',
  'CEREBRAS_API_KEY',
  'ZHIPU_API_KEY',
  'ZAI_API_KEY',
  'KIMI_API_KEY',
  'MINIMAX_API_KEY',
  'COHERE_API_KEY',
  'PERPLEXITY_API_KEY',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
  'HUGGINGFACE_HUB_TOKEN',
  'HF_TOKEN',
  'COPILOT_GITHUB_TOKEN',
  'AZURE_OPENAI_API_KEY',
  'KILO_API_KEY',
  'UMANS_AI_CODING_PLAN_API_KEY',
  'ABLITERATION_API_KEY',
  'OPENCODE_API_KEY',
  'CURSOR_ACCESS_TOKEN',
  'CLINE_API_KEY',
  'COMMAND_CODE_API_KEY',
  'CHARM_HYPER_API_KEY',
  'AI_GATEWAY_API_KEY',
  'STEPFUN_API_KEY',
  'HELMCODE_API_KEY',
  'WAFER_SERVERLESS_API_KEY',
  'YOLO_AUTO_API_KEY',
  'SINGULARITYAPI_DEV_API_KEY',
  'SINGULARITYAPI_TECH_API_KEY'
];

function sanitizeEnv(baseEnv) {
  const env = { ...(baseEnv || process.env) };
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (CLOUD_API_KEYS.includes(name) || name === 'PI_CODING_AGENT_DIR' || name === 'XDG_CACHE_HOME') delete env[key];
  }
  env.PI_CODING_AGENT_DIR = agentDir;
  env.XDG_CACHE_HOME = cacheDir;
  return env;
}

// Apply to current process immediately.
for (const key of CLOUD_API_KEYS) {
  delete process.env[key];
}
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.XDG_CACHE_HOME = cacheDir;

// Preserve original functions before monkey-patching.
const origSpawn = childProcess.spawn;
const origExecFile = childProcess.execFile;
const origExecSync = childProcess.execSync;
const origExecFileSync = childProcess.execFileSync;

// Monkey-patch spawn so omp-t3's hardcoded `PI_CODING_AGENT_DIR: ~/.omp/agent`
// override is always replaced with our isolated t3code-omp directory.
childProcess.spawn = function patchedSpawn(command, args, options) {
  if (Array.isArray(args)) {
    const opts = options && typeof options === 'object' ? { ...options } : {};
    opts.env = sanitizeEnv(opts.env);
    return origSpawn.call(this, command, args, opts);
  }
  const opts = args && typeof args === 'object' ? { ...args } : {};
  opts.env = sanitizeEnv(opts.env);
  return origSpawn.call(this, command, opts);
};

childProcess.execFile = function patchedExecFile(file, args, options, callback) {
  if (Array.isArray(args)) {
    if (typeof options === 'function') {
      return origExecFile.call(this, file, args, { env: sanitizeEnv() }, options);
    }
    const opts = options && typeof options === 'object' ? { ...options } : {};
    opts.env = sanitizeEnv(opts.env);
    return callback !== undefined
      ? origExecFile.call(this, file, args, opts, callback)
      : origExecFile.call(this, file, args, opts);
  }
  if (typeof args === 'function') {
    return origExecFile.call(this, file, { env: sanitizeEnv() }, args);
  }
  const opts = args && typeof args === 'object' ? { ...args } : {};
  opts.env = sanitizeEnv(opts.env);
  return options !== undefined
    ? origExecFile.call(this, file, opts, options)
    : origExecFile.call(this, file, opts);
};

childProcess.execSync = function patchedExecSync(command, options) {
  const opts = options && typeof options === 'object' ? { ...options } : {};
  opts.env = sanitizeEnv(opts.env);
  return origExecSync.call(this, command, opts);
};

childProcess.execFileSync = function patchedExecFileSync(file, args, options) {
  if (Array.isArray(args)) {
    const opts = options && typeof options === 'object' ? { ...options } : {};
    opts.env = sanitizeEnv(opts.env);
    return origExecFileSync.call(this, file, args, opts);
  }
  const opts = args && typeof args === 'object' ? { ...args } : {};
  opts.env = sanitizeEnv(opts.env);
  return origExecFileSync.call(this, file, opts);
};

// Auto-start the CapetLocal standalone gateway only on real RPC sessions.
const SKIP_DAEMON_FLAGS = new Set([
  '--version',
  '-v',
  '--help',
  '-h',
  'update',
  '--offline',
  '--check',
  '--setup-symlink'
]);

const cliArgs = process.argv.slice(2);
const shouldEnsureDaemon = (cliArgs.includes('--mode=rpc') ||
  cliArgs.some((arg, i) => arg === '--mode' && cliArgs[i + 1] === 'rpc')) &&
  !cliArgs.some((arg) => SKIP_DAEMON_FLAGS.has(arg));

if (shouldEnsureDaemon) {
  const standaloneDir = path.join(capetLocalHome, 'plugin', 'capet-local', 'standalone');
  const serveScript = path.join(standaloneDir, 'serve.ts');

  if (fs.existsSync(serveScript)) {
    let settled = false;
    const sock = net.createConnection({ host: '127.0.0.1', port: 8190 });
    sock.setTimeout(500);
    sock.unref();

    const startDaemon = () => {
      if (settled) return;
      settled = true;
      sock.destroy();

      const exe = process.platform === 'win32' ? 'bun.exe' : 'bun';
      const bunCandidates = [process.env.BUN_INSTALL, path.join(os.homedir(), '.bun')]
        .filter(Boolean)
        .map(root => path.join(root.replace(/^"|"$/g, ''), 'bin', exe));
      if (process.platform !== 'win32') {
        bunCandidates.push('/opt/homebrew/bin/bun', '/usr/local/bin/bun');
      }
      const bunCmd = bunCandidates.find(file => fs.existsSync(file)) || exe;

      // Concurrent RPC launches must not leave extra detached servers retrying forever.
      const lock = path.join(capetLocalHome, 't3code-start.lock');
      let locked = false;
      const release = () => {
        if (!locked) return;
        locked = false;
        try { fs.unlinkSync(lock); } catch {}
      };
      try {
        if (fs.existsSync(lock) && Date.now() - fs.statSync(lock).mtimeMs > 30000) fs.unlinkSync(lock);
        fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
        locked = true;
        const deadline = Date.now() + 20000;
        const probe = () => {
          if (!locked) return;
          const socket = net.createConnection({ host: '127.0.0.1', port: 8190 });
          socket.unref();
          socket.setTimeout(500, () => socket.destroy());
          socket.once('connect', () => { release(); socket.destroy(); });
          socket.once('error', () => {});
          socket.once('close', () => {
            if (Date.now() >= deadline) release();
            else if (locked) setTimeout(probe, 100).unref();
          });
        };
        const daemon = origSpawn(bunCmd, ['run', 'serve.ts'], {
          cwd: standaloneDir,
          detached: true,
          windowsHide: true,
          stdio: 'ignore'
        });
        daemon.once('error', error => { release(); console.error('[ia-locale]', error.message); });
        daemon.once('exit', release);
        daemon.unref();
        probe();
      } catch (error) {
        release();
        if (error.code !== 'EEXIST') console.error('[ia-locale]', error.message);
      }
    };

    sock.once('connect', () => {
      if (settled) return;
      settled = true;
      sock.destroy();
    });
    sock.once('timeout', startDaemon);
    sock.once('error', startDaemon);
  }
}
