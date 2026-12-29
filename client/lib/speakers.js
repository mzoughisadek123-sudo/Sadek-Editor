// Who is speaking: labels every transcript word with a speaker, for the interview Rough cut
// ("keep only the guest, remove the interviewer").
// Sources, best first:
//  1. ElevenLabs diarization (speaker per word), when an ElevenLabs key is set;
//  2. separate microphones: one audio track per person, or a stereo recording with one person
//     per channel. Each word goes to the mic that is clearly loudest while it is spoken;
//  3. sherpa-onnx speaker diarization on this PC (free, no account): voices told apart by sound,
//     for interviews recorded on one shared mic;
//  4. nothing: Claude then tells the interviewer from the guest by what they say.
// Claude always makes the final call on which speaker is the interviewer.
(function (root) {
  var childProcess = require("child_process");
  var fs = require("fs");
  var path = require("path");

  var RATE = 8000;
  var HOP = 0.05;           // seconds per loudness frame
  var MARGIN_DB = 4;        // a mic must beat the others by this much to claim a word
  var SAME_SOURCE = 0.97;   // envelopes this correlated are the same signal (e.g. dual-mono)
  var NEAR_DB = 6;          // voices this close to the loudest one count as on mic
  var QUIET_DB = 14;        // speech this far under the main speaker is someone in the background

  function pcm(ffmpeg, file, from, dur, channel) {
    return new Promise(function (resolve, reject) {
      var args = ["-hide_banner", "-loglevel", "error", "-nostdin", "-ss", from.toFixed(3), "-t", dur.toFixed(3), "-i", file, "-vn", "-map", "0:a:0"];
      if (channel !== null) args.push("-af", "pan=mono|c0=c" + channel);
      args.push("-ac", "1", "-ar", String(RATE), "-f", "f32le", "-");
      var p = childProcess.spawn(ffmpeg, args, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
      var chunks = [];
      p.stdout.on("data", function (c) { chunks.push(c); });
      p.on("error", reject);
      p.on("close", function (code) {
        if (code !== 0) return reject(new Error("ffmpeg could not read " + path.basename(file)));
        var buf = Buffer.concat(chunks);
        resolve(new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4)));
      });
    });
  }

  function channelsOf(file) {
    try {
      var out = childProcess.execFileSync(findProbe(), ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=channels", "-of", "csv=p=0", file],
        { encoding: "utf8", windowsHide: true });
      return parseInt(out, 10) || 1;
    } catch (e) {
      return 1;
    }
  }

  var probe = null;
  function findProbe() {
    if (probe) return probe;
    var ff = root && root.SCEAnalyze ? root.SCEAnalyze.whereExe("ffmpeg") : "ffmpeg";
    probe = ff ? path.join(path.dirname(ff), "ffprobe.exe") : "ffprobe";
    return probe;
  }

  // Loudness (dB per 50 ms, sequence time) of one source: an audio track, or one channel of it.
  function sourceEnvelope(ffmpeg, track, channel, duration) {
    var n = Math.ceil(duration / HOP);
    var env = new Float32Array(n);
    for (var i = 0; i < n; i++) env[i] = -100;
    return Promise.all(track.clips.filter(function (c) { return c.mediaPath && fs.existsSync(c.mediaPath); }).map(function (c) {
      return pcm(ffmpeg, c.mediaPath, c.inPoint, c.end - c.start, channel).then(function (x) {
        var hop = Math.round(RATE * HOP);
        var first = Math.round(c.start / HOP);
        for (var f = 0; f * hop < x.length; f++) {
          var e = 0, end = Math.min(x.length, (f + 1) * hop);
          for (var k = f * hop; k < end; k++) e += x[k] * x[k];
          var at = first + f;
          if (at < n) env[at] = 10 * Math.log10(e / Math.max(1, end - f * hop) + 1e-10);
        }
      }).catch(function () { /* unreadable clip: stays silent */ });
    })).then(function () { return env; });
  }

  function correlation(a, b) {
    var n = Math.min(a.length, b.length), ma = 0, mb = 0, count = 0, i;
    for (i = 0; i < n; i++) if (a[i] > -60 || b[i] > -60) { ma += a[i]; mb += b[i]; count++; }
    if (count < 20) return 1;
    ma /= count; mb /= count;
    var s = 0, sa = 0, sb = 0;
    for (i = 0; i < n; i++) {
      if (!(a[i] > -60 || b[i] > -60)) continue;
      var x = a[i] - ma, y = b[i] - mb;
      s += x * y; sa += x * x; sb += y * y;
    }
    return s / Math.sqrt(sa * sb + 1e-9);
  }

  // Mic-based labels. Resolves { method, labels: [label|null per word], sources: [name] } or null
  // when there is only one distinct audio source.
  function fromMics(ffmpeg, seq, words) {
    var tracks = seq.tracks.filter(function (t) {
      return t.kind === "audio" && !t.muted && t.clips.some(function (c) { return c.mediaPath; });
    });
    var candidates = [];
    tracks.forEach(function (t) {
      var first = t.clips.filter(function (c) { return c.mediaPath; })[0];
      var ch = channelsOf(first.mediaPath);
      if (tracks.length === 1 && ch >= 2) {
        candidates.push({ name: "A" + (t.index + 1) + " left", track: t, channel: 0 });
        candidates.push({ name: "A" + (t.index + 1) + " right", track: t, channel: 1 });
      } else {
        candidates.push({ name: "A" + (t.index + 1) + (t.name ? " (" + t.name + ")" : ""), track: t, channel: null });
      }
    });
    if (candidates.length < 2) return Promise.resolve(null);
    return Promise.all(candidates.map(function (c) { return sourceEnvelope(ffmpeg, c.track, c.channel, seq.duration); })).then(function (envs) {
      // Drop sources that are copies of another (dual-mono stereo, the same file on two tracks).
      var keep = [];
      envs.forEach(function (e, i) {
        if (!keep.some(function (k) { return correlation(envs[k], e) > SAME_SOURCE; })) keep.push(i);
      });
      if (keep.length < 2) return null;
      var labels = words.map(function (w) {
        var a = Math.floor(w.start / HOP), b = Math.max(a + 1, Math.ceil(w.end / HOP));
        var levels = keep.map(function (k) {
          var s = 0, n = 0;
          for (var f = a; f < b && f < envs[k].length; f++) { s += Math.pow(10, envs[k][f] / 10); n++; }
          return 10 * Math.log10(s / Math.max(1, n) + 1e-10);
        });
        var order = levels.map(function (l, i) { return i; }).sort(function (x, y) { return levels[y] - levels[x]; });
        return levels[order[0]] - levels[order[1]] >= MARGIN_DB ? "S" + (order[0] + 1) : null;
      });
      var labelled = labels.filter(Boolean).length;
      if (labelled < words.length * 0.4) return null;   // mics too similar to tell apart
      return { method: "separate microphones (" + keep.map(function (k) { return candidates[k].name; }).join(", ") + ")",
        labels: labels, sources: keep.map(function (k, i) { return "S" + (i + 1) + " = " + candidates[k].name; }) };
    });
  }

  // ElevenLabs labels mapped onto the whisper words by time.
  function fromDiarization(words, elWords) {
    var ids = {};
    var j = 0;
    var labels = words.map(function (w) {
      var mid = (w.start + w.end) / 2;
      while (j < elWords.length - 1 && elWords[j].end < mid - 0.3) j++;
      var best = null, dist = 1;
      for (var k = Math.max(0, j - 2); k < Math.min(elWords.length, j + 4); k++) {
        var e = elWords[k];
        var d = mid < e.start ? e.start - mid : mid > e.end ? mid - e.end : 0;
        if (d < dist) { dist = d; best = e; }
      }
      if (!best || !best.speaker) return null;
      if (!ids[best.speaker]) ids[best.speaker] = "S" + (Object.keys(ids).length + 1);
      return ids[best.speaker];
    });
    if (Object.keys(ids).length < 2) return null;
    return { method: "ElevenLabs speaker detection", labels: labels,
      sources: Object.keys(ids).map(function (k) { return ids[k] + " = ElevenLabs " + k; }) };
  }

  // ---- sherpa-onnx (local diarization) ----
  function findSherpa() {
    var base = path.join(require("os").homedir(), "sherpa-onnx");
    try {
      var dirs = fs.readdirSync(base).filter(function (d) { return /^sherpa-onnx-v/.test(d); }).sort().reverse();
      for (var i = 0; i < dirs.length; i++) {
        var exe = path.join(base, dirs[i], "bin", "sherpa-onnx-offline-speaker-diarization.exe");
        var seg = path.join(base, "models", "sherpa-onnx-pyannote-segmentation-3-0", "model.onnx");
        var emb = path.join(base, "models", "3dspeaker_campplus_en.onnx");
        if (fs.existsSync(exe) && fs.existsSync(seg) && fs.existsSync(emb)) return { exe: exe, seg: seg, emb: emb };
      }
    } catch (e) { /* not installed */ }
    return null;
  }

  // Runs on the cached 16 kHz mono speech audio; prints lines like "0.318 -- 6.865 speaker_00".
  function fromSherpa(analysis, words) {
    var sh = findSherpa();
    if (!sh || !analysis.speechWav) return Promise.resolve(null);
    var threads = String(Math.max(4, Math.min(12, require("os").cpus().length - 4)));
    return new Promise(function (resolve) {
      childProcess.execFile(sh.exe, ["--segmentation.pyannote-model=" + sh.seg, "--embedding.model=" + sh.emb,
        "--clustering.cluster-threshold=0.5", "--segmentation.num-threads=" + threads, "--embedding.num-threads=" + threads, analysis.speechWav],
        { windowsHide: true, timeout: 30 * 60000, maxBuffer: 64 * 1024 * 1024 }, function (err, stdout, stderr) {
          var segs = [];
          String(stdout || "").concat("\n", stderr || "").split(/\r?\n/).forEach(function (l) {
            var m = l.match(/([\d.]+)\s*--\s*([\d.]+)\s+speaker_(\d+)/);
            if (m) segs.push({ start: parseFloat(m[1]), end: parseFloat(m[2]), id: Number(m[3]) });
          });
          var ids = {};
          segs.forEach(function (g) { ids[g.id] = true; });
          if (Object.keys(ids).length < 2) return resolve(null);
          var labels = words.map(function (w) {
            var mid = (w.start + w.end) / 2, best = null, dist = 0.5;
            segs.forEach(function (g) {
              var d = mid < g.start ? g.start - mid : mid > g.end ? mid - g.end : 0;
              if (d < dist) { dist = d; best = g; }
            });
            return best ? "S" + (best.id + 1) : null;
          });
          resolve({ method: "voice detection on this PC (sherpa-onnx)", labels: labels,
            sources: Object.keys(ids).map(function (k) { return "S" + (Number(k) + 1) + " = voice " + (Number(k) + 1); }) });
        });
    });
  }

  // Turns: runs of words by the same speaker (or, unlabelled, phrases split at pauses / sentence ends).
  function turns(words, labels) {
    var out = [];
    var cur = null;
    words.forEach(function (w, i) {
      var who = labels ? labels[i] : null;
      var prev = words[i - 1];
      var split = !cur || (labels ? (who && cur.speaker && who !== cur.speaker) : (w.start - prev.end > 0.6 || /[.?!]$/.test(prev.text) || cur.words.length >= 40));
      if (split) {
        cur = { id: out.length + 1, speaker: who, first: i, last: i, words: [] };
        out.push(cur);
      }
      if (!cur.speaker && who) cur.speaker = who;
      cur.words.push(w);
      cur.last = i;
    });
    out.forEach(function (t) {
      t.start = t.words[0].start;
      t.end = t.words[t.words.length - 1].end;
      t.text = t.words.map(function (w) { return w.text; }).join(" ");
    });
    return out;
  }

  function clock(s) {
    var m = Math.floor(s / 60), r = s - m * 60;
    return m + ":" + (r < 10 ? "0" : "") + r.toFixed(1);
  }

  function buildPrompt(seqName, turnList, info) {
    var lines = [];
    lines.push("\"" + seqName + "\" is an interview or podcast. The editor wants ONLY the guest: remove every part where the interviewer/host speaks " +
      "(questions, set-ups, comments, reactions like \"yeah\", \"wow\", \"mm-hmm\", \"right\"), so the guest's answers play back to back.");
    if (info) {
      lines.push("Speaker labels come from " + info.method + " (" + info.sources.join("; ") + "). They are usually right but can slip at turn edges.");
      lines.push("First decide which label is the interviewer (who asks the questions) and which is the guest (who answers at length).");
    } else {
      lines.push("There are no speaker labels: tell the interviewer from the guest by what is said (questions, short prompts, reactions vs. long answers).");
    }
    lines.push("Keep a guest turn even when it is short. Keep an interviewer line ONLY if the guest's next answer makes no sense without it; say so in the reason.");
    lines.push("");
    lines.push("TURNS:");
    turnList.forEach(function (t) {
      lines.push("[" + t.id + "] " + clock(t.start) + "-" + clock(t.end) + " " + (t.speaker || "?") + ": " + t.text);
    });
    lines.push("");
    lines.push("Reply with one short line saying who is who, then exactly one ```json block:");
    lines.push("{\"interviewer\": \"S2\", \"guest\": \"S1\", \"remove\": [{\"id\": 3, \"reason\": \"question: what got you started\"}]}");
    lines.push("Use the turn ids. interviewer/guest are labels, or \"?\" when there are none.");
    return lines.join("\n");
  }

  function parseReply(text) {
    var blocks = text.match(/```(?:json)?\s*([\s\S]*?)```/g) || [];
    var candidates = blocks.map(function (b) { return b.replace(/```(?:json)?/g, ""); }).reverse();
    var bare = text.match(/\{[\s\S]*\}/);
    if (bare) candidates.push(bare[0]);
    for (var i = 0; i < candidates.length; i++) {
      try {
        var j = JSON.parse(candidates[i].trim());
        if (j && j.remove instanceof Array) return j;
      } catch (e) { /* next */ }
    }
    return null;
  }

  // Cut ranges for the removed turns. The cut runs from just before the interviewer's first word to
  // just before the guest's next word, so answers follow each other without a gap. A turn the guest
  // talks over is skipped: cutting it would cut the guest too.
  function cutsFor(reply, turnList, words, labels) {
    var byId = {};
    turnList.forEach(function (t) { byId[t.id] = t; });
    var cuts = [];
    var skipped = 0;
    (reply.remove || []).forEach(function (r) {
      var t = byId[r && r.id];
      if (!t) return;
      if (labels && reply.guest && reply.guest !== "?") {
        var overlap = words.some(function (w, i) { return labels[i] === reply.guest && w.end > t.start + 0.1 && w.start < t.end - 0.1 && (i < t.first || i > t.last); });
        if (overlap) { skipped++; return; }
      }
      var before = t.first > 0 ? words[t.first - 1].end : 0;
      var after = t.last < words.length - 1 ? words[t.last + 1].start : null;
      var start = Math.max(before, t.start - Math.min(0.08, (t.start - before) / 2));
      var end = after !== null ? Math.max(t.end, after - 0.06) : t.end + 0.2;
      cuts.push({ start: start, end: end, kind: "interviewer", reason: "interviewer: " + String(r.reason || "question") });
    });
    return { cuts: cuts, skipped: skipped };
  }

  // ---- talking head: keep the person on camera ----
  // The person on camera is close to the mic; a director, crew or anyone behind them is far from it.
  // Loudness of each word, from the sequence's 16 kHz mono speech audio.
  function wordLevels(wavFile, words) {
    var wav = fs.readFileSync(wavFile);
    var at = 12;
    while (at + 8 < wav.length && wav.toString("latin1", at, at + 4) !== "data") at += 8 + wav.readUInt32LE(at + 4);
    var start = at + 8;
    var samples = Math.floor((wav.length - start) / 2);
    return words.map(function (w) {
      var from = Math.floor(w.start * 16000), to = Math.min(samples, Math.ceil(Math.max(w.end, w.start + 0.1) * 16000));
      var e = 0;
      for (var i = from; i < to; i++) { var s = wav.readInt16LE(start + i * 2) / 32768; e += s * s; }
      return 10 * Math.log10(e / Math.max(1, to - from) + 1e-10);
    });
  }

  function median(list) {
    var s = list.slice().sort(function (a, b) { return a - b; });
    return s.length ? s[Math.floor(s.length / 2)] : -100;
  }

  // The main speaker talks the most among the voices close to the mic. A director can out-talk the
  // person on camera, so a far-away voice never wins on talk time alone.
  function pickMain(words, labels, levels) {
    var voices = {};
    words.forEach(function (w, i) {
      var who = labels[i];
      if (!who) return;
      var v = voices[who] = voices[who] || { label: who, seconds: 0, levels: [] };
      v.seconds += w.end - w.start;
      v.levels.push(levels ? levels[i] : 0);
    });
    var list = Object.keys(voices).map(function (k) { voices[k].level = median(voices[k].levels); return voices[k]; });
    var total = list.reduce(function (s, v) { return s + v.seconds; }, 0);
    var real = list.filter(function (v) { return v.seconds >= total * 0.15; });
    var loudest = Math.max.apply(null, (real.length ? real : list).map(function (v) { return v.level; }));
    return (real.length ? real : list).filter(function (v) { return v.level >= loudest - NEAR_DB; })
      .sort(function (a, b) { return b.seconds - a.seconds; })[0];
  }

  // Which words belong to someone else. Resolves runs of those words into cuts. A word or two tagged
  // as another voice in the middle of a sentence is usually a labelling slip, so it needs to be
  // quieter too, or stand apart from the speech around it.
  function backgroundRuns(words, labels, levels, main, mainLevel) {
    var isOther = words.map(function (w, i) {
      if (levels && levels[i] < mainLevel - QUIET_DB) return true;
      return !!(labels && labels[i] && labels[i] !== main);
    });
    var runs = [];
    var run = null;
    words.forEach(function (w, i) {
      if (!isOther[i]) { run = null; return; }
      if (!run) { run = { first: i, last: i }; runs.push(run); }
      run.last = i;
    });
    return runs.filter(function (r) {
      var count = r.last - r.first + 1;
      var seconds = words[r.last].end - words[r.first].start;
      if (count >= 3 || seconds >= 0.6) return true;
      var level = 0;
      var named = true;   // another voice by label, not only a quiet word
      for (var i = r.first; i <= r.last; i++) {
        if (levels) level += levels[i] / count;
        if (!labels || !labels[i] || labels[i] === main) named = false;
      }
      var before = r.first > 0 ? words[r.first].start - words[r.first - 1].end : 1;
      var after = r.last < words.length - 1 ? words[r.last + 1].start - words[r.last].end : 1;
      return (named && levels && level < mainLevel - 6) || (before > 0.25 && after > 0.25);
    });
  }

  // Resolves { keep: [bool per word], cuts, method, main } for Solo / talking head.
  function mainVoice(analysis, settings, onStep) {
    var words = analysis.words;
    var levels = null;
    try { levels = wordLevels(analysis.speechWav, words); } catch (e) { /* speaker labels alone */ }
    var labelled = words.some(function (w) { return w.speaker; });
    var source = labelled ? Promise.resolve(fromDiarization(words, words))
      : detect(analysis, settings, onStep).then(function (d) { return d.info; });
    return source.then(function (info) {
      var labels = info ? info.labels : null;
      var main = labels ? pickMain(words, labels, levels) : null;
      var near = labels && main ? words.map(function (w, i) { return levels && labels[i] === main.label ? levels[i] : null; }).filter(function (l) { return l !== null; }) : levels;
      var mainLevel = near ? median(near) : 0;
      var runs = backgroundRuns(words, labels, levels, main && main.label, mainLevel);
      var keep = words.map(function () { return true; });
      var cuts = [];
      runs.forEach(function (r) {
        for (var i = r.first; i <= r.last; i++) keep[i] = false;
        var text = words.slice(r.first, r.last + 1).map(function (w) { return w.text; }).join(" ");
        var before = r.first > 0 ? words[r.first - 1].end : 0;
        var after = r.last < words.length - 1 ? words[r.last + 1].start : null;
        cuts.push({ start: Math.max(before, words[r.first].start - 0.05), end: after !== null ? Math.max(words[r.last].end, after - 0.04) : words[r.last].end + 0.2,
          kind: "background", reason: "someone else: \"" + (text.length > 70 ? text.slice(0, 70) + "…" : text) + "\"" });
      });
      return { keep: keep, cuts: cuts, main: main ? main.label : null, method: info ? info.method : "loudness" };
    });
  }

  // Resolves { info (or null), turns } for the analysis. elevenKey: optional, for diarization.
  function detect(analysis, settings, onStep) {
    var words = analysis.words;
    var key = root && root.SCEClaude ? root.SCEClaude.sttKey(settings) : settings.elevenKey;
    var tryEleven = key && root && root.SCEElevenLabs
      ? root.SCEElevenLabs.transcribe({ cacheDir: analysis.cacheDir, jobDir: analysis.jobDir, speechWav: analysis.speechWav,
          ffmpeg: analysis.ffmpeg, sequence: analysis.sequence }, key, onStep)
          .then(function (el) { return fromDiarization(words, el); }, function () { return null; })
      : Promise.resolve(null);
    return tryEleven.then(function (info) {
      if (info) return info;
      onStep("Comparing the microphones…");
      return fromMics(analysis.ffmpeg, analysis.sequence, words).catch(function () { return null; });
    }).then(function (info) {
      if (info) return info;
      onStep("Telling the voices apart (on this PC)…");
      return fromSherpa(analysis, words);
    }).then(function (info) {
      return { info: info, turns: turns(words, info ? info.labels : null) };
    });
  }

  var api = { detect: detect, buildPrompt: buildPrompt, parseReply: parseReply, cutsFor: cutsFor, mainVoice: mainVoice,
    findSherpa: findSherpa, _internal: { fromSherpa: fromSherpa, turns: turns, fromDiarization: fromDiarization, fromMics: fromMics, correlation: correlation,
      wordLevels: wordLevels, pickMain: pickMain } };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCESpeakers = api;
})(typeof window !== "undefined" ? window : null);
