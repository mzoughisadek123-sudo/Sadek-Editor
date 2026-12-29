// Sync cameras: lines up two or more cameras that filmed the same moment, by their sound.
// No AI and no timecode needed. For every pair (a camera 1 file, another camera's file):
//  1. coarse: ffmpeg decodes both to 8 kHz mono; a 100-per-second loudness curve of each (log
//     energy minus its own 1 s average, so different mics and gains still look alike) is
//     cross-correlated with an FFT. The best few peaks are scored by how alike the two curves are
//     where they overlap (Pearson), and the best one wins if it is clearly better than the rest.
//  2. fine: 16 kHz audio around a loud stretch of the overlap, GCC-PHAT (phase only, so the
//     mics' different tone doesn't matter) within 0.15 s of the coarse answer: sub-millisecond.
// The answer is d = (other camera's file time) - (camera 1's file time) for the same moment.
(function (root) {
  var childProcess = require("child_process");
  var fs = require("fs");
  var path = require("path");

  var ENV_RATE = 100;        // loudness curve points per second
  var COARSE_HZ = 8000;
  var FINE_HZ = 16000;
  var FINE_WINDOW = 16;      // seconds of audio used for the fine pass
  var FINE_SEARCH = 0.15;    // seconds either side of the coarse answer
  var MIN_OVERLAP = 6;       // seconds the two files must share to call it a match
  var MAX_SECONDS = 4 * 3600;

  // How sure a match must be. Two unrelated voices can look alike for a few seconds by chance, so
  // the Pearson score counts for more the longer the overlap: z = score * sqrt(overlap s * 5)
  // (about 5 independent loudness points a second). Plus how far it beats the next best answer
  // more than 2 s away. Tested: same take on different mics z 9-11; different voices z under 2.5.
  var STRONG = { z: 6, score: 0.35, margin: 0.12 };
  var OK = { z: 4.5, score: 0.25, margin: 0.07 };

  function whereExe(name) {
    try {
      var out = childProcess.execFileSync("where", [name], { encoding: "utf8", windowsHide: true });
      var hit = out.split(/\r?\n/).filter(function (l) { return /\.exe$/i.test(l.trim()); })[0];
      return hit ? hit.trim() : null;
    } catch (e) { return null; }
  }

  // Decodes a file's audio to mono 16-bit PCM and hands it over chunk by chunk.
  function decode(ffmpeg, file, rate, start, seconds, onSamples) {
    return new Promise(function (resolve, reject) {
      var args = ["-hide_banner", "-loglevel", "error", "-nostdin"];
      if (start > 0) args.push("-ss", start.toFixed(4));
      args.push("-i", file);
      if (seconds > 0) args.push("-t", seconds.toFixed(4));
      args.push("-vn", "-sn", "-dn", "-ac", "1", "-ar", String(rate), "-f", "s16le", "-acodec", "pcm_s16le", "pipe:1");
      var p = childProcess.spawn(ffmpeg, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      var err = "", carry = null;
      p.stdout.on("data", function (buf) {
        if (carry) { buf = Buffer.concat([carry, buf]); carry = null; }
        var n = buf.length >> 1;
        if (buf.length & 1) carry = buf.slice(buf.length - 1);
        var s = new Int16Array(n);
        for (var i = 0; i < n; i++) s[i] = buf.readInt16LE(i * 2);
        onSamples(s);
      });
      p.stderr.on("data", function (d) { err += d; });
      p.on("error", reject);
      p.on("close", function (code) {
        if (code !== 0) return reject(new Error("ffmpeg could not read the sound of " + path.basename(file) + ": " + (err.trim().split("\n").pop() || "failed")));
        resolve();
      });
    });
  }

  // Raw samples (Float32, -1..1) of a stretch of a file.
  function samples(ffmpeg, file, rate, start, seconds) {
    var parts = [], total = 0;
    return decode(ffmpeg, file, rate, Math.max(0, start), seconds, function (s) { parts.push(s); total += s.length; }).then(function () {
      var out = new Float32Array(total), at = 0;
      parts.forEach(function (s) { for (var i = 0; i < s.length; i++) out[at++] = s[i] / 32768; });
      return out;
    });
  }

  // The loudness curve of a whole file: 100 points a second, log energy of the pre-emphasised
  // sound (so rumble and hum count less), minus its own 1 s moving average, then standardised.
  function envelope(ffmpeg, file) {
    var hop = COARSE_HZ / ENV_RATE;
    var vals = [], acc = 0, cnt = 0, prev = 0;
    var cap = MAX_SECONDS * ENV_RATE;
    return decode(ffmpeg, file, COARSE_HZ, 0, 0, function (s) {
      for (var i = 0; i < s.length; i++) {
        var x = s[i] - 0.95 * prev;
        prev = s[i];
        acc += x * x;
        if (++cnt === hop) {
          if (vals.length < cap) vals.push(Math.log(1e-3 + acc / hop));
          acc = 0; cnt = 0;
        }
      }
    }).then(function () { return shape(vals); });
  }

  function shape(vals) {
    var n = vals.length, out = new Float64Array(n);
    if (!n) return { env: out, seconds: 0, quiet: true };
    var half = ENV_RATE >> 1, sum = 0, lo = 0, hi = -1;
    for (var i = 0; i < n; i++) {
      while (hi < Math.min(n - 1, i + half)) sum += vals[++hi];
      while (lo < i - half) sum -= vals[lo++];
      out[i] = vals[i] - sum / (hi - lo + 1);
    }
    var mean = 0, sq = 0;
    for (i = 0; i < n; i++) mean += out[i];
    mean /= n;
    for (i = 0; i < n; i++) { out[i] -= mean; sq += out[i] * out[i]; }
    var sd = Math.sqrt(sq / n);
    if (sd > 1e-9) for (i = 0; i < n; i++) out[i] /= sd;
    // Raw loudness too, to pick a loud stretch for the fine pass.
    return { env: out, raw: vals, seconds: n / ENV_RATE, quiet: !(sd > 0.05) };
  }

  // In-place radix-2 FFT. inverse divides by n.
  function fft(re, im, inverse) {
    var n = re.length, i, j = 0, k, t;
    for (i = 1; i < n; i++) {
      var bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (var len = 2; len <= n; len <<= 1) {
      var ang = (inverse ? 2 : -2) * Math.PI / len;
      var wr = Math.cos(ang), wi = Math.sin(ang);
      for (i = 0; i < n; i += len) {
        var cr = 1, ci = 0;
        for (k = 0; k < len / 2; k++) {
          var a = i + k, b = a + len / 2;
          var xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
          t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
        }
      }
    }
    if (inverse) for (i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }

  function pow2(n) { var p = 1; while (p < n) p <<= 1; return p; }

  // c[k] = sum a[n] b[n + k], for k from -(a.length - 1) to b.length - 1. phat: phase only.
  // band: [lowHz, highHz, rate] keeps only that band (phat only).
  function xcorr(a, b, phat, band) {
    var n = pow2(a.length + b.length);
    var ar = new Float64Array(n), ai = new Float64Array(n), br = new Float64Array(n), bi = new Float64Array(n);
    ar.set(a); br.set(b);
    fft(ar, ai, false); fft(br, bi, false);
    for (var i = 0; i < n; i++) {
      // conj(A) * B
      var r = ar[i] * br[i] + ai[i] * bi[i];
      var im = ar[i] * bi[i] - ai[i] * br[i];
      if (phat) {
        var m = Math.sqrt(r * r + im * im);
        var f = (i <= n / 2 ? i : n - i) * band[2] / n;
        if (m < 1e-12 || f < band[0] || f > band[1]) { r = 0; im = 0; } else { r /= m; im /= m; }
      }
      ar[i] = r; ai[i] = im;
    }
    fft(ar, ai, true);
    return { c: ar, n: n };
  }

  function lagAt(n, idx) { return idx <= n / 2 ? idx : idx - n; }

  // Pearson of a and b where they overlap at lag k (b shifted by k), and the overlap in points.
  function pearson(a, b, k) {
    var s = Math.max(0, -k), e = Math.min(a.length, b.length - k);
    var len = e - s;
    if (len < 2) return { r: 0, len: Math.max(0, len) };
    var ma = 0, mb = 0, i;
    for (i = s; i < e; i++) { ma += a[i]; mb += b[i + k]; }
    ma /= len; mb /= len;
    var sab = 0, saa = 0, sbb = 0;
    for (i = s; i < e; i++) {
      var x = a[i] - ma, y = b[i + k] - mb;
      sab += x * y; saa += x * x; sbb += y * y;
    }
    return { r: saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0, len: len };
  }

  // Coarse match of two loudness curves. Returns { d (seconds), score, margin, overlap }.
  function coarse(ea, eb) {
    var a = ea.env, b = eb.env;
    var minLen = MIN_OVERLAP * ENV_RATE;
    if (a.length < minLen || b.length < minLen) return null;
    var x = xcorr(a, b, false);
    // Candidates: the 8 highest peaks, normalised by overlap so short overlaps aren't punished
    // and long ones don't win just for being long, each at least 2 s apart.
    var cand = [];
    var gap = 2 * ENV_RATE;
    for (var idx = 0; idx < x.n; idx++) {
      var k = lagAt(x.n, idx);
      var ov = Math.min(a.length, b.length - k) - Math.max(0, -k);
      if (ov < minLen) continue;
      var v = x.c[idx] / Math.sqrt(ov);
      if (cand.length < 8 || v > cand[cand.length - 1].v) {
        var near = -1;
        for (var j = 0; j < cand.length; j++) if (Math.abs(cand[j].k - k) < gap) { near = j; break; }
        if (near !== -1) { if (v > cand[near].v) { cand[near] = { k: k, v: v }; } else continue; }
        else cand.push({ k: k, v: v });
        cand.sort(function (p, q) { return q.v - p.v; });
        if (cand.length > 8) cand.length = 8;
      }
    }
    if (!cand.length) return null;
    var scored = cand.map(function (c) {
      // Fine-tune by one point either side before scoring.
      var best = null;
      for (var t = -1; t <= 1; t++) {
        var p = pearson(a, b, c.k + t);
        if (p.len >= minLen && (!best || p.r > best.r)) best = { k: c.k + t, r: p.r, len: p.len };
      }
      return best;
    }).filter(Boolean).sort(function (p, q) { return q.r - p.r; });
    if (!scored.length) return null;
    var top = scored[0];
    var second = scored.filter(function (s) { return Math.abs(s.k - top.k) >= gap; })[0];
    return { d: top.k / ENV_RATE, score: top.r, margin: top.r - (second ? Math.max(0, second.r) : 0), overlap: top.len / ENV_RATE, k: top.k };
  }

  // The loudest FINE_WINDOW seconds inside the overlap (in camera 1's time).
  function loudStretch(ea, k, bSeconds) {
    var raw = ea.raw;
    var s = Math.max(0, -k), e = Math.min(raw.length, Math.floor(bSeconds * ENV_RATE) - k);
    var win = FINE_WINDOW * ENV_RATE;
    if (e - s <= win) return { start: s / ENV_RATE, seconds: Math.max(2, (e - s) / ENV_RATE) };
    var sum = 0, best = -Infinity, at = s, i;
    for (i = s; i < s + win; i++) sum += raw[i];
    for (i = s; i + win <= e; i++) {
      if (sum > best) { best = sum; at = i; }
      if (i + win < e) sum += raw[i + win] - raw[i];
    }
    return { start: at / ENV_RATE, seconds: FINE_WINDOW };
  }

  // Sub-millisecond answer around the coarse one. Null when the fine pass disagrees.
  function fine(ffmpeg, fileA, fileB, ea, eb, c) {
    var w = loudStretch(ea, c.k, eb.seconds);
    var bStart = w.start + c.d - FINE_SEARCH;
    var pad = bStart < 0 ? -bStart : 0;
    return Promise.all([
      samples(ffmpeg, fileA, FINE_HZ, w.start, w.seconds),
      samples(ffmpeg, fileB, FINE_HZ, Math.max(0, bStart), w.seconds + 2 * FINE_SEARCH - pad)
    ]).then(function (r) {
      var a = r[0], b = r[1];
      if (a.length < FINE_HZ || b.length < FINE_HZ) return null;
      var x = xcorr(a, b, true, [150, 5000, FINE_HZ]);
      // b starts at B time bStart (+pad if clipped at 0); the coarse answer is at lag FINE_SEARCH - pad.
      var center = Math.round((FINE_SEARCH - pad) * FINE_HZ);
      var reach = Math.round(FINE_SEARCH * FINE_HZ);
      var best = -Infinity, bestK = 0, sum = 0, count = 0;
      for (var k = center - reach; k <= center + reach; k++) {
        var idx = k >= 0 ? k : x.n + k;
        var v = x.c[idx];
        sum += Math.abs(v); count++;
        if (v > best) { best = v; bestK = k; }
      }
      var avg = sum / Math.max(1, count);
      if (!(best > avg * 6)) return null;   // no clear peak: keep the coarse answer
      // Parabolic interpolation for a fraction of a sample.
      var y0 = x.c[(bestK - 1 + x.n) % x.n], y1 = best, y2 = x.c[(bestK + 1) % x.n];
      var den = y0 - 2 * y1 + y2;
      var frac = den !== 0 ? 0.5 * (y0 - y2) / den : 0;
      var bAt = Math.max(0, bStart) + (bestK + frac) / FINE_HZ;
      return { d: bAt - w.start, sharp: best / avg };
    });
  }

  function verdict(score, margin, overlap) {
    var z = score * Math.sqrt(Math.max(0, overlap) * 5);
    if (z >= STRONG.z && score >= STRONG.score && margin >= STRONG.margin) return "strong";
    if (z >= OK.z && score >= OK.score && margin >= OK.margin) return "ok";
    return "weak";
  }

  // Lines up one file against another. Resolves { d, score, margin, overlap, fine, match }.
  // envCache: { file: Promise<envelope> } so each file is only decoded once.
  function pair(ffmpeg, fileA, fileB, envCache) {
    function env(f) {
      if (!envCache[f]) envCache[f] = envelope(ffmpeg, f);
      return envCache[f];
    }
    return Promise.all([env(fileA), env(fileB)]).then(function (e) {
      if (e[0].quiet || e[1].quiet) return { match: "silent", score: 0, margin: 0, overlap: 0 };
      var c = coarse(e[0], e[1]);
      if (!c) return { match: "weak", score: 0, margin: 0, overlap: 0 };
      var m = verdict(c.score, c.margin, c.overlap);
      var out = { d: c.d, score: round(c.score, 3), margin: round(c.margin, 3), overlap: round(c.overlap, 1), match: m, fine: false };
      if (m === "weak") return out;
      return fine(ffmpeg, fileA, fileB, e[0], e[1], c).then(function (f) {
        if (f && Math.abs(f.d - c.d) <= FINE_SEARCH) { out.d = f.d; out.fine = true; }
        out.d = round(out.d, 5);
        return out;
      }, function () { out.d = round(out.d, 5); return out; });
    });
  }

  function round(v, n) { var p = Math.pow(10, n); return Math.round(v * p) / p; }

  // Which files on the footage sequence are which camera.
  // Camera 1: video files on the lowest track that has any, usually V1 (their sound is the edit's sound).
  // Other cameras: video files on the tracks above it that aren't on it, grouped by track.
  var VIDEO = /\.(mp4|mov|mxf|mts|m2ts|avi|mkv|m4v|webm|braw|r3d|3gp|insv|hevc|h264|mpg|mpeg|wmv)$/i;
  function cameras(info) {
    var byTrack = {}, order = [];
    info.tracks.forEach(function (t) {
      if (t.kind !== "video") return;
      t.clips.forEach(function (c) {
        if (!c.mediaPath || !VIDEO.test(c.mediaPath)) return;
        var n = t.index + 1;
        if (!byTrack[n]) { byTrack[n] = []; order.push(n); }
        if (byTrack[n].indexOf(c.mediaPath) === -1) byTrack[n].push(c.mediaPath);
      });
    });
    order.sort(function (a, b) { return a - b; });
    var mainTrack = order.length ? order[0] : 1;
    var main = byTrack[mainTrack] || [];
    var others = [];
    var taken = {};
    order.forEach(function (n) {
      if (n === mainTrack) return;
      var files = byTrack[n].filter(function (f) { return main.indexOf(f) === -1 && !taken[f]; });
      files.forEach(function (f) { taken[f] = true; });
      if (files.length) others.push({ track: n, files: files });
    });
    return { main: main, mainTrack: mainTrack, others: others };
  }

  // Finds every camera's offset. onProgress(done, total, label).
  // Resolves { cameras: [{ n, track, files }], pairs: [{ a, b, camera, d, score, margin, overlap, match, fine }],
  //            unmatched: [{ file, camera, why }] }.
  function sync(info, opts) {
    opts = opts || {};
    var ffmpeg = opts.ffmpeg || whereExe("ffmpeg");
    if (!ffmpeg) return Promise.reject(new Error("ffmpeg was not found on PATH."));
    var cams = cameras(info);
    if (!cams.main.length) return Promise.reject(new Error("there is no camera footage on the timeline"));
    var list = cams.others.map(function (o, i) { return { n: i + 2, track: o.track, files: o.files }; });
    var jobs = [];
    list.forEach(function (cam) {
      cam.files.forEach(function (b) { cams.main.forEach(function (a) { jobs.push({ a: a, b: b, camera: cam.n }); }); });
    });
    var envCache = {}, results = [], done = 0;
    var chain = Promise.resolve();
    jobs.forEach(function (j) {
      chain = chain.then(function () {
        if (opts.stopped && opts.stopped()) throw new Error("Stopped.");
        if (opts.onProgress) opts.onProgress(done, jobs.length, "Matching " + path.basename(j.b) + " to " + path.basename(j.a));
        return pair(ffmpeg, j.a, j.b, envCache).then(function (r) {
          r.a = j.a; r.b = j.b; r.camera = j.camera;
          results.push(r);
        }, function (err) {
          results.push({ a: j.a, b: j.b, camera: j.camera, match: "error", why: err.message, score: 0, margin: 0, overlap: 0 });
        }).then(function () { done++; });
      });
    });
    return chain.then(function () {
      var pairs = results.filter(function (r) { return r.match === "strong" || r.match === "ok"; });
      var unmatched = [];
      list.forEach(function (cam) {
        cam.files.forEach(function (b) {
          if (pairs.some(function (p) { return p.b === b; })) return;
          var tries = results.filter(function (r) { return r.b === b; });
          var err = tries.filter(function (r) { return r.match === "error"; })[0];
          var silent = tries.some(function (r) { return r.match === "silent"; });
          unmatched.push({ file: b, camera: cam.n, why: err ? err.why : silent ? "no sound to match by" : "its sound doesn't match camera 1" });
        });
      });
      if (opts.onProgress) opts.onProgress(jobs.length, jobs.length, "Matched");
      return { cameras: list, pairs: pairs, unmatched: unmatched, main: cams.main, mainTrack: cams.mainTrack };
    });
  }

  // Where each other camera goes on the synced copy: for every camera 1 clip on its track, the same
  // moment from every matched file of every other camera, clipped to what that file holds.
  // durations: { file: seconds }. Returns [{ file, camera, track, start, in, out }].
  function placements(info, result, durations) {
    var at = (result.mainTrack || 1) - 1;
    var v1 = info.tracks.filter(function (t) { return t.kind === "video" && t.index === at; })[0];
    if (!v1) return [];
    var out = [];
    v1.clips.forEach(function (c) {
      if (!c.mediaPath) return;
      result.pairs.filter(function (p) { return p.a === c.mediaPath; }).forEach(function (p) {
        var cam = result.cameras.filter(function (k) { return k.n === p.camera; })[0];
        var inB = c.inPoint + p.d, outB = c.outPoint + p.d;
        var dur = durations[p.b] || Infinity;
        var s = Math.max(0, -inB), e = Math.max(0, outB - dur);
        if (outB - e - (inB + s) < 0.1) return;   // that camera wasn't rolling here
        out.push({ file: p.b, camera: p.camera, track: cam ? cam.track : p.camera,
          start: round(c.start + s, 4), in: round(inB + s, 4), out: round(outB - e, 4), seconds: isFinite(dur) ? dur : 0 });
      });
    });
    // A camera split into files that overlap: the later piece starts where the earlier one ends.
    out.sort(function (p, q) { return p.camera - q.camera || p.start - q.start; });
    var kept = [];
    out.forEach(function (p) {
      var prev = kept.filter(function (k) { return k.camera === p.camera; }).pop();
      var prevEnd = prev ? prev.start + (prev.out - prev.in) : -Infinity;
      if (prevEnd > p.start) {
        var cut = prevEnd - p.start;
        if (p.out - p.in - cut < 0.1) return;
        p.start = round(p.start + cut, 4); p.in = round(p.in + cut, 4);
      }
      kept.push(p);
    });
    return kept;
  }

  // The camera-N moment for a moment of any camera's file. Null if that camera wasn't rolling.
  // map: { pairs, durations }. file/t: a file and a second in it. Returns { file, t }.
  function toCamera(map, file, t, camera) {
    var pairs = map.pairs || [];
    // Back to camera 1 time first.
    var a = null, ta = t;
    if (pairs.some(function (p) { return p.a === file; })) a = file;
    else {
      var from = pairs.filter(function (p) { return p.b === file; })[0];
      if (!from) return null;
      a = from.a; ta = t - from.d;
    }
    if (camera === 1) return { file: a, t: ta };
    var hits = pairs.filter(function (p) { return p.a === a && p.camera === camera; });
    for (var i = 0; i < hits.length; i++) {
      var tb = ta + hits[i].d;
      var dur = (map.durations || {})[hits[i].b] || Infinity;
      if (tb >= 0 && tb < dur) return { file: hits[i].b, t: tb, d: hits[i].d };
    }
    return null;
  }

  var api = {
    sync: sync, cameras: cameras, placements: placements, toCamera: toCamera, pair: pair,
    _internal: { envelope: envelope, coarse: coarse, xcorr: xcorr, fft: fft, pearson: pearson, verdict: verdict, shape: shape }
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCECamSync = api;
})(typeof window !== "undefined" ? window : null);
