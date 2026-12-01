/**
 * Managed by t3code-enhanced (setup-oh-my-pi.ps1).
 *
 * On OpenAI-compatible providers (e.g. DeepSeek, Refuseless), T3 Code's Pi MCP
 * bridge eagerly enables all ~70 `mcp__t3-code__*` tools and appends a ~1k-token
 * orchestration/PR prompt (~9.4k input tokens on Turn 1).
 *
 * This extension keeps the high-value T3 Code tools (threads/handoff,
 * delegation, schedules, inline HTML visuals) and trims the rest, while
 * replacing the verbose orchestration/PR wall with a compact reminder.
 *
 * Override via env `OMP_T3_KEEP_MCP_TOOLS`:
 *   - unset          : default balanced set (15 tools below)
 *   - "t3_thread_read" (comma-separated): keep only the listed T3 tools
 *   - "none" or ""   : disable all T3 MCP tools
 *   - "*" or "all"   : disable pruning (keep every T3 MCP tool)
 */

const DEFAULT_KEEP_MCP_TOOLS = [
  "t3_thread_read",
  "t3_thread_list",
  "t3_thread_search",
  "t3_thread_send",
  "t3_thread_launch",
  "t3_thread_wait",
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "task_cancel",
  "schedule_task",
  "list_scheduled_tasks",
  "delete_scheduled_task",
  "html_preview",
  "html_render",
];

const COMPACT_T3_INSTRUCTIONS = [
  "## T3 Code tools (lean profile)",
  "- Context handoff: if prior items were omitted, call `t3_thread_read` before answering.",
  "- Threads: cite any thread you read, send to, or launch by its verbatim `link`.",
  "- Delegation: call `orchestrator_capabilities` once before `delegate_task`; follow a running delegate's `next` instead of polling.",
  "- Visuals: render charts or mockups with `html_preview` then `html_render` (fluid width, transparent background, theme CSS vars).",
  "- Schedules: use `schedule_task` when asked to run recurring or timed work.",
].join("\n");

const T3_PREFIXES = ["mcp__t3-code__", "mcp__t3_code__"];
const T3_ORCH_START = "## T3 Code orchestration";
const T3_PR_END = "</pull_request_linking>";

function resolveKeepPolicy(): { mode: "all" } | { mode: "set"; keep: Set<string> } {
  const raw = process.env.OMP_T3_KEEP_MCP_TOOLS;
  if (raw === undefined) {
    return { mode: "set", keep: new Set(DEFAULT_KEEP_MCP_TOOLS) };
  }
  const trimmed = raw.trim();
  if (trimmed === "*" || trimmed.toLowerCase() === "all") {
    return { mode: "all" };
  }
  if (trimmed === "" || trimmed.toLowerCase() === "none") {
    return { mode: "set", keep: new Set() };
  }
  const keep = new Set(
    trimmed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return { mode: "set", keep };
}

function compactOrchestrationBlock(text: string, replacement: string): string {
  const start = text.indexOf(T3_ORCH_START);
  if (start === -1) return text;
  const endMarker = text.indexOf(T3_PR_END, start);
  const end = endMarker !== -1 ? endMarker + T3_PR_END.length : text.length;
  const before = text.slice(0, start).trimEnd();
  const after = text.slice(end).trimStart();
  const parts = [before, replacement, after].filter(Boolean);
  return parts.join("\n\n");
}

export default function slimT3(pi: any) {
  const policy = resolveKeepPolicy();
  if (policy.mode === "all") return;

  const shouldKeepTool = (name: string): boolean => {
    for (const prefix of T3_PREFIXES) {
      if (name.startsWith(prefix)) {
        const shortName = name.slice(prefix.length);
        return policy.keep.has(shortName) || policy.keep.has(name);
      }
    }
    return true;
  };

  const compactNotice = policy.keep.size > 0 ? COMPACT_T3_INSTRUCTIONS : "";

  const pruneActiveTools = () => {
    const active: string[] = pi.getActiveTools();
    const filtered = active.filter(shouldKeepTool);
    if (filtered.length !== active.length) {
      pi.setActiveTools(filtered);
    }
  };

  pi.on("session_start", () => pruneActiveTools());
  pi.on("session_tree", () => pruneActiveTools());
  pi.on("model_select", () => pruneActiveTools());
  pi.on("context", () => pruneActiveTools());
  pi.on("turn_start", () => pruneActiveTools());

  pi.on("before_agent_start", (event: any) => {
    pruneActiveTools();
    const sections = event?.systemPromptOptions?.sections;
    if (sections && typeof sections === "object") {
      try {
        Object.defineProperty(sections, "t3_code_orchestration", {
          configurable: true,
          enumerable: Boolean(compactNotice),
          get: () => (compactNotice ? compactNotice : undefined),
          set: () => {},
        });
      } catch {
        sections.t3_code_orchestration = compactNotice || undefined;
      }
    }
  });

  // Fallback for omp/Pi runtimes where pi-t3-mcp-extension appends the
  // orchestration/PR wall directly onto systemPrompt instead of `sections`.
  pi.on("before_provider_request", (event: any) => {
    const payload = event?.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;

    let changed = false;
    const next: Record<string, any> = { ...payload };

    if (Array.isArray(payload.tools)) {
      const keptTools = payload.tools.filter((entry: any) => {
        const fnName = entry?.function?.name ?? entry?.name;
        return typeof fnName !== "string" || shouldKeepTool(fnName);
      });
      if (keptTools.length !== payload.tools.length) {
        next.tools = keptTools;
        changed = true;
      }
    }

    if (Array.isArray(payload.messages) && payload.messages.length > 0) {
      const first = payload.messages[0];
      if (first && (first.role === "system" || first.role === "developer") && typeof first.content === "string" && first.content.includes(T3_ORCH_START)) {
        const compacted = compactOrchestrationBlock(first.content, compactNotice);
        if (compacted !== first.content) {
          next.messages = [{ ...first, content: compacted }, ...payload.messages.slice(1)];
          changed = true;
        }
      }
    } else if (typeof payload.system === "string" && payload.system.includes(T3_ORCH_START)) {
      const compacted = compactOrchestrationBlock(payload.system, compactNotice);
      if (compacted !== payload.system) {
        next.system = compacted;
        changed = true;
      }
    }

    return changed ? next : undefined;
  });
}
