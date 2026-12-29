// His editing style, learned by watching. No AI runs here: the panel takes a light snapshot of a
// sequence after he stops editing for a moment, and this turns it into numbers (shot lengths,
// B-roll, cuts per minute, sound effects) kept per sequence. Full edit reads the profile, plus what
// he changed after each Full edit, which is the strongest lesson of all.
// Saved in %USERPROFILE%\SadekEditor-memory\style.json, next to memory.json.
(function (root) {
  var fs = require("fs");
  var os = require("os");
  var path = require("path");

  var DIR = path.join(os.homedir(), "SadekEditor-memory");
  var FILE = path.join(DIR, "style.json");
  var MAX_SEQUENCES = 80;
  var VIDEO_RE = /\.(mp4|mov|mxf|m4v|avi|mkv|mts|webm|braw|r3d|jpe?g|png|gif|tiff?|psd)$/i;

  function load() {
    var s = null;
    try { s = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch (e) { /* first run */ }
    s = s || {};
    s.sequences = s.sequences || {};
    s.fullEdits = s.fullEdits || {};
    s.scannedProjects = s.scannedProjects || {};
    s.edits = s.edits || 0;
    return s;
  }

  function save(s) {
    try {
      if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify(s, null, 1));
    } catch (e) { /* learning is a bonus */ }
  }

  function median(list) {
    if (!list.length) return null;
    var a = list.slice().sort(function (x, y) { return x - y; });
    var m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }

  function round(n, d) {
    if (n === null || n === undefined || isNaN(n)) return null;
    var f = Math.pow(10, d === undefined ? 1 : d);
    return Math.round(n * f) / f;
  }

  // Length of the union of [start, end] spans.
  function covered(spans) {
    var a = spans.slice().sort(function (x, y) { return x[0] - y[0]; });
    var total = 0, s = null, e = null;
    a.forEach(function (p) {
      if (s === null || p[0] > e) { if (s !== null) total += e - s; s = p[0]; e = p[1]; }
      else if (p[1] > e) e = p[1];
    });
    if (s !== null) total += e - s;
    return total;
  }

  // info: sce_getSequenceInfo() output. Null when the sequence is too small to say anything.
  function stats(info) {
    if (!info || !info.tracks || !(info.duration > 10)) return null;
    var main = [], upper = [], upperSpans = [], sfx = 0, music = 0, clips = 0;
    info.tracks.forEach(function (t) {
      t.clips.forEach(function (c) {
        var len = c.end - c.start;
        if (!(len > 0.04)) return;
        clips++;
        if (t.kind === "video") {
          if (t.index === 0) main.push(len);
          else if (!c.mediaPath || VIDEO_RE.test(c.mediaPath)) { upper.push(len); upperSpans.push([c.start, c.end]); }
        } else if (c.mediaPath) {
          if (/[\\\/](sfx|sound ?effects?)[\\\/]/i.test(c.mediaPath) || /\b(whoosh|swoosh|riser|impact|hit|pop|click|swish)\b/i.test(c.name)) sfx++;
          else if (/[\\\/](music|songs?|bgm)[\\\/]/i.test(c.mediaPath)) music++;
        }
      });
    });
    if (clips < 3) return null;
    var minutes = info.duration / 60;
    return {
      name: info.name,
      duration: round(info.duration, 1),
      vertical: info.height > info.width,
      talkShot: round(median(main), 2),
      brollShot: round(median(upper), 2),
      brollCoverage: round(covered(upperSpans) / info.duration * 100, 0),
      cutsPerMin: round((main.length + upper.length) / minutes, 1),
      sfxPerMin: round(sfx / minutes, 1),
      music: music > 0,
      at: Date.now()
    };
  }

  // A settled snapshot of a sequence he is editing (or one found in a project scan).
  // Returns a lesson line when this is a Full edit sequence he has since changed.
  function observe(info, opts) {
    var st = stats(info);
    if (!st) return null;
    var s = load();
    var prev = s.sequences[info.id];
    // A Full edit sequence is Claude's cut: only what he changes in it is learned, as a lesson.
    if (!s.fullEdits[info.id]) s.sequences[info.id] = st;
    if (!(opts && opts.scan)) s.edits++;
    var ids = Object.keys(s.sequences);
    if (ids.length > MAX_SEQUENCES) {
      ids.sort(function (a, b) { return s.sequences[a].at - s.sequences[b].at; });
      ids.slice(0, ids.length - MAX_SEQUENCES).forEach(function (id) { delete s.sequences[id]; });
    }
    var lesson = null;
    var fe = s.fullEdits[info.id];
    if (fe && !(opts && opts.scan)) {
      fe.now = st;
      lesson = fe.forgotten ? null : lessonFor(fe.built, st);   // he removed it in the learning card
      fe.lesson = lesson;
    }
    save(s);
    return { stats: st, changed: !prev || JSON.stringify(prev.talkShot) !== JSON.stringify(st.talkShot), lesson: lesson };
  }

  // What Full edit built, so his later changes to it can be read as corrections.
  // kind: the video kind he picked on the card (talking, voiceover, music), so lessons stay per kind.
  function rememberFullEdit(info, kind) {
    var st = stats(info);
    if (!st) return;
    var s = load();
    s.fullEdits[info.id] = { built: st, at: Date.now(), kind: kind || "talking" };
    var ids = Object.keys(s.fullEdits);
    if (ids.length > 30) {
      ids.sort(function (a, b) { return s.fullEdits[a].at - s.fullEdits[b].at; });
      delete s.fullEdits[ids[0]];
    }
    delete s.sequences[info.id];   // the build itself is Claude's style, not his
    save(s);
  }

  function lessonFor(built, now) {
    var out = [];
    function cmp(key, label, up, down, unit, minDelta) {
      var a = built[key], b = now[key];
      if (a === null || b === null || a === undefined || b === undefined) return;
      if (Math.abs(b - a) < minDelta) return;
      out.push(label + " " + (b > a ? up : down) + " (" + a + unit + " -> " + b + unit + ")");
    }
    cmp("duration", "made the video", "longer", "shorter", "s", Math.max(3, built.duration * 0.05));
    cmp("talkShot", "made talking shots", "longer", "shorter", "s", 0.4);
    cmp("brollShot", "made B-roll shots", "longer", "shorter", "s", 0.4);
    cmp("brollCoverage", "used", "more B-roll", "less B-roll", "%", 8);
    cmp("cutsPerMin", "cut", "more often", "less often", "/min", 2);
    cmp("sfxPerMin", "used", "more sound effects", "fewer sound effects", "/min", 0.8);
    return out.length ? out.join("; ") : null;
  }

  // His usual numbers: what he did to past Full edits of this kind (the clearest sign of what he
  // wants), else the median of his own sequences. Null fields when unknown.
  function usual(kind) {
    var s = load();
    var list = Object.keys(s.sequences).map(function (k) { return s.sequences[k]; });
    var fixed = Object.keys(s.fullEdits).map(function (k) { return s.fullEdits[k]; })
      .filter(function (f) { return f.now && f.lesson && (!kind || (f.kind || "talking") === kind); })
      .map(function (f) { return f.now; });
    function med(arr, key) {
      return median(arr.map(function (x) { return x[key]; }).filter(function (v) { return v !== null && v !== undefined; }));
    }
    var out = { count: list.length, fixedCount: fixed.length };
    ["duration", "talkShot", "brollShot", "brollCoverage", "cutsPerMin", "sfxPerMin"].forEach(function (k) {
      var a = med(fixed, k), b = med(list, k);
      out[k] = a !== null ? round(a, 2) : b !== null ? round(b, 2) : null;
    });
    return out;
  }

  // Profile text for Full edit's prompt; "" until there is something to say.
  // kind: lessons from past Full edits of the same kind come first (no SFX on food, and so on).
  function profile(kind) {
    var s = load();
    var list = Object.keys(s.sequences).map(function (k) { return s.sequences[k]; });
    var all = Object.keys(s.fullEdits).map(function (k) { return s.fullEdits[k]; }).filter(function (f) { return f.lesson; })
      .sort(function (a, b) { return a.at - b.at; });
    var same = kind ? all.filter(function (f) { return (f.kind || "talking") === kind; }) : all;
    var other = kind ? all.filter(function (f) { return (f.kind || "talking") !== kind; }) : [];
    var lessons = same.map(function (f) { return f.lesson; });
    if (!list.length && !all.length) return "";
    function med(key) {
      return median(list.map(function (x) { return x[key]; }).filter(function (v) { return v !== null && v !== undefined; }));
    }
    var lines = ["", "", "HOW SADEK EDITS (learned by watching " + list.length + " of his sequences; these are his real numbers and they beat any default in the steps above; follow them unless the script says otherwise):"];
    if (list.length) {
      var t = med("talkShot"), b = med("brollShot"), c = med("brollCoverage"), k = med("cutsPerMin"), x = med("sfxPerMin");
      if (t !== null) lines.push("- Talking shots last about " + round(t, 1) + "s before a cut.");
      if (b !== null) lines.push("- B-roll shots last about " + round(b, 1) + "s and cover about " + round(c, 0) + "% of the video.");
      if (k !== null) lines.push("- About " + round(k, 0) + " cuts per minute.");
      if (x !== null) lines.push("- About " + round(x, 1) + " sound effects per minute.");
      var withMusic = list.filter(function (v) { return v.music; }).length;
      lines.push("- Music in " + withMusic + " of " + list.length + " videos.");
    }
    var u = usual(kind);
    if (u.fixedCount) {
      var aim = [];
      if (u.duration !== null) aim.push("about " + round(u.duration, 0) + " s long");
      if (u.talkShot !== null && kind !== "music") aim.push("main shots about " + round(u.talkShot, 1) + " s");
      if (u.brollShot !== null) aim.push("B-roll shots about " + round(u.brollShot, 1) + " s");
      if (u.brollCoverage !== null && (kind || "talking") === "talking") aim.push("B-roll over about " + round(u.brollCoverage, 0) + "% of the video");
      if (u.cutsPerMin !== null) aim.push("about " + round(u.cutsPerMin, 0) + " cuts a minute");
      if (u.sfxPerMin !== null) aim.push(u.sfxPerMin < 0.3 ? "no sound effects" : "about " + round(u.sfxPerMin, 1) + " sound effects a minute");
      if (aim.length) lines.push("WHERE HE TOOK YOUR PAST " + (kind ? kind.toUpperCase() + " " : "") + "FULL EDITS (aim for this from the start): " + aim.join(", ") + ".");
    }
    if (lessons.length) {
      lines.push("After your past " + (kind ? kind + " " : "") + "Full edits he changed this (do it this way from the start):");
      lessons.slice(-6).forEach(function (l) { lines.push("- He " + l + "."); });
    }
    if (other.length) {
      lines.push("On other kinds of Full edit he changed (a weaker hint for this one):");
      other.slice(-3).forEach(function (f) { lines.push("- " + (f.kind || "talking") + ": he " + f.lesson + "."); });
    }
    return lines.join("\n");
  }

  function summary() {
    var s = load();
    return { sequences: Object.keys(s.sequences).length, edits: s.edits, lessons: Object.keys(s.fullEdits).filter(function (k) { return s.fullEdits[k].lesson; }).length };
  }

  // His lessons from fixing Full edits, for the learning card: [{ id, kind, name, lesson }], newest first.
  function lessons() {
    var s = load();
    return Object.keys(s.fullEdits).filter(function (k) { return s.fullEdits[k].lesson; })
      .sort(function (a, b) { return s.fullEdits[b].at - s.fullEdits[a].at; })
      .map(function (k) { var f = s.fullEdits[k]; return { id: k, kind: f.kind || "talking", name: (f.now && f.now.name) || f.built.name, lesson: f.lesson }; });
  }

  // He removed a lesson (or a whole sequence's numbers) in the learning card.
  function forget(id) {
    var s = load();
    if (s.fullEdits[id]) { s.fullEdits[id].lesson = null; s.fullEdits[id].forgotten = true; }
    else if (s.sequences[id]) delete s.sequences[id];
    save(s);
  }

  function scanned(projectPath) { return !!load().scannedProjects[projectPath || "?"]; }
  function markScanned(projectPath, count) {
    var s = load();
    s.scannedProjects[projectPath || "?"] = { at: Date.now(), sequences: count };
    save(s);
  }

  var api = { stats: stats, observe: observe, rememberFullEdit: rememberFullEdit, profile: profile, usual: usual, summary: summary,
    lessons: lessons, forget: forget, scanned: scanned, markScanned: markScanned, FILE: FILE, _internal: { lessonFor: lessonFor, covered: covered } };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEStyle = api;
})(typeof window !== "undefined" ? window : null);
