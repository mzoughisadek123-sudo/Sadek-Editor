// Smooth music ending: Echo out, from the tutorial he sent
// (youtube.com/watch?v=U6Da4fAeXYQ, "end your song anywhere using reverb"):
//   1. The song should stop where his clip ends: cut one to two frames after the beat there.
//   2. Move a few frames forward, two Volume keyframes, drop the second to zero (a short fade), so
//      no new beat or instrument comes back in.
//   3. Don't shorten the clip: keep it running so the reverb has room to ring.
//   4. Nest it and put Studio Reverb on the nest: Room 75, Decay 9000, Early Reflections 52,
//      Width 100, High 2025, Low 259, Damping 50, Diffusion 50, Dry 45, Wet 59.
//   5. A crossfade dragged to the LEFT: the dry music fades INTO the reverb nest (dragging right
//      leaves a hiccup, because the first clip just stops and the nest fades in on its own).
// The reverb then rings out "into the distance" after the cut.
//
// Premiere's scripting can't nest a clip or set Studio Reverb's Custom Setup reliably, so the
// ending is rendered here to a WAV that sounds the same, and the host trims the music where the
// crossfade starts and lays the WAV straight after it on the same track.
// (v1.23.0: the old reverb was white noise with loud random clicks and cut the tail off before it
// could ring out. Pitch down was taken off on his word.)
(function (root) {
  var childProcess = require("child_process");
  var fs = require("fs");
  var path = require("path");

  var RATE = 48000;

  var SETTINGS = {
    echo: {
      room: 75, decayMs: 9000, early: 52, width: 100, highHz: 2025, lowHz: 259, damping: 50, diffusion: 50,
      dry: 0.45, wet: 0.59,
      cutAfterBeatFrames: 1.5,   // "about one to two frames after the beat"
      holdFrames: 3,             // "move a few frames forward", then two keyframes
      fadeFrames: 4,             // second keyframe down to zero
      crossfade: 0.5,            // dragged LEFT: dry music fades into the reverb nest, ending at the cut
      beatWindow: [1.5, 0.25],   // the beat at the clip's end: up to 1.5 s before it, 0.25 s after
      tail: 6.5,                 // how long the reverb rings after the cut (it's about -55 dB by then)
      endFade: 0.35              // only the very last bit, so the tail never clicks off
    }
  };

  // ---------- audio in / out ----------
  function run(ffmpeg, args, wantStdout) {
    return new Promise(function (resolve, reject) {
      var p = childProcess.spawn(ffmpeg, args, { windowsHide: true, stdio: ["ignore", wantStdout ? "pipe" : "ignore", "pipe"] });
      var out = [], err = "";
      if (wantStdout) p.stdout.on("data", function (c) { out.push(c); });
      p.stderr.on("data", function (c) { err += c; });
      p.on("error", reject);
      p.on("close", function (code) {
        if (code !== 0) return reject(new Error("ffmpeg: " + (err.trim().split("\n").pop() || "failed")));
        resolve(wantStdout ? Buffer.concat(out) : null);
      });
    });
  }

  function toStereo(buf) {
    var f = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4));
    var n = Math.floor(f.length / 2), L = new Float32Array(n), R = new Float32Array(n);
    for (var i = 0; i < n; i++) { L[i] = f[2 * i]; R[i] = f[2 * i + 1]; }
    return { L: L, R: R };
  }

  // Seconds `dur` of `media` from source second `at`, stereo 48 kHz, zero-padded if the file is shorter.
  function decode(ffmpeg, media, at, dur) {
    var pad = Math.max(0, -at);
    return run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-ss", Math.max(0, at).toFixed(4), "-t", (dur - pad).toFixed(4), "-i", media,
      "-vn", "-ac", "2", "-ar", String(RATE), "-f", "f32le", "-"], true).then(function (buf) {
      var s = toStereo(buf), n = Math.round(dur * RATE);
      var L = new Float32Array(n), R = new Float32Array(n), off = Math.round(pad * RATE);
      L.set(s.L.subarray(0, Math.max(0, Math.min(s.L.length, n - off))), off);
      R.set(s.R.subarray(0, Math.max(0, Math.min(s.R.length, n - off))), off);
      return { L: L, R: R };
    });
  }

  function writeWav(file, st) {
    var n = st.L.length, data = Buffer.alloc(n * 8);
    for (var i = 0; i < n; i++) { data.writeFloatLE(st.L[i], i * 8); data.writeFloatLE(st.R[i], i * 8 + 4); }
    var h = Buffer.alloc(44);
    h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8);
    h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(3, 20); h.writeUInt16LE(2, 22);
    h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 8, 28); h.writeUInt16LE(8, 32); h.writeUInt16LE(32, 34);
    h.write("data", 36); h.writeUInt32LE(data.length, 40);
    fs.writeFileSync(file, Buffer.concat([h, data]));
    return file;
  }

  // ---------- beats ----------
  // Onset strength every 10 ms: rise in log energy of the high-passed signal (kicks, snares, hats).
  function onsets(st) {
    var hop = RATE / 100, win = 1024, n = st.L.length, prevX = 0, hp = new Float32Array(n);
    for (var i = 0; i < n; i++) { var x = (st.L[i] + st.R[i]) / 2; hp[i] = x - prevX; prevX = x; }
    var frames = Math.floor((n - win) / hop), energy = [];
    for (var f = 0; f < frames; f++) {
      var e = 0, a = f * hop;
      for (var k = 0; k < win; k += 2) e += hp[a + k] * hp[a + k];
      energy.push(Math.log(e + 1e-9));
    }
    var flux = energy.map(function (e, j) { return j ? Math.max(0, e - energy[j - 1]) : 0; });
    return flux.map(function (v, j) { return { t: (j * hop + win / 2) / RATE, v: v }; });
  }

  // The beat to cut after: a strong onset in [from, to], the one closest to `aim` preferred (that's
  // where he wants the song to stop). Seconds inside `st`.
  function pickBeat(st, from, to, aim) {
    var on = onsets(st);
    var inWin = on.filter(function (o) { return o.t >= from && o.t <= to; });
    if (!inWin.length) return { t: aim, sure: false };
    var mean = on.reduce(function (s, o) { return s + o.v; }, 0) / on.length;
    var sd = Math.sqrt(on.reduce(function (s, o) { return s + (o.v - mean) * (o.v - mean); }, 0) / on.length) || 1;
    var peaks = inWin.filter(function (o) {
      return on.every(function (p) { return Math.abs(p.t - o.t) > 0.05 || p.v <= o.v; }) && o.v > mean + 1.5 * sd;
    });
    if (!peaks.length) return { t: aim, sure: false };
    var best = peaks[0], bestScore = -Infinity, span = Math.max(0.01, to - from);
    peaks.forEach(function (p) {
      var score = (p.v - mean) / sd * (1 - 0.6 * Math.abs(p.t - aim) / span);
      if (score > bestScore) { bestScore = score; best = p; }
    });
    return { t: best.t, sure: true, strength: (best.v - mean) / sd };
  }

  // ---------- filters ----------
  function biquad(type, hz, q) {
    var w = 2 * Math.PI * hz / RATE, c = Math.cos(w), al = Math.sin(w) / (2 * q), b0, b1, b2;
    if (type === "lp") { b0 = (1 - c) / 2; b1 = 1 - c; b2 = b0; } else { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = b0; }
    var a0 = 1 + al;
    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: -2 * c / a0, a2: (1 - al) / a0 };
  }
  function filter(x, k) {
    var y = new Float32Array(x.length), x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (var i = 0; i < x.length; i++) {
      var v = k.b0 * x[i] + k.b1 * x1 + k.b2 * x2 - k.a1 * y1 - k.a2 * y2;
      x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
    }
    return y;
  }

  // ---------- Studio Reverb with the video's custom settings ----------
  // A big smooth hall: dense Gaussian noise (no random clicks) decaying exponentially, with the
  // highs dying faster than the lows (Damping), a slow build (big Room, Diffusion), a cluster of
  // early reflections (Early Reflections), fully separate left and right (Width 100) and the
  // reverb band-limited to 259 Hz - 2025 Hz, which is what makes it sound far away.
  function reverbIR(s, seconds, seed) {
    var rnd = (function (a) { return function () { a = (a * 1664525 + 1013904223) >>> 0; return (a + 0.5) / 4294967296; }; })(seed || 7);
    function gauss() { return Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd()); }
    var room = s.room / 100, diff = s.diffusion / 100, width = s.width / 100, damp = s.damping / 100;
    var n = Math.round(seconds * RATE);
    var rt60 = s.decayMs / 1000 * (0.35 + 0.35 * room);     // 9000 ms, room 75: about 5.5 s
    var rtHigh = rt60 * (1 - 0.6 * damp);                     // damping 50: highs ring about 3.9 s
    var pre = 0.01 + 0.03 * room;                             // pre-delay grows with the room
    var attack = 0.03 + 0.09 * diff;                          // dense tail builds in about 75 ms
    var split = Math.exp(-2 * Math.PI * 1100 / RATE);         // low / high band split for the damping

    function channel() {
      var h = new Float32Array(n), lo = 0, start = Math.round(pre * RATE), tailE = 0, k;
      for (k = start; k < n; k++) {
        var t = (k - start) / RATE, g = gauss();
        lo = (1 - split) * g + split * lo;
        var hi = g - lo;
        var rise = t < attack ? Math.sin(t / attack * Math.PI / 2) : 1;
        h[k] = rise * (lo * Math.exp(-6.91 * t / rt60) + hi * Math.exp(-6.91 * t / rtHigh));
        tailE += h[k] * h[k];
      }
      var tg = 1 / Math.sqrt(tailE || 1);
      for (k = 0; k < n; k++) h[k] *= tg;
      // early reflections: a few distinct bounces in the first ~90 ms, softer as they go
      var taps = 10, er = new Float32Array(n), erE = 0;
      for (var e = 0; e < taps; e++) {
        var at = pre * 0.35 + (0.005 + rnd() * 0.07) * (0.6 + 0.6 * room);
        var i = Math.round(at * RATE);
        if (i < n) { er[i] += (rnd() < 0.5 ? -1 : 1) * (0.4 + 0.6 * rnd()) * Math.exp(-at * 18); erE += er[i] * er[i]; }
      }
      var eg = (s.early / 100) * Math.sqrt(0.25 / (erE || 1));
      for (k = 0; k < n; k++) h[k] += er[k] * eg;
      h = filter(filter(h, biquad("hp", s.lowHz, 0.707)), biquad("lp", s.highHz, 0.707));
      return h;
    }
    var L = channel(), R0 = channel(), R = new Float32Array(n);
    for (var i = 0; i < n; i++) R[i] = width * R0[i] + (1 - width) * L[i];
    [L, R].forEach(function (h) {
      var e = 0; for (var j = 0; j < n; j++) e += h[j] * h[j];
      var g = 1 / Math.sqrt(e || 1); for (j = 0; j < n; j++) h[j] *= g;
    });
    return { L: L, R: R, rt60: rt60 };
  }

  // In-place radix-2 FFT (re, im: Float64Array, length a power of two).
  function fft(re, im, inverse) {
    var n = re.length, i, j, k, len;
    for (i = 1, j = 0; i < n; i++) {
      var bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { var t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (len = 2; len <= n; len <<= 1) {
      var ang = (inverse ? 2 : -2) * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (i = 0; i < n; i += len) {
        var cr = 1, ci = 0;
        for (k = 0; k < len / 2; k++) {
          var a = i + k, b = a + len / 2;
          var xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
          re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
          var ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
        }
      }
    }
    if (inverse) for (i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }

  // Each channel through its own impulse response, output the length of the input.
  // (ffmpeg's afir returns silence when the IR is longer than the input, so this is done here.)
  function convolve(st, ir) {
    var n = st.L.length, size = 1;
    while (size < n + ir.L.length) size <<= 1;
    function one(x, h) {
      var ar = new Float64Array(size), ai = new Float64Array(size), br = new Float64Array(size), bi = new Float64Array(size);
      ar.set(x); br.set(h);
      fft(ar, ai, false); fft(br, bi, false);
      for (var i = 0; i < size; i++) { var r = ar[i] * br[i] - ai[i] * bi[i]; ai[i] = ar[i] * bi[i] + ai[i] * br[i]; ar[i] = r; }
      fft(ar, ai, true);
      return Float32Array.from(ar.subarray(0, n));
    }
    return Promise.resolve({ L: one(st.L, ir.L), R: one(st.R, ir.R) });
  }

  function softLimit(st) {
    [st.L, st.R].forEach(function (x) {
      for (var i = 0; i < x.length; i++) {
        var v = x[i], a = Math.abs(v);
        // Only near full scale, so the part that matches the original stays sample-identical.
        if (a > 0.98) x[i] = (v < 0 ? -1 : 1) * (0.98 + 0.02 * Math.tanh((a - 0.98) / 0.02));
      }
    });
    return st;
  }

  // ---------- the clip on the timeline ----------
  // clip: {start, end, inPoint, outPoint, mediaPath}. Times in sequence seconds.
  function src(clip, t) { return clip.inPoint + (t - clip.start); }
  // Speed comes from Premiere (clip.getSpeed()): comparing start/end with in/out points was wrong
  // for real music clips and blocked every run.
  function checkClip(clip) {
    if (!clip) throw new Error("Select your music clip in the timeline first.");
    if (clip.nested) throw new Error("That music is inside a nested sequence. Select the music clip itself (open the nest), then press Start again.");
    if (!clip.mediaPath) throw new Error("I couldn't find the music file for that clip.");
    if (!fs.existsSync(clip.mediaPath)) throw new Error("The music file isn't there anymore: " + clip.mediaPath);
    if (clip.reversed || (clip.speed && Math.abs(clip.speed - 1) > 0.001)) {
      throw new Error("That music clip plays at " + Math.round((clip.speed || 1) * 100) + "%" + (clip.reversed ? " reversed" : "") +
        ", so the ending wouldn't line up. Set it back to 100% (Clip › Speed/Duration) and press Start again.");
    }
  }

  // Echo out. o: {ffmpeg, clip, endAt, fps, outDir, name, roomAfter (seconds free on the track after
  // the clip's end; omitted = nothing after it)}.
  // Resolves { file, at (timeline second the WAV starts), cutAt, beatAt, beatSure, endAt (where the
  // reverb has rung out), kind }.
  function renderEcho(o) {
    try { checkClip(o.clip); } catch (e) { return Promise.reject(e); }   // never throw: the panel would crash
    var s = SETTINGS.echo, fps = o.fps || 30, clip = o.clip, E = o.endAt;
    var lookFrom = Math.max(clip.start, E - 5), lookTo = E + 1;   // the clip keeps running past the cut
    return decode(o.ffmpeg, clip.mediaPath, src(clip, lookFrom), lookTo - lookFrom).then(function (look) {
      var aim = E - lookFrom;
      var from = Math.max(0.3, aim - s.beatWindow[0]), to = Math.max(from + 0.1, aim + s.beatWindow[1]);
      var beat = pickBeat(look, from, to, aim);
      var beatAt = lookFrom + beat.t;
      var cutAt = beat.sure ? beatAt + s.cutAfterBeatFrames / fps : E;
      var startAt = Math.max(clip.start, cutAt - s.crossfade);
      // The tail rings for s.tail seconds, unless another clip on the same track comes first.
      var limit = o.roomAfter == null || !isFinite(o.roomAfter) ? Infinity : E + Math.max(0, o.roomAfter) - cutAt;
      var tail = Math.max(0.5, Math.min(s.tail, limit));
      var endAt = cutAt + tail;
      var i0 = Math.round((startAt - lookFrom) * RATE), n = Math.round((endAt - startAt) * RATE);
      var xf = Math.round((cutAt - startAt) * RATE);
      var hold = Math.round((cutAt - startAt + s.holdFrames / fps) * RATE), fade = Math.max(1, Math.round(s.fadeFrames / fps * RATE));
      var dry = { L: new Float32Array(n), R: new Float32Array(n) }, piece = { L: new Float32Array(n), R: new Float32Array(n) };
      for (var i = 0; i < n; i++) {
        var j = i0 + i, l = j < look.L.length ? look.L[j] : 0, r = j < look.R.length ? look.R[j] : 0;
        dry.L[i] = l; dry.R[i] = r;
        // Volume keyframes: full until a few frames after the cut, then down to zero.
        var g = i < hold ? 1 : i < hold + fade ? Math.cos((i - hold) / fade * Math.PI / 2) : 0;
        piece.L[i] = l * g; piece.R[i] = r * g;
      }
      var ir = reverbIR(s, Math.min(8, tail + 1));
      return convolve(piece, ir).then(function (wet) {
        var out = { L: new Float32Array(n), R: new Float32Array(n) };
        var tf = Math.round(Math.min(s.endFade, tail * 0.3) * RATE);
        if (tail < s.tail) tf = Math.round(Math.min(tail * 0.6, 1.5) * RATE);   // cut short by a clip after it: fade gently
        for (var i = 0; i < n; i++) {
          // Crossfade dragged left: constant power, the dry music INTO the reverb nest, ending at the cut.
          var a = i < xf ? Math.cos(i / xf * Math.PI / 2) : 0, b = i < xf ? Math.sin(i / xf * Math.PI / 2) : 1;
          var end = i > n - tf ? Math.cos((i - (n - tf)) / tf * Math.PI / 2) : 1;
          out.L[i] = (dry.L[i] * a + (s.dry * piece.L[i] + s.wet * wet.L[i]) * b) * end;
          out.R[i] = (dry.R[i] * a + (s.dry * piece.R[i] + s.wet * wet.R[i]) * b) * end;
        }
        var file = path.join(o.outDir, safe(o.name) + " - echo ending.wav");
        writeWav(file, softLimit(out));
        return { file: file, at: startAt, cutAt: cutAt, beatAt: beatAt, beatSure: beat.sure, endAt: endAt, clipEnd: E, kind: "echo" };
      });
    });
  }

  // A few seconds of how it will sound: the music leading in, then the rendered ending.
  function preview(o) {
    var lead = 2.5, from = Math.max(o.clip.start, o.ending.at - lead), args = ["-hide_banner", "-loglevel", "error", "-y"];
    args.push("-ss", src(o.clip, from).toFixed(4), "-t", (o.ending.at - from).toFixed(4), "-i", o.clip.mediaPath);
    args.push("-i", o.ending.file);
    var filters = [
      "[0]aresample=" + RATE + ",aformat=channel_layouts=stereo[m]",
      "[1]aresample=" + RATE + ",aformat=channel_layouts=stereo,adelay=" + Math.round((o.ending.at - from) * 1000) + ":all=1[e]",
      "[m][e]amix=inputs=2:normalize=0:duration=longest[o]"
    ];
    var file = path.join(o.tempDir, "ending-preview-" + Date.now().toString(36) + ".wav");
    args.push("-filter_complex", filters.join(";"), "-map", "[o]", "-c:a", "pcm_s16le", file);
    return run(o.ffmpeg, args, false).then(function () { return { file: file, from: from }; });
  }

  function safe(text) {
    return String(text || "Music").replace(/\.[a-z0-9]{2,4}$/i, "").replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "Music";
  }

  // Where the rendered endings live: a Music folder next to the project (same as downloaded music).
  function outFolder(projectPath) {
    var dir = projectPath ? path.join(path.dirname(projectPath), "Music", "Endings")
      : path.join(require("os").homedir(), "Music", "Sadek Editor", "Endings");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  var api = {
    SETTINGS: SETTINGS,
    renderEcho: renderEcho, preview: preview, outFolder: outFolder,
    _internal: { decode: decode, pickBeat: pickBeat, onsets: onsets, reverbIR: reverbIR, writeWav: writeWav }
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEEnding = api;
})(typeof window !== "undefined" ? window : null);
