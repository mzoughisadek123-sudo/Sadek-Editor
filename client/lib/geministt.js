// Gemini speech to text, with the Gemini key from Settings (free in Google AI Studio). Used when
// ElevenLabs has no credits, for Arabic and anything Adobe Podcast can't do.
// The sequence audio is compressed to MP3, cut into 4-minute pieces (Gemini's timings drift on
// long files and long answers get cut off), each piece uploaded with the Files API and transcribed
// word by word as JSON, then the pieces are joined with their offsets. Cached per sequence audio.
(function (root) {
  var childProcess = require("child_process");
  var fs = require("fs");
  var https = require("https");
  var path = require("path");

  var MODEL = "gemini-3.6-flash";
  var PIECE = 240;        // seconds of audio per request
  var OVERLAP = 2;        // seconds shared by neighbouring pieces, so no word is cut in half
  var HOST = "generativelanguage.googleapis.com";

  function request(opts, body) {
    return new Promise(function (resolve, reject) {
      var req = https.request(opts, function (res) {
        var chunks = [];
        res.on("data", function (c) { chunks.push(c); });
        res.on("end", function () {
          var text = Buffer.concat(chunks).toString("utf8");
          var json = null;
          try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
          resolve({ status: res.statusCode, headers: res.headers, json: json, text: text });
        });
      });
      req.setTimeout(10 * 60000, function () { req.destroy(new Error("Gemini took longer than 10 minutes")); });
      req.on("error", function (e) { reject(new Error("Couldn't reach Gemini (" + e.message + "). Check the internet connection.")); });
      req.end(body);
    });
  }

  function apiError(r) {
    var msg = (r.json && r.json.error && r.json.error.message) || r.text.slice(0, 200);
    if (r.status === 429) return new Error("Gemini's free limit is reached for now (" + msg.split(".")[0] + "). Try again in a minute.");
    if (r.status === 400 && /API key/i.test(msg)) return new Error("Gemini refused the key. Check it in Settings.");
    return new Error("Gemini " + r.status + ": " + msg);
  }

  function mp3Piece(ffmpeg, wav, start, len, out) {
    return new Promise(function (resolve, reject) {
      var p = childProcess.spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(start), "-t", String(len), "-i", wav,
        "-ac", "1", "-c:a", "libmp3lame", "-b:a", "48k", out], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
      var err = "";
      p.stderr.on("data", function (c) { err += c; });
      p.on("error", reject);
      p.on("close", function (code) { code === 0 ? resolve(out) : reject(new Error("ffmpeg could not cut the audio: " + err.trim())); });
    });
  }

  // Files API, resumable upload in two calls. Resolves the file resource once Gemini can read it.
  function upload(key, file) {
    var data = fs.readFileSync(file);
    return request({ hostname: HOST, path: "/upload/v1beta/files", method: "POST", headers: {
      "x-goog-api-key": key, "X-Goog-Upload-Protocol": "resumable", "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(data.length), "X-Goog-Upload-Header-Content-Type": "audio/mpeg",
      "content-type": "application/json" } }, JSON.stringify({ file: { display_name: path.basename(file) } })).then(function (r) {
      var url = r.headers["x-goog-upload-url"];
      if (!url) throw apiError(r);
      var u = new URL(url);
      return request({ hostname: u.hostname, path: u.pathname + u.search, method: "POST", headers: {
        "x-goog-api-key": key, "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize",
        "content-length": data.length } }, data);
    }).then(function (r) {
      var f = r.json && r.json.file;
      if (!f) throw apiError(r);
      return waitActive(key, f, 0);
    });
  }

  function waitActive(key, f, n) {
    if (!f.state || f.state === "ACTIVE") return Promise.resolve(f);
    if (f.state === "FAILED" || n > 60) return Promise.reject(new Error("Gemini couldn't read the uploaded audio."));
    return new Promise(function (r) { setTimeout(r, 1000); }).then(function () {
      return request({ hostname: HOST, path: "/v1beta/" + f.name, method: "GET", headers: { "x-goog-api-key": key } });
    }).then(function (r) { return waitActive(key, r.json || f, n + 1); });
  }

  function forget(key, f) {
    request({ hostname: HOST, path: "/v1beta/" + f.name, method: "DELETE", headers: { "x-goog-api-key": key } }).catch(function () {});
  }

  function prompt(language) {
    return "Transcribe this audio word for word, exactly as spoken, in the language it is spoken in" +
      (language === "ar" ? " (Arabic in Arabic script; English words that are spoken in English stay in English)"
        : language === "mix" ? " (it mixes Arabic and English: write each word in the script of the language it is spoken in, Arabic words in Arabic script and English words in English)"
        : language === "en" ? " (English)" : "") +
      ". Keep fillers, repeats and false starts (um, uh, يعني, اه); don't correct, summarise or translate anything. " +
      "Give every single word with its start and end time in seconds from the beginning of this audio, to the hundredth of a second. " +
      "Times must follow the audio closely: a word starts when the voice starts saying it. Leave silences out. " +
      "Answer only with JSON: {\"words\":[{\"w\":\"word\",\"s\":0.00,\"e\":0.00}]}. If nobody speaks, answer {\"words\":[]}.";
  }

  // Busy (503) or over the per-minute limit (429): wait and try again, moving to the backup models.
  var MODELS = [MODEL, "gemini-3.5-flash", "gemini-3.8-flash"];
  function generate(key, f, language, tries) {
    var model = MODELS[Math.min(Math.floor(tries / 2), MODELS.length - 1)];
    var config = { responseMimeType: "application/json", temperature: 0, maxOutputTokens: 32768 };
    if (model === MODEL) config.thinkingConfig = { thinkingLevel: "minimal" };
    var body = { contents: [{ role: "user", parts: [{ file_data: { mime_type: "audio/mpeg", file_uri: f.uri } }, { text: prompt(language) }] }], generationConfig: config };
    return request({ hostname: HOST, path: "/v1beta/models/" + model + ":generateContent", method: "POST",
      headers: { "x-goog-api-key": key, "content-type": "application/json" } }, JSON.stringify(body)).then(function (r) {
      if ((r.status === 429 || r.status >= 500) && tries < 6) {
        return new Promise(function (res) { setTimeout(res, r.status === 429 ? 20000 : 4000); }).then(function () { return generate(key, f, language, tries + 1); });
      }
      return r;
    });
  }

  // Gemini's answer -> its words, or null. It sometimes sends the bare list, or wraps it in ```json.
  // An answer that is cut off stays unreadable on purpose: half a transcript looks like a whole one.
  function readWords(text) {
    var parsed = null;
    try { parsed = JSON.parse(String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")); } catch (e) { return null; }
    if (Array.isArray(parsed) && parsed.length === 1 && parsed[0] && Array.isArray(parsed[0].words)) parsed = parsed[0];
    var list = Array.isArray(parsed) ? parsed : parsed && parsed.words;
    if (!Array.isArray(list)) return null;
    return list.every(function (w) { return w && typeof w === "object" && w.w !== undefined; }) ? list : null;
  }

  function transcribePiece(key, file, language, attempt) {
    return upload(key, file).then(function (f) {
      return generate(key, f, language, 0).then(function (r) {
        forget(key, f);
        if (r.status !== 200) throw apiError(r);
        var cand = r.json.candidates && r.json.candidates[0];
        var text = cand && cand.content && (cand.content.parts || []).map(function (p) { return p.text || ""; }).join("");
        var parsed = readWords(text);
        if (!parsed) {
          if (attempt < 2) return transcribePiece(key, file, language, attempt + 1);
          throw new Error("Gemini's answer couldn't be read" + (cand && cand.finishReason ? " (" + cand.finishReason + ")" : "") + ".");
        }
        return parsed;
      });
    });
  }

  // ---- timing: Gemini's words are right but its clock skips pauses (about 20% short, varying),
  // so each word takes the time of the matching word whisper heard on the GPU. ----
  function norm(s) {
    return String(s).toLowerCase()
      .replace(/[ً-ٰٟـ]/g, "")            // Arabic diacritics, tatweel
      .replace(/[آأإٱ]/g, "ا")        // alef forms
      .replace(/ة/g, "ه").replace(/ى/g, "ي") // taa marbuta, alef maqsura
      .replace(/[^\p{L}\p{N}]/gu, "");
  }
  function similar(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    var m = a.length, n = b.length, prev = [], cur, i, j;
    for (j = 0; j <= n; j++) prev[j] = j;
    for (i = 1; i <= m; i++) {
      cur = [i];
      for (j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return 1 - prev[n] / Math.max(m, n);
  }

  // Global alignment (Needleman-Wunsch in a band around the diagonal). Returns, for each Gemini
  // word, the index of its whisper word or -1.
  function align(g, w) {
    var n = g.length, m = w.length;
    var band = Math.max(60, Math.ceil(Math.abs(n - m) + 0.15 * Math.max(n, m)));
    var GAP = -0.4;
    var score = [], move = [];
    var gn = g.map(function (x) { return norm(x.text); }), wn = w.map(function (x) { return norm(x.text); });
    function center(i) { return Math.round(i * m / Math.max(1, n)); }
    for (var i = 0; i <= n; i++) {
      score[i] = {}; move[i] = {};
      var lo = Math.max(0, center(i) - band), hi = Math.min(m, center(i) + band);
      for (var j = lo; j <= hi; j++) {
        if (i === 0 && j === 0) { score[0][0] = 0; continue; }
        var best = -Infinity, how = 0, v;
        if (i > 0 && j > 0 && score[i - 1][j - 1] !== undefined) {
          var s = similar(gn[i - 1], wn[j - 1]);
          v = score[i - 1][j - 1] + (s >= 0.5 ? s : -0.6);
          if (v > best) { best = v; how = 1; }
        }
        if (i > 0 && score[i - 1][j] !== undefined && (v = score[i - 1][j] + GAP) > best) { best = v; how = 2; }
        if (j > 0 && score[i][j - 1] !== undefined && (v = score[i][j - 1] + GAP) > best) { best = v; how = 3; }
        if (best > -Infinity) { score[i][j] = best; move[i][j] = how; }
      }
    }
    var map = new Array(n).fill(-1);
    var ii = n, jj = m;
    if (score[n][m] === undefined) return map;
    while (ii > 0 || jj > 0) {
      var mv = move[ii][jj];
      if (mv === 1) { if (similar(gn[ii - 1], wn[jj - 1]) >= 0.5) map[ii - 1] = jj - 1; ii--; jj--; }
      else if (mv === 2) ii--;
      else if (mv === 3) jj--;
      else break;
    }
    return map;
  }

  // Gemini words with whisper times. Unmatched Gemini words share the time between their matched
  // neighbours (by length), over the whisper words heard in that stretch.
  function retime(g, w, duration) {
    var map = align(g, w);
    var out = g.map(function (x, i) { return map[i] >= 0 ? { start: w[map[i]].start, end: w[map[i]].end, text: x.text, speaker: null } : null; });
    var i = 0;
    while (i < g.length) {
      if (out[i]) { i++; continue; }
      var a = i - 1, b = i;
      while (b < g.length && !out[b]) b++;
      var from = a >= 0 ? out[a].end : 0;
      var to = b < g.length ? out[b].start : duration;
      // The whisper words between the anchors mark where the speech actually is.
      var wa = a >= 0 ? map[a] + 1 : 0, wb = b < g.length ? map[b] - 1 : w.length - 1;
      if (wb >= wa && w[wa] && w[wb]) { from = Math.max(from, w[wa].start); to = Math.min(to, w[wb].end); }
      if (to - from < 0.05) to = from + 0.05 * (b - i);
      var lens = g.slice(i, b).map(function (x) { return Math.max(1, norm(x.text).length); });
      var total = lens.reduce(function (s, x) { return s + x; }, 0);
      var t = from;
      for (var k = i; k < b; k++) {
        var len = (to - from) * lens[k - i] / total;
        out[k] = { start: t, end: t + len, text: g[k].text, speaker: null };
        t += len;
      }
      i = b;
    }
    return { words: out, matched: map.filter(function (x) { return x >= 0; }).length };
  }

  function whisperTimes(prep, settings, language, onStep) {
    var A = root && root.SCEAnalyze;
    if (!A) return Promise.resolve(null);
    var wl = language === "mix" ? "ar" : (language || "auto");   // whisper hears one language per file; Arabic carries the timing for a mix
    var cacheFile = path.join(prep.cacheDir, "whisper-times-" + wl + ".json");
    try { return Promise.resolve(JSON.parse(fs.readFileSync(cacheFile, "utf8"))); } catch (e) { /* not cached */ }
    var cli = A._internal.findWhisperCli(settings);
    var dir = path.join(require("os").homedir(), "whisper-models");
    var model = ["ggml-large-v3-turbo.bin", "ggml-large-v3.bin", "ggml-medium.bin", "ggml-small.bin", "ggml-base.bin"]
      .map(function (m) { return path.join(dir, m); }).filter(function (p) { return fs.existsSync(p); })[0];
    if (!cli || !model) return Promise.resolve(null);
    onStep("Timing every word on your GPU…", "gemini");
    return A._internal.transcribeWithCli(cli, model, prep.speechWav, path.join(prep.jobDir, "whisper-times"), prep.sequence.duration, wl)
      .then(function (words) { fs.writeFileSync(cacheFile, JSON.stringify(words)); return words; });
  }

  // prep: from SCEAnalyze.prepareAudio. language: "ar", "en"… or null. Resolves [{ start, end, text, speaker }].
  // settings: for whisper's location. The words come from Gemini, their times from whisper.
  function transcribeTimed(prep, key, language, settings, onStep) {
    var timedFile = path.join(prep.cacheDir, "gemini-timed-" + (language || "auto") + ".json");
    try { return Promise.resolve(JSON.parse(fs.readFileSync(timedFile, "utf8"))); } catch (e) { /* not cached */ }
    return transcribe(prep, key, language, onStep).then(function (g) {
      return whisperTimes(prep, settings, language, onStep).then(function (w) {
        if (!w || !w.length) return g;   // no whisper: Gemini's own (rougher) times
        var r = retime(g, w, prep.sequence.duration);
        fs.writeFileSync(timedFile, JSON.stringify(r.words));
        return r.words;
      });
    });
  }

  function transcribe(prep, key, language, onStep) {
    if (!key) return Promise.reject(new Error("There's no Gemini key. Add one in Settings (free at aistudio.google.com/apikey)."));
    var cacheFile = path.join(prep.cacheDir, "gemini-" + MODEL + "-" + (language || "auto") + ".json");
    try { return Promise.resolve(JSON.parse(fs.readFileSync(cacheFile, "utf8"))); } catch (e) { /* not cached */ }
    var duration = Number(prep.sequence && prep.sequence.duration) || 0;
    if (!duration) return Promise.reject(new Error("The sequence length is unknown."));
    var starts = [];
    for (var t = 0; t < duration; t += PIECE) starts.push(t);
    var all = [];
    var chain = Promise.resolve();
    starts.forEach(function (start, i) {
      chain = chain.then(function () {
        onStep("Gemini is transcribing " + (starts.length > 1 ? "part " + (i + 1) + " of " + starts.length : "the audio") + "…", "gemini", i / starts.length);
        var len = Math.min(PIECE + OVERLAP, duration - start);
        var file = path.join(prep.jobDir, "gemini-" + i + ".mp3");
        return mp3Piece(prep.ffmpeg, prep.speechWav, start, len, file).then(function () {
          return transcribePiece(key, file, language, 0);
        }).then(function (words) {
          // Words in the overlap belong to the next piece (it hears them from the start).
          var keepUntil = i < starts.length - 1 ? PIECE : Infinity;
          words.forEach(function (w) {
            var s = Number(w.s), e = Number(w.e);
            var text = String(w.w || "").trim();
            if (!text || !isFinite(s)) return;
            if (s >= keepUntil) return;
            if (!isFinite(e) || e < s) e = s + 0.2;
            all.push({ start: Math.max(0, Math.min(start + s, duration)), end: Math.min(start + e, duration), text: text, speaker: null });
          });
        });
      });
    });
    return chain.then(function () {
      all.sort(function (a, b) { return a.start - b.start; });
      if (!all.length) throw new Error("Gemini heard no speech in this audio.");
      fs.writeFileSync(cacheFile, JSON.stringify(all));
      return all;
    });
  }

  var api = { transcribe: transcribeTimed, geminiOnly: transcribe, _internal: { readWords: readWords, align: align, retime: retime, norm: norm }, MODEL: MODEL };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEGeminiSTT = api;
})(typeof window !== "undefined" ? window : null);
