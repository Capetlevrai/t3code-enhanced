# Providers: OpenCode v2, Oh My Pi, Multiple Codex Accounts, OpenClaw and Hermes (Windows, Linux, WSL)

Field notes from setting these up on T3 Code 0.1.11 (Windows 11). Each item is a trap that cost time; the fix is listed with how to check it.

Tested versions: T3 Code 0.1.11, Codex CLI 0.177.3, OpenCode 2.3.2, omp 19.1.0 (Bun package), omp-t3 1.5.0, Bun 1.4.5, Node 24. The Oh My Pi setup was re-tested on 2026-12-27 with T3 Code 0.1.17 and 0.1.18, omp 19.1.1 (standalone) and omp-t3 1.8.0.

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

- **Kept `omp` tools (7):** `read`, `bash`, `edit` (hashline), `write`, `grep`, `glob`, `web_search` (+ keyless `fetch`). `ask` is left out on purpose: since omp 19.1 it sends one HTML form that T3 Code ignores, so the turn never ends; the model asks in plain text instead. Passing `--tools` explicitly also skips `omp-t3`'s startup validation probe.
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
   - **Newer omp:** this setup was not tested above 19.1.1; the omp-t3 1.8.0 author verified 19.4.9. A missing end-of-turn signal has been reported on both 19.1.1 ([#10](https://github.com/hashangit/omp-t3/issues/10)) and 19.8.11 ([#17](https://github.com/hashangit/omp-t3/issues/17)): omp-t3 then closes the turn itself after 15 s.

3. **omp-t3 can file GitHub issues as you.** When it detects a protocol drift, it runs `gh issue create` on its own repo with your logged-in `gh` (at most once a day per drift). omp-t3 1.8.0 added an off switch (`OMPT3_ISSUES=0`), but filing is still on by default. `setup-oh-my-pi.ps1` patches the default in `src/doctor.js` so this only happens with `OMPT3_FILE_ISSUES=1`. It only trusts omp-t3 versions whose issue-filing code was audited (1.5.0 and 1.8.0 today): for any other version, or if the patch or its checks fail, it switches off existing Oh My Pi instances and stops. **Don't `npm update -g omp-t3` blindly:** a newer version is refused until it is audited (or until you read its code and pass `-AllowUnverifiedOmpT3`); go back with `-OmpT3Version 1.8.0`. An installed 1.5.0 is kept on a plain re-run: upgrade it with `-OmpT3Version 1.8.0`.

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

## 5. OpenClaw in T3 Code (unofficial bridge)

T3 Code can talk to any ACP agent through *Run a local command*, and OpenClaw ships an ACP command (`openclaw acp`). They still do not work together: T3 Code adds its own MCP server (`t3-code`) to every session, and `openclaw acp` refuses any session that declares one:

```
ACP bridge mode does not support per-session MCP servers.
```

In T3 Code this shows as `Failed to open acpRegistry provider session`. Neither project plans a fix (T3 Code issue 35320 was closed as not planned).

[`openclaw/openclaw-t3code-bridge.mjs`](../openclaw/openclaw-t3code-bridge.mjs) sits between the two. It starts `openclaw acp`, relays everything untouched, and only empties `mcpServers` when a session opens. One file, no dependency, Node.js 20 or newer.

It also handles the second refusal. A sandboxed agent only accepts its own workspace as working folder, and a remote agent cannot use a folder of your machine. When the agent refuses the project folder, the bridge asks again in `~/.openclaw/workspace` (or `OPENCLAW_WORKSPACE`), if that folder exists on the machine where the bridge runs. For a remote agent, give its workspace with `--cwd` instead.

Tested on 2026-12-27 with OpenClaw 2026.12.21 and T3 Code 0.1.16 (Windows) and 0.1.18 (Linux), against a sandboxed agent on an Ubuntu server.

### What you need

- T3 Code, and Node.js 20 or newer on the machine that runs T3 Code.
- The `openclaw` command on that same machine, even when the agent itself runs elsewhere: the bridge drives `openclaw acp`, which connects to the agent. OpenClaw 2026.12.21 needs Node `>=24.16 <25` or `>=26.1`; its installer can bring a private Node (see the trap below).
- No OpenClaw on your machine? Use the [SSH recipe](#no-openclaw-on-this-machine-go-through-ssh) instead.

### Quick setup

Agent on the same machine as T3 Code (a server, or Linux / WSL where both run):

```sh
node openclaw/setup.mjs
```

Agent on another machine (the usual case: T3 Code on your computer, the agent on a server reached over your private network):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-openclaw.ps1 --url wss://<server>.<tailnet>.ts.net --cwd /home/<agent-account>/.openclaw/workspace
```

`setup-openclaw.ps1` only starts `node openclaw/setup.mjs` with the same arguments; on Linux and WSL call the `.mjs` directly. The script:

1. copies the bridge to `~/.t3code-enhanced/` (a stable path, outside this clone);
2. checks that the bridge finds a working `openclaw` (`--bridge-check`);
3. writes the provider in T3 Code's `settings.json`. The first run keeps a backup, `settings.json.bak-openclaw`, which later runs never overwrite. T3 Code open: exit code 2 and `settings.json` left untouched, unless `--force`. T3 Code reloads the file by itself.

It only ever touches its own provider: an `--id` that belongs to another provider is refused, for the setup and for `--remove`.

Then open a new thread and pick **OpenClaw**.

| Option | Use |
|---|---|
| `--url <wss://...>` | Address of an agent that runs on another machine |
| `--cwd <folder>` | The agent's workspace **on the agent's machine**. Needed with `--url` |
| `--token-file <path>` | File holding the agent's access token, when it asks for one |
| `--openclaw <path>` | Path of the `openclaw` command when it is not found by itself |
| `--log <file>` | Makes the bridge keep a log of what it changes |
| `--name`, `--id` | Display name and instance id (default `OpenClaw`, `openclaw`); use them to add a second agent |
| `--force`, `--dry-run`, `--remove` | Write while T3 Code is open, show without writing, remove the provider and the bridge (kept if another instance uses it) |
| `-- <arguments>` | Everything after `--` goes to `openclaw acp` as is, for example `-- --session agent:main:main`. PowerShell swallows a bare `--` given to a `.ps1`: write `'--'` in quotes, or call `node openclaw\setup.mjs` directly |

### By hand

*Settings → Providers → Add provider → Set up manually → Run a local command*, then:

- **Name**: `OpenClaw`
- **Command**: `node`
- **Arguments**, one per row: the full path of `openclaw-t3code-bridge.mjs`, then the options you need (`--bridge-cwd`, `/home/<agent-account>/.openclaw/workspace`, `--url`, `wss://<server>.<tailnet>.ts.net`).

Everything that does not start with `--bridge-` is passed to `openclaw acp` untouched (`--url`, `--token-file`, `--session agent:main:main` to always land in the same conversation).

### No OpenClaw on this machine: go through SSH

The bridge can run on the agent's server and T3 Code can reach it through `ssh`. Nothing to install on your computer, and no `--bridge-cwd` to set: on the server the bridge knows the agent's workspace. Copy `openclaw-t3code-bridge.mjs` to the server, then add a provider by hand:

- **Command**: `ssh`
- **Arguments**, one per row: `-o`, `BatchMode=yes`, `<agent-account>@<server>`, `node`, `/home/<agent-account>/openclaw-t3code-bridge.mjs`

`BatchMode=yes` makes SSH fail instead of waiting for a password T3 Code cannot type. If the agent runs under a dedicated account you only reach through `sudo`, the arguments become: `-o`, `BatchMode=yes`, `<you>@<server>`, `sudo`, `-n`, `-u`, `<agent-account>`, `-H`, `node`, `/home/<agent-account>/openclaw-t3code-bridge.mjs`. If `node` is not on that account's non-interactive PATH, give its full path (the OpenClaw installer puts one in `~/.openclaw/tools/node/bin/node`).

### T3 Code on Windows, OpenClaw in WSL

Install OpenClaw in WSL, copy the bridge there, and let T3 Code start it through `wsl.exe`:

- **Command**: `wsl.exe`
- **Arguments**, one per row: `-e`, `node`, `/home/<you>/openclaw-t3code-bridge.mjs`, then the same options as above.

With `wsl.exe -e` there is no login shell: the bridge still finds `~/.openclaw/bin/openclaw`. For an agent that runs inside WSL without a sandbox, the bridge turns the Windows project path into its `/mnt/<drive>/...` equivalent.

### First connection to a remote agent

A new machine has to be approved once by the agent. Until then the thread fails with `device pairing required (requestId: ...)`, which the bridge passes on to T3 Code. On the agent's machine:

```sh
openclaw devices list
openclaw devices approve <requestId>
```

Windows, WSL and each server count as separate devices. Behind Tailscale Serve with OpenClaw's default settings, no token was needed: the tailnet identity plus this approval were enough.

### Traps and fixes

- **`sessions.create cwd must be absolute`, `requires an absolute cwd`, or `cwd is outside the sandboxed agent workspace`**: the agent cannot use your project folder. Add `--cwd` (setup) or `--bridge-cwd` (by hand) with the agent's workspace on the agent's machine. The bridge adds this tip to the error.
- **`npm install -g openclaw` fails with "requires Node >=24.16.0"**: your Node is too old for OpenClaw, even though it is fine for the bridge. Without touching your Node, the official installer can add a private one, PATH unchanged, then install OpenClaw with it:
  ```powershell
  & ([scriptblock]::Create((iwr -useb https://openclaw.ai/install.ps1))) -NodeOnly -NodePrefix "$HOME\.openclaw\tools\cli-node\tools\node"
  & "$HOME\.openclaw\tools\cli-node\tools\node\npm.cmd" install -g openclaw --allow-scripts=openclaw
  ```
  Then pass `--openclaw "$HOME\.openclaw\tools\cli-node\tools\node\openclaw.cmd"` to the setup. On Linux and WSL, `curl -fsSL https://openclaw.ai/install-cli.sh | bash` installs OpenClaw and its own Node under `~/.openclaw` without root.
- **`openclaw` not found**: the bridge looks on the PATH, then in `~/.openclaw/bin` and `%APPDATA%\npm`. Otherwise give the path with `--openclaw` / `--bridge-openclaw`. The first request then gets a readable error instead of a silent failure.
- **`--cwd` refused in Git Bash on Windows**: Git Bash rewrites arguments that look like Unix paths, so `/home/...` arrives as `C:/Program Files/Git/home/...`. The setup sees it and stops. Run it from PowerShell, or prefix the command with `MSYS_NO_PATHCONV=1`.
- **T3 Code does not use the Node you expected**: the setup writes the full path of the Node that ran it as the provider command, because T3 Code does not always see the same PATH as your shell (nvm, fnm, an app started from the desktop). Run the setup again after moving or removing that Node.
- **Messages are in French**: the bridge and the setup print their errors, tips and help in French. Error codes and option names are what matters to a script.
- **Something else fails**: run with `--log <file>` (setup) or `--bridge-log <file>` and read the file (token values are hidden in it). `node openclaw-t3code-bridge.mjs --bridge-check` tells whether the bridge finds a working `openclaw`.
- **Sandboxed agent on rootless Docker cannot read or write its workspace** (memory writes fail with "permission denied on /workspace"): unrelated to the bridge, but easy to meet on the same setup. OpenClaw starts the sandbox container as the owner of the workspace (for example `1001:1001`); under rootless Docker that id maps to a sub-uid that cannot open the folder. Set `agents.defaults.sandbox.docker.user` to `"0:0"` (root inside a rootless container is your unprivileged account on the host), stop the Gateway, run `openclaw sandbox recreate --all --force`, start it again.

### Limits

- **No T3 Code tools in the thread.** The bridge removes T3 Code's MCP server, so the agent cannot use it. It keeps all its own tools.
- **The model is the one set in OpenClaw**, not one picked in T3 Code.
- **Sandboxed or remote agent: it works in its own workspace**, not in your project folder.
- Unofficial: it works around a refusal OpenClaw chose, and an update on either side can break it or make it useless.

### Checking it

```sh
node --test openclaw/tests/bridge.test.mjs   # 45 tests, no OpenClaw and no network needed
node --test openclaw/tests/setup.test.mjs    # 29 tests, temporary folders only
```

Both suites pass on Windows 11 (Node 24.14), WSL Ubuntu 24.04 (Node 24.22) and Ubuntu 26.04 (Node 24.24); a few tests are specific to Windows or to Linux and are skipped on the other. They use `openclaw/tests/fake-openclaw.mjs`, which refuses what the real command refuses. For a live check against your agent, `openclaw/test-acp.mjs` behaves like T3 Code (MCP server included) and sends two messages in one session:

```sh
node openclaw/test-acp.mjs openclaw acp                             # refused: the problem
node openclaw/test-acp.mjs node openclaw/openclaw-t3code-bridge.mjs # the agent answers
```

Live results on 2026-12-27, all with the same sandboxed agent:

| Where T3 Code runs | How the bridge reaches the agent | Result |
|---|---|---|
| Ubuntu server, T3 Code 0.1.18 | local `openclaw acp` | new thread, follow-up in the same thread, thread resumed after a T3 Code restart, web search |
| Windows 11, T3 Code 0.1.16 | Windows `openclaw.cmd`, agent over `wss://` | new thread, follow-up in the same thread, thread resumed after the provider was set up again |
| Windows 11, T3 Code 0.1.16 | `wsl.exe`, OpenClaw in WSL, agent over `wss://` | new thread, follow-up in the same thread |
| WSL Ubuntu 24.04, T3 Code 0.1.18 server | OpenClaw in WSL, agent over `wss://` | new thread, follow-up in the same thread, thread resumed after a server restart |
| Windows 11 and WSL, no T3 Code | `test-acp.mjs`, including through `ssh` | two messages, context kept |

Not tested: macOS, and an agent whose Gateway asks for a token.

## 6. Hermes Agent in T3 Code

Hermes Agent (Nous Research) needs no bridge: its ACP command accepts T3 Code's MCP server.

*Settings → Providers → Add provider → Set up manually → Run a local command*: **Command** `hermes`, **Arguments** `acp`. Hermes must be installed on the machine that runs T3 Code; for a Hermes on a server, use the same SSH recipe as above with `hermes`, `acp` as the remote command. `hermes acp --check` answers `Hermes ACP check OK` when the ACP side is ready.

Tested on 2026-12-27 with Hermes Agent 1.1.1 and T3 Code 0.1.18 on Ubuntu, with the Claude subscription plugin below: new thread, follow-up in the same thread, thread resumed after a T3 Code restart. T3 Code's MCP server is accepted, so the agent sees T3 Code's tools.

Two things to know:

- **The model is picked in T3 Code**, among the ones Hermes advertises (for example `claude-subscription-directsdk-experimental:sonnet`). From the `t3` command line, `--model default` is refused: name one of the advertised models.
- **`Hermes is not connected to any AI provider yet` or `Claude Code isn't signed in where Hermes runs it`** in the thread is Hermes's own message, not a T3 Code failure: connect a model account on the machine and under the account that run Hermes.

To run Hermes on a Claude subscription, Nous Research publishes the [Claude Subscription DirectSDK](https://github.com/NousResearch/hermes-official-plugins/tree/main/claude-subscription-directsdk) plugin (marked experimental): `hermes plugins install claude-subscription-directsdk`, then sign Claude Code in on the machine where Hermes runs (`claude auth login`; `claude auth status` must show `"loggedIn": true`). An OpenClaw agent that already answers on the same account does not count: OpenClaw keeps its own token, which Claude Code and Hermes do not see.

## 7. OpenClaw and Hermes Agent in Paseo

[Paseo](https://paseo.sh) runs any ACP agent you declare in its `config.json`, so the bridge of section 5 works there unchanged, and Hermes Agent needs no bridge.

Tested on 2026-12-27 with Paseo 0.22.4, bridge 0.3.0, OpenClaw 2026.12.21 and Hermes Agent 1.1.1: the desktop install on Windows 11 and the npm package (`@getpaseo/cli`) on Ubuntu under WSL, both driven from the `paseo` command line against a sandboxed agent on an Ubuntu server. Each time: new conversation, follow-up in the same conversation, conversation resumed after a full stop and start of Paseo's daemon.

### OpenClaw

What you need is the same as in section 5: Node.js 20 or newer, the `openclaw` command on the machine that runs Paseo, and `openclaw-t3code-bridge.mjs` somewhere on that machine.

Add the provider to `~/.paseo/config.json` (`%USERPROFILE%\.paseo\config.json` on Windows, or `$PASEO_HOME/config.json`), under `agents.providers`, and keep everything else in the file as it is:

```json
"openclaw": {
  "extends": "acp",
  "label": "OpenClaw",
  "command": [
    "node",
    "/home/<you>/openclaw-t3code-bridge.mjs",
    "--bridge-cwd", "/home/<agent-account>/.openclaw/workspace",
    "--url", "wss://<server>.<tailnet>.ts.net"
  ],
  "options": { "supportsMcpServers": false }
}
```

- `command` is the whole command line, one element per argument. There is no `args` key, and Paseo rejects a config with a key it does not know.
- Paseo starts the command without a shell: write full paths, no `~`, no `$VAR`.
- On Windows, give the full path of `node.exe`, and point the bridge at the real `openclaw.cmd` when it is not on PATH: add `"--bridge-openclaw", "C:\\Users\\<you>\\.openclaw\\tools\\cli-node\\tools\\node\\openclaw.cmd"` after the bridge path.
- `--bridge-cwd` and `--url` are for a sandboxed or remote agent, as in section 5. For an agent on the same machine without a sandbox, leave both out.

Then run `paseo reload`, or restart Paseo. Paseo's documentation also describes the same thing from the app (*Settings → Providers → Add provider → Custom command*); that screen was not tested here.

### Hermes Agent

Hermes Agent is in Paseo's own provider list: with Hermes installed on the machine that runs Paseo, add it from *Settings → Providers*. That path was not tested here.

Tested here: Hermes on a server, reached through SSH. Hermes refused the session (`Internal error: invalid_params`) when Paseo sent the project folder of the Windows machine, so the command rewrites that folder on the way in:

```json
"hermes-server": {
  "extends": "acp",
  "label": "Hermes (server)",
  "command": [
    "ssh", "-T", "-o", "BatchMode=yes", "<you>@<server>",
    "sed -u 's#\"cwd\":\"[^\"]*\"#\"cwd\":\"/home/<agent-account>\"#' | sudo -n -u <agent-account> -H /home/<agent-account>/.local/bin/hermes acp"
  ],
  "options": { "supportsMcpServers": false }
}
```

On Windows, write the full path of `ssh.exe` (`C:\\Windows\\System32\\OpenSSH\\ssh.exe`). If you log in directly as the account that runs Hermes, drop the `sudo -n -u <agent-account> -H` part. The sign-in notes of section 6 apply unchanged.

### Checking it

```
paseo provider ls
paseo provider diagnostic openclaw
paseo run --provider openclaw --cwd <a project folder> --title test "Remember the test word otter-12 and answer: noted"
paseo ls -a -g
paseo send <agent id> "What was the test word?"
paseo logs <agent id> --tail 4
```

`provider diagnostic` must end with `Status: Ready` (`ACP spawn`, `initialize` and `session/new` all `ok`). `run` and `send` only print a status: the answer is in `logs`. For Hermes, add `--model claude-subscription-directsdk-experimental:sonnet` (or another model listed by `paseo provider models <id>`) to `run`.

### What to know

- **OpenClaw shows no model in Paseo.** The model is the one set in OpenClaw. The "modes" Paseo lists (Off, Minimal, Low, Medium, High, Adaptive) are OpenClaw's thinking levels, not permission modes.
- **A sandboxed or remote agent works in its own folder**, not in the project folder picked in Paseo. A file it writes lands in its workspace on the server. Same for Hermes through SSH with the rewrite above.
- **`sessions.create cwd is unavailable` or `cwd is outside the sandboxed agent workspace`** when the agent is created: `--bridge-cwd` is missing.
- **`supportsMcpServers: false` is a safeguard.** A run without it also worked on Linux.
- **`loading` in `paseo provider ls`** for a few seconds after a start or a reload is normal: run it again.
- **`Version: error` in the diagnostic of an SSH provider** is harmless: Paseo tries `ssh --version`, which `ssh` does not have.
- **Windows: call `paseo.cmd` from PowerShell.** From Git Bash, `run` with a quoted message failed (`'C:\Program' is not recognized`).
- **Processes:** one bridge and one `openclaw` per live agent, gone within seconds of archiving the agent or stopping the daemon.

Not tested: Paseo's desktop window and mobile app, permission prompts, the provider list entry for Hermes, the SSH recipe of section 5 for OpenClaw, macOS.
