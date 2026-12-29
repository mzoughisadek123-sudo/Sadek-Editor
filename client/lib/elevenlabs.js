// ElevenLabs Scribe speech-to-text for Captions: a very accurate transcript with word timings, in any
// language. The sequence audio (already exported and cached by Analyze/Captions) is compressed to a
// small MP3 and uploaded with the editor's own ElevenLabs API key from Settings.
// (The ElevenLabs connector on claude.ai needs a manual file picker, so the panel uses the API.)
(function (root) {
  var childProcess = require("child_process");
  var crypto = require("crypto");
  var fs = require("fs");
  var https = require("https");
  var path = require("path");

  var MODEL = "scribe_v2";
  var KEYS_URL = "https://elevenlabs.io/app/settings/api-keys";

  // Turns an API refusal into a sentence that says what to do about it.
  function apiError(status, detail, raw) {
    var d = detail && typeof detail === "object" ? detail : {};
    var code = d.code || d.status || "";
    var msg = d.message || (typeof detail === "string" ? detail : String(raw || "").slice(0, 300));
    if (status === 402 || code === "insufficient_credits" || code === "quota_exceeded" || /quota|credits/i.test(msg)) {
      var out = new Error("Your ElevenLabs credits have run out, so whisper (free, on this PC) takes over for the next 12 hours. Top up, or set Speech to text to whisper in Settings.");
      out.outOfCredits = true;
      try { if (root && root.SCEClaude) root.SCEClaude.pauseEleven(true); } catch (e) { /* settings not writable */ }
      return out;
    }
    if (d.status === "missing_permissions" || code === "insufficient_permissions" || /missing the permission/i.test(msg)) {
      return new Error("Your ElevenLabs key isn't allowed to use Speech to Text. Turn that on for the key at " + KEYS_URL + ".");
    }
    if (status === 401) return new Error("ElevenLabs refused this key. Check it in Settings (gear icon) or make a new one at " + KEYS_URL + ".");
    if (status === 429) return new Error("ElevenLabs is busy or you hit your plan's limit. Try again in a minute.");
    if (status >= 500) return new Error("ElevenLabs is having problems right now (" + status + "). Try again in a minute.");
    return new Error("ElevenLabs " + status + ": " + msg);
  }

  function netError(err) {
    return new Error("Couldn't reach ElevenLabs (" + err.message + "). Check your internet connection.");
  }

  // Credits left on the plan: { ok, left, limit, resetsAt (ms) } or { ok: false, message }.
  // ElevenLabs counts speech to text in the same credits as voices ("characters").
  function credits(apiKey) {
    return new Promise(function (resolve) {
      if (!apiKey) return resolve({ ok: false, message: "no key" });
      var req = https.request({ hostname: "api.elevenlabs.io", path: "/v1/user/subscription", method: "GET", headers: { "xi-api-key": apiKey } }, function (res) {
        var body = "";
        res.setEncoding("utf8");
        res.on("data", function (c) { body += c; });
        res.on("end", function () {
          var json = null;
          try { json = JSON.parse(body); } catch (e) { /* not JSON */ }
          if (res.statusCode !== 200 || !json) {
            var d = json && json.detail || {};
            var noPerm = d.status === "missing_permissions" || /permission/i.test(d.message || "");
            return resolve({ ok: false, message: noPerm ? "this key can't read the plan (turn on User › Read for the key)" : "ElevenLabs said " + res.statusCode });
          }
          var limit = Number(json.character_limit) || 0;
          var used = Number(json.character_count) || 0;
          resolve({ ok: true, left: Math.max(0, limit - used), limit: limit, tier: json.tier || "",
            resetsAt: json.next_character_count_reset_unix ? json.next_character_count_reset_unix * 1000 : 0 });
        });
      });
      req.setTimeout(15000, function () { req.destroy(new Error("timeout")); });
      req.on("error", function (e) { resolve({ ok: false, message: "couldn't reach ElevenLabs (" + e.message + ")" }); });
      req.end();
    });
  }

  function encodeMp3(ffmpeg, wav, out) {
    return new Promise(function (resolve, reject) {
      var p = childProcess.spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-threads", "0", "-i", wav,
        "-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k", out], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
      var err = "";
      p.stderr.on("data", function (c) { err += c; });
      p.on("error", reject);
      p.on("close", function (code) { code === 0 ? resolve(out) : reject(new Error("ffmpeg could not encode audio: " + err.trim())); });
    });
  }

  function multipart(fields, file) {
    var boundary = "----sce" + crypto.randomBytes(12).toString("hex");
    var chunks = [];
    Object.keys(fields).forEach(function (k) {
      chunks.push(Buffer.from("--" + boundary + "\r\nContent-Disposition: form-data; name=\"" + k + "\"\r\n\r\n" + fields[k] + "\r\n"));
    });
    chunks.push(Buffer.from("--" + boundary + "\r\nContent-Disposition: form-data; name=\"file\"; filename=\"" + file.name +
      "\"\r\nContent-Type: " + file.type + "\r\n\r\n"));
    chunks.push(file.data);
    chunks.push(Buffer.from("\r\n--" + boundary + "--\r\n"));
    return { body: Buffer.concat(chunks), type: "multipart/form-data; boundary=" + boundary };
  }

  function post(apiKey, form) {
    return new Promise(function (resolve, reject) {
      var req = https.request({
        hostname: "api.elevenlabs.io", path: "/v1/speech-to-text", method: "POST",
        headers: { "xi-api-key": apiKey, "content-type": form.type, "content-length": form.body.length }
      }, function (res) {
        var body = "";
        res.setEncoding("utf8");
        res.on("data", function (c) { body += c; });
        res.on("end", function () {
          var json = null;
          try { json = JSON.parse(body); } catch (e) { /* not JSON */ }
          if (res.statusCode !== 200) return reject(apiError(res.statusCode, json && json.detail, body));
          resolve(json);
        });
      });
      req.setTimeout(30 * 60000, function () { req.destroy(new Error("it took longer than 30 minutes")); });
      req.on("error", function (e) { reject(netError(e)); });
      req.end(form.body);
    });
  }

  // prep: from SCEAnalyze.prepareAudio. Resolves [{ start, end, text, speaker }], cached per sequence audio.
  // language: "en" or "ar" pins the language (Captions asks him); "mix" or nothing lets ElevenLabs
  // hear each word in its own language.
  function transcribe(prep, apiKey, onStep, language) {
    if (!apiKey) return Promise.reject(new Error("There's no ElevenLabs key yet. Add one in Settings (gear icon)."));
    var code = { en: "eng", ar: "ara" }[language] || "";
    var cacheFile = path.join(prep.cacheDir, "elevenlabs-" + MODEL + (code ? "-" + code : "") + ".json");
    try { return Promise.resolve(JSON.parse(fs.readFileSync(cacheFile, "utf8"))); } catch (e) { /* not cached */ }
    var mp3 = path.join(prep.jobDir, "speech.mp3");
    onStep("Compressing audio for ElevenLabs…", "compress");
    return encodeMp3(prep.ffmpeg, prep.speechWav, mp3).then(function () {
      var mb = fs.statSync(mp3).size / 1048576;
      onStep("ElevenLabs is transcribing (" + mb.toFixed(1) + " MB)…", "transcribe");
      var fields = { model_id: MODEL, timestamps_granularity: "word", tag_audio_events: "false", diarize: "true" };
      if (code) fields.language_code = code;
      return post(apiKey, multipart(fields, { name: "speech.mp3", type: "audio/mpeg", data: fs.readFileSync(mp3) }));
    }).then(function (json) {
      var duration = prep.sequence.duration;
      var words = (json.words || []).filter(function (w) { return w.type === "word" && String(w.text).trim(); }).map(function (w) {
        return { start: Math.max(0, Math.min(Number(w.start) || 0, duration)), end: Math.min(Number(w.end) || 0, duration),
          text: String(w.text).trim(), speaker: w.speaker_id || null };
      });
      fs.writeFileSync(cacheFile, JSON.stringify(words));
      return words;
    });
  }

  // A quarter second of silence: the smallest real request, so Test proves the key can transcribe.
  function silenceWav() {
    var samples = 4000;
    var h = Buffer.alloc(44);
    h.write("RIFF", 0); h.writeUInt32LE(36 + samples * 2, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16);
    h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28);
    h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(samples * 2, 40);
    return Buffer.concat([h, Buffer.alloc(samples * 2)]);
  }

  function testKey(apiKey) {
    return post(apiKey, multipart({ model_id: MODEL }, { name: "silence.wav", type: "audio/wav", data: silenceWav() })).then(
      function () { return { ok: true }; },
      function (err) { return { ok: false, message: err.message }; });
  }

  // A short recording (a voice command) to plain text, any language. type: the file's MIME type.
  function transcribeFile(file, type, apiKey) {
    if (!apiKey) return Promise.reject(new Error("There's no ElevenLabs key yet. Add one in Settings (gear icon)."));
    return post(apiKey, multipart({ model_id: MODEL, tag_audio_events: "false" },
      { name: path.basename(file), type: type, data: fs.readFileSync(file) })).then(function (json) {
      return String(json.text || "").trim();
    });
  }

  var api = { transcribe: transcribe, transcribeFile: transcribeFile, testKey: testKey, credits: credits, MODEL: MODEL, _internal: { apiError: apiError } };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEElevenLabs = api;
})(typeof window !== "undefined" ? window : null);
