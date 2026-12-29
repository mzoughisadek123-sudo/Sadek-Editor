// Full edit's clip catalogue: before the edit, the panel watches every video and still in the
// project (and everything on the timeline): one frame sheet per clip, described by Claude in
// batches. Each clip gets what it shows, the things in it (to match against the words said),
// moments with source seconds, whether someone talks to camera, and what is wrong with it.
// Descriptions are cached per file (path + size + date), so a clip is only ever watched once.
(function (root) {
  var fs = require("fs");
  var os = require("os");
  var path = require("path");

  var CACHE_DIR = path.join(process.env.LOCALAPPDATA || os.tmpdir(), "SadekClaudeEditor", "cache");
  var CACHE_FILE = path.join(CACHE_DIR, "clip-catalog.json");
  var BATCH = 6;
  var VERSION = 1;

  function fullEdit() { return (root && root.SCEFullEdit) || require("./fulledit.js"); }

  function loadCache() {
    try {
      var c = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
      if (c && c.version === VERSION && c.clips) return c;
    } catch (e) { /* first run */ }
    return { version: VERSION, clips: {} };
  }

  function saveCache(c) {
    try {
      if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
      var keys = Object.keys(c.clips);
      if (keys.length > 4000) {
        keys.sort(function (a, b) { return (c.clips[a].at || 0) - (c.clips[b].at || 0); });
        keys.slice(0, keys.length - 4000).forEach(function (k) { delete c.clips[k]; });
      }
      fs.writeFileSync(CACHE_FILE, JSON.stringify(c));
    } catch (e) { /* the catalogue still works this run */ }
  }

  function fileKey(file) {
    try {
      var s = fs.statSync(file);
      return file.toLowerCase() + "|" + s.size + "|" + Math.round(s.mtimeMs);
    } catch (e) {
      return null;
    }
  }

  // How many frames a clip gets: about one every 2.5 s, 6 to 16; a still gets one.
  function framesFor(item) {
    if (item.kind === "still") return 1;
    var secs = Number(item.seconds) || 0;
    return Math.max(6, Math.min(16, Math.round(secs / 2.5) || 6));
  }

  // Timeline files first (he put those there on purpose), then the rest of the project.
  // timeline: SCEFullEdit.inventory(info); project: sce_projectMedia().media
  function mergeItems(timeline, project) {
    var out = [], seen = {};
    (timeline || []).forEach(function (f) {
      if (!f.video && !/\.(jpe?g|png|tiff?|webp|heic|bmp|gif)$/i.test(f.path)) return;   // audio-only files are the voice
      var k = f.path.toLowerCase();
      if (seen[k]) return;
      seen[k] = true;
      out.push({ path: f.path, name: path.basename(f.path), bin: "", kind: /\.(jpe?g|png|tiff?|webp|heic|bmp|gif)$/i.test(f.path) ? "still" : "video",
        seconds: 0, onTimeline: true, uses: f.uses || [] });
    });
    (project || []).forEach(function (m) {
      var k = String(m.path).toLowerCase();
      if (seen[k]) {
        var hit = out.filter(function (o) { return o.path.toLowerCase() === k; })[0];
        if (hit) { hit.bin = m.bin || hit.bin; if (m.seconds > 0) hit.seconds = m.seconds; }
        return;
      }
      seen[k] = true;
      out.push({ path: m.path, name: m.name || path.basename(m.path), bin: m.bin || "", kind: m.kind, seconds: m.seconds > 0 ? m.seconds : 0, onTimeline: false });
    });
    return out;
  }

  function describePrompt(batch) {
    var lines = [];
    lines.push("You are the eyes of a video editor. Below are " + batch.length + " frame sheets, one per clip. Open every sheet with the Read tool and look closely.");
    lines.push("Frames in a sheet run left to right, top to bottom, at the source seconds listed.");
    lines.push("");
    batch.forEach(function (b, i) {
      lines.push("CLIP " + (i + 1) + ": " + b.item.name + (b.item.kind === "still" ? " (a still image)" : " (" + (b.length ? b.length.toFixed(1) + " s" : "video") + ")"));
      lines.push("  sheet: " + b.sheet);
      if (b.frames && b.frames.length > 1) lines.push("  frames at seconds: " + b.frames.join(", "));
    });
    lines.push("");
    lines.push("For each clip say what it really shows, plainly and specifically (\"hand slicing a pepperoni pizza on a wooden board\", not \"food\").");
    lines.push("Reply with ONLY a JSON array, one object per clip, in order:");
    lines.push("[{\"clip\": 1, \"what\": \"one sentence\", \"things\": [\"pizza\", \"oven\", \"chef\"], " +
      "\"ideas\": [\"craft\", \"fresh\", \"tradition\"], \"moments\": [{\"from\": 0, \"to\": 4.5, \"what\": \"pizza goes into the oven\"}], \"talking\": false, \"good\": [0, 6], \"bad\": \"shaky after 7s\"}]");
    lines.push("things: 3 to 10 nouns and actions a script might say that this clip could illustrate (objects, places, people, actions, brands, text on screen).");
    lines.push("ideas: 2 to 6 abstract words a script might use that this shot could stand for (quality, teamwork, speed, care, growth, luxury, safety...).");
    lines.push("moments: the distinct parts of the clip with source seconds (one for a still or a single shot). talking: true when someone talks to the camera.");
    lines.push("good: the best usable span in source seconds. bad: what is wrong (shaky, soft, dark, blocked, black), or \"\" when nothing is.");
    return lines.join("\n");
  }

  function parseReply(text, count) {
    var s = String(text || "");
    var a = s.indexOf("["), b = s.lastIndexOf("]");
    if (a === -1 || b <= a) return null;
    var arr;
    try { arr = JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
    if (!Array.isArray(arr)) return null;
    var out = new Array(count);
    arr.forEach(function (o, i) {
      if (!o || typeof o !== "object") return;
      var n = Number(o.clip) >= 1 && Number(o.clip) <= count ? Number(o.clip) - 1 : i;
      if (n >= count) return;
      out[n] = {
        what: String(o.what || "").trim().slice(0, 240),
        things: (Array.isArray(o.things) ? o.things : []).map(function (t) { return String(t).toLowerCase().trim(); }).filter(Boolean).slice(0, 12),
        ideas: (Array.isArray(o.ideas) ? o.ideas : []).map(function (t) { return String(t).toLowerCase().trim(); }).filter(Boolean).slice(0, 8),
        moments: (Array.isArray(o.moments) ? o.moments : []).filter(function (m) { return m && m.what; }).slice(0, 8).map(function (m) {
          return { from: Number(m.from) || 0, to: Number(m.to) || 0, what: String(m.what).slice(0, 140) };
        }),
        talking: !!o.talking,
        good: Array.isArray(o.good) && o.good.length === 2 ? [Number(o.good[0]) || 0, Number(o.good[1]) || 0] : null,
        bad: String(o.bad || "").slice(0, 140)
      };
    });
    return out;
  }

  // items: from mergeItems. opts: { sheetDir, ask(prompt) -> Promise<text>, onProgress(done, total, label),
  // stopped() -> bool }. Resolves to the items with a .seen description (null if it could not be watched).
  function build(items, opts) {
    var cache = loadCache();
    var todo = [];
    var done = 0;
    var total = items.length;
    items.forEach(function (it) {
      it.key = fileKey(it.path);
      var c = it.key && cache.clips[it.key];
      if (!it.key) { it.seen = null; it.missing = true; done++; }
      else if (c && c.seen) { it.seen = c.seen; it.length = c.length; done++; }
      else todo.push(it);
    });
    function progress(label) { if (opts.onProgress) opts.onProgress(done, total, label); }
    progress(todo.length ? "Watching " + todo.length + " new clip" + (todo.length === 1 ? "" : "s") : "Already watched every clip");

    var batches = [];
    for (var i = 0; i < todo.length; i += BATCH) batches.push(todo.slice(i, i + BATCH));

    function makeSheets(batch) {
      return batch.reduce(function (p, it) {
        return p.then(function (list) {
          if (opts.stopped && opts.stopped()) throw new Error("Stopped.");
          var lenP = it.kind === "still" ? Promise.resolve(0) : it.seconds > 0 ? Promise.resolve(it.seconds) : fullEdit()._internal.probe(it.path).catch(function () { return 0; });
          return lenP.then(function (len) {
            var times = it.kind === "still" ? [0] : fullEdit()._internal.spread(0, Math.max(0.5, len || 6), framesFor({ kind: it.kind, seconds: len }));
            return fullEdit()._internal.sheet(times.map(function (t) { return { file: it.path, at: t }; }), opts.sheetDir, "clip").then(function (sheet) {
              list.push({ item: it, sheet: sheet, length: len, frames: times.map(function (t) { return Number(t.toFixed(1)); }) });
              return list;
            });
          }).catch(function (e) {
            if (e.message === "Stopped.") throw e;
            it.seen = null;
            it.failed = e.message;
            done++;
            return list;
          });
        });
      }, Promise.resolve([]));
    }

    function describe(sheets, retry) {
      if (!sheets.length) return Promise.resolve();
      return opts.ask(describePrompt(sheets)).then(function (text) {
        var parsed = parseReply(text, sheets.length);
        if (!parsed && !retry) return describe(sheets, true);
        sheets.forEach(function (s, i) {
          var d = parsed && parsed[i];
          s.item.seen = d && d.what ? d : null;
          s.item.length = s.length;
          if (d && d.what) cache.clips[s.item.key] = { seen: d, length: s.length, at: Date.now() };
          done++;
        });
        saveCache(cache);
        progress("Watched " + done + " of " + total);
      }, function (err) {
        if (err.message === "Stopped." || err.fatal) throw err;   // stopped, or out of Claude usage: no point trying the rest
        if (!retry) return describe(sheets, true);
        // One failed batch doesn't stop the edit: Claude looks at those clips itself.
        sheets.forEach(function (s) { s.item.seen = null; s.item.length = s.length; done++; });
        progress("Watched " + done + " of " + total);
      });
    }

    // Make the next batch's sheets while Claude looks at this one.
    var chain = Promise.resolve();
    var next = batches.length ? makeSheets(batches[0]) : null;
    batches.forEach(function (b, i) {
      chain = chain.then(function () {
        var cur = next;
        next = i + 1 < batches.length ? cur.then(function () { return makeSheets(batches[i + 1]); }) : null;
        if (next) next.catch(function () { /* seen by the next step */ });
        return cur.then(function (sheets) { return describe(sheets); });
      });
    });
    return chain.then(function () { return items; });
  }

  function num(n) { return Math.round(Number(n) * 10) / 10; }

  // The catalogue as prompt text, numbered so Claude and the finish card can refer to clips.
  function toPrompt(items) {
    var lines = [];
    items.forEach(function (it, i) {
      var head = "C" + (i + 1) + ". " + it.path + "  [" + (it.kind === "still" ? "still" : (it.length || it.seconds ? num(it.length || it.seconds) + "s" : "video")) +
        (it.bin ? ", bin " + it.bin : "") + (it.onTimeline ? ", on the footage timeline" : "") + "]";
      lines.push(head);
      if (!it.seen) { lines.push("   not watched" + (it.failed ? " (" + it.failed + ")" : "") + ": look_at_footage it before using it."); return; }
      var s = it.seen;
      lines.push("   shows: " + s.what + (s.talking ? " TALKING TO CAMERA." : ""));
      if (s.things.length) lines.push("   things: " + s.things.join(", "));
      if (s.ideas && s.ideas.length) lines.push("   ideas: " + s.ideas.join(", "));
      if (s.moments.length > 1 || (s.moments[0] && s.moments[0].what !== s.what)) {
        lines.push("   moments: " + s.moments.map(function (m) { return num(m.from) + "-" + num(m.to) + "s " + m.what; }).join("; "));
      }
      if (s.good) lines.push("   best part: " + num(s.good[0]) + "-" + num(s.good[1]) + "s" + (s.bad ? "; problem: " + s.bad : ""));
      else if (s.bad) lines.push("   problem: " + s.bad);
    });
    return lines.join("\n");
  }

  var STOP = ("the a an and or but so of to in on at for with from by is are was were be been it its this that these those i you he she we they " +
    "my your our their me him her us them what which who when where why how not no yes do does did just very really then than there here " +
    "have has had will would can could should about into over out up down if as all any some one two get got make made like also more most").split(" ");
  var STOPSET = {};
  STOP.forEach(function (w) { STOPSET[w] = true; });

  function stem(w) {
    w = String(w).toLowerCase().replace(/[^a-z0-9؀-ۿ]/g, "");
    if (w.length > 4 && /ies$/.test(w)) return w.slice(0, -3) + "y";
    if (w.length > 4 && /(ing|ed)$/.test(w)) return w.replace(/(ing|ed)$/, "");
    if (w.length > 3 && /s$/.test(w) && !/ss$/.test(w)) return w.slice(0, -1);
    return w;
  }

  // Words that point at the same picture, so "money" finds the clip of cash and "customer" the one
  // of people at the counter. Stems (after stem()); one group per line.
  var KIN = [
    "money cash dollar pay paid price cost buck profit revenue sale sell sold income",
    "customer client people guest buyer crowd visitor",
    "food meal dish eat eating plate lunch dinner breakfast",
    "drink coffee latte espresso tea cup",
    "car drive driv road traffic vehicle truck",
    "phone mobile smartphone iphone call text app",
    "computer laptop screen desk keyboard typ",
    "work job office team meet meeting colleague boss",
    "city street building downtown skyline",
    "nature tree forest park mountain outdoor",
    "sea beach ocean wave water",
    "night dark evening sunset",
    "morning sunrise wake",
    "gym workout train exercise fitness lift run",
    "home house kitchen room apartment",
    "shop store restaurant counter cafe",
    "kid child son daughter family parent",
    "happy smile laugh joy",
    "sad cry upset tear",
    "fast quick speed rush hurry",
    "time clock watch hour minute",
    "write writ pen notebook paper note",
    "build construct tool site helmet safety worker",
    "logo brand sign",
    "fire flame burn hot",
    "pizza oven dough slice",
    "think thought idea mind brain",
    "talk speak say tell conversation",
    "grow growth increase rise up chart graph"
  ];
  var KINOF = {};
  KIN.forEach(function (line, g) { line.split(" ").forEach(function (w) { KINOF[stem(w)] = "~" + g; }); });

  // Words said that a clip seems to show: "[13.62] pizza -> C3 (0-4.5s pizza goes into the oven), C7".
  // words: [{ start, end, text }] in sequence seconds. A hint list; Claude checks it.
  function matches(items, words) {
    var index = {};
    items.forEach(function (it, i) {
      if (!it.seen) return;
      var bag = it.seen.things.join(" ") + " " + (it.seen.ideas || []).join(" ") + " " + it.seen.what + " " + it.seen.moments.map(function (m) { return m.what; }).join(" ");
      bag.split(/[\s,/;()-]+/).forEach(function (w) {
        var s = stem(w);
        if (s.length < 3 || STOPSET[s]) return;
        (index[s] = index[s] || {})[i] = true;
        if (KINOF[s]) (index[KINOF[s]] = index[KINOF[s]] || {})[i] = true;
      });
    });
    var out = [];
    var lastWordAt = {};
    (words || []).forEach(function (w) {
      var s = stem(w.text);
      if (s.length < 3 || STOPSET[s]) return;
      var exact = index[s] ? Object.keys(index[s]).map(Number) : [];
      var near = KINOF[s] && index[KINOF[s]] ? Object.keys(index[KINOF[s]]).map(Number).filter(function (i) { return exact.indexOf(i) === -1; }) : [];
      if (!exact.length && !near.length) return;
      if (lastWordAt[s] !== undefined && w.start - lastWordAt[s] < 4) return;   // same word said again right after
      lastWordAt[s] = w.start;
      var ids = exact.concat(near).slice(0, 4);   // the clips that show the very word first
      var hits = ids.map(function (i) {
        var it = items[i];
        var m = it.seen.moments.filter(function (mm) { return stem(mm.what).length && mm.what.toLowerCase().split(/\W+/).map(stem).indexOf(s) !== -1; })[0];
        return "C" + (i + 1) + (m ? " (" + num(m.from) + "-" + num(m.to) + "s " + m.what + ")" : "");
      });
      out.push("[" + Number(w.start).toFixed(2) + "] \"" + String(w.text).trim() + "\" -> " + hits.join(", "));
    });
    return out.slice(0, 160).join("\n");
  }

  // For the finish card: what each clip showed, and whether the edit used it.
  function seenList(items, usedPaths) {
    var used = {};
    (usedPaths || []).forEach(function (p) { used[String(p).toLowerCase()] = true; });
    return items.map(function (it, i) {
      return { id: "C" + (i + 1), name: it.name, path: it.path, what: it.seen ? it.seen.what : (it.failed ? "Couldn't open it" : "Not watched"),
        talking: !!(it.seen && it.seen.talking), used: !!used[it.path.toLowerCase()] };
    });
  }

  // What a file shows, from the cache only (no AI): for the style watcher. Null if never watched.
  var memo = null, memoAt = 0;
  function seenOf(file) {
    if (!memo || Date.now() - memoAt > 60000) { memo = loadCache(); memoAt = Date.now(); }
    var k = file && fileKey(file);
    var c = k && memo.clips[k];
    return c && c.seen ? c.seen : null;
  }

  // Only clips from these bins (and everything on the footage timeline). bins: ["B-roll", "Shop/Exterior"].
  function inBins(items, bins) {
    if (!bins || !bins.length) return items;
    return items.filter(function (it) {
      if (it.onTimeline) return true;
      var b = String(it.bin || "");
      return bins.some(function (x) { return b === x || b.indexOf(x + "/") === 0; });
    });
  }

  var api = { mergeItems: mergeItems, build: build, seenOf: seenOf, inBins: inBins, toPrompt: toPrompt, matches: matches, seenList: seenList, CACHE_FILE: CACHE_FILE,
    _internal: { describePrompt: describePrompt, parseReply: parseReply, stem: stem, framesFor: framesFor, fileKey: fileKey } };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCECatalog = api;
})(typeof window !== "undefined" ? window : null);
