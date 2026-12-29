// "Food" rough cut: top-view cooking footage cut fast like an ASMR food reel.
// Style taken from cooking footage: shots in cooking order, most 0.3-1.3 s, repeated
// actions (chopping, slicing) as quick bursts of 0.3-0.6 s, one satisfying moment (cheese pull,
// pour, the slice reveal) allowed to run 2-4 s, the finished dish as the payoff, native food sound,
// no talking, no dead hands, nothing idle.
// Pipeline: clips on the timeline -> per clip motion (frame difference) + sound (RMS + onsets) at
// 10 Hz and a frame sheet -> Claude looks at the sheets and picks the shots -> code snaps each shot
// to its sound and turns everything else into extract ranges (the same engine as Rough cut).
// Order stays the timeline order, as in every reference: nothing is moved.
(function (root) {
  var childProcess = require("child_process");
  var crypto = require("crypto");
  var fs = require("fs");
  var path = require("path");

  var RATE = 10;            // samples per second for motion and sound
  var MAX_TILES = 40;       // frames per sheet
  var MIN_SHOT = 0.25;
  var MAX_SHOT = 5;

  var STYLE = [
    "STYLE: an ASMR food reel, filmed from the top (or straight on for drinks), like the editor's references:",
    "- Shots stay in cooking order (the order on the timeline). Never reorder.",
    "- Fast: most shots 0.3 to 1.3 seconds. One action per shot, from just before it happens to the moment it completes (the knife goes through, the pour lands, the sauce hits).",
    "- Repeated actions (chopping, slicing, sprinkling, layering) become quick bursts: 2 to 5 pieces of 0.3 to 0.6 s from the same clip, each on a different stroke.",
    "- The most satisfying moments (cheese pull, a slow pour, the first cut through the finished food, a crunch, sizzle) may run 1.5 to 4 seconds. At most 2 or 3 of these.",
    "- Cut out every idle moment: hands entering or leaving with nothing happening, reaching for tools, adjusting the camera, blur, empty frames, repeated identical strokes, bad focus.",
    "- The sound is the music: start shots on the sound (the crunch, the chop, the pour starting), so the cuts feel rhythmic.",
    "- Hook: the very first shot must grab attention in under a second (a striking ingredient, a knife already moving, a pour). Never open on setup or an empty board.",
    "- Payoff: end on the finished dish: the reveal, the slice, the pull, the stack, the garnish. Hold it 1.5 to 3 seconds."
  ].join("\n");

  function whereFfmpeg() {
    return root && root.SCEAnalyze && root.SCEAnalyze.whereExe ? root.SCEAnalyze.whereExe("ffmpeg") : "ffmpeg";
  }

  function run(exe, args) {
    return new Promise(function (resolve, reject) {
      var p = childProcess.spawn(exe, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      var out = "", err = "";
      p.stdout.on("data", function (c) { out += c; });
      p.stderr.on("data", function (c) { err += c; if (err.length > 20000) err = err.slice(-10000); });
      p.on("error", reject);
      p.on("close", function (code) {
        if (code !== 0) return reject(new Error("ffmpeg failed: " + err.split("\n").filter(Boolean).slice(-2).join(" ")));
        resolve(out);
      });
    });
  }

  // The footage: clips of the video track with the most clips (V1 for a normal food edit).
  function clipsFrom(info) {
    var video = info.tracks.filter(function (t) { return t.kind === "video"; });
    var best = null;
    video.forEach(function (t) {
      var n = t.clips.filter(function (c) { return c.mediaPath; }).length;
      if (n && (!best || n > best.n)) best = { t: t, n: n };
    });
    if (!best) return [];
    return best.t.clips.filter(function (c) { return c.mediaPath && c.end - c.start > 0.2; }).map(function (c, i) {
      return { i: i, name: c.name, mediaPath: c.mediaPath, inPoint: c.inPoint, outPoint: c.outPoint, start: c.start, end: c.end,
        duration: c.end - c.start };
    });
  }

  function series(text, key) {
    var out = [];
    var t = null;
    text.split(/\r?\n/).forEach(function (line) {
      var m = line.match(/pts_time:([\d.]+)/);
      if (m) { t = Number(m[1]); return; }
      var v = line.split(key + "=")[1];
      if (v !== undefined && t !== null) out.push({ t: t, v: Number(v) });
    });
    return out;
  }

  // Resample a {t, v} series onto RATE Hz over [0, duration).
  function grid(list, duration, empty) {
    var n = Math.max(1, Math.ceil(duration * RATE));
    var out = new Array(n).fill(empty);
    list.forEach(function (p) {
      var k = Math.floor(p.t * RATE + 1e-6);
      if (k >= 0 && k < n && isFinite(p.v)) out[k] = p.v;
    });
    return out;
  }

  // Sound onsets: a jump of 6 dB or more over the last 0.3 s, at least 0.15 s apart, above the floor.
  function onsets(db) {
    var sorted = db.filter(function (v) { return v > -90; }).sort(function (a, b) { return a - b; });
    var floor = sorted.length ? sorted[Math.floor(sorted.length * 0.2)] : -60;
    var out = [];
    for (var i = 3; i < db.length; i++) {
      var before = Math.min(db[i - 1], db[i - 2], db[i - 3]);
      if (db[i] - before >= 6 && db[i] > floor + 8 && (!out.length || i / RATE - out[out.length - 1] >= 0.15)) out.push(i / RATE);
    }
    return out;
  }

  // Motion and sound of one clip (only the part used on the timeline). Cached by file + range.
  function measure(clip, cacheDir) {
    var ffmpeg = whereFfmpeg();
    if (!ffmpeg) return Promise.reject(new Error("ffmpeg was not found on PATH."));
    var key = crypto.createHash("sha1").update([clip.mediaPath, clip.inPoint.toFixed(3), clip.outPoint.toFixed(3), "m2"].join("|")).digest("hex").slice(0, 16);
    var file = path.join(cacheDir, "food-" + key + ".json");
    try { return Promise.resolve(JSON.parse(fs.readFileSync(file, "utf8"))); } catch (e) { /* measure it */ }
    var span = ["-ss", clip.inPoint.toFixed(3), "-t", clip.duration.toFixed(3), "-i", clip.mediaPath];
    var motion = run(ffmpeg, ["-hide_banner", "-nostats", "-hwaccel", "auto"].concat(span, ["-an", "-vf",
      "fps=" + RATE + ",scale=160:-2,format=gray,tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-",
      "-f", "null", "-"])).then(function (out) { return grid(series(out, "lavfi.signalstats.YAVG"), clip.duration, 0); });
    var sound = run(ffmpeg, ["-hide_banner", "-nostats"].concat(span, ["-vn", "-af",
      "aresample=16000,asetnsamples=n=" + (16000 / RATE) + ":p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-",
      "-f", "null", "-"])).then(function (out) {
      return grid(series(out, "lavfi.astats.Overall.RMS_level").map(function (p) { return { t: p.t, v: p.v === -Infinity || isNaN(p.v) ? -120 : p.v }; }), clip.duration, -120);
    }, function () { return null; });   // a clip without audio is fine
    return Promise.all([motion, sound]).then(function (r) {
      var m = { motion: r[0].map(function (v) { return Math.round(v * 10) / 10; }), sound: r[1] ? r[1].map(function (v) { return Math.round(v); }) : null };
      m.onsets = m.sound ? onsets(m.sound) : [];
      try { fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(m)); } catch (e) { /* cache is optional */ }
      return m;
    });
  }

  // A grid of frames from the used part of the clip. Tile k shows clip second k / rate.
  function sheet(clip, dir) {
    var rate = Math.min(2, MAX_TILES / clip.duration);
    var tiles = Math.max(1, Math.floor(clip.duration * rate));
    var cols = Math.min(8, tiles);
    var rows = Math.ceil(tiles / cols);
    var out = path.join(dir, "food-clip-" + (clip.i + 1) + ".jpg");
    fs.mkdirSync(dir, { recursive: true });
    return run(whereFfmpeg(), ["-hide_banner", "-loglevel", "error", "-y", "-ss", clip.inPoint.toFixed(3), "-t", clip.duration.toFixed(3),
      "-i", clip.mediaPath, "-an", "-vf", "fps=" + rate.toFixed(4) + ",scale=220:-2,tile=" + cols + "x" + rows, "-frames:v", "1", "-q:v", "5", out])
      .then(function () { return { file: out, rate: rate, cols: cols, tiles: tiles }; });
  }

  // 0-9 per second, so the prompt can show activity without thousands of numbers.
  function digits(list, lo, hi) {
    var out = "";
    for (var s = 0; s * RATE < list.length; s++) {
      var part = list.slice(s * RATE, (s + 1) * RATE);
      var v = Math.max.apply(null, part);
      out += Math.max(0, Math.min(9, Math.round((v - lo) / (hi - lo) * 9)));
    }
    return out;
  }

  function pct(list, q) {
    var s = list.slice().sort(function (a, b) { return a - b; });
    return s.length ? s[Math.floor((s.length - 1) * q)] : 0;
  }

  // target: seconds wanted, or 0 to let the AI decide (15-60). extra: his rules and habits.
  function buildPrompt(seqName, clips, measures, sheets, target, extra) {
    var allMotion = [].concat.apply([], measures.map(function (m) { return m.motion; }));
    var mLo = pct(allMotion, 0.1), mHi = Math.max(mLo + 1, pct(allMotion, 0.98));
    var lines = [];
    lines.push("You are cutting \"" + seqName + "\": " + clips.length + " clips of food footage, " + clips.reduce(function (s, c) { return s + c.duration; }, 0).toFixed(0) +
      "s in total, into a fast ASMR food reel. Look at every frame sheet with the Read tool before deciding.");
    lines.push("");
    lines.push(STYLE);
    lines.push("");
    lines.push("LENGTH: " + (target ? "about " + target + " seconds in total." : "you decide from the footage: 15 to 60 seconds, shorter when there is less going on. Most of these reels are 15 to 35 s."));
    lines.push("");
    lines.push("CLIPS (in timeline order; times below are seconds from the start of each clip):");
    clips.forEach(function (c, k) {
      var m = measures[k], sh = sheets[k];
      lines.push("Clip " + (k + 1) + " \"" + c.name + "\", " + c.duration.toFixed(1) + "s. Frame sheet: " + sh.file +
        " (" + sh.tiles + " frames, left to right then down, frame n = second " + (1 / sh.rate).toFixed(2) + " x n).");
      lines.push("  motion per second 0-9: " + digits(m.motion, mLo, mHi));
      if (m.sound) {
        var sLo = pct(m.sound.filter(function (v) { return v > -100; }), 0.1);
        lines.push("  sound per second 0-9:  " + digits(m.sound, sLo, sLo + 30));
        if (m.onsets.length) lines.push("  sound hits (s): " + m.onsets.slice(0, 80).map(function (t) { return t.toFixed(1); }).join(" "));
      } else {
        lines.push("  no sound");
      }
    });
    lines.push("");
    lines.push("Reply with one short line saying what the dish is, then exactly one ```json block:");
    lines.push("{\"dish\": \"...\", \"shots\": [{\"clip\": 1, \"start\": 2.4, \"end\": 3.1, \"action\": \"knife through the onion\", \"beat\": \"hook\"}]}");
    lines.push("beat is \"hook\" (first shot only), \"process\" or \"payoff\" (the last shot or two). Shots must be in timeline order: by clip, then by start. " +
      "Shots from the same clip must not overlap. Every shot " + MIN_SHOT + " to " + MAX_SHOT + " seconds.");
    if (extra) lines.push(extra);
    return lines.join("\n");
  }

  function jsonBlock(text) {
    var blocks = String(text || "").match(/```(?:json)?\s*([\s\S]*?)```/g) || [];
    var cands = blocks.map(function (b) { return b.replace(/```(?:json)?/g, ""); }).reverse();
    var bare = String(text || "").match(/\{[\s\S]*\}/);
    if (bare) cands.push(bare[0]);
    for (var i = 0; i < cands.length; i++) { try { return JSON.parse(cands[i].trim()); } catch (e) { /* next */ } }
    return null;
  }

  // Start the shot on its sound: a hit within 0.15 s moves the start to just before it.
  function snapToSound(shot, m) {
    var best = null;
    (m.onsets || []).forEach(function (t) {
      if (Math.abs(t - shot.start) <= 0.15 && (!best || Math.abs(t - shot.start) < Math.abs(best - shot.start))) best = t;
    });
    if (best === null) return shot;
    var start = Math.max(0, best - 0.05);
    return Object.assign({}, shot, { start: start, end: Math.max(shot.end, start + MIN_SHOT), snapped: true });
  }

  // Shots from the reply, checked and in timeline order. Returns { dish, shots } or null.
  function parsePlan(text, clips, measures) {
    var b = jsonBlock(text);
    if (!b || !(b.shots instanceof Array)) return null;
    var shots = [];
    b.shots.forEach(function (s) {
      var k = Number(s.clip) - 1;
      var c = clips[k];
      if (!c || typeof s.start !== "number" || typeof s.end !== "number") return;
      var start = Math.max(0, s.start), end = Math.min(c.duration, s.end);
      if (end - start < MIN_SHOT - 0.01) return;
      if (end - start > MAX_SHOT) end = start + MAX_SHOT;
      shots.push(snapToSound({ clip: k, start: start, end: end, action: String(s.action || "").slice(0, 80),
        beat: s.beat === "hook" || s.beat === "payoff" ? s.beat : "process" }, measures[k]));
    });
    return { dish: String(b.dish || "").slice(0, 80), shots: tidy(shots, clips) };
  }

  // Timeline order, no overlaps inside a clip.
  function tidy(shots, clips) {
    shots.sort(function (a, b) { return a.clip - b.clip || a.start - b.start; });
    var out = [];
    shots.forEach(function (s) {
      var prev = out[out.length - 1];
      if (prev && prev.clip === s.clip && s.start < prev.end) {
        if (s.end <= prev.end) return;
        s = Object.assign({}, s, { start: prev.end });
        if (s.end - s.start < MIN_SHOT) return;
      }
      out.push(s);
    });
    return out.map(function (s, i) {
      var c = clips[s.clip];
      s.id = i;
      s.seqStart = c.start + s.start;
      s.seqEnd = c.start + s.end;
      return s;
    });
  }

  // Without an AI: the busiest moments of each clip (motion and sound together), short shots,
  // a burst where there is a lot going on, and a longer hold on the last clip as the payoff.
  function fallbackPlan(clips, measures, target) {
    target = target || Math.min(35, Math.max(15, clips.length * 2.2));
    var total = clips.reduce(function (s, c) { return s + c.duration; }, 0);
    var shots = [];
    clips.forEach(function (c, k) {
      var m = measures[k];
      var last = k === clips.length - 1;
      var budget = Math.max(0.6, target * c.duration / total);
      if (last) budget = Math.max(budget, 2.5);
      var score = m.motion.map(function (v, i) {
        var s = m.sound && m.sound[i] > -100 ? (m.sound[i] + 60) / 30 : 0;
        return v + Math.max(0, s) * 2;
      });
      var taken = [];
      // Best window of `len` seconds between from and to (seconds), away from shots already taken.
      function best(len, from, to) {
        var bestI = -1, bestV = -1;
        for (var i = Math.floor(from * RATE); i + len * RATE <= Math.min(score.length, to * RATE); i++) {
          var t = i / RATE;
          if (taken.some(function (x) { return t < x.end + 0.4 && t + len > x.start - 0.4; })) continue;
          var v = 0;
          for (var j = i; j < i + len * RATE; j++) v += score[j];
          if (v > bestV) { bestV = v; bestI = i; }
        }
        return bestI < 0 ? null : { start: bestI / RATE, end: bestI / RATE + len };
      }
      var used = 0;
      var processEnd = c.duration;
      if (last) {
        // The payoff: the strongest 2.5 s in the last third of the final clip.
        var pay = best(Math.min(2.5, c.duration), c.duration * 2 / 3 - (c.duration < 4 ? c.duration : 0), c.duration);
        if (pay) { pay.payoff = true; taken.push(pay); used += pay.end - pay.start; processEnd = pay.start; }
      }
      // Process shots spread over the clip: one per stretch, so the whole recipe is shown in order.
      var count = Math.max(1, Math.round((budget - used) / 0.6));
      var stretch = processEnd / count;
      for (var n = 0; n < count && stretch >= 0.6; n++) {
        var shot = best(0.6, n * stretch, (n + 1) * stretch);
        if (shot) taken.push(shot);
      }
      taken.forEach(function (x) {
        shots.push(snapToSound({ clip: k, start: x.start, end: Math.min(c.duration, x.end), action: x.payoff ? "the finished dish" : "busiest moment",
          beat: x.payoff ? "payoff" : "process" }, m));
      });
    });
    var out = tidy(shots, clips);
    if (out.length) out[0].beat = "hook";
    return { dish: "", shots: out };
  }

  // Everything not in a kept shot, as frame ranges for the Rough cut engine.
  function toCuts(shots, duration, fps) {
    var keep = shots.slice().sort(function (a, b) { return a.seqStart - b.seqStart; });
    var cuts = [];
    var t = 0;
    keep.forEach(function (s) {
      if (s.seqStart - t > 0.02) cuts.push({ start: t, end: s.seqStart });
      t = Math.max(t, s.seqEnd);
    });
    if (duration - t > 0.02) cuts.push({ start: t, end: duration });
    return cuts.map(function (c) {
      return { inFrame: Math.round(c.start * fps), outFrame: Math.round(c.end * fps), kinds: ["food"], reason: "food: between shots", text: "" };
    }).filter(function (c) { return c.outFrame > c.inFrame; });
  }

  // HOOK / PAYOFF / one marker per beat change, in original sequence time (Rough cut maps them).
  function structure(shots, dish) {
    if (!shots.length) return null;
    var hook = shots[0];
    var payoff = shots.filter(function (s) { return s.beat === "payoff"; })[0] || shots[shots.length - 1];
    return {
      hook: { start: hook.seqStart, end: hook.seqEnd, why: hook.action },
      body: [{ start: shots[Math.min(1, shots.length - 1)].seqStart, end: payoff.seqStart, why: dish ? "making " + dish : "the process" }],
      payoff: { start: payoff.seqStart, end: payoff.seqEnd, why: payoff.action }
    };
  }

  var api = {
    STYLE: STYLE, RATE: RATE,
    clipsFrom: clipsFrom, measure: measure, sheet: sheet, buildPrompt: buildPrompt, parsePlan: parsePlan,
    fallbackPlan: fallbackPlan, toCuts: toCuts, structure: structure,
    _internal: { onsets: onsets, snapToSound: snapToSound, tidy: tidy, digits: digits, grid: grid, series: series }
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEFood = api;
})(typeof window !== "undefined" ? window : null);
