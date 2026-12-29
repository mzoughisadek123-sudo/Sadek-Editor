// Listens to the sequence for Rough cut, Music and chat: mixed audio + word-level transcript + silences.
// Words come from ElevenLabs when its key is set, otherwise whisper.cpp when installed (verbatim,
// precise word timing on the GPU), otherwise ffmpeg's built-in whisper filter.
(function (root) {
  var childProcess = require("child_process");
  var fs = require("fs");
  var os = require("os");
  var path = require("path");

  var MIN_SILENCE = 0.6;      // seconds; matches the rough-cut rule
  var CPUS = (os.cpus() || []).length || 8;   // whisper threads (was used but never defined)
  var WAV_PRESET = "MediaIO/systempresets/3F3F3F3F_57415645/Waveform Audio 48kHz 16-bit.epr";

  function whereExe(name) {
    try {
      var out = childProcess.execFileSync("where", [name], { encoding: "utf8", windowsHide: true });
      var hit = out.split(/\r?\n/).filter(function (l) { return /\.exe$/i.test(l.trim()); })[0];
      return hit ? hit.trim() : null;
    } catch (e) {
      return null;
    }
  }

  function findWhisperModel(settings) {
    if (settings.whisperModel && fs.existsSync(settings.whisperModel)) return settings.whisperModel;
    var dir = path.join(os.homedir(), "whisper-models");
    var preferred = path.join(dir, "ggml-base.en.bin");
    if (fs.existsSync(preferred)) return preferred;
    try {
      var any = fs.readdirSync(dir).filter(function (f) { return /^ggml-.*\.bin$/.test(f); })[0];
      return any ? path.join(dir, any) : null;
    } catch (e) {
      return null;
    }
  }

  // The CEP engine runs from <Premiere>\CEPHtmlEngine\, which locates Premiere's own presets.
  function findWavPreset() {
    var fromEngine = path.join(path.dirname(path.dirname(process.execPath)), WAV_PRESET);
    if (fs.existsSync(fromEngine)) return fromEngine;
    var adobe = "C:\\Program Files\\Adobe";
    try {
      var dirs = fs.readdirSync(adobe).filter(function (d) { return /^Adobe Premiere Pro/.test(d); }).sort().reverse();
      for (var i = 0; i < dirs.length; i++) {
        var p = path.join(adobe, dirs[i], WAV_PRESET);
        if (fs.existsSync(p)) return p;
      }
    } catch (e) { /* fall through */ }
    return null;
  }

  // Path as an ffmpeg filter option value: forward slashes, escaped colon, quoted.
  function filterPath(p) {
    return "'" + p.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "'\\''") + "'";
  }

  // Runs a tool and resolves with its stderr (ffmpeg reports there). stdin and stdout are not
  // connected: whisper-cli prints its transcript to stdout, and an unread pipe blocks it forever.
  // timeoutMs stops a run that hangs instead of waiting indefinitely.
  function run(exe, args, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var proc = childProcess.spawn(exe, args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
      var stderr = "";
      var timer = timeoutMs ? setTimeout(function () {
        proc.kill();
        reject(new Error(path.basename(exe) + " took longer than " + Math.round(timeoutMs / 1000) + "s and was stopped."));
      }, timeoutMs) : null;
      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", function (c) {
        stderr += c;
        if (stderr.length > 200000) stderr = stderr.slice(-100000);  // keep only the tail of chatty logs
      });
      proc.on("error", function (err) { clearTimeout(timer); reject(err); });
      proc.on("close", function (code) {
        clearTimeout(timer);
        if (code === 0) resolve(stderr);
        else reject(new Error(path.basename(exe) + " failed (" + code + "): " + stderr.trim().split("\n").slice(-3).join(" ")));
      });
    });
  }

  function evalHost(cs, call) {
    return cs.evalScript(call).then(function (raw) {
      var result = JSON.parse(raw);
      if (result && result.error) throw new Error(result.error);
      return result;
    });
  }

  function normalizeWord(text) {
    return text.toLowerCase().replace(/[^a-z0-9']/g, "");
  }

  // whisper emits one JSON object per line with millisecond times. Words at chunk boundaries can
  // repeat; the later chunk heard more context, so its version wins.
  function parseWords(file, duration) {
    var words = [];
    fs.readFileSync(file, "utf8").split(/\r?\n/).forEach(function (line) {
      if (!line.trim()) return;
      var w;
      try { w = JSON.parse(line); } catch (e) { return; }
      var text = String(w.text || "").trim();
      if (!text) return;
      var word = {
        start: Math.min(w.start / 1000, duration),
        end: Math.min(w.end / 1000, duration),
        text: text
      };
      var prev = words[words.length - 1];
      if (prev && word.start < prev.end - 0.02 && normalizeWord(prev.text) === normalizeWord(word.text)) {
        words[words.length - 1] = word;
      } else {
        words.push(word);
      }
    });
    return words;
  }

  function parseSilences(stderr, duration) {
    var silences = [];
    var start = null;
    stderr.split(/\r?\n/).forEach(function (line) {
      var s = line.match(/silence_start: (-?[\d.]+)/);
      var e = line.match(/silence_end: ([\d.]+)/);
      if (s) start = Math.max(0, parseFloat(s[1]));
      if (e && start !== null) {
        silences.push({ start: start, end: parseFloat(e[1]) });
        start = null;
      }
    });
    if (start !== null && duration - start >= MIN_SILENCE) silences.push({ start: start, end: duration });
    return silences;
  }

  // Phrases for the prompt: break on sentence ends, pauses, or length.
  function buildSegments(words) {
    var segments = [];
    var current = null;
    words.forEach(function (w, i) {
      var gap = current ? w.start - current.end : 0;
      if (!current || gap > MIN_SILENCE || current.count >= 20) {
        current = { start: w.start, end: w.end, text: w.text, count: 1 };
        segments.push(current);
      } else {
        current.end = w.end;
        current.text += " " + w.text;
        current.count++;
      }
      if (/[.?!؟]$/.test(w.text)) current = null;
    });
    return segments.map(function (s) { return { start: s.start, end: s.end, text: s.text }; });
  }

  var CACHE_ROOT = path.join(process.env.LOCALAPPDATA || os.tmpdir(), "SadekClaudeEditor", "cache");
  var CACHE_KEEP = 12;    // newest sequence fingerprints kept on disk
  var CACHE_VERSION = 2;  // bump when cached words change format

  // Identifies what the sequence sounds like: audio clips, their sources and timing, muted tracks.
  // Video-only edits (B-roll, captions) keep the same fingerprint, so the transcript is reused.
  function fingerprint(seq) {
    var parts = ["v" + CACHE_VERSION, seq.duration.toFixed(3), seq.fps.toFixed(3)];
    seq.tracks.forEach(function (tr) {
      if (tr.kind !== "audio") return;
      if (tr.muted) parts.push("m" + tr.index);
      tr.clips.forEach(function (c) {
        var stat = "";
        try { var s = fs.statSync(c.mediaPath); stat = s.size + "/" + Math.round(s.mtimeMs); } catch (e) { /* nested or offline */ }
        parts.push(tr.index + ":" + c.start.toFixed(3) + "-" + c.end.toFixed(3) + "@" + c.inPoint.toFixed(3) + ":" + (c.mediaPath || c.name) + ":" + stat);
      });
    });
    return require("crypto").createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 16);
  }

  function cacheDirFor(seq) {
    var dir = path.join(CACHE_ROOT, fingerprint(seq));
    fs.mkdirSync(dir, { recursive: true });
    try { fs.utimesSync(dir, new Date(), new Date()); } catch (e) { /* best effort */ }
    try {
      // Only the per-sequence folders: "sequences" holds every saved transcript and must stay.
      var dirs = fs.readdirSync(CACHE_ROOT).filter(function (d) { return /^[0-9a-f]{16}$/.test(d); }).map(function (d) {
        var p = path.join(CACHE_ROOT, d);
        return { p: p, t: fs.statSync(p).mtimeMs };
      }).sort(function (a, b) { return b.t - a.t; });
      dirs.slice(CACHE_KEEP).forEach(function (d) { fs.rmSync(d.p, { recursive: true, force: true }); });
    } catch (e) { /* best effort */ }
    return dir;
  }

  function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { return null; }
  }

  // Multilingual models (no ".en" suffix), best first; used where Arabic words must be heard.
  var MULTILINGUAL_MODELS = ["ggml-large-v3-turbo.bin", "ggml-large-v3.bin", "ggml-medium.bin", "ggml-small.bin", "ggml-base.bin"];

  function findMultilingualModel(settings) {
    if (settings.captionModel && fs.existsSync(settings.captionModel)) return settings.captionModel;
    var dir = path.join(os.homedir(), "whisper-models");
    for (var i = 0; i < MULTILINGUAL_MODELS.length; i++) {
      var p = path.join(dir, MULTILINGUAL_MODELS[i]);
      if (fs.existsSync(p)) return p;
    }
    return null;
  }

  // ---- whisper.cpp (preferred) -------------------------------------------------------------
  // Its CLI takes a prompt, and a disfluent example prompt makes whisper write the "um", "uh",
  // "like" and stutters ("I- I") it normally cleans away, so they can be cut. Its DTW token
  // timestamps, minus a measured constant lag, put word starts within ~70 ms (vs ~370 ms early
  // for ffmpeg's whisper filter in testing).
  var VERBATIM_PROMPT = "Umm, so, uh, I- I was like, you know, thinking... Hmm. Uh, yeah, so, like, I mean, um, basically.";
  var DTW_LAG = 0.18;
  var DTW_PRESETS = {
    "ggml-large-v3-turbo.bin": "large.v3.turbo", "ggml-large-v3.bin": "large.v3", "ggml-medium.bin": "medium",
    "ggml-medium.en.bin": "medium.en", "ggml-small.bin": "small", "ggml-small.en.bin": "small.en",
    "ggml-base.bin": "base", "ggml-base.en.bin": "base.en", "ggml-tiny.bin": "tiny", "ggml-tiny.en.bin": "tiny.en"
  };

  function findWhisperCli(settings) {
    var candidates = [settings.whisperCli,
      path.join(os.homedir(), "whisper-cpp", "cuda12", "Release", "whisper-cli.exe"),
      path.join(os.homedir(), "whisper-cpp", "bin", "Release", "whisper-cli.exe")];
    for (var i = 0; i < candidates.length; i++) {
      if (candidates[i] && fs.existsSync(candidates[i])) return candidates[i];
    }
    return null;
  }

  // lang: "en" unless given (Gemini's Arabic transcripts borrow whisper's Arabic word timings).
  function transcribeWithCli(cli, model, wav, outBase, duration, lang) {
    var args = ["-m", model, "-f", wav, "-l", lang || "en", "-ml", "1", "-sow", "-ojf", "-of", outBase, "-np"];
    if (!lang || lang === "en") args.push("--prompt", VERBATIM_PROMPT);
    args.push("-t", String(Math.min(8, Math.max(4, Math.floor(CPUS / 2)))));
    var preset = DTW_PRESETS[path.basename(model)];
    if (preset) args.push("-dtw", preset, "-nfa");   // DTW needs flash attention off
    // GPU runs ~10x real time; allow generously for CPU fallback before calling it stuck.
    return run(cli, args, 120000 + duration * 4000).then(function () { return parseCliWords(outBase + ".json", duration); });
  }

  // One whisper.cpp segment per word (-ml 1 -sow). Start: first real token's DTW time minus the
  // lag (falls back to token offsets); end: the next word's start, capped by this word's own span.
  function parseCliWords(file, duration) {
    var json = JSON.parse(fs.readFileSync(file, "utf8"));
    var raw = [];
    (json.transcription || []).forEach(function (seg) {
      var text = String(seg.text || "").trim();
      if (!text) return;
      var toks = (seg.tokens || []).filter(function (t) { return !/^\[_/.test(t.text) && String(t.text).trim(); });
      var real = toks.filter(function (t) { return /[A-Za-z0-9؀-ۿ]/.test(t.text); });
      var first = real[0] || toks[0];
      var last = real[real.length - 1] || toks[toks.length - 1];
      var hasDtw = first && first.t_dtw > 0 && last && last.t_dtw > 0;
      var start = hasDtw ? first.t_dtw / 100 - DTW_LAG : (first ? first.offsets.from : seg.offsets.from) / 1000;
      var spanEnd = hasDtw ? last.t_dtw / 100 - DTW_LAG + 0.15 : (last ? last.offsets.to : seg.offsets.to) / 1000;
      raw.push({ start: Math.max(0, start), spanEnd: spanEnd, text: text });
    });
    raw.sort(function (a, b) { return a.start - b.start; });
    return raw.map(function (w, i) {
      var next = raw[i + 1];
      var end = Math.min(next ? next.start : duration, Math.max(w.spanEnd, w.start + 0.08));
      return { start: Math.min(w.start, duration), end: Math.min(Math.max(end, w.start + 0.04), duration), text: w.text };
    });
  }

  // Reads the active sequence and gets its mix as 16 kHz mono speech audio. The audio is cached per
  // sequence fingerprint, so Rough cut, Captions and Music on an unchanged sequence skip
  // Premiere's (blocking) export entirely.
  function prepareAudio(cs, settings, tempRoot, prefix, onStep) {
    var ffmpeg = whereExe("ffmpeg");
    var preset = findWavPreset();
    if (!ffmpeg) return Promise.reject(new Error("ffmpeg was not found on PATH."));
    if (!preset) return Promise.reject(new Error("Premiere's WAV export preset was not found."));
    var jobDir = path.join(tempRoot, (prefix || "job") + "-" + Date.now());
    fs.mkdirSync(jobDir, { recursive: true });
    var prep = { jobDir: jobDir, ffmpeg: ffmpeg };

    onStep("Reading sequence…");
    return evalHost(cs, "sce_getSequenceInfo()").then(function (seq) {
      if (seq.duration <= 0) throw new Error("The active sequence is empty.");
      prep.sequence = seq;
      prep.cacheDir = cacheDirFor(seq);
      prep.speechWav = path.join(prep.cacheDir, "speech16k.wav");
      if (fs.existsSync(prep.speechWav)) {
        prep.cached = true;
        return prep;
      }
      var mixWav = path.join(jobDir, "mix.wav");
      onStep("Exporting sequence audio… (Premiere is busy until this finishes)", "export");
      // The file's size shows how far the export has got: 48 kHz, 16-bit stereo.
      var expected = seq.duration * 48000 * 4;
      var watch = setInterval(function () {
        try { onStep(null, "export", Math.min(0.98, fs.statSync(mixWav).size / expected)); } catch (e) { /* not started */ }
      }, 500);
      return evalHost(cs, "sce_exportSequenceAudio(" + JSON.stringify(mixWav) + "," + JSON.stringify(preset) + ")")
        .then(function () {
          clearInterval(watch);
          var tmp = prep.speechWav + ".part.wav";
          return run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-threads", "0", "-i", mixWav, "-ac", "1", "-ar", "16000", tmp])
            .then(function () {
              fs.renameSync(tmp, prep.speechWav);
              try { fs.unlinkSync(mixWav); } catch (e) { /* temp dir is cleared on close anyway */ }
              return prep;
            });
        }, function (err) {
          clearInterval(watch);
          throw err;
        });
    });
  }

  // Word-level transcript of prepared audio with one model, cached next to the audio.
  // lang: "en" (default), "ar" (Captions in Arabic or Arabic + English) or "auto" (French captions).
  function transcribeAudio(prep, settings, model, cli, outName, lang) {
    lang = lang || "en";
    var cacheFile = path.join(prep.cacheDir, "words-" + path.basename(model, ".bin") + (cli ? "-cli" : "-ff") + (lang !== "en" ? "-" + lang : "") + ".json");
    var cached = readJson(cacheFile);
    if (cached) return Promise.resolve(cached);
    var duration = prep.sequence.duration;
    // English with mixed-in Arabic: forcing "en" keeps the transcript in one script.
    var job = cli ? transcribeWithCli(cli, model, prep.speechWav, path.join(prep.jobDir, outName), duration, lang)
      : run(prep.ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", prep.speechWav, "-af",
        "whisper=model=" + filterPath(model) + ":language=" + lang + ":queue=20:max_len=1:format=json:destination=" + filterPath(path.join(prep.jobDir, outName + ".jsonl")),
        "-f", "null", "-"]).then(function () { return parseWords(path.join(prep.jobDir, outName + ".jsonl"), duration); });
    return job.then(function (words) {
      fs.writeFileSync(cacheFile, JSON.stringify(words));
      return words;
    });
  }

  // Reads the active sequence, renders its audio and transcribes it word by word.
  // options: { prefix, multilingual, secondPass } - multilingual picks a model that can hear Arabic
  // words; secondPass also runs the English model (at the same time, on the same GPU) and returns
  // its words as altWords. With whisper.cpp installed, every transcription uses the best model.
  function transcribeSequence(cs, settings, tempRoot, options, onStep, prepared) {
    var cli = findWhisperCli(settings);
    var model = options.multilingual || cli ? (findMultilingualModel(settings) || findWhisperModel(settings)) : findWhisperModel(settings);
    if (!model) return Promise.reject(new Error("No whisper model found in " + path.join(os.homedir(), "whisper-models") + "."));
    var getAudio = prepared ? Promise.resolve(prepared) : prepareAudio(cs, settings, tempRoot, options.prefix, onStep);
    return getAudio.then(function (prep) {
      var result = { jobDir: prep.jobDir, ffmpeg: prep.ffmpeg, speechWav: prep.speechWav, cacheDir: prep.cacheDir,
        sequence: prep.sequence, model: path.basename(model), verbatim: !!cli, cachedAudio: !!prep.cached };
      // French captions ("fr", "fren"): whisper finds out whether it's French or English speech.
      // heard: the language found in the speech itself (Rough cut, Full edit and chat don't ask him).
      var lang = options.lang === "ar" || options.lang === "mix" ? "ar" : options.lang === "fr" || options.lang === "fren" ? "auto" : options.heard || "en";
      if (/\.en\.bin$/i.test(model)) lang = "en";   // an English-only model can't do anything else
      // The second opinion is an English-only model: no use on Arabic.
      var second = options.secondPass && lang === "en" ? findWhisperModel(settings) : null;
      if (second === model) second = null;
      onStep(second ? "Transcribing with two models at once on GPU…" : "Transcribing word for word on GPU…", "whisper");
      return Promise.all([
        transcribeAudio(prep, settings, model, cli, "words", lang),
        // Second opinion from a different model: disagreements point at mishearings.
        second ? transcribeAudio(prep, settings, second, cli, "words-alt") : null
      ]).then(function (r) {
        result.words = r[0];
        if (r[1]) result.altWords = r[1];
        return result;
      });
    });
  }

  function detectSilences(prep) {
    var cacheFile = path.join(prep.cacheDir, "silences.json");
    var cached = readJson(cacheFile);
    if (cached) return Promise.resolve(cached);
    return run(prep.ffmpeg, ["-hide_banner", "-nostats", "-i", prep.speechWav, "-af",
      "silencedetect=noise=-35dB:d=" + MIN_SILENCE, "-f", "null", "-"]).then(function (stderr) {
      var s = parseSilences(stderr, prep.sequence.duration);
      fs.writeFileSync(cacheFile, JSON.stringify(s));
      return s;
    });
  }

  // ElevenLabs marks fast words and fillers shorter than they sound, which would leave the tail of a
  // cut "um" behind. Short words run on towards the next word, up to a realistic length.
  function fullLengthWords(words) {
    return words.map(function (w, i) {
      var next = words[i + 1];
      var end = Math.max(w.end, w.start + 0.2);
      return { start: w.start, end: next ? Math.max(w.end, Math.min(end, next.start)) : end, text: w.text, speaker: w.speaker };
    });
  }

  // ---- the "um" pass ----
  // Adobe Podcast (and often ElevenLabs) leave most "um", "uh" and "ah" out, and stretch the word
  // before over them, so Rough cut never sees them. whisper.cpp with the verbatim prompt writes them
  // down. Its fillers are added to the cloud words, and the word that was hiding each one is
  // shortened. A whisper filler right on the start of a real word, or next to a filler the cloud
  // already has, is skipped: cutting it would clip a word or cut the same "um" twice.
  var FILLER_RE = /^(u+h*m+|u+h+|a+h+m*|e+h+m*|e+r+m*|h+m+|m{2,})[,.!?…\-]*$/i;
  var FILLER_MAX = 0.9;

  function isFiller(w) { return FILLER_RE.test(String(w.text || "").trim()); }
  function normText(t) { return String(t || "").toLowerCase().replace(/[^\p{L}\p{N}']/gu, ""); }

  function mergeFillers(cloud, heard) {
    var words = cloud.map(function (w) { return { start: w.start, end: w.end, text: w.text, speaker: w.speaker }; });
    var added = 0;
    heard.forEach(function (f, k) {
      if (!isFiller(f)) return;
      // Its end: the next thing whisper heard, a real word starting after it, or FILLER_MAX.
      var nextHeard = heard[k + 1] ? heard[k + 1].start : Infinity;
      var start = Math.max(0, f.start - 0.03);
      if (words.some(function (w) { return isFiller(w) && w.end > start - 0.4 && w.start < f.end + 0.4; })) return;
      // A cloud word starting right on the filler. Usually that means the filler is really the start
      // of that word, so it's skipped. But Adobe and ElevenLabs also pull the next word's start back
      // over the "um" (the "um" then never gets cut): when whisper hears that same word again just
      // after its filler, the cloud word is early, so it moves to where whisper heard it.
      var onTop = words.filter(function (w) { return !isFiller(w) && w.start >= start - 0.1 && w.start <= start + 0.15; });
      var moved = onTop.length ? onTop.every(function (w) {
        var again = heard.slice(k + 1, k + 4).filter(function (h) { return normText(h.text) === normText(w.text) && h.start >= f.end - 0.05 && h.start - start < 1.5; })[0];
        if (!again) return false;
        w.moveTo = again.start - 0.04;
        return true;
      }) : true;
      if (!moved) { onTop.forEach(function (w) { delete w.moveTo; }); return; }
      onTop.forEach(function (w) { w.start = Math.max(w.start, w.moveTo); if (w.end < w.start + 0.08) w.end = w.start + 0.08; delete w.moveTo; });
      var nextCloud = words.filter(function (w) { return w.start > start + 0.1; }).map(function (w) { return w.start; });
      var end = Math.min(nextHeard, nextCloud.length ? Math.min.apply(null, nextCloud) : Infinity, start + FILLER_MAX);
      end = Math.max(end, f.end);
      if (end - start < 0.08) return;
      // The word that swallowed it ends where the filler starts.
      words.forEach(function (w) {
        if (w.start < start && w.end > start) w.end = start;
      });
      words.push({ start: start, end: end, text: String(f.text).trim(), speaker: null, heardBy: "whisper" });
      added++;
    });
    words.sort(function (a, b) { return a.start - b.start; });
    // The tail. Adobe ends an "um" about 0.34 s before the next word really starts (measured on his
    // recordings: 6 of 8), so a cut to Adobe's end left "mmm" in. Each filler now runs to where
    // whisper hears the next word begin, and that word starts there too.
    var norm = function (s) { return String(s || "").toLowerCase().replace(/[^\p{L}\p{N}']/gu, ""); };
    var tails = 0;
    words.forEach(function (w, i) {
      if (!isFiller(w)) return;
      var next = words.slice(i + 1).filter(function (x) { return !isFiller(x); })[0];
      if (!next || !norm(next.text)) return;
      var match = heard.filter(function (h) { return norm(h.text) === norm(next.text) && Math.abs(h.start - next.start) < 1.2; })
        .sort(function (p, q) { return Math.abs(p.start - next.start) - Math.abs(q.start - next.start); })[0];
      if (!match) return;
      var realStart = match.start - 0.04;
      if (realStart > w.end + 0.05 && realStart - w.end < 1.0) {
        w.end = realStart;
        next.start = Math.max(next.start, realStart);
        if (next.end < next.start + 0.08) next.end = next.start + 0.08;
        tails++;
      }
    });
    return { words: words, added: added, tails: tails };
  }

  // Resolves the cloud words with whisper's fillers added; English only (the verbatim prompt is
  // English), and never fails the analysis: without whisper it hands back the words unchanged.
  function addFillers(prep, settings, words, language, onStep) {
    var cli = findWhisperCli(settings);
    var model = findMultilingualModel(settings) || findWhisperModel(settings);
    if (settings.fillerPass === false || !cli || !model || language === "ar" || language === "mix") return Promise.resolve({ words: words, added: 0 });
    onStep("Listening again for every “um” and “uh” on your GPU…");
    return transcribeAudio(prep, settings, model, cli, "fillers", "en").then(function (heard) {
      return mergeFillers(words, heard);
    }, function () { return { words: words, added: 0 }; });
  }

  // Words for the analysis. ElevenLabs is far faster and doesn't invent speech over silence, so
  // whisper only runs when there is no key or ElevenLabs fails.
  function listen(cs, settings, tempRoot, prep, onStep) {
    // Whisper told to expect English turns Arabic into made-up English, so it first hears which language it is.
    function whisper(language) {
      var X = root && root.SCEAdobeTx;
      var known = language ? Promise.resolve(language) : X ? X.detectLanguage(prep, settings) : Promise.resolve(null);
      return known.then(function (lang) {
        lang = lang === "mix" ? "ar" : lang || "en";
        return transcribeSequence(cs, settings, tempRoot, { prefix: "analysis", heard: lang }, onStep, prep).then(function (r) {
          r.language = lang;
          return r;
        });
      });
    }
    // ElevenLabs, then Adobe Podcast, as Settings › Speech to text says (lib/adobetx.js).
    var T = root && root.SCEAdobeTx;
    if (!T || !T.engines(settings).length) return whisper();
    return T.cloudWords(prep, settings, onStep).then(function (r) {
      return addFillers(prep, settings, r.words, r.language, onStep).then(function (f) {
        return { jobDir: prep.jobDir, ffmpeg: prep.ffmpeg, speechWav: prep.speechWav, cacheDir: prep.cacheDir,
          sequence: prep.sequence, model: r.engine + (f.added ? " + whisper fillers" : ""), verbatim: true, cachedAudio: !!prep.cached,
          words: fullLengthWords(f.words), fillersAdded: f.added,
          // Kept for Captions: real word ends (pauses intact) and the language it was heard in.
          captionWords: f.words.map(function (w) { return { start: w.start, end: w.end, text: w.text, speaker: w.speaker }; }),
          language: r.language || null,
          note: r.notes.length ? r.notes.join(" ") + " " + r.engine + " did it instead." : undefined };
      });
    }, function (err) {
      return whisper(err.language).then(function (result) {
        result.note = err.message + " Using whisper for now, which is slower.";
        return result;
      });
    });
  }

  // Words, pauses and language of audio that is already prepared (a source file, lib/listen.js).
  function listenToPrepared(settings, tempRoot, prep, onStep) {
    return Promise.all([listen(null, settings, tempRoot, prep, onStep), detectSilences(prep)]).then(function (r) {
      r[0].silences = r[1];
      return r[0];
    });
  }

  // Everything Rough cut, Music and chat need. onStep(text) reports progress.
  function analyzeSequence(cs, settings, tempRoot, onStep) {
    var started = Date.now();
    return prepareAudio(cs, settings, tempRoot, "analysis", onStep).then(function (prep) {
      return Promise.all([listen(cs, settings, tempRoot, prep, onStep), detectSilences(prep)]).then(function (r) {
        var result = r[0];
        result.silences = r[1];
        result.segments = buildSegments(result.words);
        result.seconds = (Date.now() - started) / 1000;
        return result;
      });
    });
  }

  var api = {
    analyzeSequence: analyzeSequence,
    listenToPrepared: listenToPrepared,
    transcribeSequence: transcribeSequence,
    prepareAudio: prepareAudio,
    whereExe: whereExe,
    // exposed for testing outside Premiere
    _internal: { mergeFillers: mergeFillers, isFiller: isFiller, parseCliWords: parseCliWords, transcribeWithCli: transcribeWithCli, findWhisperCli: findWhisperCli,
      parseWords: parseWords, parseSilences: parseSilences, buildSegments: buildSegments,
      run: run, whereExe: whereExe, findWhisperModel: findWhisperModel, filterPath: filterPath }
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEAnalyze = api;
})(typeof window !== "undefined" ? window : null);
