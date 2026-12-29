// Sadek Editor's memory: what went wrong, what he told it, and how he edits.
//  - issues.jsonl: every error, mistake he points out, and thing a tool couldn't do (one JSON per line).
//  - memory.json: his rules ("remember...", "never...", "don't...") and what it learned from his edits
//    (kinds of videos, the pace he really picks, which cuts he unticks).
//  - report.md: written on "report", read by Claude Code when he asks for the Sadek Edit report.
// Lives in %USERPROFILE%\SadekEditor-memory: both the panel and Claude Code sessions can read and
// write there (AppData writes from a Claude session land in a package copy the panel never sees).
// Plain Node, so it runs in CEP and from a terminal:  node memory.js report | open | fixed <ids> <version>
(function (root) {
  var fs = require("fs");
  var os = require("os");
  var path = require("path");

  var DIR = process.env.SCE_MEMORY_DIR || path.join(os.homedir(), "SadekEditor-memory");
  var ISSUES = path.join(DIR, "issues.jsonl");
  var MEMORY = path.join(DIR, "memory.json");
  var REPORT = path.join(DIR, "report.md");
  var MAX_VIDEOS = 200;
  var MAX_FIXES = 120;

  function ensure() {
    if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
  }

  function id() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function load() {
    var m = null;
    try { m = JSON.parse(fs.readFileSync(MEMORY, "utf8")); } catch (e) { /* first run */ }
    m = m || {};
    m.rules = m.rules || [];
    m.videos = m.videos || [];
    m.fixes = m.fixes || [];
    return m;
  }

  function save(m) {
    ensure();
    if (m.videos.length > MAX_VIDEOS) m.videos = m.videos.slice(-MAX_VIDEOS);
    if (m.fixes && m.fixes.length > MAX_FIXES) m.fixes = m.fixes.slice(-MAX_FIXES);
    fs.writeFileSync(MEMORY, JSON.stringify(m, null, 2));
  }

  // ---------- issues ----------
  // type: "error" (something failed), "mistake" (he said it got something wrong), "couldnt" (a
  // request it couldn't do), "slow" (took far longer than it should). Never throws: logging must
  // not break the tool that is already failing.
  var lastIssue = { key: "", at: 0 };
  function logIssue(type, tool, message, context) {
    try {
      message = String(message || "").slice(0, 2000);
      var key = type + "|" + tool + "|" + message;
      if (key === lastIssue.key && Date.now() - lastIssue.at < 5000) return null;  // the same failure reported twice
      lastIssue = { key: key, at: Date.now() };
      var rec = { id: id(), at: new Date().toISOString(), type: type, tool: tool || "panel", message: message, status: "open" };
      if (context) rec.context = context;
      ensure();
      fs.appendFileSync(ISSUES, JSON.stringify(rec) + "\n");
      return rec;
    } catch (e) {
      return null;
    }
  }

  function issues() {
    var out = [];
    try {
      fs.readFileSync(ISSUES, "utf8").split(/\r?\n/).forEach(function (line) {
        if (!line.trim()) return;
        try { out.push(JSON.parse(line)); } catch (e) { /* torn line */ }
      });
    } catch (e) { /* none yet */ }
    // Later status lines ({id, status}) update earlier records.
    var byId = {};
    var list = [];
    out.forEach(function (r) {
      if (r.update && byId[r.id]) { Object.assign(byId[r.id], r.update); return; }
      if (!r.update) { byId[r.id] = r; list.push(r); }
    });
    return list;
  }

  // Marks issues fixed (Claude Code calls this after fixing them). ids: array, or "all".
  function markFixed(ids, version) {
    var open = issues().filter(function (r) { return r.status === "open"; });
    var hit = open.filter(function (r) { return ids === "all" || ids.indexOf(r.id) !== -1; });
    ensure();
    hit.forEach(function (r) {
      fs.appendFileSync(ISSUES, JSON.stringify({ id: r.id, update: { status: "fixed", fixedIn: version || "", fixedAt: new Date().toISOString() } }) + "\n");
    });
    return hit.length;
  }

  // ---------- his rules ----------
  function addRule(text, source) {
    text = String(text || "").trim().replace(/^[:,\-\s]+/, "").replace(/\s+/g, " ");
    if (text.length < 3) return null;
    var m = load();
    var same = m.rules.filter(function (r) { return r.text.toLowerCase() === text.toLowerCase(); })[0];
    if (same) return same;
    var rule = { id: id(), text: text.charAt(0).toUpperCase() + text.slice(1), at: new Date().toISOString(), source: source || "chat" };
    m.rules.push(rule);
    save(m);
    return rule;
  }

  // Removes the rules whose words best match `text`. Returns the removed rules.
  function forgetRule(text) {
    var m = load();
    var want = words(text);
    if (!want.length) return [];
    var scored = m.rules.map(function (r) {
      var have = words(r.text);
      var hits = want.filter(function (w) { return have.indexOf(w) !== -1; }).length;
      return { rule: r, score: hits / want.length };
    });
    var best = Math.max.apply(null, scored.map(function (s) { return s.score; }).concat(0));
    if (best < 0.5) return [];
    var gone = scored.filter(function (s) { return s.score === best; }).map(function (s) { return s.rule; });
    m.rules = m.rules.filter(function (r) { return gone.indexOf(r) === -1; });
    save(m);
    return gone;
  }

  function words(text) {
    var stop = ["the", "a", "an", "to", "of", "and", "that", "this", "my", "me", "i", "it", "rule", "about"];
    return String(text || "").toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, " ").split(/\s+/)
      .filter(function (w) { return w.length > 1 && stop.indexOf(w) === -1; });
  }

  // What a line he typed or said means for the memory, before it goes to chat.
  //  remember: save a rule (the text is the rule)  forget: drop a rule  report: show the report
  //  complaint: still goes to chat, but is logged as a mistake first
  function detectIntent(text) {
    var t = String(text || "").trim();
    var lower = t.toLowerCase().replace(/^(hey|hi|hello|ok|okay|yo|so|and|also|please)[,!\s]+/i, "").replace(/^(please|sadek( editor?)?)[,!\s]+/i, "");
    var m;
    if (/^(give|show|send|make)( me)?( the| my| a)? (sadek[ -]?)?(edit(or)?\s+)?report\b/i.test(lower) ||
      /^(sadek[ -]?)?(edit(or)?\s+)?report[.!?]*$/i.test(lower) || /^what (went wrong|mistakes)\b/i.test(lower)) {
      return { intent: "report" };
    }
    if ((m = lower.match(/^(forget|unlearn|stop remembering|remove the rule)( that| this| the rule| about)?[:,]?\s+(.+)/i))) {
      return { intent: "forget", text: m[3] };
    }
    if ((m = lower.match(/^(remember|note|keep in mind|learn|save this rule)( that| this)?[:,]?\s+(.+)/i))) {
      return { intent: "remember", text: m[3] };
    }
    if ((m = lower.match(/^(from now on|in the future|next time|every time|always|never|don'?t ever|do not ever|stop)\b[:,]?\s*(.+)/i))) {
      // "always / never / don't ever / stop" are the rule itself and stay in it; only lead-ins like "from now on" go.
      var rule = /^(from now on|in the future|next time|every time)$/i.test(m[1]) ? m[2] : m[1] + " " + m[2];
      if (words(rule).length >= 2) return { intent: "remember", text: rule };
    }
    // A long pasted brief ("...timecodes of the flagged spots you kept") is a request, not a complaint.
    if (t.length > 280 || (t.match(/\n/g) || []).length >= 3) return null;
    if (/\b(you (cut|removed|deleted|broke|missed|messed|forgot|left|kept|skipped|lost|ruined)|that'?s (wrong|bad|not right|terrible)|wrong (cut|word|one)|bad cut|mistake|doesn'?t work|didn'?t work|not working|why did you|you keep|it (cut|removed|left|broke)|out of context|lost the context|makes no sense)\b/i.test(lower)) {
      return { intent: "complaint", text: t };
    }
    return null;
  }

  // ---------- learning from his edits ----------
  // rec: { sequence, kind, topic, duration, paceSuggested, paceUsed, offered: {kind: n}, applied: {kind: n}, cutSeconds }
  function learnRoughCut(rec) {
    try {
      var m = load();
      rec.at = new Date().toISOString();
      rec.tool = "rough-cut";
      m.videos.push(rec);
      save(m);
    } catch (e) { /* learning is a bonus, never a failure */ }
  }

  // Habits worked out from past rough cuts: pace he really uses per kind, and kinds of cuts he unticks.
  function habits() {
    var m = load();
    var vids = m.videos.filter(function (v) { return v.tool === "rough-cut"; });
    var out = { videos: vids.length, kinds: {}, pace: {}, keepRate: {} };
    vids.forEach(function (v) {
      out.kinds[v.kind] = (out.kinds[v.kind] || 0) + 1;
      if (v.paceUsed) {
        out.pace[v.kind] = out.pace[v.kind] || {};
        out.pace[v.kind][v.paceUsed] = (out.pace[v.kind][v.paceUsed] || 0) + 1;
      }
      Object.keys(v.offered || {}).forEach(function (k) {
        var r = out.keepRate[k] = out.keepRate[k] || { offered: 0, applied: 0 };
        r.offered += v.offered[k];
        r.applied += (v.applied || {})[k] || 0;
      });
    });
    return out;
  }

  // ---------- learning from his fixes ----------
  // Each fix is a line he disagreed with: "kept" = he unticked a cut we suggested (the line stays),
  // "cut" = after the rough cut he cut a line himself that we kept. list: [{ how, text, kinds, reason }].
  function learnFixes(list, sequence) {
    try {
      var real = (list || []).filter(function (f) { return f && f.text && String(f.text).trim().split(/\s+/).length >= 2; });
      if (!real.length) return 0;
      var m = load();
      var at = new Date().toISOString();
      real.forEach(function (f) {
        m.fixes.push({ at: at, how: f.how, text: String(f.text).slice(0, 200), kinds: f.kinds || [], reason: String(f.reason || "").slice(0, 160), sequence: sequence || "" });
      });
      save(m);
      return real.length;
    } catch (e) { return 0; }
  }

  function fixes() { return load().fixes; }

  // Kinds of cut he unticks almost every time: they come unticked in the next cut list.
  function untickKinds() {
    var h = habits();
    return Object.keys(h.keepRate).filter(function (k) {
      var r = h.keepRate[k];
      return r.offered >= 8 && r.applied / r.offered < 0.35 && k !== "retake";
    });
  }

  // The pace he picks for this kind of video, once he has shown it at least 3 times out of 4.
  function preferredPace(kind) {
    var p = habits().pace[kind];
    if (!p) return null;
    var total = 0, best = null;
    Object.keys(p).forEach(function (k) { total += p[k]; if (!best || p[k] > p[best]) best = k; });
    return total >= 3 && p[best] / total >= 0.75 ? best : null;
  }

  // Text added to the AI's instructions. tool: "chat" | "rough-cut".
  function profile(tool) {
    var m = load();
    var lines = [];
    if (m.rules.length) {
      lines.push("RULES THE EDITOR GAVE YOU (always follow them, they beat any default):");
      m.rules.forEach(function (r) { lines.push("- " + r.text); });
    }
    var h = habits();
    if (h.videos) {
      var kinds = Object.keys(h.kinds).sort(function (a, b) { return h.kinds[b] - h.kinds[a]; });
      lines.push("WHAT YOU LEARNED FROM HIS LAST " + h.videos + " ROUGH CUTS:");
      lines.push("- He mostly edits: " + kinds.map(function (k) { return k + " (" + h.kinds[k] + ")"; }).join(", ") + ".");
      Object.keys(h.pace).forEach(function (k) {
        var p = h.pace[k];
        lines.push("- For " + k + " videos he used pace: " + Object.keys(p).map(function (x) { return x + " " + p[x] + "x"; }).join(", ") + ".");
      });
      Object.keys(h.keepRate).forEach(function (k) {
        var r = h.keepRate[k];
        if (r.offered < 8) return;
        var rate = r.applied / r.offered;
        // check and off-topic come unticked, so "applied" here means he ticked them himself.
        if (k === "check" || k === "off-topic") {
          if (rate < 0.1) lines.push("- He never ticks the \"" + k + "\" suggestions (they come unticked): offer them only when you're sure.");
          else if (rate > 0.6) lines.push("- He ticks most \"" + k + "\" suggestions himself: you can be bolder there.");
          return;
        }
        if (rate < 0.6) lines.push("- He UNTICKS " + Math.round((1 - rate) * 100) + "% of the \"" + k + "\" cuts you suggest: be much more careful with those, only suggest sure ones.");
        else if (rate > 0.95 && (k === "off-topic" || k === "check")) lines.push("- He accepts almost every \"" + k + "\" suggestion: you can be bolder there.");
      });
    }
    var fx = load().fixes;
    var kept = fx.filter(function (f) { return f.how === "kept"; }).slice(-10);
    var cutMore = fx.filter(function (f) { return f.how === "cut"; }).slice(-10);
    if (kept.length) {
      lines.push("LINES HE KEPT THAT YOU WANTED TO CUT (he unticked them; don't cut lines like these):");
      kept.forEach(function (f) { lines.push("- \"" + f.text + "\"" + (f.kinds.length ? " (you called it " + f.kinds.join("/") + ")" : "")); });
    }
    if (cutMore.length) {
      lines.push("LINES HE CUT HIMSELF AFTER YOUR ROUGH CUT (you missed these; cut lines like them):");
      cutMore.forEach(function (f) { lines.push("- \"" + f.text + "\""); });
    }
    if (tool === "rough-cut") {
      var past = issues().filter(function (r) { return r.status === "open" && r.tool === "rough-cut" && r.type === "mistake"; }).slice(-6);
      if (past.length) {
        lines.push("MISTAKES HE CAUGHT IN YOUR PAST ROUGH CUTS (do not repeat them):");
        past.forEach(function (r) { lines.push("- " + r.message.slice(0, 240)); });
      }
    }
    if (tool === "chat") {
      // "try again" after a failed tool: chat used to say it couldn't see what failed (Short 09).
      var recent = issues().filter(function (r) {
        return r.type === "error" && r.status === "open" && r.tool !== "chat" && Date.now() - Date.parse(r.at) < 30 * 60000;
      }).slice(-1)[0];
      if (recent) {
        lines.push("WHAT FAILED IN THE PANEL A FEW MINUTES AGO (if he says \"try again\" or \"do it again\", this is what he means; redo that tool, don't guess):");
        lines.push("- " + recent.tool + " at " + recent.at.slice(11, 16) + " UTC: " + recent.message.slice(0, 300));
      }
    }
    return lines.length ? "\n\n" + lines.join("\n") : "";
  }

  // ---------- the report ----------
  function report() {
    var all = issues();
    var open = all.filter(function (r) { return r.status === "open"; });
    var fixed = all.filter(function (r) { return r.status === "fixed"; });
    var m = load();
    var h = habits();
    var lines = ["# Sadek Edit report", "", "Written " + new Date().toLocaleString() + ". " + open.length + " open, " + fixed.length + " fixed.", ""];
    var byTool = {};
    open.forEach(function (r) { (byTool[r.tool] = byTool[r.tool] || []).push(r); });
    var TYPE = { error: "Error", mistake: "Mistake he caught", couldnt: "Couldn't do", slow: "Too slow" };
    if (!open.length) lines.push("Nothing open. Every logged problem is fixed.", "");
    Object.keys(byTool).sort(function (a, b) { return byTool[b].length - byTool[a].length; }).forEach(function (tool) {
      lines.push("## " + tool + " (" + byTool[tool].length + ")", "");
      // The same message more than once is one row with a count.
      var groups = {};
      byTool[tool].forEach(function (r) {
        var key = r.type + "|" + r.message.replace(/\d+(\.\d+)?/g, "#").slice(0, 160);
        (groups[key] = groups[key] || []).push(r);
      });
      Object.keys(groups).sort(function (a, b) { return groups[b].length - groups[a].length; }).forEach(function (k) {
        var g = groups[k];
        var r = g[g.length - 1];
        lines.push("- **" + TYPE[r.type] + "**" + (g.length > 1 ? " ×" + g.length : "") + " (last " + r.at.slice(0, 16).replace("T", " ") + "): " + r.message.replace(/\s+/g, " ") +
          (r.context ? "  \n  context: `" + JSON.stringify(r.context).slice(0, 400) + "`" : "") + "  \n  ids: " + g.map(function (x) { return x.id; }).join(", "));
      });
      lines.push("");
    });
    lines.push("## His rules (" + m.rules.length + ")", "");
    if (!m.rules.length) lines.push("None yet. He can type “remember …” or “never …” in the panel.");
    m.rules.forEach(function (r) { lines.push("- " + r.text + " _(" + r.at.slice(0, 10) + ")_"); });
    var fxAll = m.fixes || [];
    lines.push("", "## Fixes it learned from (" + fxAll.length + ")", "");
    if (!fxAll.length) lines.push("None yet: it learns when he unticks a suggested cut or cuts a line himself after a rough cut.");
    fxAll.slice(-12).forEach(function (f) { lines.push("- " + (f.how === "kept" ? "Kept" : "Cut himself") + ": \"" + f.text + "\"" + (f.sequence ? " _(" + f.sequence + ")_" : "")); });
    lines.push("", "## What it learned", "");
    if (!h.videos) lines.push("No rough cuts applied yet.");
    else lines.push(profile("learned").trim().split("\n").filter(function (l) { return /^- He|^- For/.test(l); }).join("\n"));
    lines.push("");
    var text = lines.join("\n");
    try { ensure(); fs.writeFileSync(REPORT, text); } catch (e) { /* shown anyway */ }
    return { text: text, open: open, fixed: fixed, rules: m.rules, habits: h, file: REPORT };
  }

  var api = {
    DIR: DIR, ISSUES: ISSUES, MEMORY: MEMORY, REPORT: REPORT,
    logIssue: logIssue, issues: issues, markFixed: markFixed,
    addRule: addRule, forgetRule: forgetRule, rules: function () { return load().rules; },
    detectIntent: detectIntent, learnRoughCut: learnRoughCut, learnFixes: learnFixes, fixes: fixes, untickKinds: untickKinds, habits: habits, preferredPace: preferredPace,
    profile: profile, report: report
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEMemory = api;

  // Terminal use (Claude Code reads and closes issues this way).
  if (!root && typeof module !== "undefined" && require.main === module) {
    var cmd = process.argv[2] || "report";
    if (cmd === "report") console.log(report().text + "\n\n(saved to " + REPORT + ")");
    else if (cmd === "open") console.log(JSON.stringify(issues().filter(function (r) { return r.status === "open"; }), null, 2));
    else if (cmd === "fixed") console.log("Marked " + markFixed(process.argv[3] === "all" ? "all" : String(process.argv[3] || "").split(","), process.argv[4]) + " fixed.");
    else if (cmd === "rule") console.log(JSON.stringify(addRule(process.argv.slice(3).join(" "), "claude-code")));
    else console.log("node memory.js report | open | fixed <id,id|all> <version> | rule <text>");
  }
})(typeof window !== "undefined" ? window : null);
