#!/usr/bin/env node
// MCP server (stdio) that Claude Code starts for the Sadek Editor Claude panel.
// It forwards tool listings and calls to the panel's local HTTP server (SCE_PORT, SCE_TOKEN).
// Plain Node, no dependencies: newline-delimited JSON-RPC 2.0 on stdin/stdout.
"use strict";
const http = require("http");

const PORT = Number(process.env.SCE_PORT);
const TOKEN = process.env.SCE_TOKEN || "";

function panel(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : "";
    const req = http.request({ host: "127.0.0.1", port: PORT, path, method,
      headers: { "x-sce-token": TOKEN, "content-type": "application/json", "content-length": Buffer.byteLength(data) } },
    (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { text += c; });
      res.on("end", () => {
        try { resolve(JSON.parse(text)); } catch (e) { reject(new Error("Bad reply from panel")); }
      });
    });
    // Approvals (run_script) wait on the editor, so no request timeout.
    req.on("error", () => reject(new Error("The Sadek Editor Claude panel is not reachable. Is it still open in Premiere?")));
    req.end(data);
  });
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return; // notifications (e.g. notifications/initialized)
  try {
    if (method === "initialize") {
      return send({ jsonrpc: "2.0", id, result: {
        protocolVersion: (params && params.protocolVersion) || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "premiere", version: "1.0.0" }
      } });
    }
    if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
    if (method === "tools/list") {
      const tools = await panel("GET", "/tools");
      return send({ jsonrpc: "2.0", id, result: { tools } });
    }
    if (method === "tools/call") {
      const reply = await panel("POST", "/call", { name: params.name, arguments: params.arguments || {} });
      const text = reply.error ? reply.error : JSON.stringify(reply.result);
      return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: !!reply.error } });
    }
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } });
  } catch (err) {
    if (method === "tools/call") {
      return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: err.message }], isError: true } });
    }
    send({ jsonrpc: "2.0", id, error: { code: -32603, message: err.message } });
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (e) { continue; }
    handle(msg);
  }
});
process.stdin.on("end", () => process.exit(0));
