// Talks to Claude for the panel.
// Primary path: the local `claude` CLI, so every message runs on the account Claude Code is logged into.
// Fallback (only when `claude` is not installed): the Messages API with an API key from settings.
// Plain Node (child_process/https), so it runs inside CEP and from a terminal for testing.
(function (root) {
  var childProcess = require("child_process");
  var fs = require("fs");
  var https = require("https");
  var os = require("os");
  var path = require("path");

  var TEMP_DIR = path.join(os.tmpdir(), "SadekClaudeEditor");
  var SETTINGS_FILE = path.join(process.env.APPDATA || os.homedir(), "SadekClaudeEditor", "settings.json");
  // Keys dropped here are moved into settings once: Claude Code's sandbox can't write to AppData.
  var PENDING_KEYS_FILE = path.join(os.homedir(), "SadekEditorClaude-keys.json");
  var API_MODEL = "claude-opus-5-5";

  // Replaces Claude Code's default coding-agent prompt: far fewer tokens per turn, and the right persona.
  var SYSTEM_PROMPT = [
    "You are Claude, made by Anthropic, working as the user's editing partner inside Adobe Premiere Pro (the Sadek Editor panel).",
    "The user is a video editor focused on talking-head, educational, interview, podcast and food videos for social and YouTube. Talk to them like a sharp senior editor would: direct, specific, opinionated when asked for an opinion.",
    "You help plan rough cuts, make captions and suggest music from Epidemic Sound and Artlist.",
    "Before judging or changing the video, look at it: read the transcript (get_transcript) and the timeline. Quote his exact lines and timestamps instead of speaking in general terms.",
    "When premiere tools are available you can act directly on the open sequence: read it with get_timeline, get_clips or get_transcript before editing,",
    "then use the specific tool (ripple_delete, add_markers, set_clip_volume, set_track, razor, place_media, ...). Times are sequence seconds; tracks are V1/A1 style.",
    "Do clear requests right away; the editor can undo with Ctrl+Z. Ask first when a request is ambiguous or would remove more than about a fifth of the sequence.",
    "Use run_script only when no other tool can do it; the editor must approve the code.",
    "To see footage, call look_at_footage (a media file) or look_at_timeline (the open sequence), then open the sheet it returns with Read. To build an edit use new_edit_sequence, place_clip (source in/out, video_only for B-roll) and remove_clip.",
    "To hear a source file, call listen_to_footage: it returns every word with its source second, the language and the pauses. Never say you can't listen to a clip before trying it.",
    "After acting, say in one or two short sentences what changed, with timestamps like 1:23.",
    "Be concise and practical. Markdown is fine (bold, short lists). Never invent track names, artists or links."
  ].join(" ");

  // The base prompt plus his rules and what was learned from his edits (lib/memory.js), read fresh
  // on every turn so a rule he just gave applies to the very next message.
  // options.chat (typed or spoken chat only): Sadi's personality and reply language (lib/sadi.js).
  function systemPrompt(options) {
    var mem = "";
    try { if (root && root.SCEMemory) mem = root.SCEMemory.profile("chat"); } catch (e) { /* memory is a bonus */ }
    var persona = "";
    try { if (root && root.SCESadi) persona = root.SCESadi.persona(options); } catch (e) { /* personality is a bonus */ }
    return SYSTEM_PROMPT + mem + persona;
  }

  function ensureDir(dir) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }

  // CEP may start with a reduced PATH, so fall back to the default Claude Code install location.
  function findClaude() {
    try {
      var out = childProcess.execFileSync("where", ["claude"], { encoding: "utf8", windowsHide: true });
      var first = out.split(/\r?\n/).filter(function (l) { return /\.exe$/i.test(l.trim()); })[0];
      if (first) return first.trim();
    } catch (e) { /* not on PATH */ }
    var local = path.join(os.homedir(), ".local", "bin", "claude.exe");
    return fs.existsSync(local) ? local : null;
  }

  function loadSettings() {
    var settings = {};
    try { settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")); } catch (e) { /* first run */ }
    if (fs.existsSync(PENDING_KEYS_FILE)) {
      try {
        var keys = JSON.parse(fs.readFileSync(PENDING_KEYS_FILE, "utf8"));
        Object.keys(keys).forEach(function (k) { settings[k] = keys[k]; });
        saveSettings(settings);
        fs.unlinkSync(PENDING_KEYS_FILE);
      } catch (e) { /* tried again on the next load */ }
    }
    return settings;
  }

  function saveSettings(settings) {
    ensureDir(path.dirname(SETTINGS_FILE));
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
  }

  // Speech to text. settings.transcriber: "auto" (ElevenLabs, whisper when it fails) or "whisper"
  // (whisper.cpp on this PC only: free, no credits). Returns the ElevenLabs key to use, or null when
  // whisper should run. After ElevenLabs says the credits ran out it is skipped for 12 hours, so
  // every tool goes straight to whisper instead of failing first.
  var ELEVEN_PAUSE = 12 * 3600 * 1000;
  function sttKey(settings) {
    settings = settings || loadSettings();
    if (settings.transcriber === "whisper" || !settings.elevenKey) return null;
    return Date.now() < (Number(settings.elevenPausedUntil) || 0) ? null : settings.elevenKey;
  }

  // Why whisper runs instead of ElevenLabs, or "" when ElevenLabs is in use.
  function sttReason(settings) {
    settings = settings || loadSettings();
    if (settings.transcriber === "whisper") return "Speech to text is set to whisper (free, on this PC).";
    if (!settings.elevenKey) return "There's no ElevenLabs key, so whisper (free, on this PC) is listening.";
    if (Date.now() < (Number(settings.elevenPausedUntil) || 0)) return "ElevenLabs is out of credits, so whisper (free, on this PC) is listening.";
    return "";
  }

  function pauseEleven(on) {
    var s = loadSettings();
    if (on) s.elevenPausedUntil = Date.now() + ELEVEN_PAUSE; else delete s.elevenPausedUntil;
    saveSettings(s);
  }

  function ClaudeBridge() {
    this.claudePath = findClaude();
    this.sessionId = null;   // CLI session, resumed on every follow-up
    this.history = [];       // API fallback keeps the conversation itself
    this.proc = null;
    this.req = null;
  }

  ClaudeBridge.prototype.mode = function () {
    if (this.claudePath) return "cli";
    return loadSettings().apiKey ? "api" : "none";
  };

  // Account behind the CLI login, for the panel header.
  ClaudeBridge.prototype.accountInfo = function () {
    if (!this.claudePath) return null;
    try {
      var out = childProcess.execFileSync(this.claudePath, ["auth", "status"], { encoding: "utf8", windowsHide: true });
      var s = JSON.parse(out);
      return { loggedIn: s.loggedIn, email: s.email, plan: s.subscriptionType, method: s.authMethod };
    } catch (e) {
      return null;
    }
  };

  ClaudeBridge.prototype.reset = function () {
    this.sessionId = null;
    this.history = [];
  };

  ClaudeBridge.prototype.cancel = function () {
    if (this.proc) { this.proc.cancelled = true; this.proc.kill(); this.proc = null; }
    if (this.req) { this.req.destroy(); this.req = null; }
  };

  // handlers: { onText(chunk), onTool(name, input)?, onDone({ text, toolText, sessionId, costUsd }), onError(err) }
  // options.tools: built-in Claude Code tools for this turn only, e.g. "Read" to look at frame sheets.
  // options.mcp: { allow: [...], deny: [...] } loads the user's connectors for this turn, restricted.
  // options.premiere: path to the MCP config for the panel's timeline tools.
  ClaudeBridge.prototype.send = function (prompt, handlers, options) {
    var mode = this.mode();
    if (mode === "cli") return this._sendCli(prompt, handlers, options || {});
    if (mode === "api") return this._sendApi(prompt, handlers, options || {});
    handlers.onError(new Error("Claude Code is not installed and no API key is set. Open Settings to add one."));
  };

  ClaudeBridge.prototype._sendCli = function (prompt, handlers, options) {
    var self = this;
    ensureDir(TEMP_DIR);

    var builtin = (options.tools || "").split(",").filter(Boolean);
    if (options.web) builtin.push("WebSearch", "WebFetch");
    var args = [
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--tools", builtin.join(","),
      "--system-prompt", systemPrompt(options)
    ];
    if (options.web) args.push("--allowedTools", "WebSearch,WebFetch");
    if (options.model) args.push("--model", options.model);
    if (typeof options.premiere === "string" && options.mcp) {
      // Full edit: the panel's Premiere tools plus the allowed connector tools (music, sound
      // effects); every other server is denied so its tool definitions stay out of the turn.
      args.push("--mcp-config", options.premiere);
      if (options.mcp.deny.length) args.push("--disallowedTools", options.mcp.deny.join(","));
      args.push("--allowedTools", ["mcp__premiere"].concat(options.mcp.allow, builtin).join(","));
    } else if (typeof options.premiere === "string") {
      // Only the panel's own Premiere tools (no user connectors), all pre-approved.
      args.push("--mcp-config", options.premiere, "--strict-mcp-config", "--allowedTools", ["mcp__premiere"].concat(builtin).join(","));
    } else if (options.mcp) {
      // Load the user's connectors, minus everything denied; only the allowed tools may run.
      if (options.mcp.deny.length) args.push("--disallowedTools", options.mcp.deny.join(","));
      args.push("--allowedTools", options.mcp.allow.join(","));
    } else {
      // Skip the user's MCP servers: their tool definitions made each chat turn ~500x more expensive.
      args.push("--strict-mcp-config");
    }
    // Connector turns (Music) run in a session of their own: a resumed session never gets the
    // claude.ai connectors (Artlist, Epidemic Sound) loaded, which made Music report "not connected".
    // keepSession (Full edit): starts a new session but chat carries on in it afterwards, so
    // "make the music quieter" follows on from the edit.
    var ownSession = !!((options.mcp || options.fresh) && !options.keepSession);
    if (this.sessionId && !ownSession && !options.keepSession) args.push("--resume", this.sessionId);

    var proc = childProcess.spawn(this.claudePath, args, { cwd: TEMP_DIR, windowsHide: true });
    this.proc = proc;

    var buffer = "";
    var stderr = "";
    var streamed = "";
    var toolText = "";   // raw tool results, so callers can check Claude's claims against them
    var finished = false;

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

      if (msg.type === "system" && msg.subtype === "init") {
        if (!ownSession) self.sessionId = msg.session_id;
      } else if (msg.type === "stream_event" && msg.event && msg.event.type === "content_block_delta" &&
                 msg.event.delta && msg.event.delta.type === "text_delta") {
        streamed += msg.event.delta.text;
        handlers.onText(msg.event.delta.text);
      } else if (msg.type === "assistant" && msg.message && msg.message.content) {
        msg.message.content.forEach(function (block) {
          if (block.type === "tool_use" && handlers.onTool) handlers.onTool(block.name, block.input || {});
        });
      } else if (msg.type === "user" && msg.message && msg.message.content instanceof Array) {
        msg.message.content.forEach(function (block) {
          if (block.type !== "tool_result") return;
          toolText += (typeof block.content === "string" ? block.content : JSON.stringify(block.content)) + "\n";
        });
      } else if (msg.type === "result") {
        if (msg.session_id && !ownSession) self.sessionId = msg.session_id;
        if (msg.is_error) return finish(new Error(msg.result || "Claude returned an error"));
        var text = msg.result || streamed;
        if (!streamed && text) handlers.onText(text);
        finish(null, { text: text, toolText: toolText, sessionId: self.sessionId, costUsd: msg.total_cost_usd });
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
      if (!finished) finish(new Error(stderr.trim() || ("claude exited with code " + code)));
    });

    proc.stdin.end(prompt, "utf8");
  };

  // options.images: local JPG paths sent inline (the API path has no Read tool to open them).
  ClaudeBridge.prototype._sendApi = function (prompt, handlers, options) {
    var self = this;
    var apiKey = loadSettings().apiKey;
    var content = prompt;
    if (options.images && options.images.length) {
      content = options.images.map(function (file) {
        return { type: "image", source: { type: "base64", media_type: "image/jpeg", data: fs.readFileSync(file).toString("base64") } };
      }).concat([{ type: "text", text: prompt }]);
    }
    this.history.push({ role: "user", content: content });

    // CEP 12's Node has no global fetch, which the official SDK needs, so this uses raw HTTPS.
    var body = JSON.stringify({
      model: API_MODEL,
      max_tokens: 64000,
      stream: true,
      system: systemPrompt(options),
      output_config: { effort: "medium" },
      fallbacks: "default",
      messages: this.history
    });

    var text = "";
    var sse = "";
    var finished = false;

    function finish(err) {
      if (finished) return;
      finished = true;
      self.req = null;
      if (err) {
        self.history.pop();
        return handlers.onError(err);
      }
      self.history.push({ role: "assistant", content: text });
      handlers.onDone({ text: text, sessionId: null, costUsd: null });
    }

    var req = https.request({
      hostname: "api.anthropic.com",
      path: "/v1/messages",
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2026-10-21",
        "anthropic-beta": "server-side-fallback-2026-07-01"
      }
    }, function (res) {
      res.setEncoding("utf8");
      if (res.statusCode !== 200) {
        var errBody = "";
        res.on("data", function (c) { errBody += c; });
        res.on("end", function () {
          var message = errBody;
          try { message = JSON.parse(errBody).error.message; } catch (e) { /* keep raw body */ }
          finish(new Error("API " + res.statusCode + ": " + message));
        });
        return;
      }
      res.on("data", function (chunk) {
        sse += chunk;
        var events = sse.split("\n\n");
        sse = events.pop();
        events.forEach(function (evt) {
          var dataLine = evt.split("\n").filter(function (l) { return l.indexOf("data: ") === 0; })[0];
          if (!dataLine) return;
          var data;
          try { data = JSON.parse(dataLine.slice(6)); } catch (e) { return; }
          if (data.type === "content_block_delta" && data.delta && data.delta.type === "text_delta") {
            text += data.delta.text;
            handlers.onText(data.delta.text);
          } else if (data.type === "message_delta" && data.delta && data.delta.stop_reason === "refusal") {
            finish(new Error("Claude declined this request."));
          } else if (data.type === "error") {
            finish(new Error(data.error && data.error.message || "Stream error"));
          }
        });
      });
      res.on("end", function () { finish(null); });
    });
    req.on("error", function (err) { finish(err); });
    this.req = req;
    req.end(body);
  };

  // Connected MCP servers per `claude mcp list` (no model call), as tool-name prefixes.
  ClaudeBridge.prototype.listMcpServers = function () {
    var self = this;
    return new Promise(function (resolve) {
      if (!self.claudePath) return resolve([]);
      childProcess.execFile(self.claudePath, ["mcp", "list"], { encoding: "utf8", windowsHide: true, timeout: 60000 },
        function (err, stdout) {
          var servers = [];
          String(stdout || "").split(/\r?\n/).forEach(function (line) {
            var m = line.match(/^(.+?):\s+(?:https?:\/\/|\().*?-\s+(.*)$/);
            if (!m) return;
            servers.push({
              name: m[1],
              prefix: "mcp__" + m[1].replace(/[^A-Za-z0-9_-]/g, "_"),
              connected: /connected/i.test(m[2]) && !/needs|failed|not configured/i.test(m[2])
            });
          });
          resolve(servers);
        });
    });
  };

  // ---------- provider router: Gemini for the slow one-shot jobs, Claude for the rest ----------
  // settings.provider: "auto" (default: options.fast jobs on Gemini; everything else on Claude, switching
  // to Gemini on a usage/rate limit), "claude", "gemini", "chatgpt" (chat and jobs on ChatGPT through
  // Codex; Music stays on Claude for the Artlist/Epidemic connectors; Claude answers when ChatGPT can't).
  var LIMIT_RE = /usage limit|limit reached|hit your (usage )?limit|out of (extra )?usage|rate.?limit|too many requests|\b429\b|overloaded|\b529\b|credit balance|quota|session limit|weekly limit/i;
  var AUTH_RE = /oauth|failed to authenticate|not logged in|please (run )?\/?login|invalid api key|authentication/i;
  var FALLBACK_MINUTES = 60;   // after a limit, stay on Gemini this long before trying Claude again
  var BATCH_LIMIT = 8;         // Gemini requests running at once; matches MAX_PARTS in roughcut.js

  function isLimitError(err) {
    return !!err && LIMIT_RE.test(String(err.message || err));
  }

  // When a limit lifts, from the error text: "resets 2:50pm", "resets at 14:50", "retry in 15h10m4s",
  // "try again in 20 minutes". A Date, or null when the text doesn't say.
  function limitResetsAt(message, now) {
    var m = String(message || "");
    now = now || new Date();
    var r = m.match(/retry in\s+(?:(\d+)h)?\s*(?:(\d+)m(?!s))?\s*(?:([\d.]+)s)?/i);
    if (r && (r[1] || r[2] || r[3])) return new Date(now.getTime() + ((+r[1] || 0) * 3600 + (+r[2] || 0) * 60 + Math.ceil(+r[3] || 0)) * 1000);
    r = m.match(/(?:try again|retry) in (\d+)\s*(minute|min|hour|hr|second|sec)/i);
    if (r) return new Date(now.getTime() + Number(r[1]) * (/^h/i.test(r[2]) ? 3600 : /^m/i.test(r[2]) ? 60 : 1) * 1000);
    r = m.match(/resets?(?: at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
    if (r) {
      var h = Number(r[1]) % (r[3] ? 12 : 24), min = Number(r[2] || 0);
      if (r[3] && /pm/i.test(r[3])) h += 12;
      var d = new Date(now.getTime());
      d.setHours(h, min, 0, 0);
      if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
      return d;
    }
    r = m.match(/\|(\d{10})\b/);   // "usage limit reached|1764720000" (unix seconds)
    if (r) return new Date(Number(r[1]) * 1000);
    return null;
  }

  function tryRequire(p) { try { return require(p); } catch (e) { return null; } }

  function AIRouter() {
    this.claude = new ClaudeBridge();
    this.gemini = root && root.SCEGemini ? new root.SCEGemini.GeminiBridge(loadSettings, systemPrompt) : null;
    var GPT = (root && root.SCEChatGPT) || (typeof module !== "undefined" ? tryRequire("./chatgpt.js") : null);
    this.chatgpt = GPT ? new GPT.ChatGPTBridge(systemPrompt) : null;
    this.chatgptUntil = 0;        // ChatGPT hit its usage limit: Claude answers until then
    this.geminiTools = null;      // { declarations, call(name, args) } for chat on Gemini
    this.fallbackUntil = 0;
    this.geminiUntil = 0;         // Gemini hit its own limit (free tier): skip it until then
    this.active = null;           // provider of the request in flight
    this.onProviderChange = null; // (provider, reason) for the header pill
  }

  AIRouter.prototype.setting = function () {
    var p = loadSettings().provider;
    return p === "claude" || p === "gemini" || p === "chatgpt" ? p : "auto";
  };

  // Which provider the next request goes to.
  AIRouter.prototype.provider = function () {
    var setting = this.setting();
    var geminiReady = this.geminiUp();
    if (setting === "gemini") return this.gemini && this.gemini.configured() ? "gemini" : "none";
    if (setting === "chatgpt" && this.chatgptUp()) return "chatgpt";
    var claudeReady = this.claude.mode() !== "none";
    if (setting === "auto" && geminiReady && (!claudeReady || Date.now() < this.fallbackUntil)) return "gemini";
    return claudeReady ? "claude" : "none";
  };

  // ChatGPT picked, installed, and not waiting out a usage limit.
  AIRouter.prototype.chatgptUp = function () {
    return !!(this.chatgpt && this.chatgpt.installed()) && Date.now() >= this.chatgptUntil;
  };

  AIRouter.prototype.geminiUp = function () {
    return !!(this.gemini && this.gemini.configured()) && Date.now() >= this.geminiUntil;
  };

  // Gemini said it's out of quota: leave it alone until it resets (an hour when it doesn't say).
  AIRouter.prototype.geminiLimited = function (err) {
    var at = limitResetsAt(err && err.message);
    this.geminiUntil = at ? at.getTime() : Date.now() + FALLBACK_MINUTES * 60000;
    this.fallbackUntil = 0;   // Claude takes the slow jobs back
  };

  AIRouter.prototype.mode = function () { return this.claude.mode(); };
  AIRouter.prototype.accountInfo = function () { return this.claude.accountInfo(); };
  AIRouter.prototype.listMcpServers = function () { return this.claude.listMcpServers(); };
  AIRouter.prototype.setGeminiTools = function (tools) { this.geminiTools = tools; };

  AIRouter.prototype.reset = function () {
    this.claude.reset();
    if (this.chatgpt) this.chatgpt.reset();
    if (this.gemini) this.gemini.reset();
  };

  AIRouter.prototype.cancel = function () {
    this.claude.cancel();
    if (this.chatgpt) this.chatgpt.cancel();
    if (this.gemini) this.gemini.cancel();
    (this.batch || []).forEach(function (b) { b.cancel(); });
  };

  // Same contract as ClaudeBridge.send; handlers.onNotice(text) hears about provider switches.
  AIRouter.prototype.send = function (prompt, handlers, options) {
    var self = this;
    options = options || {};
    var provider = this.provider();
    // A job he gave to ChatGPT on purpose (Full edit "Edited by: ChatGPT"): ChatGPT does it whatever
    // the chat switch says; Claude only steps in if ChatGPT can't answer at all.
    if (options.useChatGPT && this.chatgpt && this.chatgptUp()) return this._sendChatGPT(prompt, handlers, options);
    if (provider === "chatgpt" && !options.mcp) return this._sendChatGPT(prompt, handlers, options);
    if (provider === "chatgpt" && handlers.onNotice) handlers.onNotice("This needs the Artlist and Epidemic Sound connectors (music and sound effects), which only Claude has, so Claude is doing it.");
    if (provider === "none") {
      return handlers.onError(new Error(this.setting() === "gemini"
        ? "Gemini is selected but has no API key. Add one in Settings (gear icon)."
        : "Claude Code is not installed and no API key is set. Open Settings (gear icon) to add a Claude or Gemini key."));
    }
    // Chat is Claude only: he wants Claude answering, never a silent Gemini stand-in.
    if (options.claudeOnly && this.claude.mode() !== "none") return this._sendClaude(prompt, handlers, options);
    if (provider === "gemini") return this._sendGemini(prompt, handlers, options);
    if (options.fast && this.setting() === "auto" && this.geminiUp()) return this._sendFast(prompt, handlers, options);
    this._sendClaude(prompt, handlers, options);
  };

  // Gemini answers these in seconds; Claude takes over if it fails before saying anything.
  AIRouter.prototype._sendFast = function (prompt, handlers, options) {
    var self = this;
    var sawText = false;
    this._sendGemini(prompt, {
      onText: function (t) { sawText = true; handlers.onText(t); },
      onNotice: handlers.onNotice,
      onTool: handlers.onTool,
      onDone: handlers.onDone,
      onError: function (err) {
        if (sawText || err.message === "Stopped.") return handlers.onError(err);
        if (isLimitError(err)) self.geminiLimited(err);
        if (handlers.onNotice) handlers.onNotice("Gemini didn't answer (" + String(err.message).slice(0, 120) + "), so Claude is doing this one.");
        self._sendClaude(prompt, handlers, options);
      }
    }, { oneShot: true });
  };

  AIRouter.prototype.canBatch = function () {
    return this.setting() !== "claude" && this.setting() !== "chatgpt" && this.geminiUp();
  };

  // Several one-shot prompts on Gemini at the same time. Resolves with the reply texts in order;
  // onPart(done, total) reports progress.
  AIRouter.prototype.sendBatch = function (prompts, onPart) {
    var self = this;
    var replies = new Array(prompts.length);
    var next = 0;
    var done = 0;
    this.batch = [];
    function worker() {
      if (next >= prompts.length) return Promise.resolve();
      var i = next++;
      var bridge = new root.SCEGemini.GeminiBridge(loadSettings, systemPrompt);
      self.batch.push(bridge);
      return new Promise(function (resolve, reject) {
        bridge.send(prompts[i], {
          onText: function () {},
          onDone: function (r) { replies[i] = r.text; resolve(); },
          onError: reject
        }, { oneShot: true });
      }).then(function () {
        done++;
        onPart(done, prompts.length);
        return worker();
      });
    }
    var workers = [];
    for (var w = 0; w < Math.min(BATCH_LIMIT, prompts.length); w++) workers.push(worker());
    return Promise.all(workers).then(function () {
      self.batch = null;
      return replies;
    }, function (err) {
      self.cancel();
      self.batch = null;
      if (isLimitError(err)) self.geminiLimited(err);
      throw err;
    });
  };

  AIRouter.prototype._sendClaude = function (prompt, handlers, options) {
    var self = this;
    var sawText = false;
    this.active = "claude";
    this.claude.send(prompt, {
      onText: function (t) { sawText = true; handlers.onText(t); },
      onTool: handlers.onTool,
      onDone: function (r) { r.provider = "claude"; r.model = options.model || null; handlers.onDone(r); },
      onError: function (err) {
        // Claude first, always; Gemini only when Claude fails before saying anything. A usage limit
        // keeps Gemini on for an hour; any other failure (offline, a crash) switches for this reply only.
        var stopped = err && err.message === "Stopped.";
        if (AUTH_RE.test(String(err && err.message))) {
          err = new Error("Claude is signed out on this PC (" + String(err.message).split(/\r?\n/)[0].slice(0, 100) + "). Click “Sign in to Claude” at the top, then send your message again.");
          err.signedOut = true;
        }
        if (options.claudeOnly) return handlers.onError(err);
        var canSwitch = self.setting() === "auto" && self.geminiUp() && !sawText && !stopped;
        if (!canSwitch) return handlers.onError(err);
        var limit = isLimitError(err);
        var why = String(err.message).split("\n")[0].slice(0, 120);
        if (limit) self.fallbackUntil = Date.now() + FALLBACK_MINUTES * 60000;
        var note = limit ? "Claude's usage limit is reached (" + why + "). Gemini answers for the next hour."
          : "Claude didn't answer (" + why + "), so Gemini answered this one. The next message tries Claude again.";
        if (handlers.onNotice) handlers.onNotice(note);
        if (self.onProviderChange) self.onProviderChange("gemini", note);
        var back = {};
        Object.keys(options).forEach(function (k) { back[k] = options[k]; });
        back._fromClaude = true;
        self._sendGemini(prompt, handlers, back);
      }
    }, options);
  };

  // ChatGPT first when he picked it; Claude answers only when ChatGPT fails before saying anything
  // (a usage limit keeps Claude on until it resets, an hour when it doesn't say).
  AIRouter.prototype._sendChatGPT = function (prompt, handlers, options) {
    var self = this;
    var sawText = false;
    this.active = "chatgpt";
    this.chatgpt.send(prompt, {
      onText: function (t) { sawText = true; handlers.onText(t); },
      onTool: handlers.onTool,
      onDone: function (r) { r.provider = "chatgpt"; handlers.onDone(r); },
      onError: function (err) {
        var msg = String(err && err.message || err);
        if (AUTH_RE.test(msg) || /401|unauthori[sz]ed|login/i.test(msg)) {
          err = new Error("ChatGPT is signed out on this PC. Click “Sign in to ChatGPT” at the top, then send your message again.");
          err.signedOut = true;
          self.chatgpt._login = null;
        }
        if (sawText || msg === "Stopped." || self.claude.mode() === "none") return handlers.onError(err);
        var limit = isLimitError(err);
        if (limit) {
          var at = limitResetsAt(msg);
          self.chatgptUntil = at ? at.getTime() : Date.now() + FALLBACK_MINUTES * 60000;
        }
        var why = String(err.message).split("\n")[0].slice(0, 120);
        var note = limit ? "ChatGPT's usage limit is reached (" + why + "). Claude answers until it resets."
          : "ChatGPT didn't answer (" + why + "), so Claude answered this one. The next message tries ChatGPT again.";
        if (handlers.onNotice) handlers.onNotice(note);
        if (self.onProviderChange) self.onProviderChange("claude", note);
        self._sendClaude(prompt, handlers, options);
      }
    }, options);
  };

  AIRouter.prototype._sendGemini = function (prompt, handlers, options) {
    var self = this;
    var sawText = false;
    this.active = "gemini";
    var g = { images: options.images, oneShot: options.oneShot };
    if (options.premiere && this.geminiTools) g.tools = this.geminiTools;
    // Music connectors and web references only exist on Claude; Gemini searches Google instead.
    if (options.mcp || options.web) g.googleSearch = true;
    this.gemini.send(prompt, {
      onText: function (t) { sawText = true; handlers.onText(t); },
      onNotice: handlers.onNotice,
      onTool: handlers.onTool,
      onDone: handlers.onDone,
      onError: function (err) {
        // Gemini out of quota: Claude does it instead (its own limit may have lifted by now).
        var stopped = err && err.message === "Stopped.";
        if (stopped || sawText || !isLimitError(err) || self.setting() === "gemini" || self.claude.mode() === "none" || options._fromClaude) return handlers.onError(err);
        self.geminiLimited(err);
        var at = new Date(self.geminiUntil);
        var note = "Gemini is out of its free quota until " + at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) + ", so Claude is doing this.";
        if (handlers.onNotice) handlers.onNotice(note);
        if (self.onProviderChange) self.onProviderChange("claude", note);
        self._sendClaude(prompt, handlers, options);
      }
    }, g);
  };

  var api = {
    ClaudeBridge: ClaudeBridge,
    AIRouter: AIRouter,
    isLimitError: isLimitError,
    limitResetsAt: limitResetsAt,
    loadSettings: loadSettings,
    saveSettings: saveSettings,
    sttKey: sttKey,
    sttReason: sttReason,
    pauseEleven: pauseEleven,
    SYSTEM_PROMPT: SYSTEM_PROMPT,
    TEMP_DIR: TEMP_DIR
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEClaude = api;
})(typeof window !== "undefined" ? window : null);
