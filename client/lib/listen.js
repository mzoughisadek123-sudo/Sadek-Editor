// Lets the AI hear a source file, not only the open sequence: the words with their times (in the
// file's own seconds), who speaks when that is known, and the pauses. Same speech engines as the
// rest of the panel (Settings > Speech to text), cached per file, one file at a time (two whispers
// at once crashed Premiere on his 8 GB card).
(function (root) {
  var crypto = require("crypto");
  var fs = require("fs");
  var os = require("os");
  var path = require("path");

  var MAX_SECONDS = 600;     // per call; longer files are heard in parts
  var KEEP = 60;             // heard parts kept on disk
  var DIR = path.join(process.env.LOCALAPPDATA || os.tmpdir(), "SadekClaudeEditor", "cache-footage");
  var queue = Promise.resolve();

  function analyze() { return (root && root.SCEAnalyze) || require("./analyze.js"); }
  function round(n) { return Math.round(n * 100) / 100; }

  // start/end asked for -> the stretch to hear, inside the file.
  function range(args, duration) {
    var start = Math.max(0, Number(args.start) || 0);
    if (start >= duration) throw new Error("The file is only " + duration.toFixed(1) + "s long.");
    var end = Number(args.end) > start ? Math.min(Number(args.end), duration) : Math.min(duration, start + MAX_SECONDS);
    return { start: start, end: Math.min(end, start + MAX_SECONDS) };
  }

  function cacheDir(file, r) {
    var st = fs.statSync(file);
    var key = [file.toLowerCase(), st.size, Math.round(st.mtimeMs), r.start.toFixed(2), r.end.toFixed(2)].join("|");
    var dir = path.join(DIR, crypto.createHash("sha1").update(key).digest("hex").slice(0, 16));
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.utimesSync(dir, new Date(), new Date());
      fs.readdirSync(DIR).map(function (d) { var p = path.join(DIR, d); return { p: p, t: fs.statSync(p).mtimeMs }; })
        .sort(function (a, b) { return b.t - a.t; }).slice(KEEP).forEach(function (d) { fs.rmSync(d.p, { recursive: true, force: true }); });
    } catch (e) { /* best effort */ }
    return dir;
  }

  // One line per phrase: every word with the source second it starts. A new speaker or a pause starts a line.
  function lines(words, offset) {
    var out = [], cur = null, last = null;
    words.forEach(function (w) {
      var text = String(w.text || "").trim();
      if (!text) return;
      if (!cur || w.start - last > 0.6 || cur.n >= 14 || (w.speaker || null) !== cur.speaker) {
        cur = { speaker: w.speaker || null, n: 0, t: [] };
        out.push(cur);
      }
      cur.t.push((w.start + offset).toFixed(2) + " " + text);
      cur.n++;
      last = w.end;
      cur.end = w.end + offset;
    });
    return out.map(function (l) { return (l.speaker ? "(" + l.speaker + ") " : "") + l.t.join(" ") + " [ends " + l.end.toFixed(2) + "]"; });
  }

  // Stretches with sound but no words (4 s or more). Recitation and singing are often skipped, or a
  // second language in the same clip, so they are named instead of looking like silence.
  function unheard(words, silences, seconds) {
    var out = [], at = 0;
    words.concat([{ start: seconds, end: seconds }]).forEach(function (w) {
      if (w.start - at >= 4) {
        var quiet = silences.reduce(function (n, s) { return n + Math.max(0, Math.min(s.end, w.start) - Math.max(s.start, at)); }, 0);
        if (w.start - at - quiet >= 4) out.push({ start: at, end: w.start });
      }
      at = Math.max(at, Math.min(w.end, w.start + 2));   // one stray word stretched over 9 s isn't speech
    });
    return out;
  }

  // args: { path, start, end }. settings: panel settings. probe(file) -> seconds.
  function listenToFootage(args, settings, tempRoot, probe, onStep) {
    var file = String(args.path || "");
    if (!fs.existsSync(file)) return Promise.reject(new Error("File not found: " + file));
    function go() {
      var A = analyze(), ffmpeg = A.whereExe("ffmpeg");
      if (!ffmpeg) throw new Error("ffmpeg was not found on PATH.");
      return probe(file).then(function (duration) {
        var r = range(args, duration);
        var dir = cacheDir(file, r), wav = path.join(dir, "speech16k.wav");
        var jobDir = path.join(tempRoot, "listen-" + Date.now());
        fs.mkdirSync(jobDir, { recursive: true });
        var prep = { jobDir: jobDir, ffmpeg: ffmpeg, cacheDir: dir, speechWav: wav, cached: fs.existsSync(wav),
          sequence: { id: "file", name: path.basename(file), duration: r.end - r.start, fps: 30, tracks: [] } };
        var part = wav + ".part.wav";
        var audio = prep.cached ? Promise.resolve() : A._internal.run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-ss", r.start.toFixed(3),
          "-t", (r.end - r.start).toFixed(3), "-i", file, "-vn", "-ac", "1", "-ar", "16000", part], 180000)
          .then(function () { fs.renameSync(part, wav); }, function (e) {
            throw new Error(/does not contain any stream|matches no streams/i.test(e.message) ? "This file has no sound." : e.message);
          });
        return audio.then(function () { return A.listenToPrepared(settings, tempRoot, prep, onStep || function () {}); }).then(function (h) {
          var out = {
            file: path.basename(file), heardFrom: round(r.start), heardTo: round(r.end), fileLength: round(duration),
            language: h.language || "unknown", heardBy: h.model,
            words: h.words.length ? lines(h.words, r.start).join("\n") : "(no speech heard)",
            pauses: h.silences.map(function (s) { return (s.start + r.start).toFixed(2) + "-" + (s.end + r.start).toFixed(2); }).join(", ") || "none over 0.6s",
            note: "All times are source seconds of this file, ready for place_clip in/out. Speakers are named only when the speech service tells voices apart." +
              (r.end < duration ? " There is more: call again with start " + round(r.end) + "." : "")
          };
          var gaps = unheard(h.words, h.silences, r.end - r.start).map(function (g) { return (g.start + r.start).toFixed(2) + "-" + (g.end + r.start).toFixed(2); });
          if (gaps.length) out.soundWithoutWords = gaps.join(", ");
          var warn = [h.note, gaps.length ? "There is sound but no words at " + gaps.join(", ") + ". It can be recitation, singing, music or another language, not silence: " +
            "call again with only that stretch (start, end). If it still has no words, look at the clip, place your best choice and add a CHECK marker." : ""].filter(Boolean).join(" ");
          if (warn) out.warning = warn;
          return out;
        });
      });
    }
    var mine = queue.then(go);
    queue = mine.catch(function () {});
    return mine;
  }

  var api = { listenToFootage: listenToFootage, _internal: { lines: lines, range: range, unheard: unheard } };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEListen = api;
})(typeof window !== "undefined" ? window : null);
