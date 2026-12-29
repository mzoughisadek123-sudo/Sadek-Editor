// Music ducking, the listening half. From the voice-only export (music muted) it finds
//  - where he speaks: ffmpeg silencedetect, phrases joined across short breaths so the music
//    doesn't pump between words;
//  - where the voice sits: the strongest part of the voice's spectrum between 900 and 2,600 Hz
//    (the video's "around 1,500 Hz"), measured on this voice instead of guessed.
// The Premiere half (host sce_applyDuck) then keys the music volume and carves the EQ notch.
(function (root) {
  var childProcess = require("child_process");
  var fs = require("fs");
  var path = require("path");

  var SETTINGS = {
    gapDb: -10,          // music between phrases (the video's starting level)
    strengths: { light: -5, medium: -8, strong: -12 },   // extra dip under the voice
    attack: 0.25,        // seconds the music starts dipping before a phrase
    release: 0.6,        // seconds it takes to come back after a phrase
    joinGap: 0.9,        // breaths shorter than this don't bring the music back up
    eq: { q: 4, boost: -18 }   // the video's notch
  };

  function run(exe, args) {
    return new Promise(function (resolve, reject) {
      var p = childProcess.spawn(exe, args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
      var err = "";
      p.stderr.setEncoding("utf8");
      p.stderr.on("data", function (c) { err += c; if (err.length > 400000) err = err.slice(-200000); });
      p.on("error", reject);
      p.on("close", function (code) { code === 0 ? resolve(err) : reject(new Error("ffmpeg failed: " + err.trim().split("\n").slice(-2).join(" "))); });
    });
  }

  // Speech phrases [[start, end]] in seconds from silencedetect's report.
  function phrasesFrom(stderr, duration) {
    var silences = [], m, re = /silence_start: (-?[\d.]+)[\s\S]*?silence_end: ([\d.]+)/g;
    while ((m = re.exec(stderr))) silences.push([Math.max(0, Number(m[1])), Number(m[2])]);
    var tail = stderr.lastIndexOf("silence_start:"), tailEnd = stderr.lastIndexOf("silence_end:");
    if (tail > tailEnd) silences.push([Number(stderr.slice(tail).match(/silence_start: (-?[\d.]+)/)[1]), duration]);
    var speech = [], at = 0;
    silences.forEach(function (s) { if (s[0] > at) speech.push([at, s[0]]); at = Math.max(at, s[1]); });
    if (at < duration) speech.push([at, duration]);
    var joined = [];
    speech.forEach(function (p) {
      var last = joined[joined.length - 1];
      if (last && p[0] - last[1] < SETTINGS.joinGap) last[1] = p[1];
      else joined.push([p[0], p[1]]);
    });
    return joined.filter(function (p) { return p[1] - p[0] >= 0.2; });
  }

  // In-place radix-2 FFT on re/im arrays of length n (power of two).
  function fft(re, im) {
    var n = re.length, i, j, k, len;
    for (i = 1, j = 0; i < n; i++) {
      var bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { var t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (len = 2; len <= n; len <<= 1) {
      var ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (i = 0; i < n; i += len) {
        var cr = 1, ci = 0;
        for (k = 0; k < len / 2; k++) {
          var ur = re[i + k], ui = im[i + k];
          var vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
          var vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
          re[i + k] = ur + vr; im[i + k] = ui + vi;
          re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
          var nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
        }
      }
    }
  }

  // Where the voice sits: average spectrum of loud frames, tilted up 4.5 dB per octave (speech
  // naturally falls off above ~500 Hz), then the strongest third-octave bump in 1,000–2,500 Hz.
  // A curve that only falls has no bump: the video's 1,500 Hz is used then.
  function voiceCentre(pcm, rate) {
    var N = 4096, hop = 4096, bins = new Float64Array(N / 2), frames = 0;
    var win = new Float64Array(N);
    for (var w = 0; w < N; w++) win[w] = 0.5 - 0.5 * Math.cos(2 * Math.PI * w / (N - 1));
    var re = new Float64Array(N), im = new Float64Array(N);
    for (var start = 0; start + N <= pcm.length && frames < 2400; start += hop) {
      var sum = 0;
      for (var i = 0; i < N; i++) { var x = pcm[start + i] / 32768; sum += x * x; }
      if (10 * Math.log(sum / N) / Math.LN10 < -38) continue;   // skip quiet frames
      for (i = 0; i < N; i++) { re[i] = pcm[start + i] / 32768 * win[i]; im[i] = 0; }
      fft(re, im);
      for (i = 0; i < N / 2; i++) bins[i] += re[i] * re[i] + im[i] * im[i];
      frames++;
    }
    if (frames < 10) return { hz: 1500, measured: false };
    var best = 1500, bestScore = -1, first = true, edge = false;
    for (var f = 1000; f <= 2500; f *= Math.pow(2, 1 / 24)) {
      var lo = Math.floor(f / Math.pow(2, 1 / 6) * N / rate), hi = Math.ceil(f * Math.pow(2, 1 / 6) * N / rate), e = 0;
      for (var b = lo; b <= hi; b++) e += bins[b];
      var score = e / (hi - lo + 1) * Math.pow(f, 1.5);
      if (score > bestScore) { bestScore = score; best = f; edge = first || f < 1060; }
      first = false;
    }
    if (edge) return { hz: 1500, measured: false, frames: frames };
    return { hz: Math.round(best / 10) * 10, measured: true, frames: frames };
  }

  // Speech phrases from loudness: 30 ms frames, threshold set between this recording's noise floor
  // and its speech level (room noise differs a lot between shoots), 0.25 s hangover, short breaths joined.
  function phrasesFromPcm(pcm, rate, duration) {
    var fr = Math.round(rate * 0.03), db = [];
    for (var i = 0; i + fr <= pcm.length; i += fr) {
      var sum = 0;
      for (var k = 0; k < fr; k++) { var x = pcm[i + k] / 32768; sum += x * x; }
      db.push(10 * Math.log(sum / fr + 1e-12) / Math.LN10);
    }
    var live = db.filter(function (d) { return d > -100; }).sort(function (a, b) { return a - b; });
    if (!live.length) return [];
    var noise = live[Math.floor(live.length * 0.15)], loud = live[Math.floor(live.length * 0.95)];
    var thr = noise + Math.max(6, (loud - noise) * 0.35);
    var hang = Math.round(0.25 / 0.03), raw = [], on = -1, quiet = 0;
    for (i = 0; i < db.length; i++) {
      if (db[i] >= thr) { if (on < 0) on = i; quiet = 0; }
      else if (on >= 0 && ++quiet > hang) { raw.push([on * 0.03, (i - quiet + 1) * 0.03]); on = -1; quiet = 0; }
    }
    if (on >= 0) raw.push([on * 0.03, Math.min(duration, db.length * 0.03)]);
    var joined = [];
    raw.forEach(function (p) {
      var last = joined[joined.length - 1];
      if (last && p[0] - last[1] < SETTINGS.joinGap) last[1] = p[1];
      else joined.push([p[0], p[1]]);
    });
    return joined.filter(function (p) { return p[1] - p[0] >= 0.2; });
  }

  // wav: voice-only export. Resolves { phrases, hz, measured, speechSeconds }.
  function listen(ffmpeg, wav, jobDir, duration) {
    var pcmFile = path.join(jobDir, "voice16k.pcm");
    return run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", wav, "-ac", "1", "-ar", "16000", "-f", "s16le", pcmFile]).then(function () {
        var buf = fs.readFileSync(pcmFile);
        var pcm = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
        var phrases = phrasesFromPcm(pcm, 16000, duration);
        var c = voiceCentre(pcm, 16000);
        try { fs.unlinkSync(pcmFile); } catch (e) { /* temp */ }
        var speech = phrases.reduce(function (s, p) { return s + p[1] - p[0]; }, 0);
        return { phrases: phrases, hz: c.hz, measured: c.measured, speechSeconds: speech };
    });
  }

  var api = { listen: listen, SETTINGS: SETTINGS, _internal: { phrasesFrom: phrasesFrom, phrasesFromPcm: phrasesFromPcm, voiceCentre: voiceCentre, fft: fft } };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEDuck = api;
})(typeof window !== "undefined" ? window : null);
