// Speech to text in the cloud, in the order Settings › Speech to text asks for:
//   auto    ElevenLabs (when it has a key and credits); otherwise Arabic → Gemini and
//           everything else → Adobe Podcast, then Gemini; whisper when none of them can
//   adobe   the same without ElevenLabs
//   whisper whisper only (this file does nothing; callers run whisper themselves)
// Adobe Podcast (enhance/transcribe.js) runs in the same hidden Brave as Improve Audio. Gemini
// (lib/geministt.js) uses the free Gemini key from Settings for the words and whisper for their
// timing. Adobe doesn't transcribe Arabic, so before either runs, whisper checks the language on
// three 10 s samples (a couple of seconds on the GPU).
(function (root) {
  var fs = require("fs");
  var os = require("os");
  var path = require("path");

  var LABEL = { eleven: "ElevenLabs", adobe: "Adobe Podcast", gemini: "Gemini" };

  function hasNode() { return !!(root && root.SCETools && root.SCETools.whereNode() && root.SCEEnhance); }
  function geminiEnabled(settings) { return settings.geminiStt !== false && !!(settings.geminiKey || "").trim() && !!(root && root.SCEGeminiSTT); }

  // What could run, in order (for the status line and the progress stages).
  function engines(settings) {
    var mode = settings.transcriber || "auto";
    if (mode === "whisper") return [];
    var list = [];
    var C = root && root.SCEClaude;
    if (mode === "auto" && C && C.sttKey(settings) && root.SCEElevenLabs) list.push("eleven");
    if (hasNode()) list.push("adobe");
    if (geminiEnabled(settings)) list.push("gemini");
    return list;
  }

  // Language code of the speech ("ar", "en", …) by whisper on three samples; null when unknown.
  function detectLanguage(prep, settings) {
    var cache = path.join(prep.cacheDir, "language.txt");
    try { var hit = fs.readFileSync(cache, "utf8").trim(); if (hit) return Promise.resolve(hit); } catch (e) { /* not yet */ }
    var A = root && root.SCEAnalyze;
    var cli = A && A._internal.findWhisperCli(settings);
    var dir = path.join(os.homedir(), "whisper-models");
    var model = ["ggml-large-v3-turbo.bin", "ggml-large-v3.bin", "ggml-medium.bin", "ggml-small.bin", "ggml-base.bin"]
      .map(function (m) { return path.join(dir, m); }).filter(function (p) { return fs.existsSync(p); })[0];
    if (!cli || !model || !prep.ffmpeg) return Promise.resolve(null);
    var d = Number(prep.sequence && prep.sequence.duration) || 0;
    var sample = path.join(prep.jobDir, "language-sample.wav");
    var args = ["-hide_banner", "-loglevel", "error", "-y"];
    if (d > 45) {
      [0.2, 0.5, 0.8].forEach(function (f) { args.push("-ss", (d * f).toFixed(2), "-t", "10", "-i", prep.speechWav); });
      args.push("-filter_complex", "[0:a][1:a][2:a]concat=n=3:v=0:a=1");
    } else args.push("-t", "30", "-i", prep.speechWav);
    args.push("-ac", "1", "-ar", "16000", sample);
    return A._internal.run(prep.ffmpeg, args, 60000).then(function () {
      return A._internal.run(cli, ["-m", model, "-f", sample, "-l", "auto", "-dl"], 120000);
    }).then(function (stderr) {
      var m = String(stderr).match(/auto-detected language:\s*([a-z]{2,3})/i);
      var lang = m ? m[1].toLowerCase() : null;
      if (lang) { try { fs.writeFileSync(cache, lang); } catch (e) { /* asked again next time */ } }
      return lang;
    }).catch(function () { return null; });
  }

  // Runs one of the Brave runners and resolves its final JSON line.
  function runner(script, prep, out, onStep, stage) {
    var run = root.SCEEnhance.runEnhancer(root.SCETools.whereNode(), prep.speechWav, out, prep.sequence.duration || 600, function (msg) {
      if (msg.text) onStep(msg.text + "…", stage);
    }, script);
    return run.promise;
  }

  // prep: from SCEAnalyze.prepareAudio. Each resolves the words, cached per sequence audio.
  function adobeWords(prep, onStep) {
    var cacheFile = path.join(prep.cacheDir, "adobe-podcast.json");
    var noFile = path.join(prep.cacheDir, "adobe-podcast.unsupported");
    try { return Promise.resolve(JSON.parse(fs.readFileSync(cacheFile, "utf8"))); } catch (e) { /* not cached */ }
    if (fs.existsSync(noFile)) return Promise.reject(new Error(fs.readFileSync(noFile, "utf8")));
    var out = path.join(prep.jobDir, "adobe-words.json");
    onStep("Opening Adobe Podcast…", "adobe");
    return runner("transcribe.js", prep, out, onStep, "adobe").then(function () {
      var words = JSON.parse(fs.readFileSync(out, "utf8"));
      fs.writeFileSync(cacheFile, JSON.stringify(words));
      return words;
    }, function (err) {
      if (err.unsupported) { try { fs.writeFileSync(noFile, err.message); } catch (e) { /* retried next time */ } }
      throw err;
    });
  }

  function geminiWords(prep, settings, language, onStep) {
    onStep("Gemini is transcribing…", "adobe");
    return root.SCEGeminiSTT.transcribe(prep, (settings.geminiKey || "").trim(), language, settings, onStep);
  }

  // Resolves { words, engine, notes: [why earlier ones failed], language }.
  // Rejects (err.notes) when no cloud service could do it: the caller runs whisper.
  // chosen: "en", "ar" or "mix" when he picked the language (Captions asks); otherwise whisper guesses it
  // (French captions leave it to the guess: the speech can be French or English).
  function cloudWords(prep, settings, onStep, chosen) {
    var list = engines(settings);
    var notes = [];
    var language = chosen || null;
    var C = root.SCEClaude;
    function done(engine) { return function (words) { return { words: words, engine: LABEL[engine], notes: notes, language: language }; }; }
    function giveUp() {
      var e = new Error(notes.length ? notes.join(" ") : (C ? C.sttReason(settings) : "No speech-to-text service is set up."));
      e.notes = notes;
      e.language = language;   // whisper takes over in the language that was heard, not always English
      return Promise.reject(e);
    }
    function others() {
      var rest = list.filter(function (x) { return x !== "eleven"; });
      if (!rest.length) return giveUp();
      if (!chosen) onStep("Checking the language…", "adobe");
      return (chosen ? Promise.resolve(chosen) : detectLanguage(prep, settings)).then(function (lang) {
        language = lang;
        // Adobe Podcast only for English; Arabic and Arabic + English go to Gemini.
        var arabic = lang === "ar" || lang === "mix";
        // Adobe can't do Arabic; Gemini can do anything, so it is last for other languages.
        var order = arabic ? rest.filter(function (x) { return x === "gemini"; }) : rest.slice();
        // French (and any other non-English speech): Gemini first, it hears every language well.
        if (!arabic && lang && lang !== "en" && order.indexOf("gemini") > 0) order = ["gemini"].concat(order.filter(function (x) { return x !== "gemini"; }));
        if (arabic && !order.length) notes.push("This one is in Arabic, which Adobe Podcast can't transcribe (add a Gemini key in Settings).");
        function next(i) {
          if (i >= order.length) {
            return giveUp();
          }
          var run = order[i] === "gemini" ? geminiWords(prep, settings, language || (arabic ? "ar" : null), onStep) : adobeWords(prep, onStep);
          return run.then(done(order[i]), function (err) {
            notes.push(LABEL[order[i]] + ": " + err.message);
            return next(i + 1);
          });
        }
        return next(0);
      });
    }
    if (list[0] === "eleven") {
      return root.SCEElevenLabs.transcribe(prep, C.sttKey(settings), onStep, chosen).then(done("eleven"), function (err) {
        notes.push("ElevenLabs: " + err.message);
        return others();
      });
    }
    return others();
  }

  var api = { engines: engines, cloudWords: cloudWords, detectLanguage: detectLanguage, geminiEnabled: geminiEnabled, LABEL: LABEL };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEAdobeTx = api;
})(typeof window !== "undefined" ? window : null);
