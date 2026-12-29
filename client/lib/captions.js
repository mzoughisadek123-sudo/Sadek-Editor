// "Captions": makes proofread captions for the open sequence and adds them as a caption track,
// so they show up in Premiere's Text panel. Premiere's scripting can create caption tracks but
// cannot read or edit existing caption items, so the panel transcribes the audio itself. With
// ElevenLabs the words go straight to short captions; with whisper, Claude first fixes misheard
// words, names and Arabic words.
(function (root) {
  var fs = require("fs");
  var path = require("path");

  var CHUNK = 160;        // phrases per Claude request
  var MAX_WORDS_DEFAULT = 4;      // short, punchy captions
  var MAX_CHARS_DEFAULT = 24;
  var TRANSLATED_SIZE = { words: 6, chars: 34 };   // captions that get a translated line
  // Words a caption shouldn't end on when it fills up (they belong with the next word).
  var DANGLING = ["the", "a", "an", "of", "to", "in", "on", "at", "for", "and", "or", "with", "my", "your", "our", "his", "her", "their",
    "le", "la", "les", "l'", "de", "des", "du", "d'", "au", "aux", "à", "un", "une", "et", "ou", "pour", "avec", "dans", "sur", "mon", "ma", "mes",
    "ton", "ta", "tes", "son", "sa", "ses", "notre", "votre", "leur", "leurs", "ce", "cette", "ces", "je", "tu", "il", "on", "ne", "que", "qui"];
  var MIN_DURATION = 0.3;
  var HOLD_GAP = 0.4;     // keep a caption on screen through pauses shorter than this

  var NON_WORDS = ["um", "umm", "uh", "uhh", "uhm", "erm", "er", "ah", "ahh", "aah", "hmm", "hm", "mm", "mhm", "eh"];

  function normWord(text) {
    return text.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
  }

  // Captions show what was meant, not every stumble: the verbatim transcript's um/uh/ahh, cut-off
  // words ("I-") and back-to-back repeated English words are dropped before captions are built.
  // Arabic repeats words for emphasis, so its repeated words stay.
  function speechWords(words) {
    var out = [];
    words.forEach(function (w, i) {
      var n = normWord(w.text);
      if (!n || NON_WORDS.indexOf(n) !== -1) return;
      if (/[\p{L}']-$/u.test(w.text) && words[i + 1]) return;
      var next = words[i + 1];
      if (next && /[a-z]/.test(n) && n === normWord(next.text) && ["that", "had"].indexOf(n) === -1) return;
      out.push(w);
    });
    return out;
  }

  // Numbered phrases Claude can correct; each keeps the words (and their times) it came from.
  function phrases(words) {
    var out = [];
    var cur = null;
    words.forEach(function (w) {
      if (!cur || w.start - cur.end > 0.4 || cur.words.length >= 10) {
        cur = { id: out.length + 1, start: w.start, end: w.end, words: [] };
        out.push(cur);
      }
      cur.words.push(w);
      cur.end = w.end;
      if (/[.?!؟]$/.test(w.text)) cur = null;
    });
    out.forEach(function (p) { p.text = p.words.map(function (w) { return w.text; }).join(" "); });
    return out;
  }

  // Longest common subsequence of two token lists; returns matched index pairs.
  function lcsPairs(a, b) {
    var dp = [];
    for (var i = 0; i <= a.length; i++) { dp.push([]); for (var j = 0; j <= b.length; j++) dp[i].push(0); }
    for (i = a.length - 1; i >= 0; i--) {
      for (j = b.length - 1; j >= 0; j--) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    var pairs = [];
    i = 0; j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { pairs.push([i, j]); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
      else j++;
    }
    return pairs;
  }

  // Adds `alt` to phrases where a second transcription (altWords) heard different words.
  // The models' timings drift, so each phrase is aligned word-by-word against the other
  // model's words nearby, and only real substitutions count (not words leaking in at the edges).
  function attachAlt(allPhrases, altWords) {
    if (!altWords || !altWords.length) return allPhrases;
    allPhrases.forEach(function (p) {
      var window = altWords.filter(function (w) {
        var mid = (w.start + w.end) / 2;
        return mid >= p.start - 1 && mid <= p.end + 1;
      });
      var mine = p.words.map(function (w) { return normWord(w.text); });
      var theirs = window.map(function (w) { return normWord(w.text); });
      var pairs = lcsPairs(mine, theirs);
      if (pairs.length === mine.length) return;           // every word confirmed
      if (!pairs.length) { p.alt = window.map(function (w) { return w.text; }).join(" "); return; }
      // Show the other model's version of this phrase's span (between the first and last
      // confirmed words, widened when the phrase's own edges were not confirmed).
      var from = pairs[0][1] - (pairs[0][0] > 0 ? pairs[0][0] : 0);
      var last = pairs[pairs.length - 1];
      var to = last[1] + (mine.length - 1 - last[0]);
      p.alt = window.slice(Math.max(0, from), Math.min(window.length, to + 1)).map(function (w) { return w.text; }).join(" ");
    });
    return allPhrases;
  }

  var ARABIC_RULES = {
    latin: "Write Arabic words in English letters with their common spelling (inshallah, yalla, habibi, wallah, " +
      "alhamdulillah, mashallah, khalas) and keep one spelling for each word throughout.",
    arabic: "Write Arabic words in Arabic script (for example إن شاء الله, " +
      "يلا, حبيبي); only the Arabic words themselves, English stays in English."
  };

  // spoken: "fr" when the speech is French (Québec French); otherwise English with Arabic words.
  function buildPrompt(chunk, mode, part, parts, sequenceName, spoken) {
    var lines = [];
    lines.push("Proofread this auto-transcript of \"" + sequenceName + "\"" + (parts > 1 ? " (part " + part + " of " + parts + ")" : "") +
      ". It becomes on-screen captions.");
    if (spoken === "fr") {
      lines.push("The video is in French, usually Québec French, and the speaker sometimes uses English words.");
      lines.push("Fix only real errors: misheard words, French spelling and accents (é, è, à, ç), names and brands, wrong numbers, and obvious punctuation.");
      lines.push("Keep Québec words and expressions and English words exactly as spoken; don't turn them into France French.");
    } else {
      lines.push("The video is in English and the speaker sometimes uses Arabic words or phrases.");
      lines.push("Fix only real errors: misheard words, misspellings, names and brands, wrong numbers, mangled Arabic words, and obvious punctuation.");
      lines.push("Arabic words: " + ARABIC_RULES[mode]);
    }
    lines.push("Keep the speaker's exact wording (verbatim, no grammar polishing, keep their fillers) and keep every line's meaning; never move words between lines.");
    lines.push("Where a second, independent transcription heard something different, it is shown as ALT. Disagreements usually mark a mishearing: " +
      "pick what was most likely said (often the more specific word), but ALT can be wrong too.");
    lines.push("");
    chunk.forEach(function (p) {
      lines.push(p.id + ": " + p.text);
      if (p.alt) lines.push("   ALT: " + p.alt);
    });
    lines.push("");
    lines.push("Reply with exactly one ```json block listing ONLY lines that need a change:");
    lines.push("[{\"id\": 12, \"text\": \"corrected line\", \"why\": \"short reason\"}]");
    lines.push("Use [] if everything is correct.");
    return lines.join("\n");
  }

  function parseFixes(text, chunk) {
    var blocks = text.match(/```(?:json)?\s*([\s\S]*?)```/g) || [];
    var candidates = blocks.map(function (b) { return b.replace(/```(?:json)?/g, ""); }).reverse();
    var bare = text.match(/\[[\s\S]*\]/);
    if (bare) candidates.push(bare[0]);
    var byId = {};
    chunk.forEach(function (p) { byId[p.id] = p; });
    for (var i = 0; i < candidates.length; i++) {
      var list;
      try { list = JSON.parse(candidates[i].trim()); } catch (e) { continue; }
      if (!(list instanceof Array)) continue;
      return list.filter(function (f) {
        return f && byId[f.id] && typeof f.text === "string" && f.text.trim() && f.text.trim() !== byId[f.id].text;
      }).map(function (f) {
        var p = byId[f.id];
        return { id: f.id, start: p.start, before: p.text, after: f.text.trim().replace(/\s+/g, " "), why: String(f.why || "") };
      });
    }
    return null;
  }

  // Corrected text keeps the phrase's timing: same word count reuses each word's time,
  // otherwise the phrase's span is shared out by word length.
  function retime(phrase, text) {
    var tokens = text.split(" ").filter(Boolean);
    if (tokens.length === phrase.words.length) {
      return tokens.map(function (t, i) { return { start: phrase.words[i].start, end: phrase.words[i].end, text: t }; });
    }
    var total = tokens.reduce(function (s, t) { return s + t.length + 1; }, 0);
    var span = phrase.end - phrase.start;
    var at = phrase.start;
    return tokens.map(function (t) {
      var d = span * (t.length + 1) / total;
      var w = { start: at, end: at + d, text: t };
      at += d;
      return w;
    });
  }

  function correctedWords(allPhrases, fixes) {
    var byId = {};
    fixes.forEach(function (f) { byId[f.id] = f.after; });
    var words = [];
    allPhrases.forEach(function (p) {
      words = words.concat(byId[p.id] !== undefined ? retime(p, byId[p.id]) : p.words);
    });
    return words;
  }

  // Short captions: at most MAX_WORDS words / MAX_CHARS characters, breaking after punctuation
  // and at pauses, held on screen through short gaps.
  // size (optional): { words, chars } for longer captions (a translated line needs a whole phrase
  // to translate well).
  function toCaptions(words, size) {
    var MAX_WORDS = (size && size.words) || MAX_WORDS_DEFAULT;
    var MAX_CHARS = (size && size.chars) || MAX_CHARS_DEFAULT;
    var caps = [];
    var cur = null;
    words.forEach(function (w) {
      var text = cur ? cur.text + " " + w.text : w.text;
      var full = cur && (cur.count >= MAX_WORDS || text.length > MAX_CHARS);
      var breakHere = !cur || full || w.start - cur.end > 0.5 || /[.?!,;:،؛؟]$/.test(cur.lastText);
      if (breakHere) {
        var carry = [];
        // A caption that fills up on "de la", "au", "the", "to"… hands that word to the next one,
        // so no caption ends mid-phrase ("de la sécurité au" | "travail." reads badly).
        while (full && carry.length < 2 && cur.words.length > 1 && DANGLING.indexOf(normWord(cur.lastText)) !== -1 && w.start - cur.end <= 0.5) {
          carry.unshift(cur.words.pop());
          cur.text = cur.words.map(function (x) { return x.text; }).join(" ");
          cur.end = cur.words[cur.words.length - 1].end;
          cur.count--;
          cur.lastText = cur.words[cur.words.length - 1].text;
        }
        var first = carry.shift() || w;
        cur = { start: first.start, end: first.end, text: first.text, count: 1, lastText: first.text, words: [first] };
        caps.push(cur);
        carry.forEach(function (x) { cur.text += " " + x.text; cur.end = x.end; cur.count++; cur.lastText = x.text; cur.words.push(x); });
        if (first === w) return;
      }
      cur.text = cur.text + " " + w.text;
      cur.end = w.end;
      cur.count++;
      cur.lastText = w.text;
      cur.words.push(w);
    });
    // Too-short captions (fast speech squeezes some words) borrow time from the next one, or merge
    // into it while the result stays a short caption.
    for (var i = 0; i < caps.length; i++) {
      var c = caps[i];
      var next = caps[i + 1];
      if (i && c.start < caps[i - 1].end) {        // the caption before took time from this one
        c.start = caps[i - 1].end;
        c.end = Math.max(c.end, c.start);
      }
      if (c.end - c.start >= MIN_DURATION) continue;
      var wanted = c.start + MIN_DURATION;
      if (!next || wanted <= next.start) {
        c.end = wanted;
      } else if (next.end - wanted >= MIN_DURATION) {
        c.end = wanted;
        next.start = wanted;
      } else if (c.count + next.count <= MAX_WORDS && c.text.length + next.text.length < MAX_CHARS) {
        next.start = c.start;
        next.text = c.text + " " + next.text;
        next.count += c.count;
        caps.splice(i, 1);
        i--;
      } else {
        c.end = wanted;
      }
    }
    caps.forEach(function (c, i) {
      var next = caps[i + 1];
      if (next && next.start - c.end < HOLD_GAP) c.end = next.start;
    });
    return caps.map(function (c) { return { start: c.start, end: c.end, text: c.text }; });
  }

  function srtTime(seconds) {
    var ms = Math.max(0, Math.round(seconds * 1000));
    function pad(n, w) { return ("000" + n).slice(-w); }
    return pad(Math.floor(ms / 3600000), 2) + ":" + pad(Math.floor(ms / 60000) % 60, 2) + ":" +
      pad(Math.floor(ms / 1000) % 60, 2) + "," + pad(ms % 1000, 3);
  }

  function buildSrt(caps) {
    return "﻿" + caps.map(function (c, i) {
      return (i + 1) + "\r\n" + srtTime(c.start) + " --> " + srtTime(c.end) + "\r\n" + String(c.text).replace(/\r?\n/g, "\r\n");
    }).join("\r\n\r\n") + "\r\n";
  }

  // ---------- French and English + French ----------
  // He picks the captions he wants; the speech can be French or English. The panel hears it in
  // whatever language is spoken, tells which one from the words, and Claude translates only what
  // isn't there yet. Bilingual captions are two lines: English on top, French under it
  // (his rule, 2026-12-14).

  var LANG_CODES = { en: "English", fr: "French", ar: "Arabic", mix: "Arabic + English", fren: "English + French" };
  var FR_WORDS = ["le", "la", "les", "des", "du", "de", "et", "est", "une", "un", "je", "tu", "il", "elle", "nous", "vous", "ils",
    "pas", "que", "qui", "pour", "avec", "dans", "sur", "ce", "cette", "mais", "ou", "au", "aux", "très", "ça", "on", "ne", "plus",
    "faut", "fait", "être", "avoir", "comme", "aussi", "là", "oui", "non", "mon", "ma", "mes", "ton", "ta", "son", "sa", "notre", "votre", "leur"];
  var EN_WORDS = ["the", "and", "is", "are", "you", "i", "it", "to", "of", "that", "this", "with", "for", "was", "in", "my", "we",
    "have", "not", "but", "be", "what", "so", "just", "they", "do", "your", "there", "if", "can", "all", "about", "get", "like", "it's", "don't", "i'm"];

  // "fr", "en" or null (too few words to tell) from the transcript's words.
  function spokenLanguage(words) {
    var fr = 0, en = 0;
    (words || []).slice(0, 1500).forEach(function (w) {
      var t = String(w.text || w || "").toLowerCase().replace(/[’`]/g, "'").replace(/[^\p{L}']/gu, "");
      if (!t) return;
      if (/^(c|j|l|d|qu|n|s|m|t)'\p{L}/u.test(t) || FR_WORDS.indexOf(t) !== -1 || /[éèêàçùûôœ]/.test(t)) fr++;
      if (EN_WORDS.indexOf(t) !== -1) en++;
    });
    if (fr + en < 4) return null;
    return fr > en ? "fr" : "en";
  }

  // want: the captions he picked; spoken: "fr" / "en" / null. Says which language the transcript
  // gives and which line (if any) Claude has to translate.
  // Returns { source, translateTo, bilingual }.
  function captionPlan(want, spoken) {
    if (want !== "fr" && want !== "fren") return { source: null, translateTo: null, bilingual: false };
    var source = spoken === "en" ? "en" : "fr";       // can't tell: his French jobs are the usual case
    if (want === "fr") return { source: source, translateTo: source === "fr" ? null : "fr", bilingual: false };
    return { source: source, translateTo: source === "fr" ? "en" : "fr", bilingual: true };
  }

  // Caption size for a plan: whole phrases when a line gets translated, short punchy ones otherwise.
  function sizeFor(plan) { return plan && plan.translateTo ? TRANSLATED_SIZE : null; }

  var TRANSLATE_CHUNK = 120;
  function translatePrompt(caps, from, to, part, parts, sequenceName) {
    var lines = [];
    lines.push("Translate the on-screen captions of \"" + sequenceName + "\" from " + LANG_CODES[from] + " to " + LANG_CODES[to] +
      (parts > 1 ? " (part " + part + " of " + parts + ")" : "") + ".");
    lines.push("They are short captions shown one after another. Translate each numbered line on its own so it says what that line says " +
      "(it is on screen at the same moment as the speech), but read the lines around it so the meaning and grammar are right. " +
      "Never move words or meaning to another line.");
    lines.push(to === "fr"
      ? "Write natural, plain French for a Québec audience: standard spelling with accents, Québec words where they differ from France (courriel, magasiner, fin de semaine). Short, like a caption, not formal."
      : "Write natural, plain English, short like a caption. Keep Québec place names as they are.");
    lines.push("Keep names, brands, numbers and anything already in " + LANG_CODES[to] + " exactly as they are.");
    lines.push("");
    caps.forEach(function (c) { lines.push(c.id + ": " + c.text.replace(/\s*\n\s*/g, " ")); });
    lines.push("");
    lines.push("Reply with exactly one ```json block with EVERY line, in order:");
    lines.push("[{\"id\": 1, \"text\": \"translated line\"}]");
    return lines.join("\n");
  }

  // Claude's reply -> { id: translated text } (only lines it gave back).
  function parseTranslations(text, chunk) {
    var blocks = String(text || "").match(/```(?:json)?\s*([\s\S]*?)```/g) || [];
    var candidates = blocks.map(function (b) { return b.replace(/```(?:json)?/g, ""); }).reverse();
    var bare = String(text || "").match(/\[[\s\S]*\]/);
    if (bare) candidates.push(bare[0]);
    var ids = {};
    chunk.forEach(function (c) { ids[c.id] = true; });
    for (var i = 0; i < candidates.length; i++) {
      var list;
      try { list = JSON.parse(candidates[i].trim()); } catch (e) { continue; }
      if (!(list instanceof Array)) continue;
      var out = {};
      list.forEach(function (t) {
        if (t && ids[t.id] && typeof t.text === "string" && t.text.trim()) out[t.id] = t.text.trim().replace(/\s+/g, " ");
      });
      return out;
    }
    return null;
  }

  // Numbered copies of the captions for translatePrompt, in chunks.
  function translateChunks(caps) {
    var numbered = caps.map(function (c, i) { return { id: i + 1, text: c.text }; });
    var out = [];
    for (var i = 0; i < numbered.length; i += TRANSLATE_CHUNK) out.push(numbered.slice(i, i + TRANSLATE_CHUNK));
    return out;
  }

  // Puts the translations in. byId: { 1: "text" } for caption 1… Bilingual: English line on top, French under it.
  // Lines without a translation keep their own text. Returns { caps, missing }.
  function applyTranslations(caps, byId, plan) {
    var missing = 0;
    var out = caps.map(function (c, i) {
      var tr = byId[i + 1];
      if (!tr) { missing++; return { start: c.start, end: c.end, text: c.text }; }
      var text = !plan.bilingual ? tr : plan.source === "en" ? c.text + "\n" + tr : tr + "\n" + c.text;
      return { start: c.start, end: c.end, text: text };
    });
    return { caps: out, missing: missing };
  }

  // Short tag for the file name, so the tracks in the Project panel say what they are.
  function langTag(want) { return { fr: "FR", fren: "EN-FR", ar: "AR", mix: "AR-EN" }[want] || ""; }

  // ---------- Check captions: fix a wrong word everywhere ----------
  // Premiere can't edit caption items from a panel, so fixes go into the SRT the panel made and
  // come back as a new caption track. Words he asks to "always fix" are applied to every SRT saved.

  function srtSeconds(stamp) {
    var m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(stamp);
    return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number((m[4] + "00").slice(0, 3)) / 1000 : 0;
  }

  // SRT text -> [{ start, end, text }] (text keeps its line breaks).
  function parseSrt(text) {
    var caps = [];
    String(text || "").replace(/^\uFEFF/, "").replace(/\r/g, "").split(/\n\s*\n/).forEach(function (block) {
      var lines = block.split("\n").filter(function (l, i) { return i > 0 || l.trim(); });
      var t = -1;
      for (var i = 0; i < lines.length; i++) if (/-->/.test(lines[i])) { t = i; break; }
      if (t < 0) return;
      var parts = lines[t].split("-->");
      var body = lines.slice(t + 1).join("\n").trim();
      if (!body) return;
      caps.push({ start: srtSeconds(parts[0]), end: srtSeconds(parts[1]), text: body });
    });
    return caps;
  }

  function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

  // A regex for "from" as a whole word or phrase, any case, any spacing between its words.
  function wordRe(from) {
    var words = String(from || "").trim().split(/\s+/).filter(Boolean).map(escapeRe);
    if (!words.length) return null;
    try { return new RegExp("(?<![\\p{L}\\p{N}'])" + words.join("\\s+") + "(?![\\p{L}\\p{N}])", "giu"); }
    catch (e) { return new RegExp("\\b" + words.join("\\s+") + "\\b", "gi"); }
  }

  // The replacement in the case the wrong word was written in (CAPS, Capital, or as he typed it).
  function matchCase(found, to) {
    if (found.length > 1 && found === found.toUpperCase() && found !== found.toLowerCase()) return to.toUpperCase();
    var f = found.charAt(0), t = to.charAt(0);
    if (f && f === f.toUpperCase() && f !== f.toLowerCase() && t === t.toLowerCase()) return t.toUpperCase() + to.slice(1);
    return to;
  }

  // pairs: [{ from, to }]. Returns { caps (fixed copy), changes: [{ index, start, before, after, hits }], hits, perPair }.
  function replaceWords(caps, pairs) {
    var list = (pairs || []).map(function (p) { return { from: String(p.from || "").trim(), to: String(p.to || "").trim(), re: wordRe(p.from) }; })
      .filter(function (p) { return p.re && p.from && p.from !== p.to; });
    var perPair = list.map(function () { return 0; });
    var changes = [];
    var total = 0;
    var out = (caps || []).map(function (c, i) {
      var text = c.text, hits = 0;
      list.forEach(function (p, k) {
        text = text.replace(p.re, function (found) { hits++; perPair[k]++; return matchCase(found, p.to); });
      });
      if (hits) { total += hits; changes.push({ index: i, start: c.start, before: c.text, after: text, hits: hits }); }
      return { start: c.start, end: c.end, text: text };
    });
    return { caps: out, changes: changes, hits: total, perPair: perPair };
  }

  // "change Brite to Bright in the captions", "in captions replace X with Y", "captions: X should be Y",
  // "X is wrong in the captions, it's Y". Returns [{ from, to }] or null when it isn't a caption fix.
  function fixCommand(text) {
    var t = String(text || "").trim();
    if (!/\b(captions?|subtitles?|subs|sous-titres?)\b/i.test(t)) return null;
    var fr = frenchFix(t);
    if (fr) return fr;
    var q = "[\"“”'‘’]?";
    var body = t.replace(/\b(?:in|on|across|throughout|through)\s+(?:all\s+)?(?:the\s+|my\s+)?(?:captions?|subtitles?|subs)\b/ig, " ")
      .replace(/^(?:hey|ok|okay|please|can you|could you)[,\s]+/i, "").replace(/\b(?:everywhere|throughout|please|all of them)\b/ig, " ")
      .replace(/^(?:captions?|subtitles?|subs)\s*[:,-]\s*/i, "").replace(/\s+/g, " ").replace(/\s+([,.!?])/g, "$1").trim();
    var forms = [
      new RegExp("(?:change|replace|fix|swap|correct)\\s+(?:the\\s+word\\s+)?" + q + "(.+?)" + q + "\\s+(?:to|with|into|for|->|→)\\s+" + q + "(.+?)" + q + "[.!]?$", "i"),
      new RegExp("^" + q + "(.+?)" + q + "\\s+(?:should be|must be|needs to be|is actually|->|→)\\s+" + q + "(.+?)" + q + "[.!]?$", "i"),
      new RegExp("^(?:the\\s+word\\s+)?" + q + "(.+?)" + q + "\\s+is\\s+wrong[,.]?\\s+(?:it'?s|it is|should be|make it|change it to)\\s+" + q + "(.+?)" + q + "[.!]?$", "i")
    ];
    for (var i = 0; i < forms.length; i++) {
      var m = forms[i].exec(body);
      if (m && m[1].trim() && m[2].trim() && m[1].split(/\s+/).length <= 4 && m[2].split(/\s+/).length <= 6) {
        return [{ from: m[1].trim(), to: m[2].trim() }];
      }
    }
    return null;
  }

  // The same in French: "change X pour Y dans les sous-titres", "remplace X par Y", "X devrait être Y".
  function frenchFix(t) {
    var q = "[\"“”'‘’«»]?\\s*";
    var qe = "\\s*[\"“”'‘’«»]?";
    var body = t.replace(/\b(?:dans|sur)\s+(?:tous\s+)?(?:les\s+|mes\s+)?(?:captions?|sous-titres?)\b/ig, " ")
      .replace(/^(?:sous-titres?|captions?)\s*[:,-]\s*/i, "").replace(/\b(?:partout|s'il te plaît|svp|stp)\b/ig, " ")
      .replace(/\s+/g, " ").replace(/\s+([,.!?])/g, "$1").trim();
    var forms = [
      new RegExp("(?:change|changer|remplace|remplacer|corrige|corriger)\\s+(?:le\\s+mot\\s+)?" + q + "(.+?)" + qe + "\\s+(?:par|pour|en|->|→)\\s+" + q + "(.+?)" + qe + "[.!]?$", "i"),
      new RegExp("^" + q + "(.+?)" + qe + "\\s+(?:devrait être|doit être|c'est|->|→)\\s+" + q + "(.+?)" + qe + "[.!]?$", "i")
    ];
    for (var i = 0; i < forms.length; i++) {
      var m = forms[i].exec(body);
      if (m && m[1].trim() && m[2].trim() && m[1].split(/\s+/).length <= 4 && m[2].split(/\s+/).length <= 6) {
        return [{ from: m[1].trim(), to: m[2].trim() }];
      }
    }
    return null;
  }

  var DICT_KEY = "sce-caption-words";
  function loadDict() {
    try { return (JSON.parse(root.localStorage.getItem(DICT_KEY) || "[]") || []).filter(function (p) { return p && p.from; }); }
    catch (e) { return []; }
  }
  function saveDict(list) {
    try { root.localStorage.setItem(DICT_KEY, JSON.stringify(list || [])); } catch (e) { /* no storage */ }
  }
  // Adds or updates pairs (the same wrong word keeps one entry, the newest fix).
  function rememberWords(pairs) {
    var dict = loadDict();
    (pairs || []).forEach(function (p) {
      var from = String(p.from || "").trim(), to = String(p.to || "").trim();
      if (!from || from === to) return;
      dict = dict.filter(function (d) { return d.from.toLowerCase() !== from.toLowerCase(); });
      dict.push({ from: from, to: to });
    });
    saveDict(dict);
    return dict;
  }
  function forgetWord(from) {
    saveDict(loadDict().filter(function (d) { return d.from.toLowerCase() !== String(from).toLowerCase(); }));
  }

  // Saves the SRT where the project lives (Premiere links to it), never overwriting.
  // Words he asked to always fix are fixed first.
  // tag (optional): language tag for the name ("FR", "EN-FR"), from langTag.
  function saveSrt(projectPath, sequenceName, caps, tag) {
    var dict = root && root.localStorage ? loadDict() : [];
    if (dict.length) caps = replaceWords(caps, dict).caps;
    var dir = projectPath ? path.join(path.dirname(projectPath), "Sadek Editor")
      : path.join(require("os").homedir(), "Documents", "Sadek Editor");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    var base = sequenceName.replace(/[\\/:*?"<>|]/g, "_") + " captions" + (tag ? " " + tag : "");
    var out = path.join(dir, base + ".srt");
    for (var n = 2; fs.existsSync(out); n++) out = path.join(dir, base + " " + n + ".srt");
    fs.writeFileSync(out, buildSrt(caps), "utf8");
    return out;
  }

  function chunks(list) {
    var out = [];
    for (var i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK));
    return out;
  }

  var api = {
    speechWords: speechWords,
    phrases: phrases,
    attachAlt: attachAlt,
    chunks: chunks,
    buildPrompt: buildPrompt,
    parseFixes: parseFixes,
    correctedWords: correctedWords,
    toCaptions: toCaptions,
    saveSrt: saveSrt,
    parseSrt: parseSrt,
    replaceWords: replaceWords,
    fixCommand: fixCommand,
    loadDict: loadDict,
    rememberWords: rememberWords,
    forgetWord: forgetWord,
    spokenLanguage: spokenLanguage,
    captionPlan: captionPlan,
    sizeFor: sizeFor,
    translateChunks: translateChunks,
    translatePrompt: translatePrompt,
    parseTranslations: parseTranslations,
    applyTranslations: applyTranslations,
    langTag: langTag,
    LANG_CODES: LANG_CODES,
    _internal: { buildSrt: buildSrt, retime: retime, srtTime: srtTime }
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCECaptions = api;
})(typeof window !== "undefined" ? window : null);
