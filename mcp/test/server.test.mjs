// Self-contained tests for the Agent Board MCP server.
// No database and no live API: a mock HTTP server stands in for the REST agent
// API so we can assert exactly what requests each tool makes and how the server
// handles protocol, errors, and the security-sensitive paths. Run: `node --test`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "agent-board-mcp.mjs");
const API_KEY = "agb_test_abcdef012345_super-secret-value-1234567890";

// ---- mock REST API ----------------------------------------------------------

async function startMockApi() {
  const requests = [];
  const state = { uploadOrigin: null, force404: false };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(req.url, `http://${req.headers.host}`);
      const path = url.pathname;
      let body;
      try { body = raw.length ? JSON.parse(raw.toString()) : undefined; } catch { body = raw.toString(); }
      requests.push({
        method: req.method,
        path,
        query: Object.fromEntries(url.searchParams.entries()),
        auth: req.headers.authorization,
        contentType: req.headers["content-type"],
        body,
        rawLength: raw.length
      });
      const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      // upload PUT target
      if (req.method === "PUT" && path === "/upload-target") return send(200, { ok: true });
      if (state.force404) return send(404, { message: "Task not found" });
      if (path.endsWith("/attachments/upload-url")) {
        const origin = state.uploadOrigin || `http://${req.headers.host}`;
        return send(201, { uploadUrl: `${origin}/upload-target`, attachmentId: "att-1", expiresAt: new Date().toISOString() });
      }
      if (path.endsWith("/complete")) return send(200, { id: "att-1", status: "COMPLETE" });
      if (path.endsWith("/me")) return send(200, { agent: { agentName: "Mock", scopes: ["tasks:read"] }, project: { id: "p1", name: "Mock" } });
      return send(200, { ok: true, path });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { server, origin, requests, state, close: () => new Promise((r) => server.close(r)) };
}

// ---- MCP client over stdio --------------------------------------------------

function startClient(env) {
  const proc = spawn("node", [SERVER], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "ignore"] });
  const rl = createInterface({ input: proc.stdout });
  const pending = new Map();
  rl.on("line", (line) => {
    let m; try { m = JSON.parse(line); } catch { return; }
    if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  let id = 0;
  const rpc = (method, params) => new Promise((resolve) => {
    const i = ++id; pending.set(i, resolve);
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n");
  });
  const notify = (method, params) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  return { proc, rpc, notify, close: () => proc.stdin.end() };
}

async function withMcp(env, fn) {
  const api = await startMockApi();
  const client = startClient({ AGENT_BOARD_BASE_URL: api.origin, AGENT_BOARD_API_KEY: API_KEY, ...env });
  try {
    await client.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    client.notify("notifications/initialized");
    await fn({ api, client, call });
  } finally {
    client.close();
    await api.close();
  }
  async function call(name, args = {}) {
    const r = await client.rpc("tools/call", { name, arguments: args });
    return { isError: r.result?.isError, text: r.result?.content?.[0]?.text, error: r.error };
  }
}

// ---- protocol ---------------------------------------------------------------

test("initialize echoes protocol version and advertises tools", async () => {
  const api = await startMockApi();
  const client = startClient({ AGENT_BOARD_BASE_URL: api.origin, AGENT_BOARD_API_KEY: API_KEY });
  const init = await client.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "agent-board");
  assert.ok(init.result.capabilities.tools);
  const list = await client.rpc("tools/list");
  assert.equal(list.result.tools.length, 26);
  for (const tool of list.result.tools) {
    assert.equal(typeof tool.name, "string");
    assert.equal(tool.inputSchema.type, "object");
  }
  const names = list.result.tools.map((t) => t.name);
  for (const expected of ["whoami", "next_task", "claim", "transition", "handoff", "heartbeat", "inbox", "upload_attachment"]) {
    assert.ok(names.includes(expected), `missing tool ${expected}`);
  }
  const ping = await client.rpc("ping");
  assert.deepEqual(ping.result, {});
  const unknownMethod = await client.rpc("frobnicate", {});
  assert.equal(unknownMethod.error.code, -32601);
  const unknownTool = await client.rpc("tools/call", { name: "nope", arguments: {} });
  assert.equal(unknownTool.error.code, -32602);
  client.close();
  await api.close();
});

// ---- request mapping --------------------------------------------------------

test("tools map to the correct REST method, path, query, and body", async () => {
  await withMcp({}, async ({ api, call }) => {
    await call("whoami");
    await call("get_task", { taskId: "t1" });
    await call("list_tasks", { limit: "5", overdue: "true", projectId: "p9" });
    await call("create_task", { title: "Hello", priority: "HIGH" });
    await call("transition", { taskId: "t1", columnId: "c2", comment: "moving" });
    await call("check_criterion", { taskId: "t1", criterionId: "cr1", isChecked: true });
    await call("inbox", { unreadOnly: "true" });
    await call("heartbeat", { taskId: "t1" });

    const find = (m, p) => api.requests.find((r) => r.method === m && r.path === p);
    const me = find("GET", "/api/agent/v1/me");
    assert.ok(me, "whoami -> GET /me");
    assert.equal(me.auth, `Bearer ${API_KEY}`);

    assert.ok(find("GET", "/api/agent/v1/tasks/t1"), "get_task path");

    const listReq = api.requests.find((r) => r.path === "/api/agent/v1/tasks" && r.method === "GET");
    assert.equal(listReq.query.limit, "5");
    assert.equal(listReq.query.overdue, "true");
    assert.equal(listReq.query.projectId, "p9");

    const createReq = find("POST", "/api/agent/v1/tasks");
    assert.equal(createReq.body.title, "Hello");
    assert.equal(createReq.body.priority, "HIGH");
    assert.equal(createReq.contentType, "application/json");

    const trReq = find("POST", "/api/agent/v1/tasks/t1/transition");
    assert.deepEqual(trReq.body, { columnId: "c2", comment: "moving" });

    const critReq = find("PATCH", "/api/agent/v1/tasks/t1/criteria/cr1");
    assert.deepEqual(critReq.body, { isChecked: true });

    assert.ok(find("GET", "/api/agent/v1/inbox"), "inbox path");
    assert.equal(api.requests.find((r) => r.path === "/api/agent/v1/inbox").query.unreadOnly, "true");

    const hbReq = find("POST", "/api/agent/v1/heartbeat");
    assert.deepEqual(hbReq.body, { taskId: "t1" });
  });
});

test("path parameters are URL-encoded and cannot escape the agent prefix", async () => {
  await withMcp({}, async ({ api, call }) => {
    await call("get_task", { taskId: "../../../etc/passwd" });
    const req = api.requests.find((r) => r.method === "GET" && r.path.startsWith("/api/agent/v1/tasks/"));
    assert.ok(req, "request was made under the agent prefix");
    assert.ok(req.path.startsWith("/api/agent/v1/tasks/"), "stayed under prefix");
    assert.ok(!req.path.includes("/etc/passwd"), "path traversal did not escape");
    assert.ok(req.path.includes("%2F"), "slashes were percent-encoded");
  });
});

// ---- error handling ---------------------------------------------------------

test("REST errors map to isError with status and message", async () => {
  await withMcp({}, async ({ api, call }) => {
    api.state.force404 = true;
    const res = await call("get_task", { taskId: "missing" });
    assert.equal(res.isError, true);
    assert.match(res.text, /HTTP 404/);
    assert.match(res.text, /Task not found/);
  });
});

// ---- security ---------------------------------------------------------------

test("unconfigured server lists tools but tool calls error cleanly", async () => {
  const client = startClient({ AGENT_BOARD_BASE_URL: "", AGENT_BOARD_API_KEY: "" });
  await client.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
  const list = await client.rpc("tools/list");
  assert.equal(list.result.tools.length, 26);
  const call = await client.rpc("tools/call", { name: "whoami", arguments: {} });
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /AGENT_BOARD_BASE_URL is not set/);
  client.close();
});

test("plain http to a non-local host is refused unless explicitly allowed", async () => {
  const client = startClient({ AGENT_BOARD_BASE_URL: "http://board.example.com", AGENT_BOARD_API_KEY: API_KEY });
  await client.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
  const call = await client.rpc("tools/call", { name: "whoami", arguments: {} });
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /Refusing plain http/);
  client.close();
});

test("the API key never appears on stdout", async () => {
  const api = await startMockApi();
  const proc = spawn("node", [SERVER], { env: { ...process.env, AGENT_BOARD_BASE_URL: api.origin, AGENT_BOARD_API_KEY: API_KEY }, stdio: ["pipe", "pipe", "ignore"] });
  let out = "";
  proc.stdout.on("data", (d) => (out += d.toString()));
  const write = (m) => proc.stdin.write(JSON.stringify(m) + "\n");
  write({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
  write({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } });
  await new Promise((r) => setTimeout(r, 600));
  proc.stdin.end();
  await api.close();
  assert.ok(out.length > 0, "got output");
  assert.ok(!out.includes(API_KEY), "API key must not be on stdout");
});

test("upload_attachment is confined to the upload root and refuses sensitive files", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcp-root-"));
  const outside = mkdtempSync(join(tmpdir(), "mcp-out-"));
  writeFileSync(join(root, "evidence.txt"), "ok evidence");
  writeFileSync(join(root, ".env"), "SECRET=1");
  writeFileSync(join(outside, "secret.txt"), "outside the root");
  try {
    await withMcp({ AGENT_BOARD_UPLOAD_ROOT: root }, async ({ api, call }) => {
      // legit file inside the root, same-origin upload URL -> succeeds
      const ok = await call("upload_attachment", { taskId: "t1", filePath: join(root, "evidence.txt") });
      assert.equal(ok.isError, false, ok.text);
      assert.ok(api.requests.some((r) => r.method === "PUT" && r.path === "/upload-target"), "bytes were PUT to the upload target");

      // file outside the root -> blocked, no PUT
      const before = api.requests.length;
      const out = await call("upload_attachment", { taskId: "t1", filePath: join(outside, "secret.txt") });
      assert.equal(out.isError, true);
      assert.match(out.text, /outside the allowed root/);

      // sensitive file inside the root -> blocked
      const env = await call("upload_attachment", { taskId: "t1", filePath: join(root, ".env") });
      assert.equal(env.isError, true);
      assert.match(env.text, /sensitive/);

      // neither blocked call should have requested an upload ticket
      assert.equal(api.requests.slice(before).filter((r) => r.path.endsWith("/attachments/upload-url")).length, 0);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("upload_attachment refuses to PUT bytes to a non-board origin", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcp-root2-"));
  writeFileSync(join(root, "evidence.txt"), "ok");
  try {
    await withMcp({ AGENT_BOARD_UPLOAD_ROOT: root }, async ({ api, call }) => {
      api.state.uploadOrigin = "http://attacker.invalid:9"; // upload-url points elsewhere
      const res = await call("upload_attachment", { taskId: "t1", filePath: join(root, "evidence.txt") });
      assert.equal(res.isError, true);
      assert.match(res.text, /not the board origin|allowlisted storage origin/);
      assert.ok(!api.requests.some((r) => r.method === "PUT"), "no PUT to the foreign origin");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("upload_attachment enforces the size cap before reading the file", async () => {
  const root = mkdtempSync(join(tmpdir(), "mcp-root3-"));
  writeFileSync(join(root, "big.bin"), Buffer.alloc(2 * 1024 * 1024)); // 2 MB
  try {
    await withMcp({ AGENT_BOARD_UPLOAD_ROOT: root, AGENT_BOARD_MAX_UPLOAD_MB: "1" }, async ({ api, call }) => {
      const res = await call("upload_attachment", { taskId: "t1", filePath: join(root, "big.bin") });
      assert.equal(res.isError, true);
      assert.match(res.text, /exceeds the 1MB upload cap/);
      assert.equal(api.requests.filter((r) => r.path.endsWith("/attachments/upload-url")).length, 0);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
