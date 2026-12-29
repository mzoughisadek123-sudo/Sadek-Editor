// Beats of a song, for Full edit's music-only videos: the visuals cut on the beat.
// No AI: ffmpeg decodes the song to mono, the onset strength (rise in high-passed energy every
// 10 ms) gives the hits, autocorrelation gives the tempo, and the grid is lined up with the hits.
(function (root) {
  var childProcess = require("child_process");
  var fs = require("fs");

  var RATE = 22050;
  var HOP = 0.01;           // seconds per onset frame
  var MAX_SECONDS = 300;

  function whereExe(name) {
    try {
      var out = childProcess.execFileSync("where", [name], { encoding: "utf8", windowsHide: true });
      var hit = out.split(/\r?\n/).filter(function (l) { return /\.exe$/i.test(l.trim()); })[0];
      return hit ? hit.trim() : null;
    } catch (e) {
      return null;
    }
  }

  function decode(file, start, seconds) {
    var ffmpeg = whereExe("ffmpeg");
    if (!ffmpeg) return Promise.reject(new Error("ffmpeg was not found on PATH."));
    return new Promise(function (resolve, reject) {
      var p = childProcess.spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-ss", String(start), "-t", String(seconds), "-i", file,
        "-vn", "-ac", "1", "-ar", String(RATE), "-f", "f32le", "-"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      var out = [], err = "";
      p.stdout.on("data", function (c) { out.push(c); });
      p.stderr.on("data", function (c) { err += c; });
      p.on("error", reject);
      p.on("close", function (code) {
        if (code !== 0) return reject(new Error("ffmpeg could not read the music: " + (err.trim().split("\n").pop() || "failed")));
        var buf = Buffer.concat(out);
        resolve(new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4)));
      });
    });
  }

  // Onset strength per HOP: positive rise in log energy of the high-passed signal.
  function flux(samples) {
    var hop = Math.round(RATE * HOP), win = 1024, n = samples.length;
    var frames = Math.max(0, Math.floor((n - win) / hop));
    var hp = new Float32Array(n), prev = 0;
    for (var i = 0; i < n; i++) { hp[i] = samples[i] - prev; prev = samples[i]; }
    var energy = new Float32Array(frames);
    for (var f = 0; f < frames; f++) {
      var e = 0, a = f * hop;
      for (var k = 0; k < win; k += 2) e += hp[a + k] * hp[a + k];
      energy[f] = Math.log(e + 1e-9);
    }
    var out = new Float32Array(frames);
    for (var j = 1; j < frames; j++) out[j] = Math.max(0, energy[j] - energy[j - 1]);
    return out;
  }

  function meanSd(a) {
    var m = 0, i;
    for (i = 0; i < a.length; i++) m += a[i];
    m /= a.length || 1;
    var v = 0;
    for (i = 0; i < a.length; i++) v += (a[i] - m) * (a[i] - m);
    return { mean: m, sd: Math.sqrt(v / (a.length || 1)) || 1 };
  }

  // Beat period in frames: the strongest autocorrelation between 60 and 180 BPM, nudged toward
  // 90-130 BPM (where most edit music sits) so it doesn't pick half or double time.
  function period(fx) {
    var minLag = Math.round(60 / 180 / HOP), maxLag = Math.round(60 / 60 / HOP);
    var best = minLag, bestScore = -Infinity;
    for (var lag = minLag; lag <= maxLag; lag++) {
      var s = 0;
      for (var i = lag; i < fx.length; i++) s += fx[i] * fx[i - lag];
      s /= (fx.length - lag) || 1;
      var bpm = 60 / (lag * HOP);
      var weight = Math.exp(-Math.pow(Math.log2(bpm / 115), 2) / (2 * 0.6 * 0.6));
      if (s * weight > bestScore) { bestScore = s * weight; best = lag; }
    }
    return best;
  }

  // Grid offset (in frames) that lands the most onset strength on beats.
  function phase(fx, lag) {
    var best = 0, bestScore = -Infinity;
    for (var o = 0; o < lag; o++) {
      var s = 0;
      for (var i = o; i < fx.length; i += lag) s += Math.max(fx[i], fx[i - 1] || 0, fx[i + 1] || 0);
      if (s > bestScore) { bestScore = s; best = o; }
    }
    return best;
  }

  function analyse(fx, start) {
    if (fx.length < 200) throw new Error("The music is too short to find its beat.");
    var lag = period(fx);
    var off = phase(fx, lag);
    var st = meanSd(fx);
    var grid = [];
    for (var i = off; i < fx.length; i += lag) grid.push(i);
    // Downbeats: of the four ways to group the beats in bars, the one with the strongest hits.
    var bestBar = 0, barScore = -Infinity;
    for (var b = 0; b < 4; b++) {
      var s = 0;
      for (var k = b; k < grid.length; k += 4) s += fx[grid[k]];
      if (s > barScore) { barScore = s; bestBar = b; }
    }
    // Strong hits: local peaks well above the average (drops, snares, accents).
    var strong = [];
    for (var j = 2; j < fx.length - 2; j++) {
      if (fx[j] > st.mean + 2.2 * st.sd && fx[j] >= fx[j - 1] && fx[j] >= fx[j + 1] && fx[j] >= fx[j - 2] && fx[j] >= fx[j + 2]) {
        if (!strong.length || j - strong[strong.length - 1].f > 15) strong.push({ f: j, v: fx[j] });
      }
    }
    strong.sort(function (x, y) { return y.v - x.v; });
    // An onset shows up once the 1024-sample window has taken it in: shift back to where it starts.
    function t(f) { return Math.round((start + f * HOP + 1024 / RATE + HOP) * 100) / 100; }
    return {
      bpm: Math.round(60 / (lag * HOP) * 10) / 10,
      beatSeconds: Math.round(lag * HOP * 1000) / 1000,
      beats: grid.map(t),
      downbeats: grid.filter(function (g, i) { return i % 4 === bestBar; }).map(t),
      strongHits: strong.slice(0, 40).map(function (x) { return t(x.f); }).sort(function (a, b) { return a - b; })
    };
  }

  // file, optional source start / end seconds. Times returned are source seconds of the file.
  function beatsOf(file, start, end) {
    if (!fs.existsSync(file)) return Promise.reject(new Error("File not found: " + file));
    var s = Math.max(0, Number(start) || 0);
    var len = Number(end) > s ? Math.min(MAX_SECONDS, Number(end) - s) : MAX_SECONDS;
    return decode(file, s, len).then(function (samples) {
      var r = analyse(flux(samples), s);
      r.note = "Times are seconds in the music file. Cut the visuals on these beats (downbeats for the big changes, strongHits for the biggest moments). " +
        "If the music starts at sequence second 0 with in = " + s + ", a beat at file time T sits at sequence second T - " + s + ".";
      return r;
    });
  }

  var api = { beatsOf: beatsOf, _internal: { flux: flux, period: period, phase: phase, analyse: analyse, RATE: RATE, HOP: HOP } };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEBeats = api;
})(typeof window !== "undefined" ? window : null);
