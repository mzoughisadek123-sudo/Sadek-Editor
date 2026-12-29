// ChatGPT for the panel, through the Codex CLI and the user's ChatGPT login (no API key).
// Runs `codex exec --json` like the Claude path runs `claude -p`: read-only sandbox, no approval
// prompts (anything that would need one just fails), his own Codex config ignored so only the
// panel's Premiere tools load, and the session resumed on follow-ups so chat remembers.
// Plain Node, so it runs inside CEP and from a terminal for testing.
(function (root) {
  var childProcess = require("child_process");
  var fs = require("fs");
  var os = require("os");
  var path = require("path");

  var TEMP_DIR = path.join(os.tmpdir(), "SadekClaudeEditor");
  var VENDOR = ["node_modules", "@openai", "codex", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"];
  var MAX_INSTRUCTIONS = 20000;   // Windows command lines top out near 32k characters

  // The npm launcher (codex.cmd / codex.ps1) needs a shell, so the panel runs the real codex.exe.
  function findCodex() {
    var roots = [path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "npm")];
    try {
      var out = childProcess.execFileSync("where", ["codex"], { encoding: "utf8", windowsHide: true });
      out.split(/\r?\n/).forEach(function (l) { if (l.trim()) roots.push(path.dirname(l.trim())); });
    } catch (e) { /* not on PATH */ }
    for (var i = 0; i < roots.length; i++) {
      var exe = path.join.apply(path, [roots[i]].concat(VENDOR));
      if (fs.existsSync(exe)) return exe;
    }
    return null;
  }

  // Claude's panel prompt, told it is ChatGPT here.
  function instructions(systemPrompt) {
    var text = String(systemPrompt || "")
      .replace("You are Claude, made by Anthropic,", "You are ChatGPT, made by OpenAI,")
      .replace("then open the sheet it returns with Read", "then look at the sheet image it returns");
    text += " You run through Codex here: never edit files or run shell commands unless the user asks; work on his video only through the premiere tools.";
    return text.length > MAX_INSTRUCTIONS ? text.slice(0, MAX_INSTRUCTIONS) : text;
  }

  // TOML for -c values: JSON strings are valid TOML basic strings.
  function toml(v) { return JSON.stringify(String(v)); }

  // The panel's MCP config ({ mcpServers: { premiere: { command, args, env } } }) as -c flags.
  function mcpFlags(configPath) {
    var flags = [];
    var cfg;
    try { cfg = JSON.parse(fs.readFileSync(configPath, "utf8")); } catch (e) { return flags; }
    Object.keys(cfg.mcpServers || {}).forEach(function (name) {
      var s = cfg.mcpServers[name];
      var key = "mcp_servers." + name;
      flags.push("-c", key + ".command=" + toml(s.command));
      flags.push("-c", key + ".args=[" + (s.args || []).map(toml).join(",") + "]");
      Object.keys(s.env || {}).forEach(function (k) { flags.push("-c", key + ".env." + k + "=" + toml(s.env[k])); });
      flags.push("-c", key + ".default_tools_approval_mode=\"approve\"");
      flags.push("-c", key + ".tool_timeout_sec=900");   // listening to footage takes longer than Codex's default wait
    });
    return flags;
  }

  // getSystemPrompt: () => the panel's prompt (with his rules), read fresh on every turn.
  function ChatGPTBridge(getSystemPrompt) {
    this.exe = findCodex();
    this.getSystemPrompt = getSystemPrompt;
    this.threadId = null;   // Codex session, resumed on every follow-up
    this.proc = null;
    this._login = null;
  }

  ChatGPTBridge.prototype.installed = function () { return !!this.exe; };

  // { loggedIn, how } from `codex login status`, cached for a minute (it runs on every header paint).
  ChatGPTBridge.prototype.loginInfo = function () {
    if (!this.exe) return { loggedIn: false, how: "" };
    if (this._login && Date.now() - this._login.at < 60000) return this._login;
    // Codex prints its login status on stderr.
    var r = childProcess.spawnSync(this.exe, ["login", "status"], { encoding: "utf8", windowsHide: true, timeout: 15000 });
    var out = String((r.stdout || "") + (r.stderr || ""));
    this._login = { loggedIn: /logged in/i.test(out) && !/not logged in/i.test(out), how: /chatgpt/i.test(out) ? "ChatGPT" : /api key/i.test(out) ? "API key" : "", at: Date.now() };
    return this._login;
  };

  // Opens a small window that runs `codex login`: it opens the ChatGPT sign-in page in his browser
  // (and prints the link in the window in case the browser doesn't open), then closes when he's in.
  ChatGPTBridge.prototype.openLogin = function () {
    if (!this.exe) throw new Error("Codex isn't on this PC.");
    this._login = null;
    childProcess.exec("start \"ChatGPT sign-in\" cmd /c \"\"" + this.exe + "\" login\"", { windowsHide: true });
  };

  ChatGPTBridge.prototype.forgetLogin = function () { this._login = null; };

  ChatGPTBridge.prototype.reset = function () { this.threadId = null; };

  ChatGPTBridge.prototype.cancel = function () {
    if (this.proc) { this.proc.cancelled = true; this.proc.kill(); this.proc = null; }
  };

  // Same contract as ClaudeBridge.send. options.premiere: the panel's MCP config path;
  // options.images: pictures to attach; options.oneShot / fresh: a session of its own.
  ChatGPTBridge.prototype.send = function (prompt, handlers, options) {
    var self = this;
    options = options || {};
    if (!this.exe) return handlers.onError(new Error("ChatGPT needs the Codex app's command line on this PC. In a terminal run: npm install -g @openai/codex, then codex login."));
    if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

    var ownSession = !!((options.oneShot || options.fresh || options.mcp) && !options.keepSession);
    var resume = this.threadId && !ownSession && !options.keepSession ? this.threadId : null;
    var args = ["exec"];
    if (resume) args.push("resume", resume);
    args.push("--json", "--ignore-user-config", "--skip-git-repo-check",
      "-c", "sandbox_mode=\"read-only\"", "-c", "approval_policy=\"never\"",
      "-c", "developer_instructions=" + toml(instructions(this.getSystemPrompt ? this.getSystemPrompt(options) : "")));
    if (options.oneShot) args.push("--ephemeral");
    if (typeof options.premiere === "string") args = args.concat(mcpFlags(options.premiere));
    (options.images || []).forEach(function (img) { args.push("-i", img); });
    args.push("-");

    var proc = childProcess.spawn(this.exe, args, { cwd: TEMP_DIR, windowsHide: true });
    this.proc = proc;
    var buffer = "", stderr = "", text = "", toolText = "", failure = null, finished = false;

    function finish(err, result) {
      if (finished) return;
      finished = true;
      self.proc = null;
      if (err) handlers.onError(err); else handlers.onDone(result);
    }

    function handleLine(line) {
      if (!line.trim()) return;
      var msg;
      try { msg = JSON.parse(line); } catch (e) { return; }
      var item = msg.item || {};
      if (msg.type === "thread.started" && msg.thread_id && !ownSession) self.threadId = msg.thread_id;
      else if (msg.type === "item.completed" && item.type === "agent_message" && item.text) {
        var chunk = (text ? "\n\n" : "") + item.text;
        text += chunk;
        handlers.onText(chunk);
      } else if (msg.type === "item.started" && item.type === "mcp_tool_call" && handlers.onTool) {
        handlers.onTool("mcp__" + item.server + "__" + item.tool, item.arguments || {});
      } else if (msg.type === "item.completed" && item.type === "mcp_tool_call") {
        var r = item.result && item.result.content;
        toolText += (r ? JSON.stringify(r) : String(item.error && item.error.message || item.error || "")) + "\n";
      } else if (msg.type === "turn.failed") {
        failure = (msg.error && msg.error.message) || "ChatGPT stopped with an error";
      } else if (msg.type === "error" && msg.message) {
        failure = msg.message;
      }
    }

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", function (chunk) {
      buffer += chunk;
      var lines = buffer.split("\n");
      buffer = lines.pop();
      lines.forEach(handleLine);
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", function (chunk) { stderr += chunk; });
    proc.on("error", function (err) { finish(err); });
    proc.on("close", function (code) {
      if (buffer) handleLine(buffer);
      if (proc.cancelled) return finish(new Error("Stopped."));
      if (failure && !text) return finish(new Error(failure));
      if (code !== 0 && !text) return finish(new Error(failure || stderr.trim().split(/\r?\n/).slice(-3).join(" ") || ("codex exited with code " + code)));
      finish(null, { text: text, toolText: toolText, sessionId: self.threadId, costUsd: null });
    });

    proc.stdin.end(prompt, "utf8");
  };

  var api = { ChatGPTBridge: ChatGPTBridge, findCodex: findCodex, _internal: { instructions: instructions, mcpFlags: mcpFlags } };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEChatGPT = api;
})(typeof window !== "undefined" ? window : null);
