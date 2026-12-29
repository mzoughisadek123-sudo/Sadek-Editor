// Improve Audio: renders the voice from the timeline, cleans it with Adobe Podcast Enhance Speech
// (Speech 17%, Music 0%, Background 0%) through enhance/run.js, and lays the result back on a new
// audio track at the same time, with the original muted (nothing deleted).
(function (root) {
  var childProcess = require("child_process");
  var fs = require("fs");
  var os = require("os");
  var path = require("path");

  var WAV_PRESET = "MediaIO/systempresets/3F3F3F3F_57415645/Waveform Audio 48kHz 16-bit.epr";

  function panelDir() {
    if (typeof window !== "undefined" && window.location && window.location.protocol === "file:") {
      return path.dirname(decodeURIComponent(window.location.pathname).replace(/^\/([A-Za-z]:)/, "$1"));
    }
    return path.join(__dirname, "..");
  }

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

  // Premiere only ships a 48 kHz preset; a 44.1/96 kHz sequence gets a copy at its own rate.
  function presetFor(rate, tempDir) {
    var base = findWavPreset();
    if (!base) throw new Error("Premiere's WAV export preset was not found.");
    if (!rate || rate === 48000) return base;
    var xml = fs.readFileSync(base, "utf8");
    var out = xml.replace(/(<ParamIdentifier>ADBEAudioRatePerSecond<\/ParamIdentifier>[\s\S]*?<ParamValue>)48000(<\/ParamValue>)/, "$1" + rate + "$2");
    if (out === xml) return base;
    fs.mkdirSync(tempDir, { recursive: true });
    var p = path.join(tempDir, "Waveform Audio " + rate + " 16-bit.epr");
    fs.writeFileSync(p, out);
    return p;
  }

  function safeName(s) {
    return String(s || "Sequence").replace(/[\\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "Sequence";
  }

  function stamp() {
    var d = new Date();
    function two(n) { return (n < 10 ? "0" : "") + n; }
    return d.getFullYear() + two(d.getMonth() + 1) + two(d.getDate()) + "-" + two(d.getHours()) + two(d.getMinutes()) + two(d.getSeconds());
  }

  function outputDir(projectPath) {
    var dir = projectPath ? path.join(path.dirname(projectPath), "Enhanced Audio") : path.join(os.homedir(), "Music", "Sadek Editor", "Enhanced Audio");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  // Runs enhance/run.js under the system Node. onLine gets each JSON line; resolves with the
  // final { done, file }. Returns { promise, cancel }.
  // scriptName: "run.js" (Improve Audio, the default) or "transcribe.js" (Adobe Podcast transcript).
  function runEnhancer(nodeExe, input, output, seconds, onLine, scriptName) {
    var script = path.join(panelDir(), "enhance", scriptName || "run.js");
    var proc = childProcess.spawn(nodeExe, [script, input, output, String(Math.round(seconds))], {
      cwd: path.dirname(script), windowsHide: true, stdio: ["ignore", "pipe", "pipe"]
    });
    var cancelled = false;
    var promise = new Promise(function (resolve, reject) {
      var buf = "";
      var last = null;
      var errText = "";
      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", function (chunk) {
        buf += chunk;
        var lines = buf.split(/\r?\n/);
        buf = lines.pop();
        lines.forEach(function (l) {
          if (!l.trim()) return;
          try { last = JSON.parse(l); } catch (e) { return; }
          onLine(last);
        });
      });
      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", function (c) { errText = (errText + c).slice(-2000); });
      proc.on("error", function (err) { reject(err); });
      proc.on("close", function () {
        if (cancelled) return reject(new Error("Stopped."));
        if (last && last.done) return resolve(last);
        var e = new Error((last && last.error) || ("The Adobe Podcast step stopped unexpectedly. " + errText.trim().split("\n").slice(-2).join(" ")));
        e.login = !!(last && last.login);
        e.unsupported = !!(last && last.unsupported);
        e.limit = !!(last && last.limit);
        e.max = last && last.max;
        reject(e);
      });
    });
    return {
      promise: promise,
      cancel: function () {
        cancelled = true;
        try { proc.kill(); } catch (e) { /* already gone */ }
        // The hidden browser outlives the killed runner: shut it down too.
        try {
          childProcess.spawn(nodeExe, [script, "--close"], { cwd: path.dirname(script), windowsHide: true, stdio: "ignore", detached: true }).unref();
        } catch (e) { /* nothing to close */ }
      }
    };
  }

  var api = {
    findWavPreset: findWavPreset,
    presetFor: presetFor,
    safeName: safeName,
    stamp: stamp,
    outputDir: outputDir,
    runEnhancer: runEnhancer,
    SETTINGS: { speech: 17, music: 0, background: 0 }
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEEnhance = api;
})(typeof window !== "undefined" ? window : null);
