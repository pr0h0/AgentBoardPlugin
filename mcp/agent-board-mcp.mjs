#!/usr/bin/env node
// AI Agent Board — MCP server (stdio, zero dependencies).
//
// A thin, secure adapter that exposes the Agent Board *REST* agent API as MCP
// tools. It NEVER touches the database — it only makes HTTPS calls to the
// configured base URL under /api/agent/v1, authenticated with a project-scoped
// API key. The REST API remains the single security boundary and source of truth.
//
// Configuration (environment variables only — secrets are never read from args
// or written to stdout/logs):
//   AGENT_BOARD_BASE_URL   e.g. https://your-board.example.com   (required)
//   AGENT_BOARD_API_KEY    e.g. agb_live_<prefix>_<secret>       (required)
//   AGENT_BOARD_TIMEOUT_MS request timeout in ms (default 30000) (optional)
//
// Transport: newline-delimited JSON-RPC 2.0 over stdio. stdout carries protocol
// messages ONLY; all diagnostics go to stderr.

import { createInterface } from "node:readline";
import { readFile, stat, realpath } from "node:fs/promises";
import { basename, extname, relative, resolve, isAbsolute } from "node:path";

const SERVER_NAME = "agent-board";
const SERVER_VERSION = "0.1.0";
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const API_PREFIX = "/api/agent/v1";
const MAX_LINE_BYTES = 8 * 1024 * 1024; // reject absurd stdin lines (DoS guard)
const MAX_RESPONSE_CHARS = 1024 * 1024; // cap surfaced response text

// upload_attachment is the only tool that reads the local filesystem. It is
// confined to a single root (the working directory by default) so a
// prompt-injected agent cannot exfiltrate arbitrary files (~/.ssh, .env, ...).
const UPLOAD_ROOT = (process.env.AGENT_BOARD_UPLOAD_ROOT || process.cwd());
const MAX_UPLOAD_BYTES = clampInt(process.env.AGENT_BOARD_MAX_UPLOAD_MB, 25, 1, 1024) * 1024 * 1024;
const EXTRA_STORAGE_ORIGINS = (process.env.AGENT_BOARD_STORAGE_ORIGINS || "")
  .split(",").map((s) => s.trim()).filter(Boolean);
const SENSITIVE_PATH = /(^|[\\/])\.(ssh|aws|gnupg|codex|claude|config|kube|docker)([\\/]|$)|(^|[\\/])\.env(\.|$|[\\/])|(^|[\\/])id_(rsa|ed25519|ecdsa|dsa)(\.|$)|\.(pem|key|p12|pfx|keystore)$|(^|[\\/])(credentials|secrets?)(\.|$|[\\/])/i;

// ---- Configuration -----------------------------------------------------------

const RAW_BASE = (process.env.AGENT_BOARD_BASE_URL || "").trim().replace(/\/+$/, "");
const API_KEY = (process.env.AGENT_BOARD_API_KEY || "").trim();
const TIMEOUT_MS = clampInt(process.env.AGENT_BOARD_TIMEOUT_MS, 30000, 1000, 600000);

let BASE_URL = null;
let configError = null;
if (!RAW_BASE) {
  configError = "AGENT_BOARD_BASE_URL is not set.";
} else if (!API_KEY) {
  configError = "AGENT_BOARD_API_KEY is not set.";
} else {
  try {
    const parsed = new URL(RAW_BASE);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      configError = `AGENT_BOARD_BASE_URL must be http(s); got ${parsed.protocol}`;
    } else {
      const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(parsed.hostname);
      if (parsed.protocol === "http:" && !isLocal && process.env.AGENT_BOARD_ALLOW_INSECURE_HTTP !== "1") {
        // Refuse to send the API key in cleartext to a remote host by default.
        configError = `Refusing plain http to a non-local host (${parsed.hostname}); the API key would be sent unencrypted. Use https, or set AGENT_BOARD_ALLOW_INSECURE_HTTP=1 to override.`;
      } else {
        BASE_URL = parsed;
      }
    }
  } catch {
    configError = `AGENT_BOARD_BASE_URL is not a valid URL: ${RAW_BASE}`;
  }
}
if (configError) logErr(`Configuration error: ${configError} Tools will return an error until this is fixed.`);

// ---- HTTP to the REST agent API ---------------------------------------------

// Build a URL strictly under the agent API prefix. Dynamic path segments are
// URL-encoded so a tool argument can never escape the agent namespace.
function apiUrl(segments, query) {
  const path = API_PREFIX + segments.map((s) => "/" + encodeURIComponent(String(s))).join("");
  const url = new URL(path, BASE_URL);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}

async function apiRequest(method, segments, { query, body } = {}) {
  if (configError) return { ok: false, status: 0, error: configError };
  const url = apiUrl(segments, query);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${API_KEY}`,
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 2000) }; }
    if (!res.ok) {
      const message = (data && (data.message || data.error)) || res.statusText || `HTTP ${res.status}`;
      return { ok: false, status: res.status, error: String(message), data };
    }
    return { ok: true, status: res.status, data };
  } catch (error) {
    const message = error && error.name === "AbortError" ? `Request timed out after ${TIMEOUT_MS}ms` : safeMessage(error);
    return { ok: false, status: 0, error: message };
  } finally {
    clearTimeout(timer);
  }
}

// Resolve a requested file path, refusing anything outside the allowed root or
// matching a sensitive pattern. Symlinks are resolved first so they cannot point
// out of the root.
async function resolveUploadPath(filePath) {
  let root;
  try { root = await realpath(resolve(UPLOAD_ROOT)); } catch { return { error: `Upload root is not accessible: ${UPLOAD_ROOT}` }; }
  let resolved;
  try { resolved = await realpath(resolve(root, filePath)); } catch { return { error: `Cannot read file: ${filePath}` }; }
  const rel = relative(root, resolved);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    return { error: `Refusing to upload a file outside the allowed root (${root}). Set AGENT_BOARD_UPLOAD_ROOT to broaden it.` };
  }
  if (SENSITIVE_PATH.test(resolved)) {
    return { error: `Refusing to upload a sensitive file (${basename(resolved)}).` };
  }
  return { path: resolved };
}

// Only PUT file bytes to the board's own origin or an operator-allowlisted
// storage origin — never to an arbitrary host a (possibly malicious) API hands back.
function uploadUrlAllowed(uploadUrl) {
  let url;
  try { url = new URL(uploadUrl); } catch { return false; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (BASE_URL && url.origin === BASE_URL.origin) return true;
  return EXTRA_STORAGE_ORIGINS.includes(url.origin);
}

// Upload a local file as task evidence: confine + size-check the path, validate
// size via the API, PUT the bytes to the (validated) signed URL, then complete.
async function uploadAttachment(args) {
  const { taskId } = args;
  const located = await resolveUploadPath(args.filePath);
  if (located.error) return { ok: false, status: 0, error: located.error };
  const path = located.path;
  let info;
  try { info = await stat(path); } catch { return { ok: false, status: 0, error: `Cannot read file: ${args.filePath}` }; }
  if (!info.isFile()) return { ok: false, status: 0, error: `Not a file: ${args.filePath}` };
  if (info.size > MAX_UPLOAD_BYTES) return { ok: false, status: 0, error: `File is ${(info.size / 1048576).toFixed(1)}MB; exceeds the ${(MAX_UPLOAD_BYTES / 1048576).toFixed(0)}MB upload cap.` };
  const fileName = args.fileName || basename(path);
  const mimeType = args.mimeType || guessMimeType(fileName);
  const ticket = await apiRequest("POST", ["tasks", taskId, "attachments", "upload-url"], {
    body: { fileName, mimeType, sizeBytes: info.size }
  });
  if (!ticket.ok) return ticket;
  const { uploadUrl, attachmentId } = ticket.data;
  if (!uploadUrl || !attachmentId) return { ok: false, status: 0, error: "Upload ticket missing uploadUrl/attachmentId" };
  if (!uploadUrlAllowed(uploadUrl)) {
    return { ok: false, status: 0, error: "Upload URL host is not the board origin or an allowlisted storage origin; refusing to send file bytes there." };
  }
  let bytes;
  try { bytes = await readFile(path); } catch { return { ok: false, status: 0, error: `Cannot read file: ${args.filePath}` }; }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const put = await fetch(uploadUrl, { method: "PUT", headers: { "content-type": mimeType }, body: bytes, signal: controller.signal });
    if (!put.ok) return { ok: false, status: put.status, error: `Upload PUT failed: HTTP ${put.status}` };
  } catch (error) {
    return { ok: false, status: 0, error: safeMessage(error) };
  } finally {
    clearTimeout(timer);
  }
  const done = await apiRequest("POST", ["attachments", attachmentId, "complete"]);
  if (!done.ok) return done;
  return { ok: true, status: 200, data: { attachmentId, fileName, mimeType, sizeBytes: info.size, status: done.data?.status ?? "COMPLETE" } };
}

// ---- Tool definitions --------------------------------------------------------

const obj = (properties, required = []) => ({ type: "object", additionalProperties: false, properties, required });
const str = (description) => ({ type: "string", description });
const bool = (description) => ({ type: "boolean", description });
const num = (description) => ({ type: "number", description });
const arr = (description) => ({ type: "array", items: { type: "string" }, description });
const TASK_FILTERS = {
  projectId: str("Allowed project id (defaults to your home project)."),
  columnId: str("Filter by board column id."),
  priority: { type: "string", enum: ["LOW", "MEDIUM", "HIGH", "URGENT"] },
  type: { type: "string", enum: ["TASK", "BUG", "FEATURE", "EPIC", "CHORE", "RESEARCH"] },
  assignedToMe: str('"true" to only show tasks assigned to you.'),
  claimedByMe: str('"true" to only show tasks you have claimed.'),
  label: str("Filter by label."),
  requiredAgentTag: str("Filter by required capability tag."),
  search: str("Case-insensitive title search."),
  overdue: str('"true" to only show overdue tasks.'),
  dueBefore: str("ISO date; only tasks due at/before it."),
  limit: str("Max items (1-100)."),
  cursor: str("Pagination cursor from a previous nextCursor.")
};
const COMMENT_KINDS = { type: "string", enum: ["AGENT_PROGRESS", "AGENT_BLOCKER", "AGENT_SUMMARY"] };
const LINK_TYPES = { type: "string", enum: ["DEPENDS_ON", "BLOCKS", "SUBTASK_OF", "EPIC_CHILD", "DUPLICATES", "RELATES_TO"] };

const TOOLS = {
  whoami: {
    description: "Identify yourself: allowed projects, scopes, capability tags, agent instructions, and project settings. Call this before working.",
    inputSchema: obj({}),
    run: () => apiRequest("GET", ["me"])
  },
  docs: {
    description: "Fetch the compact agent usage guide (workflow, scope matrix, rules).",
    inputSchema: obj({}),
    run: () => apiRequest("GET", ["docs", "llm"])
  },
  board: {
    description: "Get columns and the tasks visible to you for a project.",
    inputSchema: obj({ projectId: str("Project id (defaults to home project).") }),
    run: (a) => apiRequest("GET", ["board"], { query: { projectId: a.projectId } })
  },
  list_tasks: {
    description: "List visible tasks with optional filters; returns nextCursor for paging.",
    inputSchema: obj(TASK_FILTERS),
    run: (a) => apiRequest("GET", ["tasks"], { query: a })
  },
  next_task: {
    description: "Get the single best task to pick up next (highest-priority, soonest-due, unclaimed, capability-matched, unblocked), or null.",
    inputSchema: obj({ projectId: str("Project id (defaults to home project).") }),
    run: (a) => apiRequest("GET", ["tasks", "next"], { query: { projectId: a.projectId } })
  },
  get_task: {
    description: "Get one task by id, including acceptance criteria, comments, links, subtask progress, and milestone.",
    inputSchema: obj({ taskId: str("Task id.") }, ["taskId"]),
    run: (a) => apiRequest("GET", ["tasks", a.taskId])
  },
  create_task: {
    description: "Create a task (requires the tasks:create scope and project setting). requiredAgentTags must be within your capability tags and the project vocabulary.",
    inputSchema: obj({
      title: str("Task title."),
      projectId: str("Project id (defaults to home project)."),
      description: str("Markdown description."),
      priority: { type: "string", enum: ["LOW", "MEDIUM", "HIGH", "URGENT"] },
      type: { type: "string", enum: ["TASK", "BUG", "FEATURE", "EPIC", "CHORE", "RESEARCH"] },
      columnId: str("Target column id (defaults to backlog)."),
      labels: arr("Labels."),
      requiredAgentTags: arr("Required capability tags."),
      acceptanceCriteria: arr("Acceptance criteria lines.")
    }, ["title"]),
    run: (a) => apiRequest("POST", ["tasks"], { body: a })
  },
  update_task: {
    description: "Update mutable fields of a visible task.",
    inputSchema: obj({
      taskId: str("Task id."),
      title: str("Title."),
      description: str("Description."),
      priority: { type: "string", enum: ["LOW", "MEDIUM", "HIGH", "URGENT"] },
      type: { type: "string", enum: ["TASK", "BUG", "FEATURE", "EPIC", "CHORE", "RESEARCH"] },
      columnId: str("Column id."),
      labels: arr("Labels."),
      estimateMinutes: num("Estimate in minutes."),
      dueAt: str("ISO due date (null-like empty string clears).")
    }, ["taskId"]),
    run: ({ taskId, ...body }) => apiRequest("PATCH", ["tasks", taskId], { body })
  },
  assign_self: {
    description: "Assign yourself to a visible, unassigned (or already-yours) task. Requires tasks:assign:self.",
    inputSchema: obj({ taskId: str("Task id.") }, ["taskId"]),
    run: (a) => apiRequest("POST", ["tasks", a.taskId, "assign-self"])
  },
  unassign_self: {
    description: "Remove your own assignment (and your claim/timer) from a task.",
    inputSchema: obj({ taskId: str("Task id.") }, ["taskId"]),
    run: (a) => apiRequest("POST", ["tasks", a.taskId, "unassign-self"])
  },
  claim: {
    description: "Claim a task to start working. 409 if claimed by an active agent or blocked by unfinished dependencies. Opens an agent run.",
    inputSchema: obj({ taskId: str("Task id.") }, ["taskId"]),
    run: (a) => apiRequest("POST", ["tasks", a.taskId, "claim"])
  },
  release: {
    description: "Release your own claim on a task and stop your timer.",
    inputSchema: obj({ taskId: str("Task id.") }, ["taskId"]),
    run: (a) => apiRequest("POST", ["tasks", a.taskId, "release"])
  },
  handoff: {
    description: "Hand a task you own to another agent (toAgentKeyId) or a capability pool (toCapabilityTag). Requires a summary; closes your run and notifies the recipient.",
    inputSchema: obj({
      taskId: str("Task id."),
      summary: str("Handoff summary / context."),
      toAgentKeyId: str("Recipient agent API key id (optional)."),
      toCapabilityTag: str("Route to a capability pool tag (optional).")
    }, ["taskId", "summary"]),
    run: ({ taskId, ...body }) => apiRequest("POST", ["tasks", taskId, "handoff"], { body })
  },
  heartbeat: {
    description: "Refresh your claim during long work so it is not reaped as stale.",
    inputSchema: obj({ taskId: str("Task id whose claim to refresh.") }),
    run: (a) => apiRequest("POST", ["heartbeat"], { body: { taskId: a.taskId } })
  },
  transition: {
    description: "Move a task you own to another column. Review/Done may require a summary, logged time, and unblocked dependencies; some transitions (e.g. Done->Review) are rejected.",
    inputSchema: obj({ taskId: str("Task id."), columnId: str("Target column id."), comment: str("Optional progress/summary comment.") }, ["taskId", "columnId"]),
    run: ({ taskId, ...body }) => apiRequest("POST", ["tasks", taskId, "transition"], { body })
  },
  comment: {
    description: "Add a progress, blocker, or summary comment to a task.",
    inputSchema: obj({ taskId: str("Task id."), kind: COMMENT_KINDS, body: str("Comment text."), metadata: { type: "object", description: "Optional structured metadata.", additionalProperties: true } }, ["taskId", "kind", "body"]),
    run: ({ taskId, ...body }) => apiRequest("POST", ["tasks", taskId, "comments"], { body })
  },
  add_criterion: {
    description: "Add an acceptance criterion to a task (requires the project setting).",
    inputSchema: obj({ taskId: str("Task id."), text: str("Criterion text."), isRequired: bool("Whether it is required (default true).") }, ["taskId", "text"]),
    run: ({ taskId, ...body }) => apiRequest("POST", ["tasks", taskId, "criteria"], { body })
  },
  check_criterion: {
    description: "Check or uncheck an acceptance criterion. Only check criteria that are actually satisfied.",
    inputSchema: obj({ taskId: str("Task id."), criterionId: str("Criterion id."), isChecked: bool("True to check."), comment: str("Optional progress comment.") }, ["taskId", "criterionId", "isChecked"]),
    run: ({ taskId, criterionId, ...body }) => apiRequest("PATCH", ["tasks", taskId, "criteria", criterionId], { body })
  },
  link_task: {
    description: "Link two visible tasks. DEPENDS_ON/BLOCKS links that would create a dependency cycle are rejected.",
    inputSchema: obj({ taskId: str("Source task id."), targetTaskId: str("Target task id."), type: LINK_TYPES }, ["taskId", "targetTaskId", "type"]),
    run: ({ taskId, ...body }) => apiRequest("POST", ["tasks", taskId, "links"], { body })
  },
  start_timer: {
    description: "Start a time session on a task.",
    inputSchema: obj({ taskId: str("Task id."), note: str("Optional note.") }, ["taskId"]),
    run: ({ taskId, ...body }) => apiRequest("POST", ["tasks", taskId, "time", "start"], { body })
  },
  stop_timer: {
    description: "Stop your active time session on a task.",
    inputSchema: obj({ taskId: str("Task id."), note: str("Optional note.") }, ["taskId"]),
    run: ({ taskId, ...body }) => apiRequest("POST", ["tasks", taskId, "time", "stop"], { body })
  },
  inbox: {
    description: "List notifications delivered to you (assignments, handoffs). Supports unreadOnly, cursor, limit; returns unreadCount.",
    inputSchema: obj({ unreadOnly: str('"true" for unread only.'), cursor: str("Pagination cursor."), limit: str("Max items (1-100).") }),
    run: (a) => apiRequest("GET", ["inbox"], { query: a })
  },
  mark_inbox_read: {
    description: "Mark one inbox notification as read.",
    inputSchema: obj({ id: str("Notification id.") }, ["id"]),
    run: (a) => apiRequest("POST", ["inbox", a.id, "read"])
  },
  mark_inbox_all_read: {
    description: "Mark all your inbox notifications as read.",
    inputSchema: obj({}),
    run: () => apiRequest("POST", ["inbox", "read-all"])
  },
  upload_attachment: {
    description: "Upload a local file as evidence on a task (validates size via the API, uploads through the signed URL, and marks it complete).",
    inputSchema: obj({ taskId: str("Task id."), filePath: str("Absolute or relative local file path."), fileName: str("Stored file name (defaults to the base name)."), mimeType: str("MIME type (auto-detected if omitted).") }, ["taskId", "filePath"]),
    run: (a) => uploadAttachment(a)
  },
  attachment_download_url: {
    description: "Get a short-lived signed download URL for an attachment on a visible task.",
    inputSchema: obj({ attachmentId: str("Attachment id.") }, ["attachmentId"]),
    run: (a) => apiRequest("GET", ["attachments", a.attachmentId, "download-url"])
  }
};

const TOOL_LIST = Object.entries(TOOLS).map(([name, def]) => ({ name, description: def.description, inputSchema: def.inputSchema }));

// ---- JSON-RPC / MCP plumbing -------------------------------------------------

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}
function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}
function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleToolCall(id, params) {
  const name = params && params.name;
  const tool = name && Object.prototype.hasOwnProperty.call(TOOLS, name) ? TOOLS[name] : null;
  if (!tool) {
    return replyError(id, -32602, `Unknown tool: ${name}`);
  }
  const args = (params && params.arguments) || {};
  let outcome;
  try {
    outcome = await tool.run(args);
  } catch (error) {
    outcome = { ok: false, status: 0, error: safeMessage(error) };
  }
  if (outcome.ok) {
    reply(id, { content: [{ type: "text", text: cap(stringify(outcome.data)) }], isError: false });
  } else {
    const detail = outcome.status ? `HTTP ${outcome.status}: ${outcome.error}` : outcome.error;
    const body = outcome.data ? `\n${stringify(outcome.data)}` : "";
    reply(id, { content: [{ type: "text", text: cap(`Error — ${detail}${body}`) }], isError: true });
  }
}

async function handleMessage(message) {
  const { id, method, params } = message;
  const isRequest = id !== undefined && id !== null;
  switch (method) {
    case "initialize": {
      const requested = params && typeof params.protocolVersion === "string" ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION;
      return reply(id, {
        protocolVersion: requested,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }
      });
    }
    case "notifications/initialized":
    case "notifications/cancelled":
      return; // notifications: no response
    case "ping":
      return reply(id, {});
    case "tools/list":
      return reply(id, { tools: TOOL_LIST });
    case "tools/call":
      return handleToolCall(id, params);
    default:
      if (isRequest) replyError(id, -32601, `Method not found: ${method}`);
      return;
  }
}

const inFlight = new Set();
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.length > MAX_LINE_BYTES) {
    logErr(`Dropping oversized stdin line (${line.length} bytes).`);
    return;
  }
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    logErr("Dropping non-JSON line on stdin.");
    return;
  }
  const task = Promise.resolve(handleMessage(message))
    .catch((error) => logErr(`Handler error: ${safeMessage(error)}`))
    .finally(() => inFlight.delete(task));
  inFlight.add(task);
});
// When the client closes stdin, finish any in-flight tool calls (so their
// responses are still written) before exiting; force-exit if anything hangs.
rl.on("close", () => {
  Promise.allSettled([...inFlight]).then(() => process.exit(0));
  setTimeout(() => process.exit(0), TIMEOUT_MS + 2000).unref();
});

process.on("uncaughtException", (error) => logErr(`uncaughtException: ${safeMessage(error)}`));
process.on("unhandledRejection", (reason) => logErr(`unhandledRejection: ${safeMessage(reason)}`));

logErr(`agent-board MCP server ready (base: ${BASE_URL ? BASE_URL.origin : "unconfigured"}). ${TOOL_LIST.length} tools.`);

// ---- Helpers -----------------------------------------------------------------

function logErr(text) {
  process.stderr.write(`[agent-board-mcp] ${text}\n`);
}
function stringify(value) {
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}
function cap(text) {
  return text.length > MAX_RESPONSE_CHARS ? text.slice(0, MAX_RESPONSE_CHARS) + "\n…[truncated]" : text;
}
// Never leak the API key or a signed storage signature through error text.
function redact(input) {
  let text = String(input);
  if (API_KEY && API_KEY.length > 6) text = text.split(API_KEY).join("<redacted-key>");
  text = text.replace(/([?&]signature=)[^&\s"']+/gi, "$1<redacted>");
  return text;
}
function safeMessage(error) {
  return redact(error && error.message ? String(error.message) : String(error));
}
function clampInt(raw, fallback, min, max) {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
function guessMimeType(name) {
  const ext = extname(name).toLowerCase();
  const map = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
    ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".json": "application/json", ".csv": "text/csv",
    ".log": "text/plain", ".html": "text/html", ".zip": "application/zip", ".tar": "application/x-tar", ".gz": "application/gzip"
  };
  return map[ext] || "application/octet-stream";
}
