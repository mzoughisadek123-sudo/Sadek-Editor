// Voice: talk to the panel instead of typing. The mic records until a pause after speech (or a
// second click), ElevenLabs turns it into text (whisper.cpp on the GPU when ElevenLabs can't), and
// short commands like "rough cut" or "find music for a sad ending" run the tool straight away.
// Everything else goes to chat as if typed.
// The browser mic needs --enable-media-stream in the manifest; if it still refuses, ffmpeg records
// from the first DirectShow microphone instead (stopped by the second click).
(function (root) {
  var childProcess = require("child_process");
  var fs = require("fs");
  var os = require("os");
  var path = require("path");

  var MAX_SECONDS = 45;
  var MAX_MANUAL = 180;       // dictation (he presses OK himself) can run longer
  var SILENCE_STOP = 1.4;     // seconds of quiet after speech that end the recording
  var SPEECH_LEVEL = 0.035;   // RMS above this counts as speech
  var NO_SPEECH_STOP = 8;     // give up if nothing is said for this long

  function tempFile(ext) {
    var dir = path.join(os.tmpdir(), "SadekEditor-voice");
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, "voice-" + Date.now() + ext);
  }

  // ---- recording in the panel (WebAudio level meter, auto-stop on a pause) ----
  function browserRecorder(onLevel, manual) {
    var stream, ctx, recorder, timer;
    var chunks = [];
    var started = Date.now();
    var heard = 0;          // time speech was last heard, 0 = not yet
    var finish;
    var done = new Promise(function (resolve, reject) { finish = { resolve: resolve, reject: reject }; });

    function stop() {
      if (timer) clearInterval(timer);
      timer = null;
      if (recorder && recorder.state !== "inactive") recorder.stop();
    }

    var ready = navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).then(function (s) {
      stream = s;
      var type = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "";
      recorder = type ? new MediaRecorder(stream, { mimeType: type }) : new MediaRecorder(stream);
      recorder.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
      recorder.onstop = function () {
        stream.getTracks().forEach(function (t) { t.stop(); });
        if (ctx) ctx.close();
        if (!heard) return finish.resolve(null);
        new Blob(chunks, { type: recorder.mimeType || "audio/webm" }).arrayBuffer().then(function (buf) {
          var file = tempFile(".webm");
          fs.writeFileSync(file, Buffer.from(buf));
          finish.resolve({ file: file, type: "audio/webm" });
        }, finish.reject);
      };
      recorder.start(250);

      ctx = new (window.AudioContext || window.webkitAudioContext)();
      var analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      ctx.createMediaStreamSource(stream).connect(analyser);
      var data = new Float32Array(analyser.fftSize);
      timer = setInterval(function () {
        analyser.getFloatTimeDomainData(data);
        var sum = 0;
        for (var i = 0; i < data.length; i++) sum += data[i] * data[i];
        var rms = Math.sqrt(sum / data.length);
        if (onLevel) onLevel(Math.min(1, rms / 0.15));
        var now = Date.now();
        if (rms > SPEECH_LEVEL) heard = now;
        var seconds = (now - started) / 1000;
        if (seconds > (manual ? MAX_MANUAL : MAX_SECONDS)) return stop();
        if (manual) return;   // only his OK (or cancel) ends a dictation
        if (heard && (now - heard) / 1000 > SILENCE_STOP) return stop();
        if (!heard && seconds > NO_SPEECH_STOP) return stop();
      }, 60);
    });

    return { ready: ready, stop: stop, done: done, cancel: function () { heard = 0; stop(); } };
  }

  // ---- fallback: ffmpeg records the first DirectShow microphone ----
  function findMicrophone(ffmpeg) {
    var out = "";
    try {
      out = childProcess.spawnSync(ffmpeg, ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"],
        { encoding: "utf8", windowsHide: true }).stderr || "";
    } catch (e) { return null; }
    var m = out.match(/"([^"]+)" \(audio\)/);
    return m ? m[1] : null;
  }

  function ffmpegRecorder(ffmpeg, onLevel, maxSeconds) {
    var mic = findMicrophone(ffmpeg);
    if (!mic) return null;
    var file = tempFile(".wav");
    var proc = childProcess.spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "dshow", "-i", "audio=" + mic,
      "-t", String(maxSeconds || MAX_SECONDS), "-ac", "1", "-ar", "16000", file], { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
    var cancelled = false;
    var pulse = setInterval(function () { if (onLevel) onLevel(0.3 + Math.random() * 0.3); }, 120);
    var done = new Promise(function (resolve, reject) {
      var err = "";
      proc.stderr.on("data", function (c) { err += c; });
      proc.on("error", reject);
      proc.on("close", function () {
        clearInterval(pulse);
        if (cancelled) return resolve(null);
        if (!fs.existsSync(file) || fs.statSync(file).size < 8000) return reject(new Error("The microphone recorded nothing. " + err.trim().slice(0, 160)));
        resolve({ file: file, type: "audio/wav" });
      });
    });
    function stop() { try { proc.stdin.write("q"); } catch (e) { proc.kill(); } }
    return { ready: Promise.resolve(), stop: stop, done: done, mic: mic, manual: true, cancel: function () { cancelled = true; stop(); } };
  }

  // Starts recording. Resolves with a recorder once the mic is open: { stop(), cancel(), done }.
  // opts.manual: no stop on a pause; it records until stop() (his OK) or cancel().
  function record(ffmpeg, onLevel, opts) {
    var manual = !!(opts && opts.manual);
    var hasBrowserMic = typeof navigator !== "undefined" && navigator.mediaDevices && navigator.mediaDevices.getUserMedia && typeof MediaRecorder !== "undefined";
    function fallback(reason) {
      var r = ffmpeg ? ffmpegRecorder(ffmpeg, onLevel, manual ? MAX_MANUAL : MAX_SECONDS) : null;
      if (!r) throw new Error("Couldn't open the microphone" + (reason ? " (" + reason + ")" : "") + ". Check Windows Settings › Privacy › Microphone.");
      return r;
    }
    if (!hasBrowserMic) return Promise.resolve().then(function () { return fallback("no browser mic"); });
    var r = browserRecorder(onLevel, manual);
    return r.ready.then(function () { return r; }, function (err) { return fallback(err && (err.name || err.message)); });
  }

  // ---- speech to text ----
  function whisperText(rec, ffmpeg) {
    var A = root && root.SCEAnalyze;
    var settings = root && root.SCEClaude ? root.SCEClaude.loadSettings() : {};
    var cli = A && A._internal.findWhisperCli(settings);
    var dir = path.join(os.homedir(), "whisper-models");
    var model = ["ggml-large-v3-turbo.bin", "ggml-small.bin", "ggml-base.bin", "ggml-base.en.bin"].map(function (m) { return path.join(dir, m); })
      .filter(function (p) { return fs.existsSync(p); })[0];
    if (!cli || !model || !ffmpeg) return Promise.reject(new Error("Whisper isn't installed, so voice needs ElevenLabs."));
    var wav = rec.file.replace(/\.\w+$/, "") + "-16k.wav";
    var outBase = wav.replace(/\.wav$/, "");
    return A._internal.run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", rec.file, "-ac", "1", "-ar", "16000", wav], 30000)
      .then(function () {
        return A._internal.run(cli, ["-m", model, "-f", wav, "-l", /\.en\.bin$/.test(model) ? "en" : "auto", "-nt", "-otxt", "-of", outBase, "-np"], 60000);
      })
      .then(function () { return fs.readFileSync(outBase + ".txt", "utf8").replace(/\s+/g, " ").trim(); });
  }

  // Resolves { text, engine }.
  function transcribe(rec, settings, ffmpeg) {
    var E = root && root.SCEElevenLabs;
    function cleanup(r) { [rec.file].forEach(function (f) { try { fs.unlinkSync(f); } catch (e) { /* temp */ } }); return r; }
    var key = root && root.SCEClaude ? root.SCEClaude.sttKey(settings) : settings.elevenKey;
    var first = key && E
      ? E.transcribeFile(rec.file, rec.type, key).then(function (t) { return { text: t, engine: "ElevenLabs" }; })
      : Promise.reject(new Error("no key"));
    return first.catch(function (err) {
      return whisperText(rec, ffmpeg).then(function (t) { return { text: t, engine: "whisper", note: err.message }; });
    }).then(cleanup, function (err) { cleanup(); throw err; });
  }

  // ---- spoken commands ----
  // Short phrases that name a tool run it. Anything longer, or not naming a tool, is a chat message.
  var LEAD = "(?:(?:hey|ok|okay|so|please|can you|could you|now|let's|lets|go|and)\\s+)*(?:(?:run|do|make|start|open|use|click|give me|try|add|apply|build|fix|improve|tell)\\s+)?(?:(?:the|a|me|my|some|it|me a|an)\\s+)*";
  var TOOLS = [
    { tool: "rough-cut", re: /^(rough ?cut|cut (this|the video|it) (rough|down))$/ },
    { tool: "captions", re: /^(captions?|subtitles?|subs)$/ },
    { tool: "improve-audio", re: /^((improve|clean|enhance|fix) (the )?(audio|sound|voice)|audio|enhance speech)$/ },
    { tool: "ending", re: /^((smooth|soft|nice|clean) )?(music|song) ending$|^(end|finish) the (music|song)( smoothly)?$|^(echo|reverb) (out|ending)$/ },
    { tool: "duck", re: /^((background )?music duck(ing)?|duck(ing)?( the)?( background)? music|duck( it)?|music ducking)$/ },
    { tool: "organize", re: /^(organi[sz]e( (the|my))?( project( panel)?| bins| files| everything)?|clean up (the |my )?project( panel)?|sort (the |my )?(project|bins))$/ },
    { tool: "effects", re: /^((my )?(most used|most-used|favou?rite|top|common) effects?|effects?( panel)?)$/ },
    { tool: "stop", re: /^(stop|cancel|stop it|never ?mind)$/ },
    { tool: "new-chat", re: /^(new chat|clear (the )?chat|start over)$/ }
  ];

  function parseCommand(text) {
    var t = String(text || "").toLowerCase().replace(/[.,!?؟]+/g, " ").replace(/\s+/g, " ").trim();
    t = t.replace(new RegExp("^" + LEAD), "").replace(/\s+(please|now|for me|thanks|thank you)$/, "").trim();
    if (!t || t.split(" ").length > 12) return null;
    // "music", "find music", "music for a sad ending", "find me music like hans zimmer"
    var music = t.match(/^(?:find |search |get |look for |pick )?(?:me )?(?:some |a |the )?(?:music|song|track|soundtrack)(?:\s+((?:for|like|that|with|about|to)\b.*))?$/);
    if (music) return { tool: "music", brief: (music[1] || "").trim() };
    for (var i = 0; i < TOOLS.length; i++) if (TOOLS[i].re.test(t)) return { tool: TOOLS[i].tool };
    return null;
  }

  var api = { record: record, transcribe: transcribe, parseCommand: parseCommand, MAX_SECONDS: MAX_SECONDS };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEVoice = api;
})(typeof window !== "undefined" ? window : null);
