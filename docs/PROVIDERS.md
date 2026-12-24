# Providers: OpenCode v2, Oh My Pi, and Multiple Codex Accounts (Windows)

Field notes from setting these up on T3 Code 0.1.11 (Windows 11). Each item is a trap that cost time; the fix is listed with how to check it.

Tested versions: T3 Code 0.1.11, Codex CLI 0.177.3, OpenCode 2.3.2, omp 19.1.0 (Bun package), omp-t3 1.5.0, Bun 1.4.5, Node 24.

## 1. OpenCode: move to v2

T3 Code ships an OpenCode **v2** adapter (it bundles the OpenCode 2.0.28 SDK schema). The `opencode-ai` npm package still tops out at 1.x, so `npm update -g` never gets you there.

```powershell
opencode upgrade --major   # installs @opencode/cli 2.x and removes opencode-ai 1.x
opencode --version         # expect: opencode v2.x
```

- Back up `~\.config\opencode` and `~\.local\share\opencode` first: `--major` removes v1.
- Restart T3 Code afterwards: it probes the OpenCode version at startup.

## 2. Switching provider mid-thread (handoff)

T3 Code can hand a thread over to another provider (Claude → OpenCode → Claude, Claude → Antigravity, …) by passing a summary of the conversation.

- **Desktop:** works with OpenCode both ways. Every bundled adapter reports `supportsProviderSwitchingViaHandoff: true`.
- **iOS app:** once an OpenCode turn has run in a thread, *Thread settings* only lists OpenCode. The server still allows the switch, so the iOS app is the one hiding the other providers. Workaround: switch provider from the desktop app, or start a new thread on the phone.

### What the target model actually receives

The handoff is **not** the whole thread. The target model gets one bounded excerpt (`packages/provider-core/src/server/handoffBudget.ts` in T3 Code 0.1.11):

- **Size:** `min(T3CODE_CONTEXT_HANDOFF_TOKEN_CAP, 64000, free room in the target model)`. Despite its name, the cap is compared to **bytes** of serialized history: the default `16000` is roughly 4k tokens, the maximum `64000` roughly 16k tokens. The free room is the model's window minus what it already holds, your new message, and a work reserve of at least a quarter of the window.
- **Selection:** your last message, the last "assistant" item (which can be a command output or a file change, not necessarily a written answer), your first message, then newest-first until the budget is full. An item that does not fit is skipped whole; command outputs are never truncated, so a few big ones can crowd everything else out.
- **Omitted items:** only the 20 most recent omitted ids are listed, with an instruction to fetch them with the `t3_thread_read` tool.
- **Switching back** to a provider that already took part only sends what happened since its last turn (`delta_since_target_last_seen`). A bigger cap does not resend what an earlier handoff dropped.

On a long thread (185 items, many tool outputs), the default sent 11 items and omitted 174, including the answer the next question was about.

### Making handoffs more reliable

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\improve-handoff.ps1   # -Undo to revert
```

Then quit T3 Code completely and restart it. The script:

1. Sets the user variable `T3CODE_CONTEXT_HANDOFF_TOKEN_CAP=64000`, the maximum T3 Code accepts (4× the default excerpt). It is still bounded by the free room of the target model, so small models stay safe. Cost: at most ~16k extra input tokens on the turn that switches.
2. Adds a short rule, between markers, to each installed agent's global instructions: when a handoff omitted items and the request depends on one of them, read the thread with `t3_thread_read` (`view: "messages"`, then `beforePosition`) instead of guessing. Files: `~/.claude/CLAUDE.md` (or `$CLAUDE_CONFIG_DIR`), `~/.codex/AGENTS.md` (or `$CODEX_HOME`), `~/.gemini/GEMINI.md` (T3 Code copies it into its isolated Antigravity profile), `~/.config/opencode/AGENTS.md`, `~/.omp/agent/AGENTS.md`. OpenCode and omp read only **one** global file, the first that exists (OpenCode: its `AGENTS.md`, else `~/.claude/CLAUDE.md`; omp: `~/.omp/agent/AGENTS.md`, else `~/.agents/AGENTS.md`, else `~/.agent/AGENTS.md`), so the script writes into the file each of them already reads instead of creating one that would hide your existing rules. The rest of each file is left untouched (non-UTF-8 files are skipped); `-Undo` removes only the block. What the script changed (the variable's previous value, the files it created) is recorded in `%LOCALAPPDATA%\t3code-enhanced\improve-handoff.json`, so `-Undo` restores the previous value and never deletes a file you had before.

3. Installs a `/recap` command (see the [README](../README.md#recap-before-switching-provider)): a native command for Claude Code (`~/.claude/commands`), omp (`~/.omp/agent/commands`; omp ignores `~/.claude/commands` by default) and OpenCode (`~/.config/opencode/commands`), and a rule-based fallback for Codex and Antigravity/Gemini.

Habits that help on top of it:

- **Before switching**, type `/recap`. The last assistant message is selected first, so a compact recap almost always makes it through whole. Do not rely on `/compact` instead: compaction summaries are not part of what a handoff sends (`historicalMessage` keeps user/assistant messages, commands, file changes, errors and plans only).
- **When switching to resume a precise point**, quote a distinctive sentence from the answer you mean. Your new message is never cut.
- **Keep noisy work out of the main thread:** delegate big builds or log dumps to a sub-agent so their output does not eat the handoff budget.

## 3. Oh My Pi (omp) in T3 Code

T3 Code has no Oh My Pi driver. omp is a fork of Pi, and T3 Code has a **Pi** driver (`pi --mode rpc`, JSONL over stdio), but omp does not speak it exactly. The community shim [omp-t3](https://github.com/hashangit/omp-t3) sits between them.

### Quick setup

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-oh-my-pi.ps1 `
  -Favorites "<provider>/<model>,<provider>/<other-model>"
```

Take the model ids from `omp models ls <pattern>` (e.g. `refuseless/deepseek-v4.1-flash-abliterated-fast` or `zai/glm-5.4`). Close T3 Code first, or add `-Force` (T3 Code reloads `settings.json` live). If T3 Code is open without `-Force`, the script still installs and patches omp-t3 but leaves `settings.json` untouched and exits with code 2. Re-running is safe: it keeps your instance's `environment`, colour, other `config` keys and on/off state, never downgrades omp-t3, and skips the write when nothing changes. Undo with `-Remove`.

### Lean profile (enabled by default)

By default, running `omp-t3` inside T3 Code with an OpenAI-compatible provider (such as DeepSeek or Refuseless) sends **~18k input tokens on Turn 1** before your prompt is even processed:

- **~9.4k tokens** come from T3 Code's `pi-t3-mcp-extension`, which eagerly loads all ~70 `mcp__t3-code__*` tool schemas whenever `model.api === "openai-completions"`, plus ~1k tokens of orchestration/PR instructions.
- **~3.0k tokens** come from `omp-t3`'s default 15-tool list (`lsp`, `debug`, `ast_edit`, `eval`/browser, `find`, `todo`, `wait`).

`setup-oh-my-pi.ps1` installs two managed files into `%LOCALAPPDATA%\t3code-enhanced\oh-my-pi\` (`eco.yml` and `slim-t3.ts`) and wires them through `config.launchArgs` (using forward slashes and `--extension` so T3 Code's `resolvePiLaunchArgs` accepts them cleanly):

- **Kept `omp` tools (8):** `read`, `bash`, `edit` (hashline), `write`, `grep`, `glob`, `web_search` (+ keyless `fetch`), `ask`. Passing `--tools` explicitly also skips `omp-t3`'s startup validation probe.
- **Disabled via `eco.yml`:** `lsp`, `debug`, `astEdit`, `browser`, `eval`, `find`, `todo`, `providers.cacheWarming`, `telemetry.otlpExportEnabled`, `dev.autoqa`; `defaultThinkingLevel` set to `low`.
- **Kept T3 Code MCP tools (15 via `slim-t3.ts`):**
  - Threads & Context Handoff: `t3_thread_read`, `t3_thread_list`, `t3_thread_search`, `t3_thread_send`, `t3_thread_launch`, `t3_thread_wait`
  - Delegation: `orchestrator_capabilities`, `delegate_task`, `task_status`, `task_cancel`
  - Schedules & inline HTML visuals: `schedule_task`, `list_scheduled_tasks`, `delete_scheduled_task`, `html_preview`, `html_render`
  - Replaces the ~1k-token orchestration/PR prompt block with a 5-line reminder for the kept tools.

#### Live T3 Code benchmark (`refuseless/deepseek-v4.1-flash-abliterated-fast`, identical 2-turn web search)

| Metric | Before (stock `omp-t3`) | After (lean default) | Delta |
| --- | ---: | ---: | ---: |
| Turn 1 input tokens | 18,165 | **7,921** | **-56.4%** |
| Total input (2 turns) | 39,046 | **18,190** | **-53.4%** |
| Real cost (Refuseless rates) | $0.00292 | **$0.00160** | **-45.2%** |
| Wall time | 20 s | **15 s** | **-25%** |
| `web_search` + `t3_thread_read` | OK | **OK** | No regression |

#### Customizing or disabling the lean profile

- **Keep fewer or more T3 MCP tools:** pass `-KeepMcpTools` (writes `OMP_T3_KEEP_MCP_TOOLS` on the T3 instance):
  ```powershell
  # Ultra-minimal (Context Handoff only -> ~5.8k tokens Turn 1)
  powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-oh-my-pi.ps1 -SkipInstall -Force -KeepMcpTools "t3_thread_read"

  # Zero T3 MCP tools, or all T3 MCP tools
  # -KeepMcpTools "none"   |   -KeepMcpTools "*"
  ```
- **Restore stock heavy tools + all ~70 T3 MCP tools:**
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-oh-my-pi.ps1 -SkipInstall -Force -Full
  ```
- If you already set custom `launchArgs` on your instance, the script preserves them and prints a warning instead of overwriting them.

### What does not work, and why

| Attempt | Result | Cause |
| --- | --- | --- |
| Pi driver → `omp.exe` directly | Turns never finish, no approval prompts, model list can drop the connection | omp sends `session_settled` (T3 waits for `agent_settled`), `--mode rpc` mutes confirmations, and the model catalog can exceed the 1 MB frame limit. omp-t3 fixes all three. |
| ACP Registry driver, local command `omp acp` | No selectable model in T3 Code | See the `config` trap below; ACP also skips everything omp-t3 adapts. |
| `binaryPath` at the top level of the instance | T3 Code silently runs `pi` instead (fails with *"Pi CLI is installed but failed to run"* if Pi is broken or absent) | Driver settings belong under `config`. |

### Traps

1. **`config` key.** A provider instance in `~\.t3\userdata\settings.json` is `{ driver, displayName, enabled, environment, config }`. Driver settings (`binaryPath`, `launchArgs`, ACP `commandPath`, …) go inside `config`:

   ```json
   "ohmypi": {
     "driver": "pi",
     "displayName": "Oh My Pi",
     "enabled": true,
     "config": { "binaryPath": "C:\\Users\\<you>\\AppData\\Roaming\\npm\\omp-t3.cmd" }
   }
   ```

2. **omp version and install method.** omp exists in two forms that behave the same day to day: a **standalone** `omp.exe` (official installer, usually `%LOCALAPPDATA%\omp\omp.exe`, bundles its own runtime, no Bun needed; update with `omp update`) and the **Bun package** (`bun install -g @oh-my-pi/pi-coding-agent`, launcher in `~\.bunin`). Either is fine, but:
   - it must be **omp 19.0.0 or later** (the setup was tested with 19.1.0); the script refuses older versions;
   - keep **only one** `omp` on PATH: omp-t3 (and so T3 Code) runs the first one found, and the script warns when another one exists;
   - the Bun package needs **Bun >= 1.4.4**: omp 19.x exits with `Bun runtime must be >= 1.4.4` on older Bun (`bun upgrade`). A failed global install can also leave `omp` pointing at a missing `dist/cli.js`: reinstall with `bun install -g @oh-my-pi/pi-coding-agent`.
   - Bun is only installed or upgraded by the script when omp is missing or broken.

3. **omp-t3 can file GitHub issues as you.** When it detects a protocol drift, it runs `gh issue create` on its own repo with your logged-in `gh` (at most once a day per drift). It has no switch to turn that off. `setup-oh-my-pi.ps1` patches the default in `src/doctor.js` so this only happens with `OMPT3_FILE_ISSUES=1`. It only trusts omp-t3 versions whose issue-filing code was audited (1.5.0 today): for any other version, or if the patch or its checks fail, it switches off existing Oh My Pi instances and stops. **Don't `npm update -g omp-t3` blindly:** a newer version is refused until it is audited (or until you read its code and pass `-AllowUnverifiedOmpT3`); go back with `-OmpT3Version 1.5.0`.

4. **omp-t3 defaults change omp's behavior.** It removes omp's native `task` subagents and tells the model to delegate through T3's `delegate_task`. Delegated models must be on a built-in allowlist (`glm-5.3-flash`, `gemini-3.8-flash`, `deepseek-v4.1-flash` only) and off a denylist (`gpt-*sol*`, `*opus*`, `glm-5.3`, `glm-5.3:*`). To restore stock omp, add to the instance in `settings.json`:

   ```json
   "environment": [
     { "name": "OMPT3_DELEGATE_TASKS", "value": "0" },
     { "name": "OMPT3_SUBAGENT_ALLOWED_MODELS", "value": "" },
     { "name": "OMPT3_SUBAGENT_DISALLOWED_MODELS", "value": "" }
   ]
   ```

   T3 Code expects a list of `{ "name", "value" }` entries here, not an object.

   The two lists must be truly empty (blank in T3 Code's settings UI). Typing `""` into the UI field makes `""` a pattern that matches no model, which blocks every delegation.

5. **Sessions junction.** `omp-t3 --check` creates `~\.pi\agent\sessions` → `~\.omp\agent\sessions` (so T3's usage view sees omp sessions). It never replaces an existing folder, but if you also use upstream Pi, its new sessions now land in omp's folder.

6. **Model ids.** T3 Code names Pi-driver models `<provider>/<id>`, as returned by omp (`omp models ls <pattern>`). Favorites must match exactly, e.g. `zhipuai-coding-plan/glm-5.4`.

7. **Models missing from omp's catalog.** Add a provider to `~\.omp\agent\models.yml` (OpenAI-compatible example below), then check with `omp models ls <id>` and `omp -p --no-session --model <provider>/<id> "ping"`. Keep API keys out of any repo.

   ```yaml
   providers:
     zhipuai-coding-plan:
       baseUrl: https://open.bigmodel.cn/api/coding/paas/v4
       apiKey: <your key>
       api: openai-completions
       compat:
         supportsStore: false
         supportsDeveloperRole: false
         reasoningContentField: reasoning_content
         maxTokensField: max_tokens
       models:
         - id: glm-5.4
           name: GLM-5.4
           reasoning: true
           thinking: { mode: effort, efforts: [low, high, max], defaultLevel: high }
           input: [text]
           contextWindow: 1000000
           maxTokens: 131072
   ```

### Check it works

```powershell
omp-t3 --check        # expect "All checks passed!"; a first-run [WARN] about extension deferral is normal
```

In T3 Code, *Oh My Pi* should list your omp models. A one-line prompt should then answer and finish its turn (it should not stay "running").

## 4. Multiple ChatGPT / Codex accounts (Windows)

T3 Code supports running several Codex instances in parallel without signing out and back in, using a **shadow home** (`shadowHomePath`). Each instance keeps its own private `auth.json` (its own ChatGPT login) while symlinking `sessions`, `config.toml`, `AGENTS.md`, `skills`, and `plugins` from the shared `CODEX_HOME` (`~\.codex`).

Because both instances share the same `homePath`, you can switch accounts mid-thread from the model picker. Switching is manual — T3 Code does not auto-failover when one account hits its rate limit.

> **Note:** OpenAI's terms prohibit circumventing usage limits across accounts. Shadow homes are designed to separate distinct accounts (e.g. work and personal); use at your own discretion.

### Step-by-step setup

#### 1. Enable Windows Developer Mode (required for symlinks)

T3 Code materializes a shadow home by creating file and directory symlinks (`fs.symlink`) from the shadow folder to `~\.codex`. On Windows, unprivileged symlink creation fails with `EPERM` unless **Developer Mode** is enabled (no reboot required):

```powershell
# Opens Windows Settings -> System -> For developers
Start-Process "ms-settings:developers"
```

Toggle **Developer Mode** on and accept the prompt, then verify from a **non-Administrator** PowerShell:

```powershell
(Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock").AllowDevelopmentWithoutDevLicense
# expect: 1
```

#### 2. Sign in with the second ChatGPT account (non-Administrator PowerShell!)

Open a **normal (non-elevated)** PowerShell window — **do not** run this as Administrator (see Trap #3 below):

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.codex_account2" | Out-Null
$env:CODEX_HOME="$env:USERPROFILE\.codex_account2"; codex login
```

- Keep `~\.codex_account2` fresh — **do not** copy your existing `~\.codex` contents into it.
- When the browser opens, sign in with the **2nd ChatGPT account**. If the browser automatically reuses your 1st account, copy the login URL into an Incognito/Private window.
- If the browser callback fails or OpenAI's auth gateway times out (`504`), use device code auth instead (enable *Device code sign-in* in the 2nd account's ChatGPT security settings first):
  ```powershell
  $env:CODEX_HOME="$env:USERPROFILE\.codex_account2"; codex login --device-auth
  ```

#### 3. Remove `auth.json.lock` before enabling the instance

`codex login` creates an empty `auth.json.lock` file in the shadow folder. Delete it now so it does not collide with `~\.codex\auth.json.lock` when T3 Code creates symlinks (see Trap #2):

```powershell
Remove-Item -Force "$env:USERPROFILE\.codex_account2\auth.json.lock" -ErrorAction SilentlyContinue
```

#### 3b. Give both accounts one real SQLite folder (prevents database corruption)

T3 Code symlinks Codex's `*.sqlite` files into the shadow home, but SQLite creates `-wal`/`-shm` next to the path it opened. Two accounts then use two different journals for the same database. Quit Codex and T3 Code, move the existing `*_N.sqlite*` files from `~\.codex` to `~\.codex-sqlite`, and add this line to `~\.codex\config.toml`, above the first `[section]`:

```toml
sqlite_home = "C:/Users/<you>/.codex-sqlite"
```

Full diagnosis, tests and rollback (in French): [COMPTES-CHATGPT.md](COMPTES-CHATGPT.md).

#### 4. Add the second Codex instance in T3 Code

Either add it in **Settings → Providers → `+` → Codex → Configure manually** with:

| Field | Value |
| --- | --- |
| Display name | `Codex Account 2` (or any label) |
| **CODEX_HOME path** | `C:\Users\<you>\.codex` |
| **Shadow home path** | `C:\Users\<you>\.codex_account2` |

Or register it directly in `~\.t3\userdata\settings.json` (close T3 Code first or toggle the instance afterwards):

```powershell
$settingsPath = "$env:USERPROFILE\.t3\userdata\settings.json"
Copy-Item $settingsPath "$settingsPath.bak" -Force
$json = Get-Content $settingsPath -Raw | ConvertFrom-Json
if (-not $json.providerInstances) {
  $json | Add-Member -NotePropertyName providerInstances -NotePropertyValue ([pscustomobject]@{})
}
$instance = [pscustomobject]@{
  driver      = "codex"
  displayName = "Codex Account 2"
  enabled     = $true
  config      = [pscustomobject]@{
    homePath       = "$env:USERPROFILE\.codex"
    shadowHomePath = "$env:USERPROFILE\.codex_account2"
  }
}
$json.providerInstances | Add-Member -NotePropertyName "codex_account2" -NotePropertyValue $instance -Force
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($settingsPath, ($json | ConvertTo-Json -Depth 10), $utf8NoBom)
```

Resulting entry under `providerInstances`:

```json
"codex_account2": {
  "driver": "codex",
  "displayName": "Codex Account 2",
  "enabled": true,
  "config": {
    "homePath": "C:\\Users\\<you>\\.codex",
    "shadowHomePath": "C:\\Users\\<you>\\.codex_account2"
  }
}
```

#### 5. Restart T3 Code and verify

1. Quit T3 Code completely and reopen it.
2. Open **Settings → Providers**: both **Codex** and **Codex Account 2** should show `Authenticated · ChatGPT Plus Subscription`.
3. Optionally verify both logins point to different accounts (prints only email/plan, no tokens):
   ```powershell
   foreach ($p in @("$env:USERPROFILE\.codex\auth.json", "$env:USERPROFILE\.codex_account2\auth.json")) {
     $jwt = (Get-Content $p -Raw | ConvertFrom-Json).tokens.id_token.Split('.')[1].Replace('-','+').Replace('_','/')
     $pad = $jwt.PadRight($jwt.Length + ((4 - $jwt.Length % 4) % 4), '=')
     $c = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($pad)) | ConvertFrom-Json
     Write-Output "$p -> $($c.email) | $($c.'https://api.openai.com/auth'.chatgpt_plan_type)"
   }
   ```

### Alternative without Developer Mode (isolated `CODEX_HOME`)

If you cannot or do not want to enable Windows Developer Mode, leave `shadowHomePath` empty and set `homePath` directly to `C:\Users\<you>\.codex_account2`. No symlinks are created, so it works immediately. Trade-off: Codex config, plugins, skills, and native Codex sessions are completely separate between the two accounts (switching mid-thread in T3 Code falls back to T3 Code's context handoff instead of native Codex session continuation).

### Traps (Windows)

1. **`Codex shadow home filesystem operation 'symlink' failed for '...\sessions'`.** Windows Developer Mode is off, so `fs.symlink` fails with `EPERM`. Turn on **Developer Mode** (`Start-Process "ms-settings:developers"`), then toggle the instance's enable switch off and back on (or restart T3 Code).

2. **`Cannot create Codex shadow home entry 'auth.json.lock' because '...' already exists and is not a symlink`.** T3 Code's `CodexHomeLayout` only treats `auth.json`, `auth.lock`, and `models_cache.json` as private shadow files (`log`, `memories`, `tmp`, and `.DS_Store` are local). Because `codex login` creates an empty `auth.json.lock` alongside `auth.json`, and `~\.codex\auth.json.lock` also exists, T3 Code refuses to overwrite it. Delete `~\.codex_account2\auth.json.lock` before enabling the instance.

3. **`Codex app-server provider probe failed: workspace routing discovery unauthorized (401)` (with `os error 1307` in Codex logs).** Happens if you ran `codex login` in an **Administrator** PowerShell. Windows stamps `auth.json`, `auth.lock`, `log`, and `tmp` with owner `BUILTIN\Administrators`. Later, when T3 Code's non-elevated `codex app-server` tries to refresh an expired token (or after upgrading the 2nd account from Free to Plus), Windows refuses to set the owner on the replaced file (`ERROR_INVALID_OWNER`, `os error 1307`), leaving the expired token on disk so every probe returns `401`.
   Fix ownership without Admin (rewrites the files under your own user account):
   ```powershell
   $dir = "$env:USERPROFILE\.codex_account2"
   $auth = Join-Path $dir "auth.json"
   [System.IO.File]::WriteAllBytes("$auth.fix", [System.IO.File]::ReadAllBytes($auth))
   Remove-Item -Force $auth
   Rename-Item -Path "$auth.fix" -NewName "auth.json"
   Remove-Item -Force (Join-Path $dir "auth.lock") -ErrorAction SilentlyContinue
   foreach ($sub in @("log", "tmp")) {
     $p = Join-Path $dir $sub
     if (Test-Path $p) {
       Remove-Item -Recurse -Force $p
       New-Item -ItemType Directory -Path $p | Out-Null
     }
   }
   ```
   Then click **Refresh** in **Settings → Providers**.

4. **Clicking Refresh does not clear `Driver 'codex' failed to create instance`.** T3 Code's **Refresh** button only re-probes already-created live instances, not instances that failed creation at startup. Toggle the instance's blue enable switch off and back on, or restart T3 Code.

5. **Mid-thread switching does not offer the 2nd Codex instance.** Both instances must resolve to the exact same `CODEX_HOME` path. If the original `Codex` instance still has an empty **CODEX_HOME path**, set it explicitly to `C:\Users\<you>\.codex` in **Settings → Providers** and restart T3 Code.

6. **`Cannot create Codex shadow home entry '<name>.sqlite-shm'` (or `-wal`), or `database disk image is malformed`.** Both accounts opened the same database through different paths. Deleting the files only hides the problem until next time: apply step 3b, and see [COMPTES-CHATGPT.md](COMPTES-CHATGPT.md) before touching a damaged database.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| *Pi CLI is installed but failed to run* | `binaryPath` is under `config`? `& "<binaryPath>" --version` exits 0? |
| *Provider executable is not installed* (ACP) | `commandPath` is under `config`. |
| Oh My Pi lists no models | `omp-t3 --check` reports the catalog size; `omp models ls` works in a terminal. |
| `omp` crashes on start | Bun package: `bun --version` ≥ 1.4.4. Standalone: `omp update`. |
| Setup stops with *omp ... est trop ancien* (e.g. 18.x) | Standalone `omp.exe`: `omp update`. Bun package: `bun install -g @oh-my-pi/pi-coding-agent`. Then `omp --version` ≥ 19. |
| Setup warns *Plusieurs omp sur ce PC* | `Get-Command omp -All` / `where.exe omp`: keep one (delete the other or take its folder off PATH). T3 Code runs the first one. |
| Setup stops with *omp-t3 a change* | A new omp-t3 moved the issue-filing code: check `src/doctor.js` by hand before using it. |
| OpenCode adapter errors after an update | `opencode --version` is 2.x; restart T3 Code. |
| *Codex shadow home filesystem operation 'symlink' failed* | Enable Windows Developer Mode (`Start-Process "ms-settings:developers"`), then toggle the instance off/on or restart T3 Code. |
| *Cannot create Codex shadow home entry 'auth.json.lock'* | Delete `~\.codex_account2\auth.json.lock`, then toggle the instance off/on or restart T3 Code. |
| *Codex app-server provider probe failed: workspace routing discovery unauthorized (401)* | Check `(Get-Acl "$env:USERPROFILE\.codex_account2\auth.json").Owner`: if `BUILTIN\Administrators`, rewrite `auth.json` under your user account (see Section 4, Trap #3), then click **Refresh**. |
