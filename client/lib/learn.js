// What he chooses, not just how fast he cuts. The style watcher (style.js) keeps numbers; this keeps
// his actual decisions, read from the same settled snapshots (no AI, nothing while he works):
//   - which shot he puts under which words (B-roll + the words said as it starts, with what the
//     shot shows from the clip catalogue),
//   - how he finishes: effects, zooms and moves (keyframed Scale / Position), text and graphics,
//   - the music he keeps and how loud,
//   - where he cuts against the words (air left before and after a cut),
//   - what he changes in a Full edit: shots swapped, removed, added, moved; music and sound effects.
// Kept in %USERPROFILE%\SadekEditor-memory\taste.json. Full edit reads profile(kind).
(function (root) {
  var fs = require("fs");
  var os = require("os");
  var path = require("path");

  var DIR = path.join(os.homedir(), "SadekEditor-memory");
  var FILE = path.join(DIR, "taste.json");
  var MAX_SEQ = 80, MAX_BUILDS = 30;

  function load() {
    var s = null;
    try { s = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch (e) { /* first run */ }
    s = s || {};
    s.seq = s.seq || {};          // id -> his choices in that sequence (latest snapshot)
    s.builds = s.builds || {};    // Full edit id -> { kind, at, clips, changes }
    s.forgotten = s.forgotten || {};   // keys he removed in the learning card
    return s;
  }

  function save(s) {
    try {
      if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
      var ids = Object.keys(s.seq);
      if (ids.length > MAX_SEQ) {
        ids.sort(function (a, b) { return s.seq[a].at - s.seq[b].at; });
        ids.slice(0, ids.length - MAX_SEQ).forEach(function (id) { delete s.seq[id]; });
      }
      var b = Object.keys(s.builds);
      if (b.length > MAX_BUILDS) {
        b.sort(function (x, y) { return s.builds[x].at - s.builds[y].at; });
        b.slice(0, b.length - MAX_BUILDS).forEach(function (id) { delete s.builds[id]; });
      }
      fs.writeFileSync(FILE, JSON.stringify(s));
    } catch (e) { /* learning is a bonus */ }
  }

  function r2(n) { return Math.round(Number(n) * 100) / 100; }
  function base(p) { return String(p || "").split(/[\\/]/).pop(); }
  function median(a) {
    if (!a.length) return null;
    var x = a.slice().sort(function (p, q) { return p - q; }), m = Math.floor(x.length / 2);
    return x.length % 2 ? x[m] : (x[m - 1] + x[m]) / 2;
  }
  var VIS = /\.(mp4|mov|mxf|m4v|avi|mkv|mts|webm|braw|r3d|jpe?g|png|gif|tiff?|psd|heic|webp)$/i;

  function seenOf(file) {
    var cat = (root && root.SCECatalog) || null;
    if (!cat) { try { cat = require("./catalog.js"); } catch (e) { cat = null; } }
    return cat && file ? cat.seenOf(file) : null;
  }

  // Words said in [from, to] (sequence seconds), up to max.
  function wordsBetween(words, from, to, max) {
    var out = [];
    for (var i = 0; i < words.length && out.length < (max || 10); i++) {
      var w = words[i];
      if (w.end > from && w.start < to && String(w.text || "").trim()) out.push(String(w.text).trim());
    }
    return out.join(" ");
  }

  // The compact clip list of a sequence: { t: "V2", s, e, p, n } (track, start, end, path, name).
  function clipList(info) {
    var out = [];
    (info.tracks || []).forEach(function (tr) {
      tr.clips.forEach(function (c) {
        if (!(c.end - c.start > 0.04)) return;
        out.push({ t: (tr.kind === "video" ? "V" : "A") + (tr.index + 1), s: r2(c.start), e: r2(c.end), p: c.mediaPath || "", n: c.name || "", i: r2(c.inPoint || 0) });
      });
    });
    return out;
  }

  function isMusicClip(c) { return /[\\\/](music|songs?|bgm)[\\\/]/i.test(c.p) || /\b(music|instrumental|artlist|epidemic|bgm)\b/i.test(c.n + " " + c.p); }
  function isSfxClip(c) { return /[\\\/](sfx|sound ?effects?)[\\\/]/i.test(c.p) || /\b(whoosh|swoosh|riser|impact|hit|pop|click|swish|sfx)\b/i.test(c.n); }

  // finish: sce_finishingInfo() -> { clips: [{ t, s, fx: [names], zoom, move, graphic }], music: [{ t, s, name, path, db }] }
  // words: [{ start, end, text }] in this sequence's time, or null.
  function snapshot(info, finish, words) {
    var clips = clipList(info);
    var snap = { name: info.name, at: Date.now(), duration: r2(info.duration), examples: [], cuts: [], music: [], finishing: null };
    // Shots under words: B-roll on V2 and up.
    if (words && words.length) {
      clips.filter(function (c) { return /^V([2-9]|\d\d)/.test(c.t) && VIS.test(c.p); }).forEach(function (c) {
        var said = wordsBetween(words, c.s - 0.3, Math.min(c.e, c.s + 1.6), 8);
        if (!said) return;
        var seen = seenOf(c.p);
        snap.examples.push({ said: said, file: base(c.p), shot: seen ? seen.what : null, len: r2(c.e - c.s), at: c.s });
      });
      // Where he cuts the talking track: air left after the last word and before the next one.
      var v1 = clips.filter(function (c) { return c.t === "V1"; }).sort(function (a, b) { return a.s - b.s; });
      for (var i = 0; i + 1 < v1.length; i++) {
        var t = v1[i].e;
        if (Math.abs(v1[i + 1].s - t) > 0.05) continue;
        var before = null, after = null;
        for (var k = 0; k < words.length; k++) {
          if (words[k].end <= t + 0.02) before = words[k];
          else if (words[k].start >= t - 0.02) { after = words[k]; break; }
        }
        if (before && after && t - before.end < 1.5 && after.start - t < 1.5) snap.cuts.push([r2(t - before.end), r2(after.start - t)]);
      }
    }
    if (finish) {
      var vclips = (finish.clips || []);
      var fx = {};
      vclips.forEach(function (c) { (c.fx || []).forEach(function (n) { fx[n] = (fx[n] || 0) + 1; }); });
      snap.finishing = {
        clips: vclips.length,
        zoom: vclips.filter(function (c) { return c.zoom; }).length,
        move: vclips.filter(function (c) { return c.move; }).length,
        graphics: vclips.filter(function (c) { return c.graphic; }).length,
        fades: vclips.filter(function (c) { return c.fade; }).length,
        transitions: Number(finish.transitions) || 0,
        fx: fx
      };
      snap.music = (finish.music || []).map(function (m) { return { name: m.name, db: m.db === null || m.db === undefined ? null : Math.round(m.db) }; });
    }
    return snap;
  }

  // A settled snapshot of a sequence he is editing. fullEdit: true when it's a Full edit build he is
  // changing (then only his changes count, as a diff against what was built).
  function observe(info, finish, words, opts) {
    if (!info || !info.tracks) return null;
    var s = load();
    var build = s.builds[info.id];
    if (build) {
      var changes = diff(build.clips, clipList(info), words);
      build.changes = changes.lines;
      build.changedAt = Date.now();
      build.added = changes.added;   // shots he put in himself: his choices, with the words
      save(s);
      return { changes: changes.lines };
    }
    var snap = snapshot(info, finish, words);
    if (!snap.examples.length && !snap.cuts.length && !snap.finishing && !(opts && opts.keepEmpty)) return null;
    s.seq[info.id] = snap;
    save(s);
    return { examples: snap.examples.length };
  }

  // What Full edit built, to read his later changes against.
  function rememberBuild(info, kind) {
    var s = load();
    s.builds[info.id] = { kind: kind || "talking", at: Date.now(), name: info.name, clips: clipList(info), changes: [] };
    delete s.seq[info.id];
    save(s);
  }

  function label(c) {
    var seen = seenOf(c.p);
    return base(c.p) + (seen ? " (" + seen.what.replace(/\.$/, "") + ")" : "");
  }

  function clock(t) { var m = Math.floor(t / 60), x = t - m * 60; return m + ":" + (x < 10 ? "0" : "") + x.toFixed(1); }

  // built, now: clipList()s. Lines like "swapped a.mp4 (...) for b.mp4 (...) at 0:12 on V2".
  function diff(built, now, words) {
    var lines = [], added = [];
    function same(a, b) { return a.t === b.t && a.p === b.p && Math.abs(a.s - b.s) < 0.3; }
    function overlap(a, b) { return a.t === b.t && Math.min(a.e, b.e) - Math.max(a.s, b.s) > 0.2; }
    var goneB = built.filter(function (b) { return !now.some(function (n) { return same(b, n); }); });
    var newN = now.filter(function (n) { return !built.some(function (b) { return same(b, n); }); });
    var usedNew = {};
    var counts = { removedTalk: 0, removedSfx: 0, addedSfx: 0 };
    goneB.forEach(function (b) {
      var moved = newN.filter(function (n, i) { return !usedNew[i] && n.p === b.p && n.t === b.t; })[0];
      if (moved) { usedNew[newN.indexOf(moved)] = true; if (/^V[2-9]/.test(b.t)) lines.push("moved " + base(b.p) + " from " + clock(b.s) + " to " + clock(moved.s)); return; }
      var swap = newN.filter(function (n, i) { return !usedNew[i] && overlap(b, n) && n.p !== b.p; })[0];
      if (swap) {
        usedNew[newN.indexOf(swap)] = true;
        if (isMusicClip(b)) lines.push("swapped the music " + base(b.p) + " for " + base(swap.p));
        else if (/^V/.test(b.t)) lines.push("swapped " + label(b) + " for " + label(swap) + " at " + clock(swap.s) + (words ? " under \"" + wordsBetween(words, swap.s - 0.3, swap.s + 1.6, 8) + "\"" : ""));
        return;
      }
      if (b.t === "V1" || b.t === "A1") { counts.removedTalk++; return; }
      if (isSfxClip(b) || b.t === "A4") { counts.removedSfx++; return; }
      if (isMusicClip(b)) { lines.push("removed the music " + base(b.p)); return; }
      if (/^V/.test(b.t)) lines.push("removed " + label(b) + " at " + clock(b.s));
    });
    newN.forEach(function (n, i) {
      if (usedNew[i]) return;
      if (isSfxClip(n) || n.t === "A4") { counts.addedSfx++; return; }
      if (isMusicClip(n)) { lines.push("added the music " + base(n.p)); return; }
      if (/^V([2-9])/.test(n.t) && VIS.test(n.p)) {
        var said = words ? wordsBetween(words, n.s - 0.3, n.s + 1.6, 8) : "";
        lines.push("added " + label(n) + " at " + clock(n.s) + (said ? " under \"" + said + "\"" : ""));
        var seen = seenOf(n.p);
        if (said) added.push({ said: said, file: base(n.p), shot: seen ? seen.what : null, len: r2(n.e - n.s), at: n.s });
      }
    });
    if (counts.removedTalk) lines.push("cut " + counts.removedTalk + " talking part" + (counts.removedTalk === 1 ? "" : "s") + " out");
    if (counts.removedSfx) lines.push("removed " + counts.removedSfx + " sound effect" + (counts.removedSfx === 1 ? "" : "s"));
    if (counts.addedSfx) lines.push("added " + counts.addedSfx + " sound effect" + (counts.addedSfx === 1 ? "" : "s"));
    return { lines: lines.slice(0, 14), added: added.slice(0, 20) };
  }

  function key(prefix, text) { return prefix + ":" + String(text).toLowerCase().replace(/\s+/g, " ").slice(0, 120); }

  // Everything it learned, for the learning card and the prompt. Forgotten items are left out.
  function summary(kind) {
    var s = load();
    var seqs = Object.keys(s.seq).map(function (k) { return s.seq[k]; }).sort(function (a, b) { return b.at - a.at; });
    var examples = [];
    seqs.forEach(function (q) { q.examples.forEach(function (e) { examples.push({ said: e.said, shot: e.shot, file: e.file, len: e.len, from: q.name }); }); });
    Object.keys(s.builds).forEach(function (k) {
      var b = s.builds[k];
      (b.added || []).forEach(function (e) { examples.unshift({ said: e.said, shot: e.shot, file: e.file, len: e.len, from: b.name, fix: true }); });
    });
    examples = examples.filter(function (e) { return !s.forgotten[key("ex", e.said + "|" + e.file)]; });
    // Described shots first (they teach what he shows), newest first within that.
    examples.sort(function (a, b) { return (b.fix ? 2 : 0) + (b.shot ? 1 : 0) - ((a.fix ? 2 : 0) + (a.shot ? 1 : 0)); });

    var cutsAfter = [], cutsBefore = [];
    seqs.forEach(function (q) { q.cuts.forEach(function (c) { cutsAfter.push(c[0]); cutsBefore.push(c[1]); }); });

    var fin = seqs.filter(function (q) { return q.finishing && q.finishing.clips; });
    var fx = {}, zoom = 0, move = 0, clips = 0, gfxVideos = 0, fadeVideos = 0, transVideos = 0;
    fin.forEach(function (q) {
      var f = q.finishing;
      clips += f.clips; zoom += f.zoom; move += f.move;
      if (f.graphics) gfxVideos++;
      if (f.fades) fadeVideos++;
      if (f.transitions) transVideos++;
      Object.keys(f.fx).forEach(function (n) { fx[n] = (fx[n] || 0) + 1; });   // in how many videos
    });
    var fxList = Object.keys(fx).filter(function (n) { return !s.forgotten[key("fx", n)]; })
      .sort(function (a, b) { return fx[b] - fx[a]; }).slice(0, 8).map(function (n) { return { name: n, videos: fx[n] }; });

    var music = [];
    seqs.forEach(function (q) { (q.music || []).forEach(function (m) { if (!s.forgotten[key("mu", m.name)]) music.push(m); }); });
    var dbs = music.map(function (m) { return m.db; }).filter(function (d) { return d !== null && d > -60; });

    var changes = Object.keys(s.builds).map(function (k) { return s.builds[k]; })
      .filter(function (b) { return b.changes && b.changes.length && (!kind || (b.kind || "talking") === kind); })
      .sort(function (a, b) { return (b.changedAt || 0) - (a.changedAt || 0); })
      .map(function (b) { return { name: b.name, kind: b.kind, lines: b.changes.filter(function (l) { return !s.forgotten[key("ch", l)]; }) }; })
      .filter(function (b) { return b.lines.length; });

    return {
      sequences: seqs.length,
      examples: examples,
      cuts: cutsAfter.length >= 6 ? { after: r2(median(cutsAfter)), before: r2(median(cutsBefore)), n: cutsAfter.length } : null,
      finishing: fin.length ? { videos: fin.length, zoomShare: clips ? Math.round(zoom / clips * 100) : 0, moveShare: clips ? Math.round(move / clips * 100) : 0,
        graphicsVideos: gfxVideos, fadeVideos: fadeVideos, transitionVideos: transVideos, fx: fxList } : null,
      music: { names: music.slice(0, 8).map(function (m) { return m.name; }), db: dbs.length ? Math.round(median(dbs)) : null },
      changes: changes
    };
  }

  // For Full edit's prompt.
  function profile(kind) {
    var m = summary(kind);
    var lines = [];
    if (m.examples.length) {
      lines.push("SHOTS HE PUT UNDER WORDS (real choices from his own edits; pick shots the same way):");
      m.examples.slice(0, 14).forEach(function (e) {
        lines.push("- \"" + e.said + "\" -> " + (e.shot || e.file) + " (" + e.len + "s)" + (e.fix ? " [he put this in when fixing your Full edit]" : ""));
      });
    }
    if (m.changes.length) {
      lines.push("WHAT HE CHANGED IN YOUR PAST " + (kind ? kind.toUpperCase() + " " : "") + "FULL EDITS (don't repeat these mistakes):");
      m.changes.slice(0, 3).forEach(function (b) { lines.push("- In \"" + b.name + "\" he " + b.lines.slice(0, 6).join("; ") + "."); });
    }
    if (m.cuts) lines.push("WHERE HE CUTS: he leaves about " + m.cuts.after + " s after the last word and cuts about " + m.cuts.before + " s before the next word (from " + m.cuts.n + " of his cuts). Cut the talking the same way.");
    if (m.finishing) {
      var f = m.finishing, bits = [];
      if (f.zoomShare) bits.push("zooms (keyframed scale) on about " + f.zoomShare + "% of shots");
      if (f.moveShare) bits.push("moves (keyframed position) on about " + f.moveShare + "%");
      if (f.fx.length) bits.push("effects he uses: " + f.fx.map(function (x) { return x.name + " (" + x.videos + " videos)"; }).join(", "));
      if (f.graphicsVideos) bits.push("text or graphics in " + f.graphicsVideos + " of " + f.videos + " videos");
      if (f.transitionVideos) bits.push("transitions in " + f.transitionVideos + " of " + f.videos + " videos");
      if (bits.length) lines.push("HOW HE FINISHES (" + f.videos + " videos): " + bits.join("; ") + ". Do the same with add_zoom, add_effect and add_transition.");
    }
    if (m.music.names.length) lines.push("MUSIC HE KEPT: " + m.music.names.slice(0, 6).join("; ") + (m.music.db !== null ? ". He sets music at about " + m.music.db + " dB." : "."));
    return lines.length ? "\n\n" + lines.join("\n") : "";
  }

  // He removed something from the learning card.
  function forget(kind, text) {
    var s = load();
    s.forgotten[key(kind, text)] = Date.now();
    save(s);
  }

  var api = { observe: observe, rememberBuild: rememberBuild, summary: summary, profile: profile, forget: forget, FILE: FILE,
    _internal: { snapshot: snapshot, diff: diff, clipList: clipList, wordsBetween: wordsBetween, key: key } };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCELearn = api;
})(typeof window !== "undefined" ? window : null);
