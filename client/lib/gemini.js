// Google Gemini as a second AI provider: does the slow one-shot jobs, and takes over when Claude's
// usage runs out (or when picked in Settings).
// Talks to the Gemini API (generativelanguage.googleapis.com) with a key from Google AI Studio that
// the editor pastes into Settings. A Gemini app subscription (Gemini Pro) does not include API access;
// the key is separate and free to create at https://aistudio.google.com/apikey.
// Same send() interface as the Claude bridge. Chat gets the panel's Premiere tools through Gemini
// function calling, and options.googleSearch turns on Google Search grounding.
(function (root) {
  var fs = require("fs");
  var https = require("https");

  // 3.8 Flash spent 4.5 minutes thinking on a 4-minute transcript; 3.6 Flash took 30 s for the same
  // quality, and 6 s at minimal thinking, which is what one-shot jobs use.
  var DEFAULT_MODEL = "gemini-3.6-flash";
  var FAST_MODEL = "gemini-3.6-flash";
  var LIMIT_WAIT = 20000;   // ms before retrying a one-shot job after the per-minute limit
  var MAX_TOOL_ROUNDS = 12;
  // When a model is overloaded (503/500/429), retry briefly, then fall back to these in order.
  var BACKUP_MODELS = ["gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.8-flash", "gemini-4-carbon"];
  // Models Google retired (404 "no longer available"), mapped to what replaced them, so an old
  // saved Settings choice still works.
  var RETIRED = { "gemini-4-argon": "gemini-4-carbon" };
  // A 404 for a model means it's gone: skip to the next one instead of failing the whole job.
  function modelGone(err) {
    return err.status === 404 && /no longer available|not found|is not supported|models\//i.test(err.message || "");
  }

  function GeminiBridge(getSettings, systemPrompt) {
    this.getSettings = getSettings;
    this.systemPrompt = systemPrompt;
    this.history = [];
    this.req = null;
    this.cancelled = false;
  }

  GeminiBridge.prototype.configured = function () {
    return !!(this.getSettings().geminiKey || "").trim();
  };

  GeminiBridge.prototype.model = function () {
    var m = (this.getSettings().geminiModel || DEFAULT_MODEL).trim();
    return RETIRED[m] || m;
  };

  GeminiBridge.prototype.reset = function () { this.history = []; };

  GeminiBridge.prototype.cancel = function () {
    this.cancelled = true;
    if (this.req) { this.req.destroy(); this.req = null; }
  };

  // Gemini accepts a subset of JSON Schema: no additionalProperties, enums only on strings.
  function toGeminiSchema(s) {
    if (!s || typeof s !== "object") return s;
    var out = {};
    Object.keys(s).forEach(function (k) {
      if (k === "additionalProperties" || k === "$schema") return;
      if (k === "properties") {
        out.properties = {};
        Object.keys(s.properties).forEach(function (p) { out.properties[p] = toGeminiSchema(s.properties[p]); });
      } else if (k === "items") {
        out.items = toGeminiSchema(s.items);
      } else {
        out[k] = s[k];
      }
    });
    if (out.type === "object" && out.properties && !Object.keys(out.properties).length) delete out.properties;
    return out;
  }

  function streamRequest(self, body, handlers, model) {
    var key = (self.getSettings().geminiKey || "").trim();
    return new Promise(function (resolve, reject) {
      var req = https.request({
        hostname: "generativelanguage.googleapis.com",
        path: "/v1beta/models/" + encodeURIComponent(model || self.model()) + ":streamGenerateContent?alt=sse",
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key }
      }, function (res) {
        res.setEncoding("utf8");
        if (res.statusCode !== 200) {
          var errBody = "";
          res.on("data", function (c) { errBody += c; });
          res.on("end", function () {
            var message = errBody;
            try { message = JSON.parse(errBody).error.message; } catch (e) { /* raw */ }
            var err = new Error("Gemini " + res.statusCode + ": " + message);
            err.status = res.statusCode;
            reject(err);
          });
          return;
        }
        var sse = "";
        var parts = [];       // every part the model sent, in order (thought signatures must be echoed back)
        var grounding = null;
        var finish = null;
        res.on("data", function (chunk) {
          sse += chunk;
          var events = sse.split(/\r?\n\r?\n/);
          sse = events.pop();
          events.forEach(function (evt) {
            var line = evt.split(/\r?\n/).filter(function (l) { return l.indexOf("data:") === 0; })[0];
            if (!line) return;
            var data;
            try { data = JSON.parse(line.slice(5)); } catch (e) { return; }
            var cand = data.candidates && data.candidates[0];
            if (!cand) return;
            if (cand.groundingMetadata) grounding = cand.groundingMetadata;
            if (cand.finishReason) finish = cand.finishReason;
            ((cand.content && cand.content.parts) || []).forEach(function (p) {
              parts.push(p);
              if (typeof p.text === "string" && !p.thought) handlers.onText(p.text);
            });
          });
        });
        res.on("end", function () { resolve({ parts: parts, grounding: grounding, finish: finish }); });
        res.on("error", reject);
      });
      req.on("error", reject);
      self.req = req;
      req.end(JSON.stringify(body));
    });
  }

  // Overloaded models get one quick retry, then the next backup model. Nothing has streamed yet when
  // a request fails with a status code, so retrying never duplicates text. One-shot jobs stay on the
  // fast model (their thinking level doesn't fit the others) and wait out the per-minute limit.
  function requestWithRetry(self, body, handlers, onNotice, oneShot) {
    var models = oneShot ? [FAST_MODEL] : [self.model()].concat(BACKUP_MODELS.filter(function (m) { return m !== self.model(); }));
    function attempt(mi, tries) {
      return streamRequest(self, body, handlers, models[mi]).catch(function (err) {
        if (self.cancelled) throw err;
        if (modelGone(err) && mi + 1 < models.length) {
          if (onNotice) onNotice(models[mi] + " isn't available any more; using " + models[mi + 1] + ".");
          return attempt(mi + 1, 0);
        }
        var busy = err.status === 503 || err.status === 500 || err.status === 429;
        if (!busy) throw err;
        var waitOut = oneShot && err.status === 429;
        if (tries < (waitOut ? 3 : 1)) {
          return new Promise(function (r) { setTimeout(r, waitOut ? LIMIT_WAIT : 1000); }).then(function () {
            if (self.cancelled) throw new Error("Stopped.");
            return attempt(mi, tries + 1);
          });
        }
        if (mi + 1 >= models.length) throw err;
        if (onNotice) onNotice(models[mi] + " is overloaded right now; using " + models[mi + 1] + ".");
        return attempt(mi + 1, 0);
      });
    }
    return attempt(0, 0);
  }

  // handlers: same as ClaudeBridge.send. options: { images: [jpg], tools: { declarations, call(name, args) },
  // googleSearch: bool, onTool(name, args), oneShot: bool (stays out of the chat history) }
  GeminiBridge.prototype.send = function (prompt, handlers, options) {
    var self = this;
    options = options || {};
    if (!this.configured()) return handlers.onError(new Error("Add a Gemini API key in Settings (gear icon) first."));
    this.cancelled = false;
    var chatHistory = this.history;
    if (options.oneShot) this.history = [];

    var userParts = [];
    (options.images || []).forEach(function (file) {
      userParts.push({ inlineData: { mimeType: "image/jpeg", data: fs.readFileSync(file).toString("base64") } });
    });
    userParts.push({ text: prompt });
    var turnStart = this.history.length;
    this.history.push({ role: "user", parts: userParts });

    var tools = [];
    if (options.tools) tools.push({ functionDeclarations: options.tools.declarations.map(function (t) {
      return { name: t.name, description: t.description, parameters: toGeminiSchema(t.inputSchema) };
    }) });
    else if (options.googleSearch) tools.push({ googleSearch: {} });

    var text = "";
    var toolText = "";
    var wrapped = { onText: function (t) { text += t; handlers.onText(t); } };

    function round(n) {
      if (self.cancelled) throw new Error("Stopped.");
      var body = { contents: self.history, systemInstruction: { parts: [{ text: typeof self.systemPrompt === "function" ? self.systemPrompt(options) : self.systemPrompt }] } };
      if (tools.length) body.tools = tools;
      if (options.oneShot) body.generationConfig = { thinkingConfig: { thinkingLevel: "minimal" } };
      return requestWithRetry(self, body, wrapped, handlers.onNotice, options.oneShot).then(function (r) {
        if (!r.parts.length) {
          throw new Error(r.finish === "SAFETY" ? "Gemini declined this request." : "Gemini returned an empty reply" + (r.finish ? " (" + r.finish + ")" : "") + ".");
        }
        self.history.push({ role: "model", parts: r.parts });
        if (r.grounding) toolText += JSON.stringify(r.grounding) + "\n";
        var calls = r.parts.filter(function (p) { return p.functionCall; });
        if (!calls.length || !options.tools) return;
        if (n >= MAX_TOOL_ROUNDS) throw new Error("Gemini used too many tool steps; try a smaller request.");
        return calls.reduce(function (chain, p) {
          return chain.then(function (responses) {
            var call = p.functionCall;
            if (handlers.onTool) handlers.onTool("premiere__" + call.name, call.args || {});
            return Promise.resolve().then(function () { return options.tools.call(call.name, call.args || {}); })
              .then(function (result) { return { result: result }; }, function (err) { return { error: err.message }; })
              .then(function (response) {
                toolText += JSON.stringify(response) + "\n";
                responses.push({ functionResponse: { name: call.name, response: response } });
                return responses;
              });
          });
        }, Promise.resolve([])).then(function (responses) {
          self.history.push({ role: "user", parts: responses });
          return round(n + 1);
        });
      });
    }

    round(0).then(function () {
      self.req = null;
      if (options.oneShot) self.history = chatHistory;
      handlers.onDone({ text: text, toolText: toolText, sessionId: null, costUsd: null, provider: "gemini" });
    }).catch(function (err) {
      self.req = null;
      self.history.length = turnStart;   // drop the failed turn so a retry starts clean
      if (options.oneShot) self.history = chatHistory;
      handlers.onError(self.cancelled ? new Error("Stopped.") : err);
    });
  };

  // One-shot check that a key works (lists models; costs nothing).
  function testKey(key) {
    return new Promise(function (resolve) {
      var req = https.request({ hostname: "generativelanguage.googleapis.com", path: "/v1beta/models?pageSize=50", method: "GET",
        headers: { "x-goog-api-key": key } }, function (res) {
        var body = "";
        res.setEncoding("utf8");
        res.on("data", function (c) { body += c; });
        res.on("end", function () {
          if (res.statusCode === 200) {
            var models = [];
            try { models = JSON.parse(body).models.map(function (m) { return m.name.replace(/^models\//, ""); }); } catch (e) { /* ignore */ }
            resolve({ ok: true, models: models });
          } else {
            var msg = body;
            try { msg = JSON.parse(body).error.message; } catch (e) { /* raw */ }
            resolve({ ok: false, message: msg });
          }
        });
      });
      req.on("error", function (e) { resolve({ ok: false, message: e.message }); });
      req.end();
    });
  }

  var api = { GeminiBridge: GeminiBridge, testKey: testKey, DEFAULT_MODEL: DEFAULT_MODEL, _internal: { toGeminiSchema: toGeminiSchema } };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEGemini = api;
})(typeof window !== "undefined" ? window : null);
