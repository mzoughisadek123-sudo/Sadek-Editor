// Guideline: before a Full edit, the editor tells the panel in plain words what the video is, the script,
// the clips he wants used and what footage he has. Claude asks a few easy questions about what is
// still unclear, then writes a full edit guideline (every script line numbered in order, the shot
// for each line, what to keep, what never to do, sound, look, checks). He reads it, changes it if
// he wants, and Full edit follows it as the master instead of guessing.
(function (root) {
  var MODES = { talking: "Talking (someone on camera, B-roll over them)", voiceover: "Voiceover over visuals", music: "Music only, no voice" };

  function clock(s) {
    s = Math.max(0, Number(s) || 0);
    var m = Math.floor(s / 60), r = s - m * 60;
    return m + ":" + (r < 10 ? "0" : "") + r.toFixed(1);
  }

  function base(p) { return String(p || "").split(/[\\/]/).pop(); }

  // ctx: { words (what he typed), mode, target, cameras, bins, footage: [{ path, video, audio, uses }],
  //        media: [{ name, bin, kind, duration }], transcript (text or ""), sequence: { name, duration } }
  function context(ctx) {
    var L = [];
    L.push("KIND OF VIDEO (he picked it on the card): " + (MODES[ctx.mode] || MODES.talking));
    L.push("LENGTH HE PICKED: " + (ctx.target ? "about " + ctx.target + " s" : "Auto (as long as the script needs)"));
    if (ctx.mode === "talking") L.push("CAMERAS: " + ({ auto: "auto-detect", one: "one camera", multi: "two or more cameras" }[ctx.cameras] || "auto-detect"));
    if (ctx.bins && ctx.bins.length) L.push("CLIPS ONLY FROM THESE BINS: " + ctx.bins.join(", "));
    L.push("");
    L.push("WHAT THE EDITOR SAID ABOUT THE VIDEO (his own words):");
    L.push(String(ctx.words || "(nothing typed)").trim());
    L.push("");
    if (ctx.sequence) L.push("FOOTAGE TIMELINE \"" + ctx.sequence.name + "\", " + clock(ctx.sequence.duration) + ":");
    (ctx.footage || []).slice(0, 80).forEach(function (f, i) {
      L.push((i + 1) + ". " + base(f.path) + " [" + (f.video ? "video" : "") + (f.video && f.audio ? "+" : "") + (f.audio ? "audio" : "") + "] " + (f.uses || []).slice(0, 2).join("; "));
    });
    if (!(ctx.footage || []).length) L.push("(the timeline is empty)");
    var media = (ctx.media || []).filter(function (m) { return m.kind !== "audio"; });
    if (media.length) {
      L.push("");
      L.push("OTHER CLIPS IN THE PROJECT (name, bin, length): " + media.length + (media.length > 200 ? ", first 200 shown" : ""));
      media.slice(0, 200).forEach(function (m) {
        L.push("- " + base(m.name || m.path) + (m.bin ? " | bin: " + m.bin : "") + (m.duration || m.seconds ? " | " + Number(m.duration || m.seconds).toFixed(1) + "s" : ""));
      });
    }
    if (ctx.transcript) {
      L.push("");
      L.push("WHAT IS SAID ON THE TIMELINE (transcript, sequence seconds):");
      L.push(String(ctx.transcript).slice(0, 24000));
    }
    return L.join("\n");
  }

  function questionsPrompt(ctx) {
    return [
      "You are the assistant editor inside the editor's Premiere panel. Before the panel's Full edit cuts his video, you make sure you understand EVERYTHING about the edit, so nothing is guessed.",
      "Read what he said, the footage list and the transcript below. Then ask him only what is still unclear and would change the edit. Typical gaps: who is speaking and to whom, the exact script (or whether the transcript IS the script), which clips MUST be used and where, clips he does NOT want, the ending, music mood, sound effects yes/no, ASMR or natural sound moments, text or graphics, captions, length, the platform (reel 9:16, YouTube 16:9, internal video), brand rules, things that must never be cut.",
      "Rules for the questions:",
      "- 3 to 6 questions, never more. Skip anything he already answered or the footage already shows.",
      "- Very easy words, short, friendly, one thing per question. He is an editor, not a technical person.",
      "- Give 2 to 4 tap-to-pick answers for each question when the answer can be one of a few things, the likely one first. Leave options empty when he must type (a script, a clip name).",
      "- If he pasted a full script, do not ask for it again; ask how strictly to follow it only if that is unclear.",
      "",
      "Answer with ONLY this JSON, nothing before or after:",
      '{"understood": "one or two plain sentences: what you understood the video is", "questions": [{"id": "q1", "q": "the question", "options": ["answer 1", "answer 2"]}]}',
      "",
      context(ctx)
    ].join("\n");
  }

  var SECTIONS = [
    "THE VIDEO: what it is, who it is for, the platform/format, the feeling, in 2 to 4 lines.",
    "THE SCRIPT: every line that must be heard, numbered S1, S2, S3... in the exact order, word for word as the editor gave it (or taken from the transcript when he said the recording is the script). Group them in blocks with a short name (OPENING, ...). Mark lines he said are optional. Mark pauses for natural sound / ASMR as [PAUSE x s: what is heard]. If there is no voice (music only), write the order of moments instead, M1, M2...",
    "THE #1 RULE: every script line is in the final video, in order. Keep the last clean take of each. Never drop a line for time; if a line can't be found, add a marker \"MISSING: S#\" and say so. What may be cut (mistakes, retakes, ums, long pauses, talk before/after the script) and the gap lengths.",
    "SHOT FOR EACH LINE: S# -> which footage (by file name when you know it, otherwise by what it shows), on which words. Use the clips the editor said to use, exactly where he said. Where speaking on camera must be seen (personal moments), say so. A fallback for each line if the footage doesn't exist (stay on the speaker, or the closest shot), never a random shot.",
    "CLIPS: must use, never use, and how to tell them apart (what each important clip shows).",
    "SHOT RULES: shot lengths in seconds, how much B-roll, never cut mid-action, no repeats of the same moment, which tracks.",
    "LOOK AND MOVEMENT: cuts and transitions (exact), zooms (exact values and on which lines), effects (usually none), text (usually markers \"GRAPHIC: ...\" for the editor instead of adding text), the ending frame.",
    "SOUND: voice track and level, natural sound / ASMR moments with levels, music (exact search words, mood, no vocals unless asked, level, ducking, ending), sound effects (exactly which and where, or none).",
    "CAPTIONS: yes/no and language.",
    "DON'T: the list of things never to do in this edit.",
    "CHECK BEFORE FINISHING: the checklist, ending with the summary to write (each line with its time and shot, music, markers, anything not followed and why)."
  ];

  function guidelinePrompt(ctx, understood, answers) {
    var qa = (answers || []).filter(function (a) { return a && String(a.a || "").trim(); }).map(function (a) {
      return "Q: " + a.q + "\nA: " + String(a.a).trim();
    }).join("\n\n");
    return [
      "You are the assistant editor inside the editor's Premiere panel. Write the FULL EDIT GUIDELINE for this video. The panel's Full edit (an AI editor working in Premiere) will follow it as the master, so it must answer every decision and leave nothing to guess or improvise.",
      "Use ONLY what the editor said, his answers, the footage list and the transcript. Never invent facts, names, numbers, script lines or clips. When something is still unknown, choose the simplest safe option and write it as a rule.",
      "Write it in plain, short, direct English, as instructions to the editor (\"Cut to...\", \"Never...\"). No markdown tables, no bold, no emojis. Plain text with these section headings in capitals, in this order:",
      SECTIONS.map(function (s, i) { return (i + 1) + ". " + s; }).join("\n"),
      "Start with the line: FOLLOW THIS GUIDELINE EXACTLY. DO NOT IMPROVISE, DO NOT SHORTEN, DO NOT REORDER. Write nothing before it and nothing after the checklist.",
      "",
      context(ctx),
      "",
      "WHAT YOU UNDERSTOOD: " + (understood || ""),
      "",
      "THE EDITOR'S ANSWERS TO YOUR QUESTIONS:",
      qa || "(he skipped the questions: use what he said and the safest choices)"
    ].join("\n");
  }

  function revisePrompt(ctx, guideline, change) {
    return [
      "You wrote this Full edit guideline for the editor. The editor wants a change. Apply exactly his change, keep everything else the same (same sections, same plain style, same S numbers unless the change is about the script), and return the WHOLE guideline again, nothing before or after it.",
      "",
      "HIS CHANGE: " + String(change || "").trim(),
      "",
      "THE GUIDELINE:",
      guideline,
      "",
      "FOR REFERENCE, THE FOOTAGE AND WHAT HE SAID:",
      context(ctx)
    ].join("\n");
  }

  // The first {...} object in a reply that parses, or null.
  function parseJson(text) {
    var s = String(text || "").replace(/```(?:json)?/gi, "");
    var start = s.indexOf("{");
    while (start !== -1) {
      var depth = 0, inStr = false, esc = false;
      for (var i = start; i < s.length; i++) {
        var ch = s[i];
        if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === "\"") inStr = false; continue; }
        if (ch === "\"") inStr = true;
        else if (ch === "{") depth++;
        else if (ch === "}") { depth--; if (!depth) { try { return JSON.parse(s.slice(start, i + 1)); } catch (e) { break; } } }
      }
      start = s.indexOf("{", start + 1);
    }
    return null;
  }

  function parseQuestions(text) {
    var j = parseJson(text) || {};
    var qs = Array.isArray(j.questions) ? j.questions : [];
    return {
      understood: String(j.understood || "").trim(),
      questions: qs.filter(function (q) { return q && String(q.q || "").trim(); }).slice(0, 6).map(function (q, i) {
        return { id: String(q.id || "q" + (i + 1)), q: String(q.q).trim(),
          options: (Array.isArray(q.options) ? q.options : []).map(String).filter(Boolean).slice(0, 4) };
      })
    };
  }

  // The guideline text, without anything the model put around it.
  function cleanGuideline(text) {
    var s = String(text || "").replace(/^```[a-z]*\s*|```\s*$/gim, "").trim();
    var at = s.search(/FOLLOW THIS GUIDELINE EXACTLY/i);
    return at > 0 ? s.slice(at).trim() : s;
  }

  // How many numbered script lines it has (S1, S2...), for the card's summary.
  function scriptLines(guideline) {
    var seen = {};
    (String(guideline || "").match(/(^|\s)S(\d{1,3})\b/gm) || []).forEach(function (m) { seen[m.trim()] = true; });
    return Object.keys(seen).length;
  }

  // What Full edit receives: the approved guideline is the master brief.
  function asBrief(guideline, words) {
    return "THE EDITOR APPROVED THIS GUIDELINE. IT IS THE MASTER: it wins over every default, habit, learned style and target length below. " +
      "Every script line in it must be in the edit, in order. Where it names a clip, use that clip there.\n\n" + guideline +
      (words ? "\n\nWHAT THE EDITOR FIRST SAID, IN HIS WORDS (for context only; the guideline above wins):\n" + words : "");
  }

  var api = {
    context: context,
    questionsPrompt: questionsPrompt,
    guidelinePrompt: guidelinePrompt,
    revisePrompt: revisePrompt,
    parseQuestions: parseQuestions,
    cleanGuideline: cleanGuideline,
    scriptLines: scriptLines,
    asBrief: asBrief
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEGuideline = api;
})(typeof window !== "undefined" ? window : null);
