// "Rough cut": builds the cut list and applies it to a duplicate of the analyzed sequence.
// Cut by code (exact): silences, um/uh/ahh, stutters ("I- I"), repeated words/phrases, and
// "like"/"you know"/"I mean" set off by commas. Claude judges retakes, false starts and every
// other filler use; its ranges are snapped to word boundaries.
(function (root) {
  var SILENCE_PAD = 0.15;     // seconds of breathing room kept on each side of speech
  var MERGE_GAP = 0.08;       // cuts closer than this become one cut
  var MIN_CUT_FRAMES = 2;
  var BATCH_SIZE = 15;        // cuts per Premiere call, so progress can update
  var PART_SECONDS = 240;     // long videos are planned in stretches of about this length
  var MAX_PARTS = 8;          // longer videos get longer stretches, to stay under Gemini's per-minute limit
  var PART_OVERLAP = 30;      // seconds each stretch repeats from the one before
  // um / uh / ahh / hmm in any stretched spelling ("ummm", "ahhh", "uhhh", "hmmm", "mmm", "ehm", "ahm").
  // The old fixed list ("um", "ahh"...) let "ahhh" and "ummm" through, and whisper writes them that
  // way when he holds the sound. "uh-huh" (yes) and "mm-hmm" stay: they are answers, not fillers.
  var AUTO_FILLER_RE = /^(u+h*m+|u+h+|a+h+m*|e+h+m*|e+r+m*|h+m+|m{2,})$/;
  function isAutoFiller(text) { return AUTO_FILLER_RE.test(norm(text)); }
  var JUDGED_FILLERS = [["like"], ["you", "know"], ["i", "mean"], ["basically"], ["literally"], ["actually"],
    ["kind", "of"], ["sort", "of"], ["so"], ["right"]];
  // Doubles that are often correct English ("I know that that works", "he had had enough").
  var GRAMMATICAL_DOUBLES = ["that", "had", "is", "do"];
  var LEAD_INS = ["so", "and", "but", "um", "uh", "like", "okay", "well"];
  var RETAKE_WINDOW = 120;    // seconds a later take can be away and still replace an earlier one
  var TAKE_GAP = 0.45;        // a pause this long ends a take
  var SAME_LINE = 0.6;        // share of words two takes need in common to be the same line
  var SAME_SHORT_LINE = 0.85;
  var FRAGMENT_WORDS = 6;     // a take this short, found inside a take soon after, is a piece of it
  var FRAGMENT_WINDOW = 30;
  // Said alone between attempts. "yalla" and "tani" for Tunisian and Arabic shoots.
  var RESET_WORDS = ["okay", "ok", "again", "sorry", "wait", "no", "yalla", "tani", "one more", "once again", "one more time"];

  function norm(text) {
    return text.toLowerCase().replace(/[^a-z0-9']/g, "");
  }

  function endsClause(text) {
    return /[.,?!;:]$/.test(text);
  }

  function evalHost(cs, call) {
    return cs.evalScript(call).then(function (raw) {
      var result = JSON.parse(raw);
      if (result && result.error) throw new Error(result.error);
      return result;
    });
  }

  // Pad a word-range cut without eating into the neighbouring words.
  function padRange(words, first, last) {
    var before = first > 0 ? words[first - 1].end : 0;
    var after = last < words.length - 1 ? words[last + 1].start : Infinity;
    var start = words[first].start - Math.min(0.05, (words[first].start - before) / 2);
    var end = words[last].end + Math.min(0.05, (after - words[last].end) / 2);
    return { start: Math.max(0, start), end: end };
  }

  // How much air the cut keeps, picked from what the video is. pad: seconds kept each side of
  // speech; momentPad: the same inside a key moment (a line that needs to land); minCut: shorter
  // leftovers aren't worth a cut.
  var PACES = {
    fast: { label: "Fast", pad: 0.08, momentPad: 0.2, minCut: 0.15,
      note: "Tight: almost no air between lines, for energy and comedy." },
    balanced: { label: "Balanced", pad: SILENCE_PAD, momentPad: 0.35, minCut: 0.25,
      note: "Natural: short breaths kept between lines." },
    slow: { label: "Slow", pad: 0.4, momentPad: 0.8, minCut: 0.4,
      note: "Gentle: pauses kept so emotional lines can land, and fewer cuts." }
  };

  function inMoment(moments, start, end) {
    return (moments || []).some(function (m) { return start < m.end + 1 && end > m.start - 1; });
  }

  // pace: a PACES key (default balanced); moments: [{start, end}] that get extra air.
  function localCuts(analysis, pace, moments) {
    var cuts = [];
    var duration = analysis.sequence.duration;
    var p = PACES[pace] || PACES.balanced;
    analysis.silences.forEach(function (s) {
      var pad = inMoment(moments, s.start, s.end) ? p.momentPad : p.pad;
      var start = s.start <= 0.01 ? 0 : s.start + pad;
      var end = s.end >= duration - 0.01 ? duration : s.end - pad;
      if (end - start >= p.minCut) {
        cuts.push({ start: start, end: end, kind: "silence", reason: "silence " + (s.end - s.start).toFixed(1) + "s" });
      }
    });
    var words = analysis.words;
    var taken = {};  // word indexes already cut, so detectors don't double up
    function cutWords(first, last, kind, reason) {
      for (var k = first; k <= last; k++) taken[k] = true;
      var r = padRange(words, first, last);
      cuts.push({ start: r.start, end: r.end, kind: kind, reason: reason });
    }
    function clean(i) { return words[i].text.replace(/[^\w'-]/g, ""); }

    words.forEach(function (w, i) {
      // um / uh / ahh ...
      if (isAutoFiller(w.text)) return cutWords(i, i, "filler", "filler \"" + clean(i) + "\"");
      // Stutter: a cut-off word with a hyphen that the next word restarts ("I- I want", "th- they").
      // A hyphen alone only means the line trailed off ("...and sometimes-"), and that word stays.
      if (/[A-Za-z']-$/.test(w.text) && words[i + 1] && norm(words[i + 1].text).indexOf(norm(w.text)) === 0) {
        return cutWords(i, i, "repeat", "stutter \"" + clean(i) + "\"");
      }
    });

    // Repeated phrases (3, then 2 words) and repeated single words: cut the first copy.
    [3, 2, 1].forEach(function (n) {
      for (var i = 0; i + 2 * n <= words.length; i++) {
        var same = true;
        for (var k = 0; k < n; k++) {
          if (taken[i + k] || taken[i + n + k] || norm(words[i + k].text) !== norm(words[i + n + k].text) || !norm(words[i + k].text)) {
            same = false;
            break;
          }
        }
        if (!same) continue;
        if (n === 1 && GRAMMATICAL_DOUBLES.indexOf(norm(words[i].text)) !== -1) continue;
        // "...in your company, your company has..." is deliberate: stumbles run on without a clause break.
        if (n > 1 && endsClause(words[i + n - 1].text)) continue;
        // Repeats must be back to back, not separated by a long pause (a new thought).
        if (words[i + n].start - words[i + n - 1].end > 1.0) continue;
        var phrase = words.slice(i, i + n).map(function (x) { return x.text; }).join(" ");
        cutWords(i, i + n - 1, "repeat", "repeated \"" + phrase.replace(/[^\w' -]/g, "") + "\"");
      }
    });

    // "like" / "you know" / "I mean" / "basically" set off by commas are fillers for sure.
    words.forEach(function (w, i) {
      if (taken[i]) return;
      var prev = words[i - 1];
      var afterBreak = !prev || endsClause(prev.text) || LEAD_INS.indexOf(norm(prev.text)) !== -1;
      var n = norm(w.text);
      if ((n === "like" || n === "basically" || n === "literally") && /,$/.test(w.text) && afterBreak) {
        return cutWords(i, i, "filler", "filler \"" + n + "\"");
      }
      var next = words[i + 1];
      if (next && !taken[i + 1] && /,$/.test(next.text) && afterBreak &&
        ((n === "you" && norm(next.text) === "know") || (n === "i" && norm(next.text) === "mean"))) {
        return cutWords(i, i + 1, "filler", "filler \"" + n + " " + norm(next.text) + "\"");
      }
    });
    analysis._autoCut = taken;
    return cuts;
  }

  // ---- retakes, found by code ----
  // People repeat a line until it lands, often saying "okay" between attempts. The transcript is
  // split into takes; a take goes when a later one says the same line, so the last attempt stays.
  function tokens(text) {
    return text.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, " ").trim().split(" ").filter(Boolean);
  }

  function isReset(word) {
    return RESET_WORDS.indexOf(tokens(word.text).join(" ")) !== -1;
  }

  function abrupt(text) {
    return /(-|—|–|\.\.\.|…)$/.test(text);
  }

  // Takes: runs of words between sentence ends, pauses and reset words. A reset word stands alone.
  function splitTakes(words) {
    var out = [];
    var cur = null;
    function close() { cur = null; }
    words.forEach(function (w, i) {
      if (cur && w.start - cur.end > TAKE_GAP) close();
      if (isReset(w)) {
        close();
        out.push({ first: i, last: i, start: w.start, end: w.end, tokens: tokens(w.text), reset: true });
        // "okay" after a line that never finished means it was abandoned.
        var before = out[out.length - 2];
        if (before && !before.reset && !/[.?!؟]$/.test(words[before.last].text)) before.cutOff = true;
        return;
      }
      if (!cur) {
        cur = { first: i, last: i, start: w.start, end: w.end, tokens: [] };
        out.push(cur);
      }
      cur.last = i;
      cur.end = w.end;
      cur.tokens = cur.tokens.concat(tokens(w.text));
      if (abrupt(w.text)) cur.cutOff = true;
      if (/[.?!؟]$/.test(w.text) || abrupt(w.text)) close();
    });
    return out.filter(function (t) { return t.tokens.length; });
  }

  function commonLength(a, b) {
    var row = new Array(b.length + 1).fill(0);
    for (var i = 1; i <= a.length; i++) {
      var diag = 0;
      for (var j = 1; j <= b.length; j++) {
        var up = row[j];
        row[j] = a[i - 1] === b[j - 1] ? diag + 1 : Math.max(up, row[j - 1]);
        diag = up;
      }
    }
    return row[b.length];
  }

  function startsTheSame(short, long) {
    if (short.length > long.length) return false;
    var same = 0;
    for (var i = 0; i < short.length; i++) if (short[i] === long[i]) same++;
    return same / short.length >= 0.8;
  }

  // Compared letter by letter, so half a word ("ju-") and "key frame" for "keyframe" still match.
  function opensTheSame(short, long) {
    var a = short.join(""), b = long.join("");
    var same = 0;
    while (same < a.length && a[same] === b[same]) same++;
    return same >= 4 && same / a.length >= 0.6;
  }

  function insideOf(short, long) {
    for (var at = 0; at + short.length <= long.length; at++) {
      if (short.every(function (t, i) { return long[at + i] === t; })) return true;
    }
    return false;
  }

  // Does `later` replace `earlier`? A complete line is never replaced by one that breaks off.
  function replaces(later, earlier) {
    var a = earlier.tokens, b = later.tokens;
    if (earlier.cutOff && startsTheSame(a, b)) return true;
    if (earlier.cutOff && a.length <= FRAGMENT_WORDS && later.start - earlier.end <= FRAGMENT_WINDOW && opensTheSame(a, b)) return true;
    if (a.length <= FRAGMENT_WORDS && later.start - earlier.end <= FRAGMENT_WINDOW && insideOf(a, b)) return true;
    if (later.cutOff && b.length < a.length) return false;
    if (a.length < 3 || b.length < 3 || b.length < a.length * 0.6) return false;
    // In a short line one different word is a different thought ("I like the balance", "I like the seasoning").
    var bar = Math.max(a.length, b.length) <= 5 ? SAME_SHORT_LINE : SAME_LINE;
    return 2 * commonLength(a, b) / (a.length + b.length) >= bar;
  }

  // Resolves words into { cuts, words: { index: true } }.
  function retakeCuts(words) {
    var takes = splitTakes(words);
    var dropped = takes.map(function (t, i) {
      if (t.reset) return false;
      for (var j = i + 1; j < takes.length && takes[j].start - t.end <= RETAKE_WINDOW; j++) {
        if (!takes[j].reset && replaces(takes[j], t)) return true;
      }
      // A line that breaks off after a complete version has already been said.
      for (var k = i - 1; t.cutOff && k >= 0 && t.start - takes[k].end <= RETAKE_WINDOW; k--) {
        if (!takes[k].reset && !takes[k].cutOff && startsTheSame(t.tokens, takes[k].tokens)) return true;
      }
      return false;
    });
    // "okay" between two attempts belongs to them.
    takes.forEach(function (t, i) {
      if (t.reset && (dropped[i - 1] || dropped[i + 1])) dropped[i] = true;
    });
    var cuts = [];
    var cutWords = {};
    takes.forEach(function (t, i) {
      if (!dropped[i]) return;
      for (var k = t.first; k <= t.last; k++) cutWords[k] = true;
      var text = words.slice(t.first, t.last + 1).map(function (w) { return w.text; }).join(" ");
      cuts.push({ start: t.start, end: t.end, kind: "retake", reason: t.reset ? "retake: \"" + text + "\" between takes" : "retake: said again later" });
    });
    return { cuts: cuts, words: cutWords };
  }

  // What Rough cut works from: only the words kept (main speaker, not cut as retakes), with the
  // automatic cuts carried over. keep[i] false drops a word; allWords stays for the cut list text.
  function focus(analysis, keep) {
    var words = [];
    var autoCut = {};
    analysis.words.forEach(function (w, i) {
      if (keep && !keep[i]) return;
      if (analysis._autoCut && analysis._autoCut[i]) autoCut[words.length] = true;
      words.push(w);
    });
    return { sequence: analysis.sequence, silences: analysis.silences, words: words, _autoCut: autoCut,
      allWords: analysis.allWords || analysis.words };
  }

  // Short timed phrases give Claude enough precision to point at a false start mid-sentence.
  function phrases(words) {
    var out = [];
    var cur = null;
    words.forEach(function (w) {
      if (!cur || w.start - cur.end > 0.25 || cur.count >= 8) {
        cur = { start: w.start, end: w.end, text: w.text, count: 1 };
        out.push(cur);
      } else {
        cur.end = w.end;
        cur.text += " " + w.text;
        cur.count++;
      }
      if (/[.,?!;:—-]$/.test(w.text)) cur = null;
    });
    return out;
  }

  // Possible fillers Claude must judge (those already cut by code are skipped).
  function fillerCandidates(words, autoCut) {
    var out = [];
    autoCut = autoCut || {};
    for (var i = 0; i < words.length; i++) {
      for (var f = 0; f < JUDGED_FILLERS.length; f++) {
        var pattern = JUDGED_FILLERS[f];
        var match = true;
        for (var k = 0; k < pattern.length; k++) {
          if (!words[i + k] || autoCut[i + k] || norm(words[i + k].text) !== pattern[k]) { match = false; break; }
        }
        if (!match) continue;
        // "so" and "right" are only fillers as lead-ins / tags: sentence start, or "right?" at the end.
        if (pattern[0] === "so" && i > 0 && !endsClause(words[i - 1].text)) continue;
        if (pattern[0] === "right" && !/[,?]$/.test(words[i].text)) continue;
        var r = padRange(words, i, i + pattern.length - 1);
        var context = words.slice(Math.max(0, i - 4), i + pattern.length + 4).map(function (w) { return w.text; }).join(" ");
        out.push({ start: r.start, end: r.end, context: context });
      }
    }
    return out;
  }

  function sec(n) {
    return n.toFixed(2);
  }

  // ---- understanding the whole video first ----
  // One read of the full transcript before any cut: what it's about, what kind of video it is, how
  // it should be paced, the moments that must breathe, and stretches that wander off the topic.
  var KINDS = ["emotional", "story", "funny", "educational", "motivational", "interview", "vlog", "sales", "other"];

  function buildBriefPrompt(analysis, extra) {
    var seq = analysis.sequence;
    var lines = [];
    lines.push("You are a senior video editor. Before cutting \"" + seq.name + "\" (" + sec(seq.duration) + "s), read the WHOLE transcript and tell me what this video is.");
    lines.push("");
    lines.push("Decide:");
    lines.push("- topic: what it is about, in a few words. summary: two sentences on what the speaker says and wants the viewer to feel or do.");
    lines.push("- kind: one of " + KINDS.join(", ") + ".");
    lines.push("- pace: how the rough cut should feel. \"slow\" for emotional, vulnerable, reflective or heavy material: pauses stay so lines land, and fewer cuts. " +
      "\"fast\" for funny, hype, tips, lists and energetic talk: tight, almost no air. \"balanced\" for everything in between. paceWhy: one sentence.");
    lines.push("- keyMoments: up to 8 moments that carry the video (the emotional peak, the punchline, the big reveal, the line people will quote). " +
      "These keep their pauses. start/end from the transcript, why in a few words.");
    lines.push("- offTopic: stretches that wander away from the topic and add nothing (a tangent, a story that goes nowhere, talk to the crew). " +
      "Only clear cases, usually none or a few. They are offered to the editor unticked.");
    lines.push("- structure: the story of the video as HOOK, BODY and PAYOFF. hook = the opening line(s) that grab attention (the first real line, after any warm-up). " +
      "body = 2 to 8 beats, each a stretch with a short label in why (the setup, the problem, step 1, the turn...). payoff = the line(s) that land the point, answer the hook or deliver the result. " +
      "hookStrength: \"strong\" or \"weak\". betterHook: if a line later in the video would grab attention much harder as the opening, its start/end/line/why, else null (only suggested to the editor, never moved).");
    lines.push("- warmUp: talk at the very start before the real hook that adds nothing (\"hey guys\", \"so today I'm going to talk about\", mic checks), start/end/why, else null.");
    lines.push("- mustKeep: lines that later lines depend on, so cutting them would break the context: the setup a joke or payoff needs, a name, number or question referred back to, " +
      "the first mention of something explained later. Up to 15, start/end/why.");
    lines.push("");
    lines.push("TRANSCRIPT (sequence seconds):");
    phrases(analysis.words).forEach(function (p) { lines.push("[" + sec(p.start) + "-" + sec(p.end) + "] " + p.text); });
    lines.push("");
    lines.push("Reply with exactly one ```json block like:");
    lines.push("{\"topic\": \"...\", \"summary\": \"...\", \"kind\": \"emotional\", \"pace\": \"slow\", \"paceWhy\": \"...\", " +
      "\"keyMoments\": [{\"start\": 61.2, \"end\": 70.4, \"why\": \"...\"}], \"offTopic\": [{\"start\": 300.1, \"end\": 341.8, \"why\": \"...\"}], " +
      "\"structure\": {\"hook\": {\"start\": 4.1, \"end\": 9.8, \"why\": \"...\"}, \"hookStrength\": \"strong\", \"betterHook\": null, " +
      "\"body\": [{\"start\": 9.8, \"end\": 80.2, \"why\": \"the setup\"}], \"payoff\": {\"start\": 290.4, \"end\": 301.0, \"why\": \"...\"}}, " +
      "\"warmUp\": {\"start\": 0, \"end\": 4.1, \"why\": \"greeting\"}, \"mustKeep\": [{\"start\": 20.3, \"end\": 24.0, \"why\": \"the number the ending refers to\"}]}");
    if (extra) lines.push(extra);
    return lines.join("\n");
  }

  function jsonBlock(text, open) {
    var blocks = String(text || "").match(/```(?:json)?\s*([\s\S]*?)```/g);
    var candidates = blocks ? blocks.map(function (b) { return b.replace(/```(?:json)?/g, ""); }).reverse() : [];
    var re = open === "{" ? /\{[\s\S]*\}/ : /\[[\s\S]*\]/;
    var bare = String(text || "").match(re);
    if (bare) candidates.push(bare[0]);
    for (var i = 0; i < candidates.length; i++) {
      try { return JSON.parse(candidates[i].trim()); } catch (e) { /* next */ }
    }
    return null;
  }

  function ranges(list, duration, max) {
    return (list instanceof Array ? list : []).filter(function (r) {
      return r && typeof r.start === "number" && typeof r.end === "number" && r.end > r.start && r.start >= 0 && r.start < duration;
    }).slice(0, max).map(function (r) {
      return { start: r.start, end: Math.min(r.end, duration), why: String(r.why || "").slice(0, 160) };
    });
  }

  function one(r, duration) {
    var list = ranges(r ? [r] : [], duration, 1);
    if (list.length && r.line) list[0].line = String(r.line).slice(0, 200);
    return list[0] || null;
  }

  function parseStructure(s, duration) {
    if (!s || typeof s !== "object") return null;
    var out = { hook: one(s.hook, duration), body: ranges(s.body, duration, 8), payoff: one(s.payoff, duration),
      hookStrength: s.hookStrength === "weak" ? "weak" : "strong", betterHook: one(s.betterHook, duration) };
    return out.hook || out.payoff || out.body.length ? out : null;
  }

  // Returns a brief, or null when the reply can't be read.
  function parseBrief(text, duration) {
    var b = jsonBlock(text, "{");
    if (!b || typeof b !== "object" || b instanceof Array) return null;
    return {
      topic: String(b.topic || "").slice(0, 120),
      summary: String(b.summary || "").slice(0, 400),
      kind: KINDS.indexOf(b.kind) !== -1 ? b.kind : "other",
      pace: PACES[b.pace] ? b.pace : "balanced",
      paceWhy: String(b.paceWhy || "").slice(0, 200),
      keyMoments: ranges(b.keyMoments, duration, 8),
      offTopic: ranges(b.offTopic, duration, 12),
      structure: parseStructure(b.structure, duration),
      warmUp: one(b.warmUp, duration),
      mustKeep: ranges(b.mustKeep, duration, 15)
    };
  }

  // The cut style each pace asks of the AI.
  function styleLines(brief) {
    if (!brief) return [];
    var out = ["", "WHAT THIS VIDEO IS: " + brief.kind + " video about " + brief.topic + ". " + brief.summary];
    if (brief.keepQuestions) {
      out.push("INTERVIEW, QUESTIONS STAY: the person asking the questions is part of the video. Never cut a question or a reaction that leads into an answer, " +
        "and never treat a question as a false start or an aside to the crew. Only cut a question when it is asked again later (cut the earlier ask as a retake).");
    }
    if (brief.kind === "story" || brief.keepQuestions) {
      out.push("TALKY SHOOT: on videos like this you have cut lines the editor wanted back. Cut a retake only when the later take clearly says the same thing; " +
        "when two people talk, banter and small talk can be content. When unsure, keep it.");
    }
    if (brief.pace === "slow") {
      out.push("CUT STYLE: slow and gentle. Fewer cuts. Keep a hesitation, a breath or a filler when it carries feeling (someone searching for words before something painful). " +
        "Only cut fillers that are plainly verbal habit. When unsure, keep it.");
    } else if (brief.pace === "fast") {
      out.push("CUT STYLE: fast and tight. Cut every filler and false start. When unsure, cut it.");
    } else {
      out.push("CUT STYLE: balanced. Cut fillers that are verbal habit; keep words that carry meaning.");
    }
    var st = brief.structure;
    if (st) {
      var bits = [];
      if (st.hook) bits.push("HOOK [" + sec(st.hook.start) + "-" + sec(st.hook.end) + "]");
      st.body.forEach(function (b) { bits.push("BODY " + b.why + " [" + sec(b.start) + "-" + sec(b.end) + "]"); });
      if (st.payoff) bits.push("PAYOFF [" + sec(st.payoff.start) + "-" + sec(st.payoff.end) + "]");
      out.push("STORY: " + bits.join(" -> ") + ". The cut must keep this story whole: hook, every body beat and the payoff. Cut nothing inside the hook or the payoff except clear retakes and fillers.");
    }
    if (brief.mustKeep && brief.mustKeep.length) {
      out.push("CONTEXT LINES, never cut (later lines depend on them): " + brief.mustKeep.map(function (m) { return "[" + sec(m.start) + "-" + sec(m.end) + "] " + m.why; }).join("; "));
    }
    out.push("CONTEXT RULE: before every cut, read the line after it. If that line would now be confusing (it refers to something you removed, answers a question you removed, or starts mid-thought), do not cut.");
    if (brief.keyMoments.length) {
      out.push("KEY MOMENTS, cut nothing inside these except clear retakes: " + brief.keyMoments.map(function (m) {
        return "[" + sec(m.start) + "-" + sec(m.end) + "] " + m.why;
      }).join("; "));
    }
    return out;
  }

  // part: "2 of 6" when this prompt covers one stretch of a long video. brief: from parseBrief.
  function buildPrompt(analysis, local, part, brief, extra) {
    var seq = analysis.sequence;
    var count = function (kind) { return local.filter(function (c) { return c.kind === kind; }).length; };
    var candidates = fillerCandidates(analysis.words, analysis._autoCut);
    var lines = [];
    lines.push("Build the rough-cut list for \"" + seq.name + "\" (" + sec(seq.duration) + "s).");
    if (part) lines.push("This is part " + part + " of the video. Only list cuts inside the transcript below.");
    lines = lines.concat(styleLines(brief));
    lines.push("");
    lines.push("Already cut automatically, do NOT include: " + count("silence") + " silences over 0.6s, " + count("filler") +
      " um/uh and comma-set fillers, " + count("repeat") + " stutters and repeated words.");
    lines.push("");
    lines.push("Find only these:");
    lines.push("1. Retakes: the speaker records each line several times, reworded a little or a lot, often saying \"okay\" between attempts. " +
      "Repeated lines are already gone: this transcript is mostly the takes chosen to stay, so most lines must stay. Look only for an attempt at the same line " +
      "in different words. Remove the earlier attempt and keep the LAST one, unless the last one breaks off. A line is only a retake if a later line in this transcript " +
      "replaces it: give that line's start time as replacedBy. If nothing later says the same thing, the line stays, however rough it sounds.");
    lines.push("2. False starts and slates: a sentence begun and cut off before the speaker restarts it, a lone \"okay\" or \"again\" said between lines, and asides to the crew.");
    lines.push("3. Fillers: go through every FILLER CANDIDATE below one by one and cut it unless " +
      "removing it would change the meaning or break the sentence (keep \"I like this\", \"looks like rain\", \"you know the answer?\", " +
      "\"it actually worked\" when it means \"in fact\" and carries the point). " +
      (brief && brief.pace === "slow" ? "Follow the CUT STYLE above on doubtful ones." : "The editor wants every filler gone, so when unsure, cut it.") +
      " Copy each candidate's exact times.");
    lines.push("Do not cut anything for being slow, weak or off-topic. Only the three categories above.");
    lines.push("");
    lines.push("TRANSCRIPT (sequence seconds):");
    phrases(analysis.words).forEach(function (p) {
      lines.push("[" + sec(p.start) + "-" + sec(p.end) + "] " + p.text);
    });
    lines.push("");
    lines.push("FILLER CANDIDATES:");
    if (candidates.length) {
      candidates.forEach(function (c) { lines.push("[" + sec(c.start) + "-" + sec(c.end) + "] …" + c.context + "…"); });
    } else {
      lines.push("none");
    }
    lines.push("");
    lines.push("Reply with one short summary line, then exactly one ```json block holding an array like:");
    lines.push("[{\"start\": 12.34, \"end\": 15.2, \"action\": \"remove\", \"reason\": \"retake: first attempt at the hook\", \"replacedBy\": 18.6}]");
    lines.push("Times are sequence seconds taken from the transcript. Each reason starts with \"retake:\", \"false start:\" or \"filler:\". replacedBy is required on retakes. Use [] if there is nothing to cut.");
    if (extra) lines.push(extra);
    return lines.join("\n");
  }

  // Long videos as overlapping stretches, read at the same time: the wait follows the longest part
  // rather than the whole video. The overlap keeps a retake that crosses a boundary visible to one part.
  function buildParts(analysis, local, brief, extra) {
    var duration = analysis.sequence.duration;
    var count = Math.max(1, Math.min(MAX_PARTS, Math.round(duration / PART_SECONDS)));
    var parts = [];
    for (var i = 0; i < count; i++) {
      var from = i * duration / count - (i ? PART_OVERLAP : 0);
      var to = (i + 1) * duration / count;
      var words = [];
      var autoCut = {};
      analysis.words.forEach(function (w, k) {
        if (w.start < from || w.start >= to) return;
        if (analysis._autoCut[k]) autoCut[words.length] = true;
        words.push(w);
      });
      if (words.length) parts.push({ words: words, autoCut: autoCut });
    }
    return parts.map(function (p, i) {
      return buildPrompt({ sequence: analysis.sequence, words: p.words, _autoCut: p.autoCut }, local, (i + 1) + " of " + parts.length, brief, extra);
    });
  }

  // Pulls the cut array out of Claude's reply. Returns null if no valid JSON array is found.
  function parseClaudeCuts(text, duration) {
    var blocks = text.match(/```(?:json)?\s*([\s\S]*?)```/g);
    var candidates = blocks ? blocks.map(function (b) { return b.replace(/```(?:json)?/g, ""); }).reverse() : [];
    var bare = text.match(/\[[\s\S]*\]/);
    if (bare) candidates.push(bare[0]);
    for (var i = 0; i < candidates.length; i++) {
      var list;
      try { list = JSON.parse(candidates[i].trim()); } catch (e) { continue; }
      if (!(list instanceof Array)) continue;
      return list.filter(function (c) {
        // A retake needs the later line that replaces it, or the last take of a line could go.
        if (c && /^retake/i.test(String(c.reason)) && !(c.replacedBy >= c.end - 0.5)) return false;
        return c && typeof c.start === "number" && typeof c.end === "number" &&
          c.end > c.start && c.start >= 0 && c.start < duration && (c.action || "remove") === "remove";
      }).map(function (c) {
        var reason = String(c.reason || "cut");
        var kind = /^retake/i.test(reason) ? "retake" : /^false/i.test(reason) ? "false start" : /^filler/i.test(reason) ? "filler" : "cut";
        return { start: c.start, end: Math.min(c.end, duration), kind: kind, reason: reason };
      });
    }
    return null;
  }

  // Context guard. The AI may only cut retakes, false starts and fillers; anything it marks that
  // overlaps the hook, the payoff or a context line (or runs long without being a retake) is not
  // applied silently: it goes back to the editor unticked as a "check" row. Returns { keep, check }.
  var LONG_CUT = 6;
  function protectContext(cuts, brief) {
    var guarded = [];
    if (brief) {
      guarded = (brief.mustKeep || []).slice();
      if (brief.structure && brief.structure.hook) guarded.push(brief.structure.hook);
      if (brief.structure && brief.structure.payoff) guarded.push(brief.structure.payoff);
    }
    var keep = [], check = [];
    (cuts || []).forEach(function (c) {
      var len = c.end - c.start;
      var hit = guarded.filter(function (g) { return Math.min(c.end, g.end) - Math.max(c.start, g.start) > 0.3; })[0];
      var small = c.kind === "filler" && len < 1.5;
      if (hit && !small) {
        check.push({ start: c.start, end: c.end, kind: "check", reason: "check: " + c.reason + " (would cut into " + (hit.why || "a line the story needs") + ")" });
      } else if (len > LONG_CUT && c.kind !== "retake") {
        check.push({ start: c.start, end: c.end, kind: "check", reason: "check: long cut (" + len.toFixed(1) + "s), " + c.reason });
      } else {
        keep.push(c);
      }
    });
    return { keep: keep, check: check };
  }

  // Original sequence time -> time in the cut copy. A time inside a cut lands where the cut was.
  function mapTime(t, cuts, fps) {
    var removed = 0;
    for (var i = 0; i < cuts.length; i++) {
      var a = cuts[i].inFrame / fps, b = cuts[i].outFrame / fps;
      if (b <= t) removed += b - a;
      else if (a < t) { removed += t - a; break; }
      else break;
    }
    return Math.max(0, t - removed);
  }

  // The analysis of a sequence, as it is after `cuts` (frame ranges) were extracted: words and
  // silences inside a cut are gone, everything after a cut moves earlier. seq: the new sequence's
  // info (id, name, duration, fps). Null when there was nothing to carry (a food cut has no words).
  function remapAnalysis(analysis, cuts, seq) {
    if (!analysis || !analysis.words || !seq) return null;
    var fps = analysis.sequence.fps;
    var sorted = cuts.slice().sort(function (a, b) { return a.inFrame - b.inFrame; });
    function inside(t) { return sorted.some(function (c) { return t > c.inFrame / fps && t < c.outFrame / fps; }); }
    function moved(list) {
      return (list || []).filter(function (w) { return !inside((w.start + w.end) / 2); }).map(function (w) {
        var out = {};
        Object.keys(w).forEach(function (k) { out[k] = w[k]; });
        out.start = mapTime(w.start, sorted, fps);
        out.end = Math.max(out.start, mapTime(w.end, sorted, fps));
        return out;
      });
    }
    var silences = (analysis.silences || []).map(function (s) {
      return { start: mapTime(s.start, sorted, fps), end: mapTime(s.end, sorted, fps) };
    }).filter(function (s) { return s.end - s.start >= 0.3; });
    var out = {};
    // The clip layout belongs to the old sequence: never carry it, or later edits get followed
    // through the wrong clips and the words land at the wrong times. The panel notes the new
    // sequence's own layout as soon as it is made.
    Object.keys(analysis).forEach(function (k) {
      if (k.charAt(0) !== "_" && k !== "layout" && k !== "followedEdits") out[k] = analysis[k];
    });
    out.sequence = { id: seq.id, name: seq.name, fps: seq.fps || fps, duration: seq.duration };
    out.words = moved(analysis.words);
    if (analysis.allWords) out.allWords = moved(analysis.allWords);
    if (analysis.segments) out.segments = moved(analysis.segments);
    out.silences = silences;
    if (analysis.captionWords) out.captionWords = moved(analysis.captionWords);
    out.carriedFrom = analysis.sequence.name;
    return out;
  }

  // ---------- hook score ----------
  // What the viewer hears first once the ticked cuts are made: the opening `seconds` of kept speech.
  function hookOpener(words, cuts, seconds) {
    var live = (cuts || []).filter(function (c) { return c.checked !== false; });
    function cut(t) { return live.some(function (c) { return t > c.start && t < c.end; }); }
    var kept = (words || []).filter(function (w) { return !cut((w.start + w.end) / 2); });
    var out = [], played = 0, prev = null;
    for (var i = 0; i < kept.length; i++) {
      var w = kept[i];
      played += prev ? Math.min(w.start - prev.end, 0.4) + (w.end - w.start) : w.end - w.start;
      if (played > (seconds || 12)) break;
      out.push(w);
      prev = w;
    }
    return { words: out, text: out.map(function (w) { return w.text; }).join(" ").replace(/\s+([,.!?])/g, "$1"), start: out.length ? out[0].start : 0 };
  }

  function hookPrompt(opener, segments, brief) {
    var lines = [
      "You are judging the HOOK of a short-form / YouTube video: what a viewer hears in the first seconds after the rough cut.",
      "Score how likely it is to stop the scroll and keep people watching, from 1 (they swipe) to 10 (impossible to swipe).",
      "A strong hook: opens on tension, a bold claim, a question, a result or a surprising detail; no warm-up (\"so today\", \"hey guys\"); payoff promised fast.",
      brief && brief.topic ? "The video is about: " + brief.topic + (brief.kind ? " (" + brief.kind + ")" : "") : "",
      "",
      "OPENING AFTER THE CUT (first seconds):",
      "\"" + opener.text + "\"",
      "",
      "EVERY LINE IN THE VIDEO (seconds: text). Find up to 2 lines from LATER in the video that would open it better, word for word as said:"
    ];
    (segments || []).slice(0, 220).forEach(function (s) {
      if (s.start > opener.start + 2) lines.push(Math.round(s.start * 10) / 10 + ": " + String(s.text).slice(0, 140));
    });
    lines.push("", "Reply with exactly one ```json block:",
      "{\"score\": 6, \"verdict\": \"3-6 words\", \"why\": \"one short sentence on what works or loses them\", \"fix\": \"one concrete tip\", \"better\": [{\"start\": 84.2, \"line\": \"exact line\", \"why\": \"short reason\"}]}",
      "Use \"better\": [] when the current opening is already the strongest.");
    return lines.filter(function (l, i) { return l !== "" || i > 3; }).join("\n");
  }

  function parseHook(text, segments) {
    var j = jsonBlock(text, "{");
    if (!j || typeof j.score !== "number") return null;
    var score = Math.max(1, Math.min(10, Math.round(j.score)));
    var better = (j.better instanceof Array ? j.better : []).filter(function (b) { return b && typeof b.start === "number" && b.line; }).slice(0, 2).map(function (b) {
      // Snap to the real line, so the jump lands where it's said.
      var near = (segments || []).reduce(function (best, s) { return !best || Math.abs(s.start - b.start) < Math.abs(best.start - b.start) ? s : best; }, null);
      return { start: near && Math.abs(near.start - b.start) < 4 ? near.start : b.start, line: String(b.line).slice(0, 200), why: String(b.why || "").slice(0, 160) };
    });
    return { score: score, verdict: String(j.verdict || "").slice(0, 60), why: String(j.why || "").slice(0, 220), fix: String(j.fix || "").slice(0, 220), better: better };
  }

  // ---------- following his edits ----------
  // The audio clips a transcript was heard from: unmuted audio tracks, real media only, music and
  // SFX folders left out. seqInfo: sce_getSequenceInfo().
  function audioLayout(seqInfo) {
    var clips = [];
    (seqInfo.tracks || []).forEach(function (t) {
      if (t.kind !== "audio" || t.muted) return;
      t.clips.forEach(function (c) {
        if (!c.mediaPath || /[\\\/](music|sfx|sound ?effects?)[\\\/]/i.test(c.mediaPath)) return;
        clips.push({ media: String(c.mediaPath).toLowerCase(), start: c.start, end: c.end, inPoint: c.inPoint, outPoint: c.outPoint });
      });
    });
    return clips.sort(function (a, b) { return a.start - b.start; });
  }

  function sameLayout(a, b) {
    if (a.length !== b.length) return false;
    return a.every(function (c, i) {
      var d = b[i];
      return c.media === d.media && Math.abs(c.start - d.start) < 0.01 && Math.abs(c.end - d.end) < 0.01 &&
        Math.abs(c.inPoint - d.inPoint) < 0.01;
    });
  }

  // Old sequence range -> pieces of the new sequence that play the same source audio.
  function mapRange(a, b, oldClips, newClips) {
    var out = [];
    oldClips.forEach(function (o) {
      var s = Math.max(a, o.start), e = Math.min(b, o.end);
      if (e <= s) return;
      var srcA = o.inPoint + (s - o.start), srcB = o.inPoint + (e - o.start);
      newClips.forEach(function (n) {
        if (n.media !== o.media) return;
        var x = Math.max(srcA, n.inPoint), y = Math.min(srcB, n.outPoint);
        if (y - x <= 0.001) return;
        var ns = n.start + (x - n.inPoint), ne = n.start + (y - n.inPoint);
        if (!out.some(function (p) { return Math.abs(p.start - ns) < 0.005; })) out.push({ start: ns, end: ne });
      });
    });
    return out.sort(function (p, q) { return p.start - q.start; });
  }

  // The transcript moved through his trims, moves and deletes, so nothing is heard twice. Null
  // when it can't be trusted and the timeline has to be listened to again: a clip plays at another
  // speed, or the timeline plays speech audio the transcript never heard.
  function followEdits(analysis, oldClips, seqInfo) {
    if (!analysis || !analysis.words || !oldClips || !oldClips.length) return null;
    var newClips = audioLayout(seqInfo);
    var speed = function (c) { return Math.abs((c.end - c.start) - (c.outPoint - c.inPoint)) > 0.05; };
    if (oldClips.some(speed) || newClips.some(speed)) return null;
    var heardMedia = {};
    oldClips.forEach(function (c) { heardMedia[c.media] = true; });
    // A new file on the timeline (Improve Audio's cleaned voice, a second camera, a clip with
    // talking in it) was never heard. Music and SFX folders are already left out of the layout.
    if (newClips.some(function (n) { return !heardMedia[n.media]; })) return null;
    var speech = newClips;
    // Every second of speech audio on the timeline now must be something that was heard before.
    var unheard = speech.some(function (n) {
      var covered = oldClips.filter(function (o) { return o.media === n.media; }).map(function (o) {
        return [Math.max(o.inPoint, n.inPoint), Math.min(o.outPoint, n.outPoint)];
      }).filter(function (r) { return r[1] > r[0]; }).sort(function (p, q) { return p[0] - q[0]; });
      var at = n.inPoint, gap = 0;
      covered.forEach(function (r) { if (r[0] > at) gap += r[0] - at; at = Math.max(at, r[1]); });
      gap += Math.max(0, n.outPoint - at);
      return gap > 0.25;
    });
    if (unheard) return null;
    // Where an old moment plays now, and in which clip; null when it was cut out.
    function mapPoint(t) {
      for (var i = 0; i < oldClips.length; i++) {
        var o = oldClips[i];
        if (t < o.start || t >= o.end) continue;
        var src = o.inPoint + (t - o.start);
        for (var j = 0; j < speech.length; j++) {
          var n = speech[j];
          if (n.media === o.media && src >= n.inPoint && src < n.outPoint) return { t: n.start + (src - n.inPoint), clip: n };
        }
      }
      return null;
    }
    function moved(list) {
      var out = [];
      (list || []).forEach(function (w) {
        var mid = (w.start + w.end) / 2;
        var at = mapPoint(mid);
        if (!at) return;
        var copy = {};
        Object.keys(w).forEach(function (k) { copy[k] = w[k]; });
        copy.start = Math.max(at.clip.start, at.t - (mid - w.start));
        copy.end = Math.max(copy.start + 0.02, Math.min(at.clip.end, at.t + (w.end - mid)));
        out.push(copy);
      });
      return out.sort(function (p, q) { return p.start - q.start; });
    }
    var silences = [];
    (analysis.silences || []).forEach(function (s) {
      mapRange(s.start, s.end, oldClips, speech).forEach(function (p) { if (p.end - p.start >= 0.3) silences.push(p); });
    });
    var out = {};
    Object.keys(analysis).forEach(function (k) { if (k.charAt(0) !== "_") out[k] = analysis[k]; });
    out.sequence = { id: seqInfo.id, name: seqInfo.name, fps: seqInfo.fps || analysis.sequence.fps, duration: seqInfo.duration };
    out.words = moved(analysis.words);
    if (analysis.words.length && !out.words.length) return null;
    if (analysis.allWords) out.allWords = moved(analysis.allWords);
    if (analysis.segments) out.segments = moved(analysis.segments);
    if (analysis.captionWords) out.captionWords = moved(analysis.captionWords);
    out.silences = silences.sort(function (p, q) { return p.start - q.start; });
    out.layout = newClips;
    out.followedEdits = true;
    return out;
  }

  // HOOK / BODY / PAYOFF markers for the new sequence.
  function structureMarkers(brief, cuts, fps) {
    var st = brief && brief.structure;
    if (!st) return [];
    var out = [];
    if (st.hook) out.push({ seconds: mapTime(st.hook.start, cuts, fps), name: "HOOK", comments: st.hook.why || "", color: 1 });
    st.body.forEach(function (b, i) { out.push({ seconds: mapTime(b.start, cuts, fps), name: "BODY " + (i + 1) + ": " + b.why, comments: "", color: 4 }); });
    if (st.payoff) out.push({ seconds: mapTime(st.payoff.start, cuts, fps), name: "PAYOFF", comments: st.payoff.why || "", color: 3 });
    return out;
  }

  // Snap a time range to the words whose middles fall inside it.
  function snapToWords(cut, words) {
    var first = -1;
    var last = -1;
    for (var i = 0; i < words.length; i++) {
      var mid = (words[i].start + words[i].end) / 2;
      if (mid >= cut.start - 0.05 && mid <= cut.end + 0.05) {
        if (first === -1) first = i;
        last = i;
      }
    }
    if (first === -1) return cut;
    var r = padRange(words, first, last);
    // A dropped take (or interviewer question) should flow straight into what follows, so also remove the pause after it.
    if ((cut.kind === "retake" || cut.kind === "false start" || cut.kind === "interviewer" || cut.kind === "off-topic" || cut.kind === "warm-up") && last < words.length - 1) {
      r.end = Math.max(r.end, words[last + 1].start - 0.04);
    }
    return { start: r.start, end: r.end, kind: cut.kind, reason: cut.reason };
  }

  function mergeCuts(cuts) {
    var sorted = cuts.slice().sort(function (a, b) { return a.start - b.start; });
    var out = [];
    sorted.forEach(function (c) {
      var prev = out[out.length - 1];
      if (prev && c.start <= prev.end + MERGE_GAP) {
        prev.end = Math.max(prev.end, c.end);
        if (prev.kinds.indexOf(c.kind) === -1) prev.kinds.push(c.kind);
        if (prev.reasons.indexOf(c.reason) === -1) prev.reasons.push(c.reason);
      } else {
        out.push({ start: c.start, end: c.end, kinds: [c.kind], reasons: [c.reason] });
      }
    });
    return out;
  }

  function wordsIn(cut, words) {
    return words.filter(function (w) {
      var mid = (w.start + w.end) / 2;
      return mid >= cut.start && mid <= cut.end;
    }).map(function (w) { return w.text; }).join(" ");
  }

  // Final, frame-aligned list for the approval UI. suggestions: cuts offered unticked and kept as
  // their own rows (off-topic stretches); applyCuts merges whatever overlaps.
  function finalizeCuts(analysis, local, claudeCuts, suggestions) {
    var fps = analysis.sequence.fps;
    var allWords = analysis.allWords || analysis.words;
    var snapped = (claudeCuts || []).map(function (c) { return snapToWords(c, analysis.words); });
    function row(c, checked) {
      var inFrame = Math.round(c.start * fps);
      var outFrame = Math.round(c.end * fps);
      return {
        inFrame: inFrame,
        outFrame: outFrame,
        start: inFrame / fps,
        end: outFrame / fps,
        kinds: c.kinds,
        reason: c.reasons.join("; "),
        text: wordsIn(c, allWords),
        checked: checked
      };
    }
    var rows = mergeCuts(local.concat(snapped)).map(function (c) { return row(c, true); });
    (suggestions || []).forEach(function (s) {
      var c = snapToWords(s, analysis.words);
      rows.push(row({ start: c.start, end: c.end, kinds: [c.kind], reasons: [c.reason] }, false));
    });
    return rows.filter(function (c) { return c.outFrame - c.inFrame >= MIN_CUT_FRAMES; })
      .sort(function (a, b) { return a.inFrame - b.inFrame; })
      .map(function (c, i) { c.id = i; return c; });
  }

  // Overlapping or touching picks become one range, so nothing is extracted twice.
  function mergeFrames(cuts) {
    var out = [];
    cuts.slice().sort(function (a, b) { return a.inFrame - b.inFrame; }).forEach(function (c) {
      var prev = out[out.length - 1];
      if (prev && c.inFrame <= prev.outFrame) {
        prev.outFrame = Math.max(prev.outFrame, c.outFrame);
        c.kinds.forEach(function (k) { if (prev.kinds.indexOf(k) === -1) prev.kinds.push(k); });
        prev.reason += "; " + c.reason;
        if (c.text && prev.text.indexOf(c.text) === -1 && c.text.indexOf(prev.text) === -1) prev.text = (prev.text ? prev.text + " … " : "") + c.text;
        else if (c.text && c.text.length > prev.text.length) prev.text = c.text;
      } else {
        out.push({ inFrame: c.inFrame, outFrame: c.outFrame, kinds: c.kinds.slice(), reason: c.reason, text: c.text || "" });
      }
    });
    return out;
  }

  // Extracts frame ranges [{inFrame, outFrame}] from a sequence, last to first, so earlier frame
  // numbers stay valid. Premiere may or may not include the out frame, so the first extract is
  // measured and every later one corrected. Resolves with { removedFrames, outOffset }.
  function extractRanges(cs, sequenceId, ranges, onStep) {
    var desc = ranges.slice().sort(function (a, b) { return b.inFrame - a.inFrame; });
    var outOffset = 0;
    var removedTotal = 0;
    var tailShort = 0;   // frames past the video's end that a tail cut asked for and didn't exist

    function extract(batch) {
      var list = batch.map(function (c) { return { inFrame: c.inFrame, outFrame: c.outFrame }; });
      return evalHost(cs, "sce_applyCutList(" + JSON.stringify(sequenceId) + "," + JSON.stringify(JSON.stringify(list)) + "," + outOffset + ")")
        .then(function (res) {
          res.removed.forEach(function (n) { removedTotal += n; });
          return res;
        });
    }

    if (!desc.length) return Promise.resolve({ removedFrames: 0, outOffset: 0 });

    // The cut that runs to the end of the video (trailing silence, a last "uh") can't be measured:
    // Premiere only removes the frames that exist, so it comes up a few frames short. That used to
    // stop the whole rough cut (Short 09: 6 of 8, Short 10: 319 of 322). Such a cut is done, and the
    // next cut is the one that tells how Premiere counts frames.
    function calibrate(i) {
      if (i >= desc.length) return Promise.resolve(desc.length);
      onStep("Cutting " + (i + 1) + "/" + desc.length + " (checking how Premiere counts frames)…", "cut", i / desc.length);
      return extract([desc[i]]).then(function (res) {
        var expected = desc[i].outFrame - desc[i].inFrame;
        var diff = res.removed[0] - expected;
        var end = res.ends && res.ends[0];
        var tail = end && diff < 0 && desc[i].inFrame + res.removed[0] >= end - 1;
        if (tail) { tailShort += -diff; return calibrate(i + 1); }
        if (Math.abs(diff) > 1) {
          throw new Error("Premiere removed " + res.removed[0] + " frames where " + expected + " were expected, so I stopped.");
        }
        outOffset = -diff;
        return i + 1;
      });
    }

    return calibrate(0)
      .then(function (next) {
        var chain = Promise.resolve();
        for (var i = next; i < desc.length; i += BATCH_SIZE) {
          (function (i) {
            chain = chain.then(function () {
              onStep("Cutting " + Math.min(i + BATCH_SIZE, desc.length) + "/" + desc.length + "…", "cut", i / desc.length);
              return extract(desc.slice(i, i + BATCH_SIZE));
            });
          })(i);
        }
        return chain;
      })
      .then(function () {
        return { removedFrames: removedTotal, outOffset: outOffset, tailShort: tailShort };
      });
  }

  // Duplicates the analyzed sequence and extracts the approved cuts from the copy.
  function applyCuts(cs, analysis, picked, onStep, brief) {
    var cuts = mergeFrames(picked);
    var asc = cuts;
    var dup;
    var outOffset = 0;
    var removedTotal = 0;
    var smooth = null;
    var tailShort = 0;

    onStep("Duplicating sequence…", "copy");
    return evalHost(cs, "sce_duplicateSequence(" + JSON.stringify(analysis.sequence.id) + ")")
      .then(function (d) {
        dup = d;
        return extractRanges(cs, dup.id, cuts, onStep).catch(function (err) {
          throw new Error(err.message + " \"" + dup.name + "\" is left as-is for you to inspect or delete.");
        });
      })
      .then(function (r) {
        removedTotal = r.removedFrames;
        outOffset = r.outOffset;
        tailShort = r.tailShort || 0;
        // Marker at each cut point, in the new sequence's time.
        var shift = 0;
        var markers = asc.map(function (c) {
          var at = (c.inFrame - shift) / analysis.sequence.fps;
          shift += c.outFrame - c.inFrame;
          return {
            seconds: at,
            name: "Cut: " + c.kinds.join(" + "),
            comments: c.reason + (c.text ? " | removed: \"" + c.text + "\"" : "")
          };
        });
        onStep("Adding markers…", "markers");
        var story = structureMarkers(brief, asc, analysis.sequence.fps);
        // No audio fade at the cuts (his call, Nov 11: he doesn't want it). sce_smoothCuts stays in
        // the host unused; don't call it again unless he asks.
        return evalHost(cs, "sce_addMarkers(" + JSON.stringify(dup.id) + "," + JSON.stringify(JSON.stringify((brief && brief.cutMarkers === false ? [] : markers).concat(story))) + ")");
      })
      .then(function () {
        return evalHost(cs, "sce_getSequenceInfo()");
      })
      .then(function (after) {
        var plannedFrames = cuts.reduce(function (sum, c) { return sum + (c.outFrame - c.inFrame); }, 0);
        return {
          id: after.id,
          fps: after.fps,
          // The transcript, moved to the cut sequence's time, so chat doesn't transcribe it again.
          analysis: remapAnalysis(analysis, cuts, after),
          name: dup.name,
          cuts: cuts.length,
          plannedSeconds: (plannedFrames - tailShort) / analysis.sequence.fps,
          removedSeconds: removedTotal / analysis.sequence.fps,
          before: analysis.sequence.duration,
          after: after.duration,
          frameCorrection: outOffset,
          smooth: smooth
        };
      });
  }

  var api = {
    localCuts: localCuts,
    PACES: PACES,
    buildBriefPrompt: buildBriefPrompt,
    parseBrief: parseBrief,
    jsonBlock: jsonBlock,
    mergeFrames: mergeFrames,
    retakeCuts: retakeCuts,
    focus: focus,
    buildPrompt: buildPrompt,
    buildParts: buildParts,
    parseClaudeCuts: parseClaudeCuts,
    finalizeCuts: finalizeCuts,
    applyCuts: applyCuts,
    extractRanges: extractRanges,
    protectContext: protectContext,
    remapAnalysis: remapAnalysis,
    hookOpener: hookOpener,
    hookPrompt: hookPrompt,
    parseHook: parseHook,
    audioLayout: audioLayout,
    sameLayout: sameLayout,
    followEdits: followEdits,
    structureMarkers: structureMarkers,
    _internal: { mapTime: mapTime,  phrases: phrases, fillerCandidates: fillerCandidates, snapToWords: snapToWords, mergeCuts: mergeCuts, splitTakes: splitTakes, isAutoFiller: isAutoFiller, localCuts: localCuts }
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCERoughCut = api;
})(typeof window !== "undefined" ? window : null);
