(function () {
  var fs = require("fs");
  var path = require("path");
  var cs = new CSInterface();
  var claude = new SCEClaude.AIRouter();   // Claude, with Gemini for the slow jobs and as the fallback provider

  function $(id) { return document.getElementById(id); }
  var mascotEl = $("mascot");
  var statusEl = $("status");
  var progressEl = $("progress");
  var jobEl = $("job");
  var accountEl = $("account");
  var settingsEl = $("settings");
  var messagesEl = $("messages");
  var form = $("composer");
  var input = $("input");
  var sendBtn = $("send");
  var chipsEl = $("chips");
  var tiles = ["full-edit", "rough-cut", "captions", "music", "improve-audio"].map($);

  var busy = false;
  var analysis = null;     // latest analysis; reused for the sequence it belongs to
  var tools = null;        // { configPath, server } when timeline tools are running
  var currentReply = null; // assistant message being streamed (tool activity goes above it)
  var moodTimer = null;
  var preview = new Audio();
  var job = null;          // the long operation in progress, shown in the job bar
  var jobTile = null;
  var jobTimer = null;

  var ICONS = {
    tool: '<svg viewBox="0 0 24 24"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/></svg>',
    play: '<svg viewBox="0 0 24 24"><path d="M7 4l13 8-13 8z"/></svg>',
    pause: '<svg viewBox="0 0 24 24"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>',
    download: '<svg viewBox="0 0 24 24"><path d="M12 4v11M7 11l5 5 5-5M5 20h14"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>'
  };

  // Seconds are starting estimates; real runs replace them (lib/progress.js).
  var STAGES = {
    export: { id: "export", label: "Exporting the sequence audio", base: 2, perMinute: 2 },
    compress: { id: "compress", label: "Compressing the audio", base: 1, perMinute: 0.4 },
    transcribe: { id: "transcribe", label: "Transcribing with ElevenLabs", base: 3, perMinute: 1.2 },
    whisper: { id: "whisper", label: "Transcribing on your GPU", base: 4, perMinute: 7 },
    adobe: { id: "adobe", label: "Transcribing (Adobe Podcast or Gemini)", base: 20, perMinute: 3 },
    voices: { id: "voices", label: "Finding the main speaker", base: 2 },
    interviewer: { id: "interviewer", label: "Finding the interviewer", base: 15, perMinute: 2 },
    retakes: { id: "retakes", label: "Finding the last takes", base: 1 },
    understand: { id: "understand", label: "Reading the whole video", base: 8, perMinute: 0.8 },
    plan: { id: "plan", label: "Planning the cuts", base: 10, perMinute: 2 },
    measure: { id: "measure", label: "Feeling the motion and the food sounds", base: 3, perMinute: 12 },
    frames: { id: "frames", label: "Making frame sheets", base: 2, perMinute: 14 },
    look: { id: "look", label: "Watching the footage and picking shots", base: 30, perMinute: 6 },
    captions: { id: "captions", label: "Adding the caption track", base: 2 },
    proof: { id: "proof", label: "Proofreading the captions", base: 15, perMinute: 6 },
    translate: { id: "translate", label: "Translating the captions", base: 15, perMinute: 5 },
    search: { id: "search", label: "Searching Artlist and Epidemic Sound", base: 45 },
    pick: { id: "pick", label: "Picking the best tracks", base: 8 },
    copy: { id: "copy", label: "Copying the sequence", base: 2 },
    cut: { id: "cut", label: "Making the cuts", base: 4, perMinute: 2 },
    markers: { id: "markers", label: "Adding markers", base: 1 },
    upload: { id: "upload", label: "Uploading to Adobe Podcast", base: 8, perMinute: 2 },
    enhance: { id: "enhance", label: "Adobe is enhancing the speech", base: 30, perMinute: 12 },
    fetch: { id: "fetch", label: "Downloading the enhanced audio", base: 12, perMinute: 2 },
    listen: { id: "listen", label: "Finding where you speak", base: 2, perMinute: 0.3 },
    duck: { id: "duck", label: "Ducking the music", base: 2 },
    place: { id: "place", label: "Putting it on your timeline", base: 2 },
    fe_sync: { id: "fe_sync", label: "Syncing the cameras", base: 6, perMinute: 0.4 },
    fe_watch: { id: "fe_watch", label: "Watching every clip", base: 30, perMinute: 25 },
    fe_plan: { id: "fe_plan", label: "Planning the edit", base: 40, perMinute: 6 },
    fe_build: { id: "fe_build", label: "Building the edit", base: 60, perMinute: 40 },
    fe_music: { id: "fe_music", label: "Finding music and sound effects", base: 90 },
    fe_finish: { id: "fe_finish", label: "Finishing touches", base: 45, perMinute: 4 },
    fe_check: { id: "fe_check", label: "Checking the edit", base: 40, perMinute: 6 }
  };

  // Stages that change the timeline: Sadi is "editing" (glasses on) while they run.
  var EDIT_STAGES = ["copy", "cut", "markers", "captions", "duck", "place", "fe_build", "fe_finish"];

  function stages(ids) {
    return ids.map(function (id) { return STAGES[id]; });
  }

  function listenStages() {
    var first = SCEAdobeTx.engines(SCEClaude.loadSettings())[0];
    return stages(first === "eleven" ? ["export", "compress", "transcribe"] : first ? ["export", "adobe"] : ["export", "whisper"]);
  }

  // ---------- small helpers ----------
  function clock(seconds) {
    var h = Math.floor(seconds / 3600);
    var m = Math.floor(seconds / 60) % 60;
    var s = seconds - Math.floor(seconds / 60) * 60;
    return (h ? h + ":" + (m < 10 ? "0" : "") : "") + m + ":" + (s < 10 ? "0" : "") + s.toFixed(1);
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function scrollDown() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function evalHost(call) {
    return cs.evalScript(call).then(function (raw) {
      var r = JSON.parse(raw);
      if (r && r.error) throw new Error(r.error);
      return r;
    });
  }

  function jump(seconds) {
    cs.evalScript("sce_setPlayhead(" + Number(seconds) + ")");
  }

  function openExternal(url) {
    if (window.cep && window.cep.util) window.cep.util.openURLInDefaultBrowser(url);
    else window.open(url);
  }

  // ---------- mascot + status ----------
  var WORKING = ["thinking", "listening", "cutting", "searching", "writing"];

  function setMood(mood, status) {
    mascotEl.setAttribute("data-mood", mood);
    if (status) statusEl.textContent = status;
    progressEl.classList.toggle("busy", WORKING.indexOf(mood) !== -1 && !job);
    if (window.SCESadi) SCESadi.panelMood(mood);   // Sadi follows the real event (lib/sadi.js)
    clearTimeout(moodTimer);
    if (mood === "done" || mood === "error") {
      // A full celebration (or puzzled look) loop, then back to idle.
      moodTimer = setTimeout(function () { if (!busy) setMood("idle", "Ready"); }, mood === "done" ? 2600 : 3200);
    }
  }

  function setStatus(text) {
    statusEl.textContent = text;
  }

  function setBusy(value, tileId) {
    busy = value;
    if (value && tileId) lastTool = tileId;
    sendBtn.classList.toggle("stop", value);
    sendBtn.setAttribute("aria-label", value ? "Stop" : "Send");
    var sw = $("ai-switch");
    if (sw) sw.classList.toggle("locked", value);   // no switching mid-answer
    tiles.forEach(function (t) {
      t.disabled = value;
      t.classList.toggle("running", value && t.id === tileId);
    });
  }

  // ---------- job bar ----------
  // One bar under the tools for the operation in progress: percent, step and time left.
  // Full edit's steps as a row of labels under the bar: done, now, next.
  function renderJobSteps() {
    var box = $("job-steps");
    if (!box) return;
    var list = job && job.stages ? job.stages.filter(function (st) { return /^fe_/.test(st.id); }) : [];
    if (!list.length) { box.hidden = true; box.innerHTML = ""; return; }
    box.hidden = false;
    var nowId = job.stages[job.at] && job.stages[job.at].id;
    var nowIdx = -1;
    list.forEach(function (st, i) { if (st.id === nowId) nowIdx = i; });
    var short = { fe_sync: "Sync", fe_watch: "Watch", fe_plan: "Plan", fe_build: "Build", fe_music: "Music + SFX", fe_finish: "Finish", fe_check: "Check" };
    var html = list.map(function (st, i) {
      var state = nowIdx === -1 ? "next" : i < nowIdx ? "done" : i === nowIdx ? "now" : "next";
      return '<span class="js-step ' + state + '"><i></i>' + short[st.id] + "</span>";
    }).join("");
    if (box.innerHTML !== html) box.innerHTML = html;
  }

  function renderJob(p) {
    renderJobSteps();
    jobEl.hidden = false;
    jobEl.className = "job " + p.state;
    jobEl.setAttribute("aria-valuenow", p.percent);
    $("job-pct").textContent = p.percent + "%";
    $("job-fill").style.width = p.percent + "%";
    if (p.step) $("job-step").textContent = p.step;
    $("job-left").textContent = p.left;
    if (jobTile) {
      jobTile.classList.add("metered");
      jobTile.style.setProperty("--done", p.percent + "%");
    }
  }

  function clearJobBar() {
    jobEl.hidden = true;
    tiles.forEach(function (t) { t.classList.remove("metered"); });
  }

  function startJob(tileId, title, list, minutes) {
    clearTimeout(jobTimer);
    $("job-title").textContent = title;
    jobTile = $(tileId);
    job = new SCEProgress.Job(list, minutes, renderJob);
    openJobLog(title);
    return job;
  }

  function endJob(state, step) {
    if (!job) return;
    var finished = job;
    job = null;
    finished.end(state, step);
    closeJobLog(state);
    refreshEngine(true);
    if (mascotEl.getAttribute("data-mood") !== "idle") progressEl.classList.remove("busy");
    jobTimer = setTimeout(clearJobBar, state === "done" ? 3500 : 5000);
  }

  // Length of the open sequence in minutes, for the estimates.
  function sequenceMinutes() {
    return evalHost("sce_getSequenceInfo()").then(function (seq) {
      if (seq.duration <= 0) throw new Error("The active sequence is empty.");
      return seq.duration / 60;
    });
  }

  // Standard onStep(text, stageId, fraction) for long work. line: chat line to keep updated, if any.
  function stepper(line) {
    return function (text, stage, fraction) {
      if (text) {
        if (line) line.textContent = text;
        setStatus(text);
      }
      if (job) {
        if (stage) job.enter(stage, text);
        job.set(fraction, stage ? null : text);
        if (stage && EDIT_STAGES.indexOf(stage) !== -1) setMood("cutting");
      }
    };
  }

  // ---------- messages ----------
  function clearWelcome() {
    var w = messagesEl.querySelector(".welcome");
    if (w) w.remove();
    chipsEl.innerHTML = "";
  }

  // ---------- calm panel: each job's steps live in one line that folds up when it's done ----------
  var jobLog = null;
  function isStep(node) {
    var c = node.classList;
    return c.contains("progress-line") || c.contains("activity") || (c.contains("note") && !c.contains("error") && !c.contains("choice"));
  }
  function fmtDur(s) {
    s = Math.max(0, Math.round(s));
    return s < 60 ? s + "s" : Math.floor(s / 60) + "m " + (s % 60 < 10 ? "0" : "") + (s % 60) + "s";
  }
  function openJobLog(title) {
    if (jobLog) closeJobLog("done");
    var d = el("details", "msg job-log running");
    if (window.SCEShell) {
      d.histId = SCEShell.hist.start({ title: title, tool: jobTile ? jobTile.id : null, provider: providerName() });
      d.id = "log-" + d.histId;
      SCEShell.hist.update(d.histId, { domId: d.id });
    }
    d.open = true;
    var s = el("summary", "job-log-head");
    s.appendChild(el("span", "job-log-mark"));
    s.appendChild(el("span", "job-log-title", title));
    s.appendChild(el("span", "job-log-meta", "working…"));
    d.appendChild(s);
    d.appendChild(el("div", "job-log-body"));
    d.started = Date.now();
    append(d);
    jobLog = d;
  }
  function closeJobLog(state) {
    if (!jobLog) return;
    var d = jobLog;
    jobLog = null;
    var n = d.querySelector(".job-log-body").children.length;
    d.classList.remove("running");
    d.classList.add(state === "done" ? "done" : "fail");
    d.querySelector(".job-log-meta").textContent = (state === "done" ? "" : "didn't finish · ") + fmtDur((Date.now() - d.started) / 1000) +
      (n ? " · " + n + " step" + (n === 1 ? "" : "s") : "");
    if (state === "done") d.open = false;
    if (window.SCEShell && d.histId) {
      var steps = [];
      d.querySelectorAll(".job-log-body > *").forEach(function (n) { var x = n.textContent.trim(); if (x) steps.push(x.slice(0, 200)); });
      SCEShell.hist.end(d.histId, state, steps, state === "done" ? null : { note: "Didn't finish. The steps above it are kept; run the tool again to retry." });
    }
  }
  // Who does the work right now, in words, for History.
  function providerName() {
    var p = claude.provider();
    return p === "chatgpt" ? "ChatGPT" : p === "gemini" ? "Gemini" : p === "none" ? "" : "Claude";
  }
  // Chat: the timeline tools a reply used fold into one line under a heading once it's answered.
  function foldSteps(replyEl, title) {
    var steps = [];
    for (var p = replyEl.previousElementSibling; p && p.classList.contains("activity"); p = p.previousElementSibling) steps.unshift(p);
    if (steps.length < 2) return;
    var d = el("details", "msg job-log done");
    var s = el("summary", "job-log-head");
    s.appendChild(el("span", "job-log-mark"));
    s.appendChild(el("span", "job-log-title", title));
    s.appendChild(el("span", "job-log-meta", steps.length + " steps"));
    d.appendChild(s);
    var body = el("div", "job-log-body");
    d.appendChild(body);
    messagesEl.insertBefore(d, steps[0]);
    steps.forEach(function (x) { body.appendChild(x); });
  }

  // Notes (e.g. setup hints) leave the welcome screen in place; real conversation replaces it.
  function append(node) {
    if (jobLog && node !== jobLog && isStep(node) && jobLog.parentNode) {
      jobLog.querySelector(".job-log-body").appendChild(node);
      scrollDown();
      return node;
    }
    if (!node.classList.contains("note")) clearWelcome();
    if (currentReply && node !== currentReply && node.classList.contains("activity")) messagesEl.insertBefore(node, currentReply);
    else messagesEl.appendChild(node);
    scrollDown();
    return node;
  }

  function addUser(text) { return append(el("div", "msg user", text)); }
  // Every red note is also logged for the Sadek Edit report (lib/memory.js), tagged with the tool.
  function addNote(text, kind) {
    if (kind === "error") logIssue("error", text);
    return append(el("div", "msg note" + (kind ? " " + kind : ""), text));
  }

  // ---------- memory: issues, his rules, the report ----------
  var lastTool = "chat";   // the tool the editor used last, so a logged issue says where it happened
  function currentTool() { return job && jobTile ? jobTile.id : lastTool; }

  function logIssue(type, message, extra) {
    // Claude/Gemini out of usage isn't a panel bug: the panel already waits for the reset and
    // carries on by itself, so it stays out of the Sadek Edit report.
    if (type === "error" && SCEClaude.isLimitError({ message: String(message || "") })) return null;
    var ctx = { version: "1.39.1" };
    if (analysis) ctx.sequence = analysis.sequence.name;
    if (extra) Object.keys(extra).forEach(function (k) { ctx[k] = extra[k]; });
    return SCEMemory.logIssue(type, currentTool(), message, ctx);
  }

  window.addEventListener("error", function (e) {
    logIssue("error", "Panel crash: " + (e.message || e) + (e.filename ? " (" + e.filename.split(/[\\/]/).pop() + ":" + e.lineno + ")" : ""));
  });
  window.addEventListener("unhandledrejection", function (e) {
    var r = e.reason || {};
    logIssue("error", "Unhandled: " + (r.message || r) + (r.stack ? " | " + String(r.stack).split("\n").slice(1, 3).join(" ").trim() : ""));
  });

  // Typed or spoken lines that talk to the memory. Returns true when the line was handled here.
  function memoryCommand(text, source) {
    var it = SCEMemory.detectIntent(text);
    if (!it) return false;
    if (it.intent === "report") { showReport(); return true; }
    if (it.intent === "remember") {
      var rule = SCEMemory.addRule(it.text, source);
      if (!rule) return false;
      addUser(text);
      addNote("Got it, I'll remember: “" + rule.text + "”. Every tool and chat follows it from now on. Say “forget " + rule.text.split(" ").slice(0, 3).join(" ") + "…” to drop it.");
      return true;
    }
    if (it.intent === "forget") {
      var gone = SCEMemory.forgetRule(it.text);
      addUser(text);
      addNote(gone.length ? "Forgot: " + gone.map(function (r) { return "“" + r.text + "”"; }).join(", ") + "."
        : "I don't have a rule like that. Say “report” to see every rule I keep.");
      return true;
    }
    if (it.intent === "complaint") {
      // Still goes to chat so it can be fixed now; logged so it gets fixed for good.
      logIssue("mistake", text, { tool: lastTool });
      return false;
    }
    return false;
  }

  function showReport() {
    var r = SCEMemory.report();
    var c = card("Sadek Edit report", r.open.length + " open · " + r.fixed.length + " fixed · " + r.rules.length + " rules");
    var body = el("div", "brief");
    var TYPE = { error: "Error", mistake: "Mistake you caught", couldnt: "Couldn't do", slow: "Too slow" };
    if (!r.open.length) body.appendChild(el("div", "detail", "Nothing open. Every problem I logged is fixed."));
    r.open.slice(-12).reverse().forEach(function (i) {
      body.appendChild(el("div", "detail", TYPE[i.type] + " · " + i.tool + " · " + i.at.slice(5, 16).replace("T", " ") + ": " + i.message.slice(0, 220)));
    });
    if (r.open.length > 12) body.appendChild(el("div", "detail", "…and " + (r.open.length - 12) + " more in the full report."));
    if (r.rules.length) {
      body.appendChild(el("div", "brief-topic", "Your rules"));
      r.rules.forEach(function (x) { body.appendChild(el("div", "detail", "• " + x.text)); });
    }
    if (r.habits.videos) {
      body.appendChild(el("div", "brief-topic", "What I learned from " + r.habits.videos + " rough cuts"));
      SCEMemory.profile("learned").split("\n").filter(function (l) { return /^- He|^- For/.test(l); })
        .forEach(function (l) { body.appendChild(el("div", "detail", l.replace(/^- /, "• "))); });
    }
    body.appendChild(el("div", "detail", "Full report: " + r.file + ". In Claude Code say “give me Sadek Edit report” and it fixes them."));
    c.el.appendChild(body);
    append(c.el);
  }
  function addProgress(text) { return append(el("div", "msg progress-line", text)); }

  function addActivity(text) {
    var row = el("div", "msg activity");
    row.innerHTML = ICONS.tool;
    row.appendChild(el("span", "", text));
    return append(row);
  }

  function addAssistant() {
    var row = el("div", "msg assistant working");
    var av = row.appendChild(el("div", "avatar"));
    if (window.SCESadi) av.appendChild(SCESadi.still("idle", 24));
    var body = el("div", "body");
    row.appendChild(body);
    append(row);
    return { el: row, body: body };
  }

  function showWelcome() {
    messagesEl.innerHTML = "";
    var w = el("div", "welcome");
    if (window.SCEShell) w.appendChild(SCEShell.welcomeSadi());
    var sadiSet = window.SCESadi ? SCESadi.settings() : { lang: "en", derja: true };
    var hi = w.appendChild(el("h2", "", window.SCEShell ? SCEShell.t("welcome") : "Ready when you are."));
    if (sadiSet.lang === "ar") { hi.setAttribute("dir", "rtl"); hi.setAttribute("lang", "ar-TN"); }
    if (window.SCESadi && sadiSet.derja && sadiSet.lang !== "ar") {
      var dj = w.appendChild(el("div", "derja", SCESadi.derja("welcome")[0]));
      dj.setAttribute("dir", "rtl");
      dj.setAttribute("lang", "ar-TN");
    }
    var lead = w.appendChild(el("p", "lead", window.SCESadi ? SCESadi.line("welcome") : ""));
    if (sadiSet.lang === "ar") lead.setAttribute("dir", "rtl");
    w.appendChild(el("p", "lead", "Drop your footage on one timeline and let Full edit cut the whole video, or ask anything about the open sequence."));
    var cta = el("button", "btn primary welcome-cta", "Start a Full edit");
    cta.type = "button";
    cta.addEventListener("click", function () { if (window.SCEShell) SCEShell.go("chat", { keepFocus: true }); $("full-edit").click(); });
    w.appendChild(cta);
    var quick = el("div", "welcome-tools");
    [["captions", "Captions"], ["improve-audio", "Improve Audio"], ["rough-cut", "Rough cut"], ["music", "Music"]].forEach(function (x) {
      var b = el("button", "chip", x[1]);
      b.type = "button";
      b.addEventListener("click", function () { if (!busy && !job) $(x[0]).click(); });
      quick.appendChild(b);
    });
    w.appendChild(quick);
    var sum = SCEStyle.summary();
    w.appendChild(el("div", "welcome-learn", sum.sequences
      ? "Knows your style from " + sum.sequences + " sequence" + (sum.sequences === 1 ? "" : "s") + (sum.lessons ? " and " + sum.lessons + " of your fixes" : "") + "."
      : "Learns your style as you edit, quietly, in the background."));
    messagesEl.appendChild(w);
    chipsEl.innerHTML = "";
    ["Cut every silence longer than 1 second", "What's the weakest part of this video?",
      "Where would B-roll help most?", "Add a marker at each topic change"].forEach(function (text) {
      var chip = el("button", "chip", text);
      chip.type = "button";
      chip.addEventListener("click", function () {
        if (busy) return;
        send(text, text, chatOptions());
      });
      chipsEl.appendChild(chip);
    });
  }

  // Inline question with buttons; resolves with the chosen value.
  var pendingChoice = null;  // the open question, so a spoken answer can pick an option
  function askChoice(question, options) {
    return new Promise(function (resolve) {
      var box = el("div", "msg note choice");
      var q = el("div", "", question);
      var btns = el("div", "btns");
      box.appendChild(q);
      box.appendChild(btns);
      function pick(o) {
        pendingChoice = null;
        if (window.SCESadi && SCESadi.mood() === "attention") SCESadi.panelMood(mascotEl.getAttribute("data-mood"));
        btns.remove();
        box.classList.add("answered");
        box.appendChild(el("span", "picked", o.label));
        resolve(o.value);
      }
      // The first option is the suggested one; a hint (o.hint) shows as a second line on the button.
      options.forEach(function (o, n) {
        var b = el("button", "btn small" + (n === 0 ? " primary" : "") + (o.hint ? " two-line" : ""), o.label);
        if (o.hint) b.appendChild(el("span", "btn-hint", o.hint));
        b.type = "button";
        b.addEventListener("click", function () { pick(o); });
        btns.appendChild(b);
      });
      pendingChoice = { options: options, pick: pick };
      append(box);
      if (window.SCESadi) SCESadi.setMood("attention");
    });
  }

  function card(title, meta) {
    var c = el("div", "card");
    var head = el("div", "card-head");
    head.appendChild(el("span", "card-title", title));
    var metaEl = el("span", "card-meta", meta || "");
    head.appendChild(metaEl);
    c.appendChild(head);
    return { el: c, meta: metaEl };
  }

  // retry (optional): runs the same step again from a "Try again" button on the red note, so he
  // doesn't have to type "try again" into chat (which once couldn't tell what had failed).
  function failWith(what, retry) {
    return function (err) {
      currentReply = null;
      // He cancelled Premiere's own export dialog: that's a stop, not a bug to log.
      var stopped = err.message === "Stopped." || /cancell?ed the export/i.test(String(err.message));
      var note = addNote(stopped ? "Stopped." : what + " failed: " + err.message, stopped ? "" : "error");
      if (retry && !stopped && note) {
        var again = el("button", "btn small note-retry", "Try again");
        again.type = "button";
        again.addEventListener("click", function () {
          if (busy || job) return;
          again.disabled = true;
          again.textContent = "Trying again…";
          retry();
        });
        note.appendChild(again);
      }
      endJob("fail", stopped ? "Stopped" : "Didn't finish");
      setBusy(false);
      setMood(stopped ? "idle" : "error", stopped ? "Stopped" : "Something went wrong");
    };
  }

  // ---------- talking to Claude ----------
  function chatOptions() {
    // premiere: true still gives Gemini its tools when the Claude MCP bridge isn't running.
    // Chat always asks Claude's most capable model; Gemini only steps in when Claude fails.
    // claudeOnly: typed or spoken chat always goes to Claude (no Gemini fallback), whether or not a tool ran first.
    // tools "Read": chat opens the frame sheets look_at_footage makes, so "add B-roll from the project"
    // is chosen by what the clips show (without it, it refused rather than guess by file name).
    return { premiere: tools ? (tools.ensureConfig ? tools.ensureConfig() : tools.configPath) : true, model: "opus", claudeOnly: true, tools: "Read", chat: true };
  }

  // ---------- usage limits ----------
  // Claude's usage limit: a note saying when it resets, then the work carries on by itself at that
  // time (Go now / Cancel on the note). One waiting retry at a time; a newer one replaces it.
  var limitWait = null;
  function retryWhenLifted(err, what, retry) {
    if (limitWait) limitWait.cancel("replaced");
    var at = SCEClaude.limitResetsAt(err.message);
    var due = at ? at.getTime() + 60000 : Date.now() + 30 * 60000;
    var box = el("div", "msg note limit-wait");
    var text = el("div", "limit-text", "");
    var foot = el("div", "limit-actions");
    var now = el("button", "btn small", "Go now");
    var no = el("button", "btn small", "Cancel");
    now.type = no.type = "button";
    foot.appendChild(now);
    foot.appendChild(no);
    box.appendChild(text);
    box.appendChild(foot);
    append(box);
    function timeText(t) { return new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }
    function paint() {
      var mins = Math.max(0, Math.round((due - Date.now()) / 60000));
      text.textContent = "Claude's usage limit is reached" + (at ? ", it resets at " + timeText(at.getTime()) : " and it didn't say when it resets") +
        ". I'll carry on with " + what + " by myself at " + timeText(due) + (mins ? " (in " + (mins >= 60 ? Math.floor(mins / 60) + " h " + (mins % 60) + " min" : mins + " min") + ")" : "") + ".";
    }
    var state = { timer: null, tick: null, at: due };
    function stop(why) {
      clearTimeout(state.timer);
      clearInterval(state.tick);
      foot.remove();
      box.classList.add("done");
      if (limitWait === state) limitWait = null;
      if (why) text.textContent = why;
      paintServices();
    }
    function fire() {
      if (busy || job) { state.timer = setTimeout(fire, 60000); return; }   // he's using the panel: wait a minute
      stop("Claude's limit should be reset: carrying on with " + what + ".");
      retry();
    }
    state.cancel = function (why) { stop(why === "replaced" ? "Replaced by a newer wait." : "Cancelled: it won't carry on by itself."); };
    now.addEventListener("click", function () { clearTimeout(state.timer); fire(); });
    no.addEventListener("click", function () { state.cancel(); });
    paint();
    state.tick = setInterval(paint, 30000);
    state.timer = setTimeout(fire, Math.max(1000, due - Date.now()));
    limitWait = state;
    paintServices();
    return state;
  }

  // label: what the chat shows for the user's turn (null = no bubble, e.g. follow-up parts).
  function send(prompt, label, options, onComplete) {
    if (label !== null) addUser(label || prompt);
    var reply = addAssistant();
    var hidden = options && options.hidden;   // the reply is data for a card, not a message
    if (hidden) reply.el.style.display = "none";
    currentReply = reply.el;
    var text = "";
    var frame = null;
    var sentAt = Date.now();
    var editsBefore = editsRun;
    setBusy(true);
    setMood("thinking", "Thinking…");

    function render() {
      frame = null;
      reply.body.innerHTML = SCEMarkdown.render(text);
      scrollDown();
    }

    claude.send(prompt, {
      onText: function (chunk) {
        text += chunk;
        if (window.SCESadi && !hidden) SCESadi.talk(chunk);
        if (job && job.has("pick")) job.enter("pick");
        if (mascotEl.getAttribute("data-mood") !== "writing") setMood("writing", "Writing…");
        if (!frame) frame = requestAnimationFrame(render);
      },
      onNotice: function (note) { addNote(note); showAccount(); },
      onTool: function (name, inp) {
        if (/^(mcp__)?premiere__/.test(name)) return;  // shown by the tool server as it runs
        feProgress(name, inp);
        if (/premiere-pro/i.test(name)) {
          if (/invoke_tool$/.test(name)) addActivity("Premiere: " + String(inp.name || inp.tool || "running a tool").replace(/_/g, " "));
          return setMood(/get_|list_|read|info|search_tools|verify/i.test(String(inp.name || inp.tool || "")) ? "thinking" : "cutting", "Working in your timeline…");
        }
        if (/download/i.test(name)) {
          addActivity("Getting the download from " + (/artlist/i.test(name) ? "Artlist" : "Epidemic Sound"));
          return setMood("searching", "Downloading…");
        }
        if (/sfx|SoundEffect/i.test(name)) {
          var sq = inp.query;
          var sterm = typeof sq === "string" ? sq : sq && sq.term ? sq.term : inp.term || "";
          addActivity("Searching sound effects" + (sterm ? ": “" + sterm + "”" : "…"));
          return setMood("searching", "Searching sound effects…");
        }
        if (name === "Read") {
          if (!reply.el.dataset.lookedAtFrames) addActivity("Looking at the frames");
          reply.el.dataset.lookedAtFrames = "1";
          return setMood("thinking", "Looking at the frames…");
        }
        if (name === "WebSearch" || name === "WebFetch") {
          addActivity((name === "WebSearch" ? "Searching the web" : "Reading a page") + (inp.query ? ": “" + inp.query + "”" : ""));
          return setMood("thinking", "Searching the web…");
        }
        var q = inp.query;
        var term = typeof q === "string" ? q : q && q.term ? q.term : inp.term || "";
        var source = /artlist/i.test(name) ? "Artlist" : /epidemic/i.test(name) ? "Epidemic Sound" : name;
        addActivity("Searching " + source + (term ? ": “" + term + "”" : "…"));
        setMood("searching", "Searching " + source + "…");
      },
      onDone: function (result) {
        if (frame) cancelAnimationFrame(frame);
        render();
        reply.el.classList.remove("working");
        if (!text.trim()) reply.body.textContent = "(empty reply)";
        if (hidden) reply.el.remove();
        // Only the opening counts: a finished job often says "I can't…" somewhere inside its summary.
        // And a reply that did edit the timeline did the job, whatever it says about one detail.
        else if (editsRun === editsBefore && /\b(I (can'?t|cannot|couldn'?t|am not able to|wasn'?t able to|don'?t have a (tool|way))|there'?s no (tool|way) (to|for))\b/i.test(text.replace(/\s+/g, " ").trim().slice(0, 200))) {
          logIssue("couldnt", "Asked: " + (label || prompt).slice(0, 300) + " | Replied: " + text.replace(/\s+/g, " ").slice(0, 400));
        }
        if (!hidden) {
          // Who answered, so it's never a guess.
          var by = result.provider === "gemini" ? "Gemini" : result.provider === "chatgpt" ? "ChatGPT" : "Claude" + (result.model === "opus" ? " Opus" : "");
          reply.body.appendChild(el("div", "by " + (result.provider === "gemini" || result.provider === "chatgpt" ? result.provider : "claude"), by));
          var acts = [];
          for (var pa = reply.el.previousElementSibling; pa && pa.classList.contains("activity"); pa = pa.previousElementSibling) acts.unshift(pa.textContent.trim());
          foldSteps(reply.el, "Worked in your timeline");
          if (acts.length && window.SCEShell) {
            reply.el.id = reply.el.id || "reply-" + Date.now().toString(36);
            SCEShell.hist.chat({ title: "Chat: " + String(label || prompt).replace(/\s+/g, " ").slice(0, 70), tool: null, provider: by, steps: acts, start: sentAt, domId: reply.el.id });
          }
        }
        currentReply = null;
        setBusy(false);
        setMood("done", result.provider === "gemini" ? "Done (Gemini)" : result.provider === "chatgpt" ? "Done (ChatGPT)" : "Done");
        showAccount(result.provider);
        if (onComplete) onComplete(result.text || text, result);
      },
      onError: function (err) {
        reply.el.classList.remove("working");
        if (!text || hidden) reply.el.remove();
        currentReply = null;
        // softFail: the caller carries on without this reply (a step that only makes the result better).
        if (options && options.softFail && err.message !== "Stopped.") {
          setBusy(false);
          return options.softFail(err);
        }
        if (SCEClaude.isLimitError(err) && !(options && options.onFail)) {
          // Not a bug: Claude is out of usage for now. Carry on by itself when it resets.
          endJob("fail", "Usage limit");
          setBusy(false);
          setMood("idle", "Waiting for Claude's limit to reset");
          return retryWhenLifted(err, label ? "your message" : "this", function () { send(prompt, null, options, onComplete); });
        }
        var note = addNote(err.message, err.message === "Stopped." ? "" : "error");
        if (err.signedOut) {
          var signIn = el("button", "btn small primary", /ChatGPT/.test(err.message) ? "Sign in to ChatGPT" : "Sign in to Claude");
          signIn.type = "button";
          signIn.style.marginTop = "8px";
          signIn.addEventListener("click", function () { accountEl.click(); });
          note.appendChild(el("div", "", "")).appendChild(signIn);
          showAccount();
        }
        endJob("fail", err.message === "Stopped." ? "Stopped" : "Didn't finish");
        setBusy(false);
        setMood(err.message === "Stopped." ? "idle" : "error", err.message === "Stopped." ? "Stopped" : "Something went wrong");
        if (options && options.onFail) options.onFail(err);
      }
    }, options);
  }

  // ---------- timeline tools (chat control) ----------
  var TOOL_TEXT = {
    get_timeline: function () { return "Reading the timeline"; },
    get_clips: function () { return "Reading every clip"; },
    get_transcript: function () { return "Reading the transcript"; },
    listen_to_footage: function (a) {
      return "Listening to " + path.basename(String(a.path)) + (Number(a.end) > 0 ? " " + clock(Number(a.start) || 0) + "–" + clock(Number(a.end)) : "");
    },
    set_playhead: function (a) { return "Playhead to " + clock(Number(a.seconds)); },
    add_markers: function (a) { var n = (a.markers || []).length; return "Adding " + n + " marker" + (n === 1 ? "" : "s"); },
    ripple_delete: function (a) {
      var r = a.ranges || [];
      var total = r.reduce(function (s, x) { return s + (x.end - x.start); }, 0);
      return "Cutting " + r.length + " range" + (r.length === 1 ? "" : "s") + " (" + total.toFixed(1) + "s)";
    },
    razor: function (a) { return "Razor at " + clock(Number(a.seconds)); },
    set_track: function (a) {
      var parts = [];
      if (typeof a.mute === "boolean") parts.push(a.mute ? "mute" : "unmute");
      if (typeof a.lock === "boolean") parts.push(a.lock ? "lock" : "unlock");
      return parts.join(" + ").replace(/^./, function (c) { return c.toUpperCase(); }) + " " + a.track;
    },
    set_clip_volume: function (a) { return "Volume " + a.db + " dB on " + a.track + " at " + clock(Number(a.seconds)); },
    place_media: function (a) { return "Placing " + path.basename(String(a.path)) + " on " + a.track + " at " + clock(Number(a.seconds)); },
    list_sequences: function () { return "Listing sequences"; },
    open_sequence: function () { return "Opening a sequence"; },
    duplicate_sequence: function () { return "Duplicating the sequence"; },
    run_script: function () { return "Custom script, waiting for your OK"; },
    look_at_footage: function (a) { return "Watching " + path.basename(String(a.path)); },
    look_at_timeline: function (a) {
      return "Watching the edit" + (Number(a.end) > 0 ? " " + clock(Number(a.start) || 0) + "–" + clock(Number(a.end)) : "");
    },
    new_edit_sequence: function () { return "Making a new sequence for the edit"; },
    place_clip: function (a) {
      return "Placing " + path.basename(String(a.path)) + (typeof a.in === "number" && typeof a.out === "number" ? " (" + (a.out - a.in).toFixed(1) + "s)" : "") +
        " on " + a.track + " at " + clock(Number(a.seconds));
    },
    remove_clip: function (a) { return "Removing the clip on " + a.track + " at " + clock(Number(a.seconds)); },
    switch_angle: function (a) { return "Camera " + a.camera + " from " + clock(Number(a.start) || 0) + " to " + clock(Number(a.end) || 0); },
    download_to_project: function (a) { return "Downloading “" + a.name + "”"; },
    music_ducking: function (a) { return "Ducking the music under your voice" + (a.strength ? " (" + a.strength + ")" : ""); },
    smooth_music_ending: function () { return "Smooth music ending"; },
    add_captions: function () { return "Captions after the edit"; },
    music_beats: function (a) { return "Finding the beat of " + path.basename(String(a.path)); },
    add_zoom: function (a) { return "Adding a slow zoom on " + a.track + " at " + clock(Number(a.seconds) || 0); },
    add_effect: function (a) { return "Adding " + (a.name || "an effect") + " on " + a.track + " at " + clock(Number(a.seconds) || 0); },
    add_transition: function (a) { return "Adding a " + (a.name || "Cross Dissolve") + " on " + a.track + " at " + clock(Number(a.seconds) || 0); },
    project_clips: function (a) { return a && a.words ? "Looking for clips that show “" + String(a.words).slice(0, 40) + "”" : "Looking through every clip in the project"; }
  };

  var EDITS = /^(ripple_delete|razor|place_clip|place_media|remove_clip|add_markers|set_clip_volume|set_track|add_zoom|add_effect|add_transition|add_captions|new_edit_sequence|duplicate_sequence)$/;
  var editsRun = 0;   // timeline edits so far: a reply that did edit isn't logged as "couldn't"

  function onToolRun(name, args) {
    if (EDITS.test(name)) editsRun++;
    addActivity((TOOL_TEXT[name] || function () { return name; })(args));
    feProgress(name, args);
    if (EDITS.test(name)) setMood("cutting", "Editing…");
    else if (name === "look_at_footage" || name === "look_at_timeline") setMood("thinking", "Watching the footage…");
    else if (name === "get_transcript") setMood("listening", "Listening to your timeline…");
    else if (name === "listen_to_footage") setMood("listening", "Listening to " + path.basename(String(args.path)) + "…");
    else if (name !== "run_script") setMood("thinking", "Working in your timeline…");
  }

  function approveScript(code, explanation) {
    setMood("thinking", "Waiting for your OK…");
    if (window.SCESadi) SCESadi.setMood("attention");
    return new Promise(function (resolve) {
      var c = card("Custom script", "needs your OK");
      c.el.appendChild(el("div", "explain", explanation || "Claude wants to run this script in Premiere."));
      c.el.appendChild(el("pre", "code-box", code));
      var foot = el("div", "card-foot");
      var run = el("button", "btn primary", "Run it");
      var no = el("button", "btn", "Don't run");
      foot.appendChild(run);
      foot.appendChild(no);
      c.el.appendChild(foot);
      function finish(ok) {
        c.el.classList.add("done");
        c.meta.textContent = ok ? "approved" : "declined";
        resolve(ok);
      }
      run.addEventListener("click", function () { finish(true); });
      no.addEventListener("click", function () { finish(false); });
      append(c.el);
    });
  }

  // Full edit downloads: next to the project, in Music or SFX. Resolves with the local file.
  function downloadToProject(url, name, kind) {
    if (!/^https?:\/\//i.test(url)) return Promise.reject(new Error("That is not a download link: " + String(url).slice(0, 80)));
    return evalHost("sce_getHostInfo()").then(function (info) {
      var base = info.projectPath ? path.dirname(info.projectPath) : path.join(require("os").homedir(), "Music", "Sadek Editor");
      var dir = path.join(base, kind === "sfx" ? "SFX" : "Music");
      fs.mkdirSync(dir, { recursive: true });
      var safe = String(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 100) || "download";
      return SCEMusic._internal.fetchFile(url, path.join(dir, safe), function () {});
    });
  }

  // ---------- style watcher ----------
  // Learns how he edits while he works, with no AI and almost no load: every few seconds one tiny
  // fingerprint of the open sequence (clip counts and lengths). Only when it has changed and then
  // stayed the same for a tick (he paused) is the sequence read once and turned into numbers.
  // Nothing runs while a tool of the panel is working. The first time a project is opened, its
  // existing sequences are read once, one every couple of seconds, to learn from finished videos.
  var WATCH_MS = 5000;
  var watchState = { on: localStorage.getItem("sce-watch") !== "off", last: null, pending: null, scan: null, timer: null };
  var learnEl = $("learn");

  function paintLearning() {
    if (!learnEl) return;
    var sum = SCEStyle.summary();
    var label = learnEl.querySelector(".label");
    learnEl.classList.toggle("off", !watchState.on);
    learnEl.classList.toggle("scanning", !!watchState.scan);
    if (!watchState.on) label.textContent = "Paused";
    else if (watchState.scan) label.textContent = "Learning " + watchState.scan.done + "/" + watchState.scan.total;
    else label.textContent = "Learning" + (sum.sequences ? " · " + sum.sequences : "");
    learnEl.title = watchState.on
      ? "Watching how you edit (no AI, nothing slows down). Learned from " + sum.sequences + " sequence" + (sum.sequences === 1 ? "" : "s") +
        (sum.lessons ? " and " + sum.lessons + " of your fixes to Full edits" : "") + ". Click to see what it learned."
      : "Not watching. Click to see what it learned and turn it back on.";
  }

  function watchTick() {
    if (!watchState.on || busy || job || feRun || watchState.scan) return;
    evalHost("sce_watchSig()").then(function (r) {
      if (!r || !r.id) return;
      if (watchState.pending && watchState.pending.id === r.id && watchState.pending.sig === r.sig) {
        watchState.pending = null;
        watchState.last = r.sig;
        if (busy || job || feRun) return;
        return evalHost("sce_getSequenceInfo()").then(function (info) {
          if (info.id !== r.id) return;
          var o = SCEStyle.observe(info);
          if (o && o.lesson && !watchState.toldLesson) {
            watchState.toldLesson = true;
            addProgress("Learned from your changes to the Full edit: you " + o.lesson + ". The next Full edit does it your way.");
          }
          learnChoices(info, "");
          learnEl && learnEl.classList.add("blink");
          setTimeout(function () { learnEl && learnEl.classList.remove("blink"); }, 900);
          paintLearning();
        });
      }
      if (watchState.seen && r.sig !== watchState.seen.sig) maybeBubble(watchState.seen, r);
      watchState.seen = r;
      if (r.sig !== watchState.last) watchState.pending = r;
    }).catch(function () { /* Premiere busy or no project: try again next tick */ });
  }

  // The words of a sequence from a transcript it already has (never listens), in timeline time.
  function wordsForSeq(info) {
    var saved = analysis && analysis.sequence && analysis.sequence.id === info.id ? analysis : known[info.id];
    if (!saved) { try { saved = JSON.parse(fs.readFileSync(knownFile(info.id), "utf8")); } catch (e) { saved = null; } }
    if (!saved) return null;
    try {
      var fit = fitToTimeline(saved, info);
      return fit && fit.words && fit.words.length ? fit.words : null;
    } catch (e) { return null; }
  }

  // His choices (shots under words, effects, zooms, text, music level, cut timing, his changes to a
  // Full edit) from the same settled snapshot. One more cheap read of the timeline; no AI.
  function learnChoices(info, byId) {
    if (!window.SCELearn) return Promise.resolve();
    return evalHost("sce_finishingInfo(" + JSON.stringify(byId || "") + ")").then(function (f) { return f; }, function () { return null; })
      .then(function (finish) {
        var r = SCELearn.observe(info, finish, wordsForSeq(info));
        if (r && r.changes && r.changes.length && !byId) {
          var line = r.changes.slice(0, 2).join("; ");
          if (watchState.toldChange !== info.id) {   // once per Full edit, not after every change
            watchState.toldChange = info.id;
            addProgress("Saw what you changed in the Full edit: you " + line + ". The next one picks shots your way.");
          }
        }
      }).catch(function () { /* learning is a bonus */ });
  }

  // Reads every sequence in the project once (finished videos teach the most).
  function scanProject(force) {
    if (watchState.scan) return;
    var projectPath;
    evalHost("sce_getHostInfo()").then(function (h) {
      projectPath = h.projectPath;
      if (!projectPath || (!force && SCEStyle.scanned(projectPath))) return null;
      return evalHost("sce_listSequences()");
    }).then(function (list) {
      if (!list || !list.length) return;
      watchState.scan = { done: 0, total: list.length };
      paintLearning();
      var learned = 0;
      function next(i) {
        if (i >= list.length || !watchState.on) {
          watchState.scan = null;
          SCEStyle.markScanned(projectPath, learned);
          paintLearning();
          if (learned) addProgress("Learned your style from " + learned + " sequence" + (learned === 1 ? "" : "s") + " in this project. Full edit uses it from now on.");
          return;
        }
        if (busy || job || feRun) return setTimeout(function () { next(i); }, 5000);   // wait for the tool to finish
        evalHost("sce_sequenceInfoById(" + JSON.stringify(list[i].id) + ")").then(function (info) {
          if (SCEStyle.observe(info, { scan: true })) learned++;
          return learnChoices(info, info.id);
        }, function () {}).then(function () {
          watchState.scan.done = i + 1;
          paintLearning();
          setTimeout(function () { next(i + 1); }, 1500);
        });
      }
      next(0);
    }).catch(function () { watchState.scan = null; paintLearning(); });
  }

  // ---------- "I'm watching you" bubble ----------
  // A small window outside Premiere (overlay/watcher-overlay.ps1): always on top, clicks pass
  // through it, never takes focus, shows in the screen corner farthest from the mouse. It pops up
  // now and then while he edits, with a line about what he just did.
  var BUBBLE_GAP_MS = 70000;
  var BUBBLE_LINES = {
    cut: ["Snip. I saw that.", "Clean cut. Writing that down.", "Another cut? Ruthless. I respect it.",
      "That cut was cold. Noted.", "Razor-sharp. Literally.", "Cut on the beat? Taking notes."],
    remove: ["Gone. Like it never happened.", "Deleting the evidence, I see.", "Bye bye, clip. Lesson learned.",
      "Brutal. The video is better for it.", "If it doesn't serve the story, it goes. Noted."],
    trim: ["Frame-perfect trim. Show-off.", "A trim! Into the notebook it goes.", "Tighter. I like where this is going.",
      "Two frames shorter. I felt that.", "Shaving frames like a barber."],
    add: ["Ooh, new clip. Good choice.", "B-roll incoming. I'm studying this.", "That shot fits. How did you know?",
      "Adding layers. I see the vision."],
    any: ["I'm watching you.", "Don't mind me. Just learning everything.", "Your style is going in the vault.",
      "Studying the master. Carry on.", "Every edit makes me smarter. Keep going.", "Pretend I'm not here.",
      "Professional editor at work. Quiet, please.", "Learning your secrets, one cut at a time."],
    sequence: ["New sequence? Ooh, what are we making?", "Switching it up. I'm right behind you."]
  };
  var bubble = { proc: null, lastAt: 0, used: {}, shown: 0 };

  function bubbleOn() { return watchState.on && localStorage.getItem("sce-bubble") !== "off"; }

  function bubbleProc() {
    if (bubble.proc && bubble.proc.exitCode === null && !bubble.proc.killed) return bubble.proc;
    var panelDir = path.dirname(decodeURIComponent(window.location.pathname).replace(/^\/([A-Za-z]:)/, "$1"));
    var script = path.join(panelDir, "overlay", "watcher-overlay.ps1");
    if (!fs.existsSync(script)) return null;
    try {
      bubble.proc = require("child_process").spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-STA", "-WindowStyle", "Hidden", "-File", script],
        { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
      bubble.proc.on("error", function () { bubble.proc = null; });
      bubble.proc.on("exit", function () { bubble.proc = null; });
    } catch (e) { bubble.proc = null; }
    return bubble.proc;
  }

  function pickLine(kind) {
    var list = BUBBLE_LINES[kind] || BUBBLE_LINES.any;
    var fresh = list.filter(function (l) { return !bubble.used[l]; });
    if (!fresh.length) { list.forEach(function (l) { delete bubble.used[l]; }); fresh = list; }
    var line = fresh[Math.floor(Math.random() * fresh.length)];
    bubble.used[line] = true;
    return line;
  }

  function showBubble(text, force) {
    if (!bubbleOn() && !force) return;
    var p = bubbleProc();
    if (!p) return;
    bubble.lastAt = Date.now();
    bubble.shown++;
    try { p.stdin.write(JSON.stringify({ text: text }) + "\n", "utf8"); } catch (e) { /* closed: restarts next time */ }
  }

  // What changed between two fingerprints (sce_watchSig): "cut", "remove", "trim" or "add".
  function editKind(before, after) {
    if (!before || before.id !== after.id) return before ? "sequence" : null;
    function counts(sig) { return sig.split("|").slice(2).map(function (p) { return Number(p.split(":")[0]) || 0; }); }
    var a = counts(before.sig), b = counts(after.sig);
    var na = a.reduce(function (x, y) { return x + y; }, 0), nb = b.reduce(function (x, y) { return x + y; }, 0);
    if (nb > na) {
      // More clips on the same tracks with the same total length: a razor cut; otherwise a new clip.
      return b.length === a.length && before.sig.split("|")[1] === after.sig.split("|")[1] ? "cut" : "add";
    }
    if (nb < na) return "remove";
    return "trim";
  }

  // Called by the watcher whenever the fingerprint changes.
  function maybeBubble(before, after) {
    if (!bubbleOn() || busy || job || feRun) return;
    var kind = editKind(before, after);
    if (!kind) return;
    var now = Date.now();
    var first = bubble.shown === 0;
    var sum = SCEStyle.summary();
    if (!first && sum.edits > 0 && sum.edits % 25 === 0 && bubble.milestone !== sum.edits) {
      bubble.milestone = sum.edits;
      return showBubble("That's " + sum.edits + " edits I've learned from. You're making me dangerous.");
    }
    if (!first && now - bubble.lastAt < BUBBLE_GAP_MS) return;
    if (!first && Math.random() < 0.35) return;   // not every time: keep it a surprise
    showBubble(pickLine(Math.random() < 0.75 ? kind : "any"));
  }

  window.addEventListener("unload", function () {
    if (bubble.proc) { try { bubble.proc.stdin.end(); bubble.proc.kill(); } catch (e) { /* gone */ } }
  });

  function startWatching() {
    clearInterval(watchState.timer);
    paintLearning();
    if (!watchState.on) return;
    watchState.timer = setInterval(watchTick, WATCH_MS);
    setTimeout(scanProject, 20000);   // after the panel has settled
  }

  function showLearning() {
    var sum = SCEStyle.summary();
    var seqCount = Math.max(sum.sequences, window.SCELearn ? SCELearn.summary().sequences : 0);
    var c = card("What I've learned about your editing", seqCount + " sequence" + (seqCount === 1 ? "" : "s"));
    var body = el("div", "learn-body");
    var any = false;
    function head(t) { body.appendChild(el("div", "learn-sub", t)); }
    function line(t) { any = true; body.appendChild(el("div", "learn-line", t)); }
    // A line he can remove: it stops being used by Full edit from then on.
    function forgettable(t, onForget, title) {
      any = true;
      var row = el("div", "learn-line learn-row");
      row.appendChild(el("span", "learn-t", t));
      if (title) row.title = title;
      var x = el("button", "learn-x", "✕");
      x.type = "button";
      x.title = "Forget this";
      x.setAttribute("aria-label", "Forget: " + t);
      x.addEventListener("click", function () {
        onForget();
        row.classList.add("gone");
        setTimeout(function () { row.remove(); }, 220);
      });
      row.appendChild(x);
      body.appendChild(row);
    }

    // His numbers (pace, B-roll, cuts): the head of the style profile, up to the lessons.
    var text = SCEStyle.profile().replace(/^\s+/, "");
    var numbers = [];
    if (text) {
      text.split("\n").slice(1).some(function (l) {
        if (/^(After your past|On other kinds)/.test(l)) return true;
        numbers.push(l.replace(/^- /, "").replace(/^WHERE HE TOOK YOUR PAST (\w+ )?FULL EDITS \(aim for this from the start\): /, "Where you take Full edits: "));
        return false;
      });
    }
    if (numbers.length) { head("How you edit"); numbers.forEach(line); }

    var taste = window.SCELearn ? SCELearn.summary() : null;
    var lessonList = SCEStyle.lessons();
    var changes = taste ? taste.changes : [];
    if (lessonList.length || changes.length) {
      head("What you fix in Full edits");
      lessonList.slice(0, 8).forEach(function (l) {
        forgettable("You " + l.lesson + ".", function () { SCEStyle.forget(l.id); }, l.kind + " · " + l.name);
      });
      changes.slice(0, 4).forEach(function (b) {
        b.lines.slice(0, 5).forEach(function (t) {
          forgettable("You " + t + ".", function () { SCELearn.forget("ch", t); }, b.kind + " · " + b.name);
        });
      });
    }
    if (taste && taste.examples.length) {
      head("Shots you put under words");
      taste.examples.slice(0, 12).forEach(function (e) {
        forgettable("“" + e.said + "” → " + (e.shot ? e.shot.replace(/\.$/, "") : e.file), function () { SCELearn.forget("ex", e.said + "|" + e.file); },
          e.file + " · " + e.len + "s" + (e.from ? " · in " + e.from : "") + (e.fix ? " · you put it in when fixing a Full edit" : ""));
      });
    }
    if (taste && taste.finishing) {
      var f = taste.finishing;
      head("How you finish (" + f.videos + " video" + (f.videos === 1 ? "" : "s") + ")");
      if (f.zoomShare) line("Zooms on about " + f.zoomShare + "% of shots" + (f.moveShare ? ", moves on " + f.moveShare + "%" : "") + ".");
      if (f.graphicsVideos) line("Text or graphics in " + f.graphicsVideos + " of " + f.videos + ".");
      if (f.transitionVideos) line("Transitions in " + f.transitionVideos + " of " + f.videos + ".");
      f.fx.forEach(function (x) {
        forgettable(x.name + " (" + x.videos + " video" + (x.videos === 1 ? "" : "s") + ")", function () { SCELearn.forget("fx", x.name); });
      });
    }
    if (taste && taste.cuts) {
      head("Where you cut");
      line("About " + taste.cuts.after + "s after the last word, " + taste.cuts.before + "s before the next (" + taste.cuts.n + " cuts).");
    }
    if (taste && (taste.music.names.length || taste.music.db !== null)) {
      head("Music you keep" + (taste.music.db !== null ? " · about " + taste.music.db + " dB" : ""));
      taste.music.names.slice(0, 6).forEach(function (n) {
        forgettable(n, function () { SCELearn.forget("mu", n); });
      });
    }
    if (!any) line("Nothing yet. Edit as usual: after each pause I take one quick look at your timeline. Full edit uses what I learn.");
    else body.appendChild(el("div", "learn-foot", "✕ removes a line for good: Full edit stops using it."));
    c.el.appendChild(body);
    var foot = el("div", "card-foot");
    var toggle = el("button", "btn" + (watchState.on ? "" : " primary"), watchState.on ? "Pause watching" : "Start watching");
    toggle.type = "button";
    toggle.addEventListener("click", function () {
      watchState.on = !watchState.on;
      localStorage.setItem("sce-watch", watchState.on ? "on" : "off");
      toggle.textContent = watchState.on ? "Pause watching" : "Start watching";
      toggle.classList.toggle("primary", !watchState.on);
      startWatching();
    });
    var pop = el("button", "btn", "Pop-ups: " + (localStorage.getItem("sce-bubble") !== "off" ? "on" : "off"));
    pop.type = "button";
    pop.title = "The little “I'm watching you” bubble that shows in a corner while you edit";
    pop.addEventListener("click", function () {
      var on = localStorage.getItem("sce-bubble") === "off";
      localStorage.setItem("sce-bubble", on ? "on" : "off");
      pop.textContent = "Pop-ups: " + (on ? "on" : "off");
      if (on) showBubble("I'm back. And I'm watching you.", true);
    });
    foot.appendChild(pop);
    var rescan = el("button", "btn", "Learn from this project");
    rescan.type = "button";
    rescan.addEventListener("click", function () { rescan.disabled = true; scanProject(true); });
    foot.appendChild(toggle);
    foot.appendChild(rescan);
    c.el.appendChild(foot);
    append(c.el);
  }
  if (learnEl) learnEl.addEventListener("click", showLearning);

  // The project_clips tool: every clip in the project with what it shows (from the catalogue).
  // a: { words, bins, watch }. Without watch it never calls Claude: unwatched clips say so.
  function projectClips(a) {
    var items;
    return Promise.all([
      evalHost("sce_getSequenceInfo()").catch(function () { return null; }),
      evalHost("sce_projectMedia()").catch(function () { return { media: [] }; })
    ]).then(function (r) {
      items = SCECatalog.mergeItems(r[0] ? SCEFullEdit.inventory(r[0]) : [], r[1].media || []);
      if (a.bins && a.bins.length) items = SCECatalog.inBins(items, a.bins);
      if (a.watch) {
        return SCECatalog.build(items, { sheetDir: path.join(SCEClaude.TEMP_DIR, "sheets"), ask: feAsk, stopped: function () { return false; } })
          .catch(function () { /* the ones it watched are kept */ });
      }
      items.forEach(function (it) { it.seen = SCECatalog.seenOf(it.path); });
    }).then(function () {
      var shown = items;
      var stem = SCECatalog._internal.stem;
      var want = String(a.words || "").toLowerCase().split(/[^a-z0-9؀-ۿ]+/).map(stem).filter(function (w) { return w.length >= 3; });
      if (want.length) {
        shown = items.filter(function (it) {
          if (!it.seen) return false;
          var bag = (it.seen.things.join(" ") + " " + (it.seen.ideas || []).join(" ") + " " + it.seen.what + " " +
            it.seen.moments.map(function (m) { return m.what; }).join(" ") + " " + it.name).toLowerCase().split(/[^a-z0-9؀-ۿ]+/).map(stem);
          return want.some(function (w) { return bag.indexOf(w) !== -1; });
        });
      }
      var unseen = items.filter(function (it) { return !it.seen; }).length;
      return { clips: shown.length, of: items.length, notWatched: unseen,
        catalog: SCECatalog.toPrompt(shown.slice(0, 120)) + (shown.length > 120 ? "\n(" + (shown.length - 120) + " more: narrow it with words or bins)" : "") };
    });
  }

  function startTools() {
    var hooks = {
      getTranscript: analysisForActiveSequence,
      approveScript: approveScript,
      onTool: onToolRun,
      extractRanges: function (id, ranges, onStep) { return SCERoughCut.extractRanges(cs, id, ranges, onStep); },
      sheetDir: function () { return path.join(SCEClaude.TEMP_DIR, "sheets"); },
      listenToFootage: function (a) {
        return SCEListen.listenToFootage(a, SCEClaude.loadSettings(), SCEClaude.TEMP_DIR, SCEFullEdit._internal.probe);
      },
      downloadFile: downloadToProject,
      autoDuck: function (strength) { return autoDuck(strength); },
      autoEnding: function () { return autoEnding(); },
      projectClips: projectClips,
      cameras: function () { return (feRun && feRun.cameras) || camMapFor("last"); },
      queueCaptions: function (lang) {
        if (feRun) { feRun.captions = lang; return Promise.resolve({ queued: true, note: "Captions will be made as soon as you finish." }); }
        setTimeout(function () { if (!busy && !job) captions(lang); }, 300);
        return Promise.resolve({ started: true });
      }
    };
    // Gemini calls the same timeline tools directly (function calling), no MCP bridge needed.
    var handlers = SCETools.createHandlers(cs, hooks);
    claude.setGeminiTools({
      declarations: SCETools.TOOLS,
      call: function (name, args) {
        if (!handlers[name]) throw new Error("Unknown tool " + name);
        onToolRun(name, args);
        return handlers[name](args);
      }
    });
    if (claude.mode() !== "cli") return;
    SCETools.start(cs, hooks, SCEClaude.TEMP_DIR).then(function (cfg) {
      tools = cfg;
      if (!cfg) addNote("Install Node.js (nodejs.org) to edit your timeline from chat. Everything on the Tools page still works.");
    }).catch(function (err) {
      addNote("Timeline tools couldn't start: " + err.message, "error");
    });
  }

  // ---------- analysis ----------
  // "ar" -> "Arabic", so he sees at once when it heard the wrong language. Empty when unknown.
  function heardIn(code) {
    return { ar: "Arabic", mix: "Arabic and English", en: "English", fr: "French", es: "Spanish", tr: "Turkish", ur: "Urdu" }[code] || "";
  }

  // Rough cut, Music and chat only need the words and the silences.
  function runAnalysis() {
    var line = addProgress("Listening to your timeline…");
    setMood("listening", "Listening to your timeline…");
    var layout = null;
    // The clips as they are when the audio is exported, so later edits can be followed.
    return evalHost("sce_getSequenceInfo()").then(function (seq) { layout = SCERoughCut.audioLayout(seq); }, function () {}).then(function () {
      return SCEAnalyze.analyzeSequence(cs, SCEClaude.loadSettings(), SCEClaude.TEMP_DIR, stepper(line));
    }).then(function (r) {
      if (layout) r.layout = layout;
      analysis = remember(r);
      if (r.note) addNote(r.note);
      line.textContent = "Listened to “" + r.sequence.name + "” in " + r.seconds.toFixed(1) + "s" + (r.cachedAudio ? " (audio reused)" : "") + ": " +
        r.words.length + " words" + (heardIn(r.language) ? " in " + heardIn(r.language) : "") + ", " + r.silences.length + " silences.";
      return r;
    }).catch(function (err) {
      line.remove();
      throw err;
    });
  }

  // Transcripts per sequence: the ones heard this session, plus the ones Rough cut carried over to
  // the sequence it made, saved on disk so a restart doesn't transcribe again. Each keeps the audio
  // clips it was heard from; when he trims, moves or deletes clips the words move with them
  // (SCERoughCut.followEdits) and only new, never-heard speech audio means listening again.
  var known = {};
  var KNOWN_DIR = path.join(process.env.LOCALAPPDATA || require("os").tmpdir(), "SadekClaudeEditor", "cache", "sequences");

  function knownFile(id) { return path.join(KNOWN_DIR, String(id).replace(/[^\w-]/g, "_") + ".json"); }

  function save(a) {
    try {
      fs.mkdirSync(KNOWN_DIR, { recursive: true });
      fs.writeFileSync(knownFile(a.sequence.id), JSON.stringify(a));
    } catch (e) { /* only costs a transcription later */ }
  }

  function remember(a) {
    if (!a || !a.sequence) return a;
    if (a.words && !a.segments && SCEAnalyze._internal) a.segments = SCEAnalyze._internal.buildSegments(a.words);
    known[a.sequence.id] = a;
    save(a);
    // A transcript Rough cut carried over: note its clips now, before he touches the new sequence.
    if (!a.layout) {
      evalHost("sce_getSequenceInfo()").then(function (seq) {
        if (seq.id !== a.sequence.id || a.layout) return;
        a.layout = SCERoughCut.audioLayout(seq);
        save(a);
      }, function () {});
    }
    return a;
  }

  // The saved transcript, made to fit the timeline as it is now, or null when it has to be heard again.
  function fitToTimeline(saved, seq) {
    var R = SCERoughCut;
    // Before 1.39 the whisper stand-in always expected English, so Arabic came out as made-up English.
    if (/Using whisper for now/.test(saved.note || "") && !saved.language) return null;
    // Before 1.22 a Rough cut copy kept the ORIGINAL sequence's clip layout, so its words were
    // moved through the wrong clips. A layout that runs past its own sequence is one of those.
    if (saved.layout && saved.layout.some(function (c) { return c.end > saved.sequence.duration + 0.5; })) return null;
    if (!saved.layout || !saved.layout.length) {
      // Saved before clips were tracked: only trusted while the length is the same.
      if (Math.abs(seq.duration - saved.sequence.duration) > 1.5 / (seq.fps || 30)) return null;
      saved.layout = R.audioLayout(seq);
      save(saved);
      return saved;
    }
    if (R.sameLayout(saved.layout, R.audioLayout(seq))) {
      saved.sequence.duration = seq.duration;
      saved.followedEdits = false;
      return saved;
    }
    var moved = R.followEdits(saved, saved.layout, seq);
    if (moved) {
      save(moved);
      if (saved.carriedFrom) learnCutsHeMade(saved, moved);
    }
    return moved;
  }

  // After a rough cut, lines he deleted himself are ones the cut missed: each run of 3+ gone words
  // is remembered, so the next rough cut cuts lines like them.
  function learnCutsHeMade(before, after) {
    if (after.words.length >= before.words.length) return;
    var runs = [], run = [];
    // Words are matched in order: a word is gone when the moved transcript has none of it left.
    var i = 0;
    before.words.forEach(function (w) {
      var a = after.words[i];
      if (a && a.text === w.text) { i++; if (run.length) { runs.push(run); run = []; } }
      else run.push(w);
    });
    if (run.length) runs.push(run);
    if (i !== after.words.length) return;   // clips were moved around, not just cut: nothing sure to learn
    var lines = runs.filter(function (r) { return r.length >= 3; }).map(function (r) {
      return { how: "cut", text: r.map(function (w) { return w.text; }).join(" ").slice(0, 200) };
    });
    var n = SCEMemory.learnFixes(lines.slice(0, 8), before.sequence.name);
    if (n) addProgress("Saw you cut " + n + " more line" + (n === 1 ? "" : "s") + " after the rough cut. I'll cut lines like " + (n === 1 ? "that" : "those") + " next time.");
  }

  // Never listens: the transcript for the open sequence if one fits the timeline, else null.
  function knownAnalysis() {
    return evalHost("sce_getHostInfo()").then(function (info) {
      if (!info.activeSequenceId) throw new Error("Open a sequence in the timeline first.");
      var saved = analysis && analysis.sequence.id === info.activeSequenceId ? analysis : known[info.activeSequenceId];
      if (!saved) { try { saved = JSON.parse(fs.readFileSync(knownFile(info.activeSequenceId), "utf8")); } catch (e) { saved = null; } }
      if (!saved) return null;
      return evalHost("sce_getSequenceInfo()").then(function (seq) {
        var fit = fitToTimeline(saved, seq);
        if (!fit) return null;
        fit.sequence.name = seq.name;
        analysis = fit;
        known[seq.id] = fit;
        return fit;
      });
    });
  }

  function analysisForActiveSequence() {
    var already = analysis;
    return knownAnalysis().then(function (fit) {
      if (!fit) return runAnalysis();
      if (fit !== already) {
        addProgress("Using the transcript I already have for “" + fit.sequence.name + "”" +
          (fit.followedEdits ? " (moved along with your edits, nothing to listen to again)" : fit.carriedFrom ? " (carried over from the Rough cut)" : "") + ".");
      }
      return fit;
    });
  }

  // ---------- generic selectable list card ----------
  // rows: [{ node builder }]; returns { el, boxes, selected(), done(text) }
  function selectableCard(title, items, buildRow, summary, actions) {
    var c = card(title, "");
    var rowsEl = el("div", "card-rows");
    c.el.appendChild(rowsEl);
    var boxes = items.map(function (item, i) {
      var row = el("label", "row");
      var box = document.createElement("input");
      box.type = "checkbox";
      box.checked = item.checked !== false;
      row.appendChild(box);
      buildRow(row, item, i);
      box.addEventListener("change", update);
      rowsEl.appendChild(row);
      return box;
    });
    if (!items.length) rowsEl.appendChild(el("div", "result", "Nothing here. All good."));

    function selected() { return items.filter(function (it, i) { return boxes[i].checked; }); }
    function update() {
      boxes.forEach(function (b) { b.parentNode.classList.toggle("off", !b.checked); });
      c.meta.textContent = summary(selected());
      actionBtns.forEach(function (b) { if (b.needsSelection) b.disabled = !selected().length; });
    }

    var foot = el("div", "card-foot");
    var actionBtns = actions.map(function (a) {
      var b = el("button", "btn" + (a.primary ? " primary" : ""), a.label);
      b.type = "button";
      b.needsSelection = !!a.needsSelection;
      b.addEventListener("click", function () { a.run(selected()); });
      foot.appendChild(b);
      return b;
    });
    c.el.appendChild(foot);
    var resultEl = el("div", "result");

    function done(text) {
      c.el.classList.add("done");
      boxes.forEach(function (b) { b.disabled = true; });
      resultEl.textContent = text;
      if (!resultEl.parentNode) c.el.appendChild(resultEl);
    }

    append(c.el);
    update();
    return { el: c.el, boxes: boxes, items: items, selected: selected, done: done, update: update, result: resultEl };
  }

  function timeLink(seconds, text) {
    var a = el("a", "ts time", text || clock(seconds));
    a.addEventListener("click", function (e) { e.preventDefault(); e.stopPropagation(); jump(seconds); });
    return a;
  }

  // ---------- rough cut ----------
  function roughCut() {
    if (busy || job) return;
    setBusy(true, "rough-cut");
    var mode;
    askChoice("What kind of video is this?", [
      // His rule (2026-12-11): interviews always keep the questions. Guest-only stays, last, for
      // the rare time he asks for it by name.
      { label: "Talking head: keep only the main person", value: "solo" },
      { label: "Interview: keep the questions", value: "qa" },
      { label: "Food: top view, fast ASMR cuts", value: "food" },
      { label: "Interview, guest only (cuts every question)", value: "interview" }
    ]).then(function (m) {
      mode = m;
      if (mode === "food") return null;
      return sequenceMinutes();
    }).then(function (minutes) {
      if (mode === "food") return foodCut();
      startJob("rough-cut", "Rough cut", listenStages().concat(stages(["understand"].concat(mode === "solo" ? ["voices", "retakes", "plan"] : mode === "qa" ? ["retakes", "plan"] : ["interviewer", "retakes", "plan"]))), minutes);
      return analysisForActiveSequence();
    }).then(function (a) {
      if (mode === "food") return null;
      // First the whole video, so every cut follows what it is: an emotional piece is cut slowly.
      return understandVideo(a).then(function (brief) {
        if (brief && mode === "qa") brief.keepQuestions = true;
        return (mode === "solo" ? mainPersonOnly(a) : mode === "qa" ? bothPeople(a) : guestOnly(a)).then(function (who) {
          // Code finds the repeated lines first; the AI then reads only what's left, for reworded ones.
          job.enter("retakes");
          var retakes = SCERoughCut.retakeCuts(who.focus.words);
          var left = SCERoughCut.focus(who.focus, who.focus.words.map(function (w, i) { return !retakes.words[i]; }));
          var pace = brief ? brief.pace : "balanced";
          var moments = brief ? brief.keyMoments : [];
          var local = SCERoughCut.localCuts(left, pace, moments);
          if (retakes.cuts.length) addProgress("Found " + retakes.cuts.length + " earlier takes to drop. Keeping the last take of each line.");
          job.enter("plan");
          return planCuts(left, local, "Rough cut “" + a.sequence.name + "”", brief).then(function (aiCuts) {
            if (aiCuts === null) addNote("Couldn't read the AI's cut list, so it only has the cuts found by code.", "error");
            // Cuts that would break the story or the context come back unticked for him to decide.
            var guard = SCERoughCut.protectContext(aiCuts || [], brief);
            aiCuts = guard.keep;
            if (guard.check.length) addProgress("Held back " + guard.check.length + " cut" + (guard.check.length === 1 ? "" : "s") + " that would cut into the hook, the payoff or a line the story needs. They're unticked as “check”.");
            if (brief && brief.warmUp && brief.warmUp.start < 2) {
              aiCuts.push({ start: brief.warmUp.start, end: brief.warmUp.end, kind: "warm-up", reason: "warm-up before the hook: " + brief.warmUp.why });
            }
            var offTopic = (brief ? brief.offTopic : []).map(function (r) {
              return { start: r.start, end: r.end, kind: "off-topic", reason: "off-topic: " + r.why };
            }).concat(guard.check);
            // Pace buttons on the list redo only the silence cuts, which code makes in an instant.
            // Kinds of cut he unticks almost every time come unticked; he can still tick them.
            var untick = SCEMemory.untickKinds();
            function build(p) {
              var list = SCERoughCut.finalizeCuts(who.focus, SCERoughCut.localCuts(left, p, moments), (aiCuts || []).concat(retakes.cuts, who.cuts), offTopic);
              if (untick.length) list.forEach(function (c) {
                if (c.checked !== false && c.kinds.length && c.kinds.every(function (k) { return untick.indexOf(k) !== -1; })) { c.checked = false; c.learned = true; }
              });
              return list;
            }
            endJob("done", "Your cut list is ready");
            setBusy(false);
            var first = build(pace);
            var learnedOff = first.filter(function (c) { return c.learned; }).length;
            if (learnedOff) addProgress("Left " + learnedOff + " " + untick.join("/") + " cut" + (learnedOff === 1 ? "" : "s") + " unticked: you usually keep those. Tick any you want gone.");
            renderCutList(a, first, { pace: pace, build: build, brief: brief });
            scoreHook(a, first, brief);
          });
        });
      });
    }).catch(failWith("Rough cut"));
  }

  // ---------- hook score ----------
  // After the cut list: Claude rates what the viewer hears first once the ticked cuts are made, and
  // points at up to two lines later in the video that would open it harder. Runs on its own Claude
  // process, so the cut list stays usable while it thinks; Gemini answers if Claude can't.
  function askAside(prompt) {
    if (window.SCE_DEV && window.__hookReply) return Promise.resolve(window.__hookReply);
    return new Promise(function (resolve, reject) {
      var side = new SCEClaude.ClaudeBridge();
      if (side.mode() === "none") return reject(new Error("no Claude"));
      var text = "";
      side.send(prompt, {
        onText: function (t) { text += t; },
        onDone: function (r) { resolve(r.text || text); },
        onError: reject
      }, { fresh: true, model: "opus" });
    }).catch(function (err) {
      if (!claude.canBatch()) throw err;
      return claude.sendBatch([prompt], function () {}).then(function (r) { return r[0]; });
    });
  }

  function scoreHook(a, cuts, brief) {
    if (!a || !a.words) return;
    var opener = SCERoughCut.hookOpener(a.words, cuts, 12);
    if (opener.words.length < 4) return;
    var c = card("Hook score", "");
    c.el.classList.add("hook", "pending");
    var top = el("div", "hook-top");
    var ring = el("div", "hook-ring");
    ring.appendChild(el("span", "hook-num", "–"));
    top.appendChild(ring);
    var say = el("div", "hook-say");
    var verdict = el("div", "hook-verdict", "Listening to your first seconds…");
    var why = el("div", "hook-why", "");
    say.appendChild(verdict);
    say.appendChild(why);
    top.appendChild(say);
    c.el.appendChild(top);
    var quote = el("div", "hook-quote");
    quote.appendChild(timeLink(opener.start));
    quote.appendChild(document.createTextNode(" “" + opener.text + "”"));
    c.el.appendChild(quote);
    append(c.el);
    askAside(SCERoughCut.hookPrompt(opener, a.segments || SCEAnalyze._internal.buildSegments(a.words), brief)).then(function (text) {
      var h = SCERoughCut.parseHook(text, a.segments);
      if (!h) throw new Error("couldn't read the score");
      c.el.classList.remove("pending");
      c.el.classList.add(h.score >= 8 ? "strong" : h.score >= 5 ? "ok" : "weak");
      ring.style.setProperty("--score", h.score * 10 + "%");
      ring.querySelector(".hook-num").textContent = h.score;
      c.meta.textContent = h.score + " / 10";
      verdict.textContent = h.verdict || (h.score >= 8 ? "Strong hook" : h.score >= 5 ? "Could hit harder" : "They'll swipe");
      why.textContent = h.why + (h.fix ? " " + h.fix : "");
      if (h.better.length) {
        var list = el("div", "hook-better");
        list.appendChild(el("div", "hook-label", "Stronger openers already in your video"));
        h.better.forEach(function (b) {
          var row = el("div", "hook-line");
          row.appendChild(timeLink(b.start));
          var t = el("div", "hook-line-text");
          t.appendChild(el("div", "quote", "“" + b.line + "”"));
          if (b.why) t.appendChild(el("div", "detail", b.why));
          row.appendChild(t);
          list.appendChild(row);
        });
        c.el.appendChild(list);
      }
      scrollDown();
    }).catch(function (err) {
      c.el.classList.remove("pending");
      c.el.classList.add("failed");
      verdict.textContent = "No score this time";
      why.textContent = "Claude and Gemini couldn't rate it (" + String(err.message).split("\n")[0].slice(0, 100) + "). The cut list is unaffected.";
    });
  }

  // ---------- food: top-view ASMR cut (lib/food.js) ----------
  // No speech: every clip's motion and sound are measured, Claude looks at a frame sheet of each,
  // picks the shots in cooking order, and everything between them is extracted from a copy.
  var FOOD_CACHE = path.join(process.env.LOCALAPPDATA || require("os").tmpdir(), "SadekClaudeEditor", "cache", "food");

  function foodCut() {
    var info, clips, measures = [], sheets = [], target;
    setBusy(false);
    return askChoice("How long should the food reel be?", [
      { label: "You decide (15-35 s)", value: 0 },
      { label: "Short, about 15 s", value: 15 },
      { label: "About 30 s", value: 30 },
      { label: "Long, about 50 s", value: 50 }
    ]).then(function (t) {
      target = t;
      setBusy(true, "rough-cut");
      return evalHost("sce_getSequenceInfo()");
    }).then(function (seq) {
      info = seq;
      clips = SCEFood.clipsFrom(seq);
      if (!clips.length) throw new Error("Put your food clips on the timeline (V1) in cooking order first.");
      var minutes = clips.reduce(function (s, c) { return s + c.duration; }, 0) / 60;
      startJob("rough-cut", "Food cut", stages(["measure", "frames", "look"]), minutes);
      var line = addProgress("Feeling the motion and the food sounds in " + clips.length + " clip" + (clips.length === 1 ? "" : "s") + "…");
      setMood("listening", "Listening to the food…");
      // One clip at a time: 4K HEVC decoding is heavy and Premiere is running.
      var chain = Promise.resolve();
      clips.forEach(function (c, k) {
        chain = chain.then(function () {
          job.set(k / clips.length, "Clip " + (k + 1) + " of " + clips.length);
          return SCEFood.measure(c, FOOD_CACHE).then(function (m) { measures[k] = m; });
        });
      });
      return chain.then(function () {
        job.enter("frames");
        line.textContent = "Making a frame sheet of every clip…";
        var c2 = Promise.resolve();
        clips.forEach(function (c, k) {
          c2 = c2.then(function () {
            job.set(k / clips.length);
            return SCEFood.sheet(c, path.join(SCEClaude.TEMP_DIR, "food")).then(function (sh) { sheets[k] = sh; });
          });
        });
        return c2.then(function () { line.textContent = "Measured " + clips.length + " clip" + (clips.length === 1 ? "" : "s") + "."; });
      });
    }).then(function () {
      job.enter("look");
      return planFood(info, clips, measures, sheets, target);
    }).then(function (plan) {
      endJob("done", "Your food cut is ready");
      setBusy(false);
      renderFoodPlan(info, clips, plan);
    });
  }

  // Claude looks at the sheets (it is the only one here that can see images). Without Claude, or if
  // its reply can't be read, code picks the busiest moments so there is always a cut to look at.
  function planFood(info, clips, measures, sheets, target) {
    function fallback(why) {
      addNote(why + " So this cut is picked by code from motion and sound only: check it closely.", "error");
      return SCEFood.fallbackPlan(clips, measures, target);
    }
    if (claude.mode() !== "cli") return Promise.resolve(fallback("Food cut needs Claude Code to look at the footage."));
    setMood("thinking", "Watching the footage…");
    addActivity("Looking at the frames");
    var prompt = SCEFood.buildPrompt(info.name, clips, measures, sheets, target, SCEMemory.profile("rough-cut"));
    return new Promise(function (resolve) {
      setBusy(false);
      send(prompt, null, { tools: "Read", fresh: true, hidden: true, softFail: function (err) {
        resolve(fallback("Claude couldn't plan the food cut (" + String(err.message).slice(0, 120) + ")."));
      } }, function (text) {
        var plan = SCEFood.parsePlan(text, clips, measures);
        setBusy(true, "rough-cut");
        resolve(plan && plan.shots.length ? plan : fallback("Couldn't read Claude's shot list."));
      });
    });
  }

  function renderFoodPlan(info, clips, plan) {
    var shots = plan.shots;
    var list = selectableCard("Food cut" + (plan.dish ? ": " + plan.dish : ""), shots, function (row, s) {
      var line1 = el("div", "line1");
      line1.appendChild(timeLink(s.seqStart, clock(s.seqStart)));
      line1.appendChild(el("span", "", "(" + (s.end - s.start).toFixed(1) + "s)"));
      line1.appendChild(el("span", "tag " + (s.beat === "process" ? "food" : s.beat), s.beat));
      row.appendChild(line1);
      row.appendChild(el("div", "detail", s.action + " · clip " + (s.clip + 1) + (clips.length > 1 ? " “" + clips[s.clip].name + "”" : "") + (s.snapped ? " · starts on the sound" : "")));
    }, function (picked) {
      var len = picked.reduce(function (t, s) { return t + (s.end - s.start); }, 0);
      return picked.length + "/" + shots.length + " shots · " + len.toFixed(1) + "s reel";
    }, [
      { label: "Apply to new sequence", primary: true, needsSelection: true, run: function (picked) {
        if (busy || job) return;
        var fps = info.fps;
        var cuts = SCEFood.toCuts(picked, info.duration, fps);
        var structure = SCEFood.structure(picked, plan.dish);
        var a = { sequence: { id: info.id, name: info.name, fps: fps, duration: info.duration } };
        SCEMemory.learnRoughCut({ sequence: info.name, duration: info.duration, kind: "food", topic: plan.dish, paceSuggested: "food", paceUsed: "food",
          offered: { shot: shots.length }, applied: { shot: picked.length },
          cutSeconds: info.duration - picked.reduce(function (t, s) { return t + (s.end - s.start); }, 0) });
        list.done("Cutting a copy of “" + info.name + "”…");
        setBusy(true, "rough-cut");
        setMood("cutting", "Cutting…");
        startJob("rough-cut", "Applying the food cut", stages(["copy", "cut", "markers"]), info.duration / 60);
        SCERoughCut.applyCuts(cs, a, cuts, function (step, stage, fraction) {
          list.result.textContent = step;
          stepper(null)(step, stage, fraction);
        }, { cutMarkers: false, structure: structure }).then(function (r) {
          list.result.textContent = "Created “" + r.name + "”: " + picked.length + " shots, " + clock(r.before) + " → " + clock(r.after) +
            ". HOOK and PAYOFF markers are on it, and your original is untouched.";
          if (Math.abs(r.removedSeconds - r.plannedSeconds) > 0.1) {
            addNote("Premiere removed " + r.removedSeconds.toFixed(2) + "s where " + r.plannedSeconds.toFixed(2) + "s was planned. Scrub to check sync.", "error");
          }
          endJob("done", "“" + r.name + "” is ready");
          setBusy(false);
          setMood("done", "Food cut ready");
        }).catch(failWith("Applying the food cut"));
      } },
      { label: "Cancel", run: function () { list.done("Cancelled. Nothing was changed."); } }
    ]);
  }

  // Reads the whole transcript once: topic, kind of video, pace, key moments, off-topic stretches.
  // Resolves a brief, or null if the AI couldn't (the cut then runs at a balanced pace).
  function understandVideo(a) {
    job.enter("understand");
    setMood("thinking", "Reading the whole video…");
    var line = addProgress("Reading the whole video to understand what it's about…");
    var prompt = SCERoughCut.buildBriefPrompt(a, SCEMemory.profile("rough-cut"));
    // Why each read failed, so the report says what went wrong instead of just "brief failed".
    var why = [];
    function read(text, who) {
      if (text === null || text === undefined) { why.push(who + ": " + (askHidden.lastError || "no reply")); return null; }
      var b = SCERoughCut.parseBrief(text, a.sequence.duration);
      if (!b) why.push(who + ": reply wasn't a usable brief (" + String(text).replace(/\s+/g, " ").slice(0, 120) + ")");
      return b;
    }
    return askHidden(prompt).then(function (text) {
      var brief = read(text, "first read");
      if (brief) return brief;
      // First read failed (Gemini limit, empty or broken reply): one more go on Claude before cutting blind.
      line.textContent = "Reading the whole video again, more carefully…";
      return askHidden(prompt, { claude: true }).then(function (t) { return read(t, "Claude"); }, function (err) {
        if (err && err.message === "Stopped.") throw err;
        why.push("Claude: " + ((err && err.message) || err));
        return null;
      });
    }).then(function (brief) {
      if (!brief) {
        var limited = why.length && why.every(function (w) { return SCEClaude.isLimitError({ message: w }); });
        line.textContent = limited
          ? "Claude and Gemini are both out of usage right now, so I couldn't read the whole video first. It gets a balanced cut."
          : "Couldn't work out what the video is, so it gets a balanced cut.";
        if (!limited) logIssue("couldnt", "Rough cut couldn't read the whole video (brief failed), so it cut without knowing the story.", { why: why.join(" | ").slice(0, 600) });
        return null;
      }
      line.remove();
      brief.paceSuggested = brief.pace;
      var mine = SCEMemory.preferredPace(brief.kind);
      if (mine && mine !== brief.pace) {
        brief.pace = mine;
        brief.paceWhy = "You picked " + mine + " for your last " + brief.kind + " videos, so it starts there.";
      }
      showBrief(brief);
      return brief;
    });
  }

  // A one-shot AI read with no chat bubble. Gemini runs it on its own connection when it can;
  // otherwise it's a normal hidden request. Resolves the reply text, or null if it failed.
  // { claude: true } skips Gemini and asks Claude straight away (a second try after a failed read).
  function askHidden(prompt, how) {
    var onClaude = !!(how && how.claude);
    askHidden.lastError = null;
    function failed(err) { askHidden.lastError = String((err && err.message) || err || "failed").slice(0, 300); }
    function viaSend() {
      setBusy(false);
      return new Promise(function (resolve) {
        function soft(err) { failed(err); resolve(null); }
        var opts = onClaude ? { hidden: true, claudeOnly: true, softFail: soft }
          : { fast: true, hidden: true, softFail: soft };
        send(prompt, null, opts, function (text) { resolve(text); });
      }).then(function (text) { setBusy(true, jobTile ? jobTile.id : null); return text; });
    }
    if (onClaude || !claude.canBatch()) return viaSend();
    return claude.sendBatch([prompt], function () {}).then(function (r) { return r[0]; }, function (err) {
      if (err.message === "Stopped.") throw err;
      failed(err);
      return viaSend();
    });
  }

  var KIND_WORDS = { emotional: "An emotional video", story: "A story", funny: "A funny video", educational: "A teaching video",
    motivational: "A motivational video", interview: "An interview", vlog: "A vlog", sales: "A sales video", other: "A video" };

  function showBrief(b) {
    var c = card("What this video is", KIND_WORDS[b.kind] + " · " + SCERoughCut.PACES[b.pace].label.toLowerCase() + " cut");
    var body = el("div", "brief");
    body.appendChild(el("div", "brief-topic", b.topic));
    if (b.summary) body.appendChild(el("div", "detail", b.summary));
    body.appendChild(el("div", "detail", SCERoughCut.PACES[b.pace].note + (b.paceWhy ? " " + b.paceWhy : "")));
    var st = b.structure;
    if (st) {
      var story = el("div", "detail");
      function part(label, r) {
        if (!r) return;
        if (story.childNodes.length) story.appendChild(document.createTextNode(" → "));
        story.appendChild(document.createTextNode(label + " "));
        var t = timeLink(r.start);
        t.title = r.why || "";
        story.appendChild(t);
      }
      part("Hook", st.hook);
      st.body.forEach(function (x, i) { part("Body " + (i + 1), x); });
      part("Payoff", st.payoff);
      body.appendChild(story);
      if (st.hookStrength === "weak" || st.betterHook) {
        var hk = el("div", "detail", st.betterHook ? "Stronger hook at " : "The opening hook is weak.");
        if (st.betterHook) {
          hk.appendChild(timeLink(st.betterHook.start));
          hk.appendChild(document.createTextNode((st.betterHook.line ? ": “" + st.betterHook.line + "”" : "") + ". Think about opening with it (I won't move it for you)."));
        }
        body.appendChild(hk);
      }
    }
    if (b.keyMoments.length) {
      var km = el("div", "detail");
      km.appendChild(document.createTextNode("Key moments: "));
      b.keyMoments.forEach(function (m, i) {
        if (i) km.appendChild(document.createTextNode(" · "));
        var t = timeLink(m.start);
        t.title = m.why;
        km.appendChild(t);
      });
      body.appendChild(km);
    }
    c.el.appendChild(body);
    append(c.el);
  }

  // Talking head: only the person on camera stays. Resolves { focus: words to work from, cuts }.
  function mainPersonOnly(a) {
    job.enter("voices");
    setMood("listening", "Finding the main speaker…");
    return SCESpeakers.mainVoice(a, SCEClaude.loadSettings(), stepper(null)).then(function (v) {
      if (v.cuts.length) addProgress("Removing " + v.cuts.length + " part" + (v.cuts.length === 1 ? "" : "s") + " with someone else talking (" + v.method + ").");
      return { focus: SCERoughCut.focus(a, v.keep), cuts: v.cuts };
    });
  }

  // Interview where the questions stay: nobody is removed for who they are, only retakes and air.
  function bothPeople(a) {
    addProgress("Keeping both people: every question stays with its answer.");
    return Promise.resolve({ focus: SCERoughCut.focus(a, null), cuts: [] });
  }

  function guestOnly(a) {
    job.enter("interviewer");
    return interviewerCuts(a).then(function (cuts) {
      return { focus: SCERoughCut.focus(a, null), cuts: cuts };
    });
  }

  // Retakes, false starts and judged fillers. Long videos go to Gemini in parts, read at the same
  // time; anything else, or a failed batch, is one normal request. Resolves with cuts, or null if
  // the reply couldn't be read.
  function planCuts(a, local, label, brief) {
    function single() {
      setBusy(false);
      return new Promise(function (resolve) {
        send(SCERoughCut.buildPrompt(a, local, null, brief, SCEMemory.profile("rough-cut")), label, { fast: true, hidden: true }, function (text) {
          resolve(SCERoughCut.parseClaudeCuts(text, a.sequence.duration));
        });
      });
    }
    var parts = SCERoughCut.buildParts(a, local, brief, SCEMemory.profile("rough-cut"));
    if (parts.length < 2 || !claude.canBatch()) return single();
    addUser(label);
    var started = Date.now();
    var line = addProgress("Gemini is reading " + parts.length + " parts of the video at once…");
    setBusy(true, "rough-cut");
    setMood("thinking", "Gemini is planning the cuts…");
    var cuts = [];
    // Reads the replies; asks again once for any that came back garbled. Resolves with what's unread.
    function collect(prompts, retry) {
      return claude.sendBatch(prompts, function (done, total) {
        line.textContent = "Gemini has read " + done + " of " + total + " parts…";
        job.set(done / total, "Gemini has read " + done + " of " + total + " parts", true);
      }).then(function (replies) {
        var unread = prompts.filter(function (p, i) {
          var c = SCERoughCut.parseClaudeCuts(replies[i], a.sequence.duration);
          if (c !== null) cuts = cuts.concat(c);
          return c === null;
        });
        return unread.length && retry ? collect(unread, false) : unread;
      });
    }
    return collect(parts, true).then(function (unread) {
      line.textContent = "Gemini planned the cuts in " + ((Date.now() - started) / 1000).toFixed(0) + "s.";
      if (unread.length) addNote("Couldn't read " + unread.length + " of " + parts.length + " parts, so those only get the cuts found by code.", "error");
      setMood("done", "Done (Gemini)");
      showAccount("gemini");
      return cuts;
    }, function (err) {
      if (err.message === "Stopped.") throw err;
      addNote("Gemini didn't finish (" + String(err.message).slice(0, 120) + "), so this is one slower request instead.");
      return single();
    });
  }

  // Interview mode: label who speaks each word (ElevenLabs speakers, or separate mics, or content),
  // let Claude name the interviewer, and return cuts for every interviewer turn.
  function interviewerCuts(a) {
    var line = addProgress("Finding who's speaking…");
    setMood("listening", "Finding who's speaking…");
    return SCESpeakers.detect(a, SCEClaude.loadSettings(), stepper(line)).then(function (d) {
      line.textContent = d.info ? "Told the speakers apart using " + d.info.method + ": " + d.turns.length + " turns."
        : "Only one microphone, so Claude tells the interviewer apart by what they say (" + d.turns.length + " lines).";
      job.set(0.3);
      return new Promise(function (resolve) {
        setBusy(false);
        send(SCESpeakers.buildPrompt(a.sequence.name, d.turns, d.info), "Find the interviewer in “" + a.sequence.name + "”", { fast: true }, function (text) {
          var reply = SCESpeakers.parseReply(text);
          if (!reply) {
            addNote("Couldn't read which parts are the interviewer, so only fillers and silences are listed.", "error");
            return resolve([]);
          }
          var c = SCESpeakers.cutsFor(reply, d.turns, a.words, d.info ? d.info.labels : null);
          if (c.skipped) addNote(c.skipped + " interviewer line" + (c.skipped === 1 ? " was" : "s were") + " kept because the guest talks over them.");
          setBusy(true, "rough-cut");
          resolve(c.cuts);
        });
      });
    });
  }

  // What he kept and changed teaches the next Rough cut (lib/memory.js).
  function learnFrom(a, cuts, picked, opts) {
    function count(list) {
      var n = {};
      list.forEach(function (c) { c.kinds.forEach(function (k) { n[k] = (n[k] || 0) + 1; }); });
      return n;
    }
    var b = opts && opts.brief;
    // The lines he unticked are lines he wanted to keep: next time the planner sees them.
    var keptLines = cuts.filter(function (c) { return picked.indexOf(c) === -1 && c.text; }).map(function (c) {
      return { how: "kept", text: c.text, kinds: c.kinds, reason: c.reason };
    });
    var learned = SCEMemory.learnFixes(keptLines, a.sequence.name);
    if (learned) addProgress("Learned from the " + learned + " line" + (learned === 1 ? "" : "s") + " you kept. I'll be more careful cutting lines like " + (learned === 1 ? "it" : "them") + ".");
    SCEMemory.learnRoughCut({
      sequence: a.sequence.name, duration: a.sequence.duration,
      kind: b ? b.kind : "unknown", topic: b ? b.topic : "",
      paceSuggested: b ? b.paceSuggested || b.pace : null, paceUsed: opts ? opts.pace : null,
      offered: count(cuts), applied: count(picked),
      cutSeconds: picked.reduce(function (s, c) { return s + (c.end - c.start); }, 0)
    });
  }

  // opts: { pace, build(pace) -> cuts, brief } lets the editor change how much air the cut keeps.
  function renderCutList(a, cuts, opts) {
    var list = selectableCard("Rough cut plan", cuts, function (row, c) {
      var line1 = el("div", "line1");
      line1.appendChild(timeLink(c.start, clock(c.start) + " → " + clock(c.end)));
      line1.appendChild(el("span", "", "(" + (c.end - c.start).toFixed(1) + "s)"));
      c.kinds.forEach(function (k) { line1.appendChild(el("span", "tag " + k, k)); });
      row.appendChild(line1);
      row.appendChild(el("div", "detail", c.reason + (c.text ? " · “" + c.text + "”" : "")));
    }, function (picked) {
      var removed = picked.reduce(function (s, c) { return s + (c.end - c.start); }, 0);
      return picked.length + "/" + cuts.length + " cuts · −" + removed.toFixed(1) + "s · " +
        clock(a.sequence.duration) + " → " + clock(a.sequence.duration - removed);
    }, [
      { label: "Apply to new sequence", primary: true, needsSelection: true, run: function apply(picked, again) {
        if (busy || job) return;
        if (!again) list.done("Cutting a copy of “" + a.sequence.name + "”…");
        setBusy(true, "rough-cut");
        setMood("cutting", "Cutting…");
        startJob("rough-cut", "Applying the rough cut", stages(["copy", "cut", "markers"]), a.sequence.duration / 60);
        if (!again) learnFrom(a, cuts, picked, opts);
        SCERoughCut.applyCuts(cs, a, picked, function (step, stage, fraction) {
          list.result.textContent = step;
          stepper(null)(step, stage, fraction);
        }, opts && opts.brief)
          .then(function (r) {
            if (r.analysis) { analysis = remember(r.analysis); }
            list.result.textContent = "Created “" + r.name + "”: " + r.cuts + " cuts, " + clock(r.before) + " → " +
              clock(r.after) + ". A marker sits at every cut with its reason" +
              (opts && opts.brief && opts.brief.structure ? " HOOK, BODY and PAYOFF markers show the story." : "") +
              ". Your original is untouched.";
            if (Math.abs(r.removedSeconds - r.plannedSeconds) > 0.1) {
              addNote("Premiere removed " + r.removedSeconds.toFixed(2) + "s where " + r.plannedSeconds.toFixed(2) + "s was planned. Scrub to check sync.", "error");
            }
            endJob("done", "“" + r.name + "” is ready");
            setBusy(false);
            setMood("done", "Rough cut ready");
          }).catch(failWith("Applying the rough cut", function () { apply(picked, true); }));
      } },
      { label: "Cancel", run: function () { list.done("Cancelled. Nothing was changed."); } }
    ]);
    var bar = el("div", "card-tools");
    [["All", function () { return true; }], ["None", function () { return false; }],
      ["Only silences", function (c) { return c.kinds.length === 1 && c.kinds[0] === "silence"; }]].concat(
      cuts.some(function (c) { return c.kinds.indexOf("interviewer") !== -1; })
        ? [["Only interviewer", function (c) { return c.kinds.indexOf("interviewer") !== -1; }]] : [],
      cuts.some(function (c) { return c.kinds.indexOf("background") !== -1; })
        ? [["Only other people", function (c) { return c.kinds.indexOf("background") !== -1; }]] : [],
      cuts.some(function (c) { return c.kinds.indexOf("retake") !== -1; })
        ? [["Only retakes", function (c) { return c.kinds.indexOf("retake") !== -1; }]] : [],
      cuts.some(function (c) { return c.kinds.indexOf("filler") !== -1; })
        ? [["Only ums", function (c) { return c.kinds.indexOf("filler") !== -1; }]] : []).forEach(function (t) {
      var b = el("button", "btn small", t[0]);
      b.type = "button";
      b.addEventListener("click", function () {
        list.boxes.forEach(function (box, i) { box.checked = t[1](cuts[i]); });
        list.update();
      });
      bar.appendChild(b);
    });
    // How many ums the cut found, and how many only the second (GPU) listen heard: if he hears one
    // left in, he knows whether that listen ran at all.
    var ums = cuts.filter(function (c) { return c.kinds.indexOf("filler") !== -1; }).length;
    var umNote = el("div", "card-sum");
    umNote.appendChild(el("span", "tag filler", ums + " um" + (ums === 1 ? "" : "s")));
    umNote.appendChild(el("span", "", ums
      ? "to cut (um, uh, ahh, hmm in any spelling)." + (a.fillersAdded ? " " + a.fillersAdded + " heard only on the second listen." : "") + " Hear one left in? Tell me its time."
      : " No ums or uhs found." + (/whisper/.test(a.model || "") || a.fillersAdded ? "" : " The second listen for ums didn't run (whisper not found or not English).")));
    list.el.insertBefore(umNote, list.el.querySelector(".card-rows"));
    if (cuts.some(function (c) { return c.kinds.indexOf("off-topic") !== -1; })) {
      var offNote = el("span", "card-note", "Off-topic stretches are unticked. Tick them to cut those too.");
      bar.appendChild(offNote);
    }
    list.el.insertBefore(bar, list.el.querySelector(".card-rows"));
    // His interview and story cuts went 74% and 87% short and he had to put chunks back:
    // say so before he applies a cut that removes most of the video.
    var warn = el("div", "card-warn");
    list.el.insertBefore(warn, bar);
    function checkShare() {
      var removed = list.selected().reduce(function (s, c) { return s + (c.end - c.start); }, 0);
      var share = a.sequence.duration ? removed / a.sequence.duration : 0;
      warn.hidden = share < 0.6;
      warn.textContent = "This cuts " + Math.round(share * 100) + "% of the video. Scan the retakes and longer cuts before you apply; " +
        "on talky shoots it has cut lines you wanted back.";
    }
    list.el.addEventListener("change", checkShare);
    list.el.addEventListener("click", function (e) { if (e.target.classList && e.target.classList.contains("btn")) setTimeout(checkShare, 0); });
    checkShare();
    if (!opts || !opts.build) return;
    // Pace: how much air stays between lines. Redoes the silence cuts in place.
    var paceBar = el("div", "card-tools pace");
    paceBar.appendChild(el("span", "card-note", "Pace"));
    Object.keys(SCERoughCut.PACES).forEach(function (key) {
      var p = SCERoughCut.PACES[key];
      var b = el("button", "btn small" + (key === opts.pace ? " on" : ""), p.label);
      b.type = "button";
      b.title = p.note + (opts.brief && key === opts.brief.pace ? " (picked for this video)" : "");
      b.addEventListener("click", function () {
        if (key === opts.pace || list.el.classList.contains("done")) return;
        var fresh = opts.build(key);
        list.el.remove();
        renderCutList(a, fresh, { pace: key, build: opts.build, brief: opts.brief });
      });
      paceBar.appendChild(b);
    });
    list.el.insertBefore(paceBar, bar);
  }

  // ---------- captions ----------
  // One Captions button: ElevenLabs or Adobe Podcast (Settings › Speech to text) go straight from
  // audio to a caption track. Whisper is slow, so it runs when neither can.
  // Every Captions run starts by asking the language, so a mixed video isn't guessed wrong.
  // French and English + French (Québec French): the speech can be French or English; the
  // panel hears whichever it is and Claude translates the missing line (finishCaptions).
  var LANGS = SCECaptions.LANG_CODES;
  var CAPTION_CHOICES = [
    { label: "English", value: "en" },
    { label: "French", value: "fr", hint: "Français" },
    { label: "English + French", value: "fren", hint: "two lines, English on top" },
    { label: "Arabic", value: "ar" },
    { label: "Arabic + English", value: "mix" }
  ];
  function captions(lang) {
    if (busy || job || pendingChoice) return;
    if (!lang) {
      // The one he picked last time is first (the suggested one), so a run of French jobs is one tap.
      var last = localStorage.getItem("sce-caption-lang");
      var list = CAPTION_CHOICES.slice().sort(function (a, b) { return (b.value === last) - (a.value === last); });
      return askChoice("Which captions?", list.concat([{ label: "Check captions", value: "check", hint: "fix a wrong word everywhere" }]))
        .then(function (l) {
          if (l === "check") return checkCaptions();
          localStorage.setItem("sce-caption-lang", l);
          captions(l);
        });
    }
    // Rough cut (or Music, or chat) already heard this timeline in this language: captions straight
    // from that transcript, moved along with any edits, in about a second.
    setBusy(true, "captions");
    var known;
    knownAnalysis().then(function (a) {
      known = a;
      if (!a || !a.captionWords || !a.captionWords.length || !sameHearing(a.language, lang)) return false;
      var words = SCECaptions.speechWords(a.captionWords);
      if (!words.length) return false;
      return evalHost("sce_getHostInfo()").then(function (info) {
        addProgress("Making the captions from the transcript I already have for “" + a.sequence.name + "”" +
          (a.followedEdits ? ", moved along with your edits" : "") + ". Nothing to listen to again.");
        return finishCaptions(words, lang, a.sequence.name).then(function (f) {
          var out = SCECaptions.saveSrt(info.projectPath, a.sequence.name, f.caps, SCECaptions.langTag(lang));
          return evalHost("sce_importCaptions(" + JSON.stringify(out) + ")").then(function (r) {
            addNote(captionTrackNote(r, f.caps.length, out, f));
            setBusy(false);
            setMood("done", "Captions ready");
            return true;
          });
        });
      });
    }).then(function (done) {
      if (done) return;
      setBusy(false);
      if (known && known.captionWords && known.language && !sameHearing(known.language, lang)) {
        addProgress("The transcript I have was heard as " + (LANGS[known.language] || known.language) + ", so I'm listening again in " + LANGS[lang] + ".");
      }
      listenForCaptions(lang);
    }, failWith("Captions"));
  }

  function listenForCaptions(lang) {
    var settings = SCEClaude.loadSettings();
    var engines = SCEAdobeTx.engines(settings);
    if (!engines.length) {
      // Whisper chosen in Settings, or nothing else available: straight to whisper, no question.
      if (settings.transcriber === "whisper" || settings.elevenKey) {
        addNote(SCEClaude.sttReason(settings));
        return whisperCaptions(lang);
      }
      return offerWhisper("There's no ElevenLabs key and Adobe Podcast needs Node.js. Add a key in Settings (gear icon), or set Speech to text to whisper.", lang);
    }
    var hostInfo;
    setBusy(true, "captions");
    evalHost("sce_getHostInfo()").then(function (info) {
      if (!info.activeSequenceId) throw new Error("Open a sequence in the timeline first.");
      hostInfo = info;
      return sequenceMinutes();
    }).then(function (minutes) {
      var steps = engines[0] === "eleven" ? ["export", "compress", "transcribe", "captions"] : ["export", "adobe", "captions"];
      if (translates(lang)) steps.splice(steps.length - 1, 0, "translate");
      startJob("captions", "Captions" + (lang !== "en" ? " (" + LANGS[lang] + ")" : ""), stages(steps), minutes);
      var line = addProgress("Getting the sequence audio…");
      setMood("listening", "Listening to your timeline…");
      var onStep = stepper(line);
      var started = Date.now();
      return SCEAnalyze.prepareAudio(cs, settings, SCEClaude.TEMP_DIR, "captions", onStep).then(function (prep) {
        return SCEAdobeTx.cloudWords(prep, settings, onStep, hearAs(lang)).catch(function (err) {
          err.elevenFailed = true;
          throw err;
        }).then(function (r) {
          var words = r.words;
          if (r.notes.length) addNote(r.notes.join(" ") + " " + r.engine + " did it instead.");
          var speech = SCECaptions.speechWords(words);
          if (!speech.length) throw new Error("No speech found in this sequence.");
          var heard = translates(lang) ? SCECaptions.spokenLanguage(speech) : null;
          line.textContent = r.engine + " heard " + words.length + " words (" + (heard ? LANGS[heard] : LANGS[lang]) + ") in " + ((Date.now() - started) / 1000).toFixed(0) + "s.";
          return finishCaptions(speech, lang, prep.sequence.name).then(function (f) {
            setBusy(true, "captions");
            setMood("writing", "Writing captions…");
            if (job) job.enter("captions");
            var out = SCECaptions.saveSrt(hostInfo.projectPath, prep.sequence.name, f.caps, SCECaptions.langTag(lang));
            return evalHost("sce_importCaptions(" + JSON.stringify(out) + ")").then(function (r) {
              addNote(captionTrackNote(r, f.caps.length, out, f));
              endJob("done", f.caps.length + " captions added");
              setBusy(false);
              setMood("done", "Captions ready");
            });
          });
        });
      });
    }).catch(function (err) {
      if (err && err.elevenFailed) {
        // Every cloud service failed (out of credits, Arabic on Adobe, offline…): whisper takes over.
        endJob("fail", "No cloud transcript");
        setBusy(false);
        addNote(err.message + " Whisper (free, on this PC) is making the captions instead.");
        return whisperCaptions(lang);
      }
      failWith("Captions")(err);
    });
  }

  function offerWhisper(reason, lang) {
    setBusy(false);
    setMood("error", "ElevenLabs can't make these captions");
    askChoice(reason, [
      { label: "Use whisper (slower)", value: true },
      { label: "Cancel", value: false }
    ]).then(function (yes) {
      setMood("idle", "Ready");
      if (yes) whisperCaptions(lang);
    });
  }

  // f (optional): from finishCaptions, to say what language the lines are in.
  function captionTrackNote(r, count, out, f) {
    var what = !f || !f.plan || !f.plan.source ? "short captions"
      : f.plan.bilingual ? "two-line captions (English on top, French under it)"
      : "French captions";
    var how = f && f.plan && f.plan.translateTo
      ? " You speak " + LANGS[f.plan.source] + " here, so Claude translated the " + LANGS[f.plan.translateTo] + (f.plan.bilingual ? " line" : "") + "." +
        (f.missing ? " " + f.missing + " caption" + (f.missing === 1 ? "" : "s") + " came back untranslated and show" + (f.missing === 1 ? "s" : "") + " only the " + LANGS[f.plan.source] + "." : "")
      : "";
    return r.trackCreated
      ? "Put " + count + " " + what + " on your timeline as a caption track, starting at the beginning of the sequence." + how +
        " Apply your caption style to it in the Text panel. A word wrong all over? Captions › Check captions fixes it everywhere at once."
      : r.imported ? "Premiere wouldn't add the caption track by itself" + (r.error ? " (" + r.error + ")" : "") + ". The captions are in the Project panel: drag them onto the timeline. File: " + out
        : "Saved " + out + ". Import it with File › Import and drag it onto the timeline.";
  }

  // French picks: heard in whatever language is spoken (null = the engine finds out).
  function translates(lang) { return lang === "fr" || lang === "fren"; }
  function hearAs(lang) { return translates(lang) ? null : lang; }
  // Can a transcript heard as `heard` make `lang` captions? French picks take any non-Arabic one.
  function sameHearing(heard, lang) {
    if (translates(lang)) return heard !== "ar" && heard !== "mix";
    return heard === lang;
  }

  // Speech words -> { caps, plan, missing }: the captions in the language he picked. French or
  // English + French captions of English speech (or the English line of French speech) are
  // translated by Claude; if that fails the captions stay in the spoken language, with a note.
  function finishCaptions(words, lang, sequenceName) {
    var plan = SCECaptions.captionPlan(lang, SCECaptions.spokenLanguage(words));
    var caps = SCECaptions.toCaptions(words, SCECaptions.sizeFor(plan));
    if (!plan.translateTo || !caps.length) return Promise.resolve({ caps: caps, plan: plan, missing: 0 });
    var parts = SCECaptions.translateChunks(caps);
    var byId = {};
    var line = addProgress("You speak " + LANGS[plan.source] + " here. Translating " + caps.length + " captions to " + LANGS[plan.translateTo] + "…");
    if (job && job.has("translate")) job.enter("translate");
    setMood("writing", "Translating to " + LANGS[plan.translateTo] + "…");
    setBusy(false);   // send() keeps busy while Claude answers
    return new Promise(function (resolve) {
      function done(failed) {
        var r = SCECaptions.applyTranslations(caps, byId, plan);
        line.textContent = failed
          ? "Couldn't translate (" + failed + "). The captions stay in " + LANGS[plan.source] + " only."
          : "Translated " + (caps.length - r.missing) + " of " + caps.length + " captions to " + LANGS[plan.translateTo] + ".";
        resolve({ caps: r.caps, plan: plan, missing: r.missing });
      }
      (function next(i) {
        if (i === parts.length) return done();
        if (job) job.set(i / parts.length, "Translating part " + (i + 1) + " of " + parts.length, true);
        send(SCECaptions.translatePrompt(parts[i], plan.source, plan.translateTo, i + 1, parts.length, sequenceName), null,
          { hidden: true, softFail: function (err) { done(err.message); } }, function (text) {
            var t = SCECaptions.parseTranslations(text, parts[i]);
            Object.keys(t || {}).forEach(function (k) { byId[k] = t[k]; });
            next(i + 1);
          });
      })(0);
    });
  }

  // lang from the Captions question: English keeps English letters; Arabic and Arabic + English
  // write Arabic words in Arabic script and English words in English. French and English + French
  // are heard in whatever language is spoken and proofread as French when the speech is French.
  function whisperCaptions(lang) {
    var hostInfo;
    setBusy(true, "captions");
    evalHost("sce_getHostInfo()").then(function (info) {
      if (!info.activeSequenceId) throw new Error("Open a sequence in the timeline first.");
      hostInfo = info;
      if (lang) return lang === "ar" || lang === "mix" ? "arabic" : "latin";
      return askChoice("Arabic words in these captions:", [
        { label: "English letters", value: "latin" },
        { label: "Arabic script", value: "arabic" }
      ]);
    }).then(function (mode) {
      return sequenceMinutes().then(function (minutes) {
      startJob("captions", "Captions (whisper" + (lang && lang !== "en" ? ", " + LANGS[lang] : "") + ")", stages(["export", "whisper", "proof"]), minutes);
      var line = addProgress("Listening to your timeline…");
      setMood("listening", "Listening to your timeline…");
      return SCEAnalyze.transcribeSequence(cs, SCEClaude.loadSettings(), SCEClaude.TEMP_DIR,
        { prefix: "captions", multilingual: true, secondPass: true, lang: lang }, stepper(line))
        .then(function (t) {
          line.textContent = "Transcribed “" + t.sequence.name + "” with " + t.model + ".";
          var ph = SCECaptions.attachAlt(SCECaptions.phrases(SCECaptions.speechWords(t.words)), SCECaptions.speechWords(t.altWords || []));
          if (!ph.length) throw new Error("No speech found in this sequence.");
          var spoken = SCECaptions.spokenLanguage(t.words);
          var parts = SCECaptions.chunks(ph);
          var fixes = [];
          setBusy(false);
          job.enter("proof");
          (function next(i) {
            if (i === parts.length) {
              endJob("done", "Check the fixes below");
              return renderCaptionFixes(t, ph, fixes, hostInfo, lang);
            }
            if (job) job.set(i / parts.length, "Proofreading part " + (i + 1) + " of " + parts.length, true);
            send(SCECaptions.buildPrompt(parts[i], mode, i + 1, parts.length, t.sequence.name, spoken),
              i === 0 ? "Make captions for “" + t.sequence.name + "”" : null, {}, function (text) {
                var f = SCECaptions.parseFixes(text, parts[i]);
                if (f === null) addNote("Couldn't read the fixes for part " + (i + 1) + "; those lines stay as transcribed.", "error");
                fixes = fixes.concat(f || []);
                next(i + 1);
              });
          })(0);
        });
      });
    }).catch(failWith("Captions"));
  }


  // ---------- check captions: fix a wrong word in every caption at once ----------
  // Premiere can't edit caption items from a panel, so the fixes go into the SRT the panel made
  // and come back as a new, fixed caption track. Words he ticks "always fix" are fixed in every
  // caption file the panel saves from then on.
  function captionSources() {
    var fs = require("fs");
    return evalHost("sce_captionFiles()").then(function (r) {
      var seen = {}, list = [];
      function add(p, name) {
        if (!p || seen[p.toLowerCase()]) return;
        var st = null;
        try { st = fs.statSync(p); } catch (e) { return; }
        seen[p.toLowerCase()] = true;
        list.push({ path: p, name: name || path.basename(p), time: st && st.mtimeMs ? st.mtimeMs : 0 });
      }
      (r.files || []).forEach(function (f) { add(f.path, f.name); });
      // Also the ones it saved next to the project but that aren't imported.
      var dir = r.projectPath ? path.join(path.dirname(r.projectPath), "Sadek Editor") : null;
      try { if (dir) fs.readdirSync(dir).forEach(function (n) { if (/\.srt$/i.test(n)) add(path.join(dir, n), n); }); } catch (e) { /* no folder */ }
      var seq = String(r.sequence || "").replace(/[\\/:*?"<>|]/g, "_").toLowerCase();
      list.forEach(function (f) { f.mine = !!seq && path.basename(f.path).toLowerCase().indexOf(seq + " captions") === 0; });
      list.sort(function (a, b) { return (b.mine - a.mine) || (b.time - a.time); });
      return { files: list, sequence: r.sequence, projectPath: r.projectPath };
    });
  }

  function pickSrtFile() {
    try {
      var res = window.cep && window.cep.fs && window.cep.fs.showOpenDialog(false, false, "Pick your caption file (.srt)", "", ["srt"]);
      return res && !res.err && res.data && res.data[0] ? res.data[0] : null;
    } catch (e) { return null; }
  }

  function checkCaptions(preset) {
    if (busy || job || pendingChoice) return;
    setBusy(true, "captions");
    setMood("thinking", "Finding your captions…");
    captionSources().then(function (src) {
      setBusy(false);
      setMood("idle", "Ready");
      if (src.files.length) return checkCaptionsCard(src, preset);
      return askChoice("I can't find a caption file for this project. Captions I make are saved as .srt next to your project. For captions made another way, export them from Premiere first (Text panel › ··· › Export to SRT file).", [
        { label: "Pick an .srt file", value: "pick" },
        { label: "Cancel", value: "" }
      ]).then(function (v) {
        if (v !== "pick") return;
        var f = pickSrtFile();
        if (!f) return addNote("No file picked.");
        src.files = [{ path: f, name: path.basename(f), time: Date.now(), mine: true }];
        checkCaptionsCard(src, preset);
      });
    }).catch(function (err) {
      setBusy(false);
      failWith("Check captions")(err);
    });
  }

  function checkCaptionsCard(src, preset) {
    var fs = require("fs");
    var c = card("Check captions", "fix a word everywhere");
    c.el.classList.add("cc-card");
    var body = el("div", "card-rows cc-form");
    var file = src.files[0];
    var caps = [];

    // Which caption file (when there's more than one).
    var srcRow = el("div", "cc-src");
    srcRow.appendChild(el("div", "fe-label", "Captions"));
    var srcPick = null;
    if (src.files.length > 1) {
      srcPick = document.createElement("select");
      srcPick.className = "cc-select";
      srcPick.setAttribute("aria-label", "Caption file");
      src.files.slice(0, 30).forEach(function (f, i) {
        var o = document.createElement("option");
        o.value = String(i);
        o.textContent = f.name + (f.mine ? "  · this sequence" : "");
        srcPick.appendChild(o);
      });
      srcPick.addEventListener("change", function () { file = src.files[Number(srcPick.value)]; load(); });
      srcRow.appendChild(srcPick);
    } else {
      srcRow.appendChild(el("div", "cc-file", file.name));
    }
    var srcNote = el("div", "fe-len-note", "");
    srcRow.appendChild(srcNote);
    body.appendChild(srcRow);

    // Wrong word -> right word rows.
    body.appendChild(el("div", "fe-label", "Wrong word → right word"));
    var rowsEl = el("div", "cc-pairs");
    body.appendChild(rowsEl);
    var rows = [];
    function addRow(from, to) {
      var r = el("div", "cc-pair");
      var a = document.createElement("input");
      var b = document.createElement("input");
      a.type = b.type = "text";
      a.className = b.className = "gl-q-input";
      a.placeholder = "Wrong (e.g. Brite)";
      b.placeholder = "Right (e.g. Bright)";
      a.setAttribute("aria-label", "Wrong word");
      b.setAttribute("aria-label", "Right word");
      a.value = from || "";
      b.value = to || "";
      var arrow = el("span", "cc-arrow", "→");
      arrow.setAttribute("aria-hidden", "true");
      var n = el("span", "cc-n", "");
      var x = el("button", "cc-x", "✕");
      x.type = "button";
      x.title = "Remove this word";
      x.setAttribute("aria-label", "Remove this word");
      r.appendChild(a); r.appendChild(arrow); r.appendChild(b); r.appendChild(n); r.appendChild(x);
      rowsEl.appendChild(r);
      var row = { el: r, a: a, b: b, n: n };
      rows.push(row);
      a.addEventListener("input", update);
      b.addEventListener("input", update);
      [a, b].forEach(function (inp) {
        inp.addEventListener("keydown", function (e) {
          if (e.key !== "Enter") return;
          e.preventDefault();
          if (inp === a) b.focus(); else if (!go.disabled) go.click();
        });
      });
      x.addEventListener("click", function () {
        if (rows.length === 1) { a.value = b.value = ""; a.focus(); update(); return; }
        rows.splice(rows.indexOf(row), 1);
        r.remove();
        update();
      });
      return row;
    }
    var more = el("button", "btn small cc-more", "+ Another word");
    more.type = "button";
    more.addEventListener("click", function () { addRow().a.focus(); });
    body.appendChild(more);

    var keepLabel = el("label", "cc-keep");
    var keep = document.createElement("input");
    keep.type = "checkbox";
    keep.checked = localStorage.getItem("sce-cc-keep") !== "0";
    keep.addEventListener("change", function () { localStorage.setItem("sce-cc-keep", keep.checked ? "1" : "0"); });
    keepLabel.appendChild(keep);
    keepLabel.appendChild(el("span", "", "Always fix these in future captions too"));
    body.appendChild(keepLabel);

    // Words it already fixes every time, with a way to stop.
    var dictEl = el("div", "cc-dict");
    body.appendChild(dictEl);
    function paintDict() {
      dictEl.textContent = "";
      var dict = SCECaptions.loadDict();
      if (!dict.length) return;
      dictEl.appendChild(el("div", "fe-label", "Always fixed"));
      var chips = el("div", "cc-chips");
      dict.forEach(function (d) {
        var chip = el("span", "cc-chip", d.from + " → " + d.to);
        var del = el("button", "cc-chip-x", "✕");
        del.type = "button";
        del.title = "Stop fixing “" + d.from + "”";
        del.setAttribute("aria-label", "Stop fixing " + d.from);
        del.addEventListener("click", function () { SCECaptions.forgetWord(d.from); paintDict(); });
        chip.appendChild(del);
        chips.appendChild(chip);
      });
      dictEl.appendChild(chips);
    }
    paintDict();

    var preview = el("div", "cc-preview");
    preview.setAttribute("aria-live", "polite");
    body.appendChild(preview);
    c.el.appendChild(body);

    var foot = el("div", "card-foot");
    var go = el("button", "btn primary", "Fix captions");
    var no = el("button", "btn ghost", "Cancel");
    go.type = no.type = "button";
    foot.appendChild(go);
    foot.appendChild(no);
    c.el.appendChild(foot);

    function pairs() {
      return rows.map(function (r) { return { from: r.a.value.trim(), to: r.b.value.trim() }; });
    }
    var result = null;
    function update() {
      var ps = pairs();
      result = SCECaptions.replaceWords(caps, ps);
      // The count next to each row: how many places that word is in the captions.
      var k = 0;
      rows.forEach(function (r, i) {
        var p = ps[i];
        if (!p.from) { r.n.textContent = ""; r.n.className = "cc-n"; return; }
        var hits = SCECaptions.replaceWords(caps, [{ from: p.from, to: p.from + "\u0000" }]).hits;
        r.n.textContent = hits ? hits + "×" : "not found";
        r.n.className = "cc-n" + (hits ? " hit" : " miss");
        k++;
      });
      preview.textContent = "";
      var ready = result.changes.length && ps.some(function (p) { return p.from && p.to; });
      go.disabled = !ready;
      go.textContent = ready ? "Fix " + result.changes.length + " caption" + (result.changes.length === 1 ? "" : "s") : "Fix captions";
      if (!result.changes.length) {
        if (k && caps.length) preview.appendChild(el("div", "cc-empty", "That word isn't in these captions. Check the spelling the captions use."));
        return;
      }
      result.changes.slice(0, 40).forEach(function (ch) {
        var line = el("div", "cc-line");
        line.appendChild(timeLink(ch.start));
        var t = el("div", "cc-texts");
        var before = el("div", "cc-before", ch.before);
        var after = el("div", "cc-after", ch.after);
        before.dir = after.dir = "auto";
        t.appendChild(before);
        t.appendChild(after);
        line.appendChild(t);
        preview.appendChild(line);
      });
      if (result.changes.length > 40) preview.appendChild(el("div", "cc-empty", "+ " + (result.changes.length - 40) + " more"));
    }
    function load() {
      try {
        caps = SCECaptions.parseSrt(fs.readFileSync(file.path, "utf8"));
        srcNote.textContent = caps.length + " captions" + (file.mine ? " for “" + src.sequence + "”" : "") + ".";
      } catch (e) {
        caps = [];
        srcNote.textContent = "Couldn't read " + file.name + ": " + e.message;
      }
      update();
    }
    (preset && preset.length ? preset : [{}]).forEach(function (p) { addRow(p.from, p.to); });
    append(c.el);
    load();
    rows[0].a.focus();

    function close(meta) {
      c.el.classList.add("done");
      c.meta.textContent = meta;
      body.querySelectorAll("input,button,select").forEach(function (x) { x.disabled = true; });
      foot.remove();
    }
    go.addEventListener("click", function () {
      if (busy || !result || !result.changes.length) return;
      var ps = pairs().filter(function (p) { return p.from && p.to; });
      if (keep.checked) SCECaptions.rememberWords(ps);
      var fixed = result.caps;
      var n = result.changes.length;
      setBusy(true, "captions");
      setMood("writing", "Fixing your captions…");
      // A fixed French or bilingual file keeps its tag (… captions EN-FR 2.srt), so its track says what it is.
      var tagM = / captions(?: ([A-Z]{2}(?:-[A-Z]{2})?))?(?: \d+)?$/.exec(path.basename(file.path, ".srt"));
      var tag = tagM && tagM[1] ? tagM[1] : "";
      var name = file.mine && src.sequence ? src.sequence : path.basename(file.path, ".srt").replace(/ captions(?: [A-Z]{2}(?:-[A-Z]{2})?)?(?: \d+)?$/, "");
      var out;
      try { out = SCECaptions.saveSrt(src.projectPath, name, fixed, tag); }
      catch (err) { setBusy(false); return failWith("Check captions")(err); }
      close(n + " caption" + (n === 1 ? "" : "s") + " fixed");
      evalHost("sce_importCaptions(" + JSON.stringify(out) + ")").then(function (r) {
        addNote(r.trackCreated
          ? "Fixed " + ps.map(function (p) { return "“" + p.from + "” → “" + p.to + "”"; }).join(", ") + " in " + n + " caption" + (n === 1 ? "" : "s") +
            " and added them as a new caption track. Premiere doesn't let panels change a caption track, so delete the old one (click it in the timeline, press Delete) and give the new one your caption style." +
            (keep.checked ? " I'll fix " + (ps.length === 1 ? "this word" : "these words") + " in every caption I make from now on." : "")
          : captionTrackNote(r, fixed.length, out));
        setBusy(false);
        setMood("done", "Captions fixed");
      }).catch(failWith("Adding the fixed caption track"));
    });
    no.addEventListener("click", function () { close("cancelled"); });
  }

  function renderCaptionFixes(t, ph, fixes, hostInfo, lang) {
    var list = selectableCard("Caption fixes", fixes, function (row, f) {
      var line1 = el("div", "line1");
      line1.appendChild(timeLink(f.start));
      if (f.why) line1.appendChild(el("span", "tag", f.why));
      row.appendChild(line1);
      var before = el("div", "before", f.before);
      before.dir = "auto";
      var after = el("div", "after", f.after);
      after.dir = "auto";
      row.appendChild(before);
      row.appendChild(after);
    }, function (picked) {
      return ph.length + " lines checked · " + picked.length + "/" + fixes.length + " fixes";
    }, [
      { label: "Create caption track", primary: true, run: function (picked) {
        if (busy) return;
        setBusy(true, "captions");
        setMood("writing", "Writing captions…");
        list.done(translates(lang) ? "Making the " + LANGS[lang] + " captions…" : "Adding the caption track…");
        finishCaptions(SCECaptions.correctedWords(ph, picked), lang, t.sequence.name).then(function (f) {
          setBusy(true, "captions");
          setMood("writing", "Writing captions…");
          var out = SCECaptions.saveSrt(hostInfo.projectPath, t.sequence.name, f.caps, SCECaptions.langTag(lang));
          list.result.textContent = "Saved " + f.caps.length + " captions to " + out + ". Adding the track…";
          return evalHost("sce_importCaptions(" + JSON.stringify(out) + ")").then(function (r) {
            list.result.textContent = captionTrackNote(r, f.caps.length, out, f);
            setBusy(false);
            setMood("done", "Captions ready");
          });
        }).catch(failWith("Adding the caption track"));
      } },
      { label: "Cancel", run: function () { list.done("Cancelled. No captions were added."); } }
    ]);
    if (!fixes.length) list.result.textContent = "";
  }

  // ---------- full edit ----------
  // He puts all the footage on one timeline and pastes the script and idea; Claude watches every
  // clip and builds the whole edit (talking parts, B-roll, music, sound effects) in a new sequence.
  var FE_HINTS = {
    talking: "You talk to the camera. Claude watches every clip in the project, keeps your best takes in order and puts the shot that shows what you're saying over the words, then adds music and sound.",
    voiceover: "A voice over visuals. Put the voiceover on the timeline (or just paste the script). Claude watches every clip and puts the shot that shows each word right on that word.",
    music: "Music with video on top, no voice. Claude picks the song, finds its beat and cuts the clips that tell your idea on the beat."
  };
  var FE_PLACEHOLDER = {
    talking: "Tell me about it in your own words: what the video is about, the script, which clips to use where, what footage you have…",
    voiceover: "Tell me about it in your own words: the voiceover script, which clips to use where, what footage you have, the feel…",
    music: "Tell me about it in your own words: the idea, the mood, the order of shots, which clips to use, the kind of song…"
  };
  var FE_GUIDE_NOTES = {
    ask: "I ask you a few easy questions, write the full edit plan, you check it, then I edit by it. Nothing is guessed.",
    skip: "Straight to the edit from what you typed."
  };

  // Segmented control: [{ value, label }], returns { el, value() }.
  function segmented(name, options, initial, onChange) {
    var wrap = el("div", "fe-seg");
    wrap.setAttribute("role", "radiogroup");
    wrap.setAttribute("aria-label", name);
    var current = initial;
    var buttons = options.map(function (o) {
      var b = el("button", "fe-seg-btn", o.label);
      b.type = "button";
      b.setAttribute("role", "radio");
      b.dataset.value = o.value;
      if (o.title) b.title = o.title;
      b.addEventListener("click", function () { pick(o.value, true); });
      wrap.appendChild(b);
      return b;
    });
    function pick(v, fromUser) {
      current = v;
      buttons.forEach(function (b) {
        var on = b.dataset.value === String(v);
        b.classList.toggle("on", on);
        b.setAttribute("aria-checked", on ? "true" : "false");
        b.tabIndex = on ? 0 : -1;
      });
      if (fromUser && onChange) onChange(v);
    }
    wrap.addEventListener("keydown", function (e) {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      var i = options.map(function (o) { return String(o.value); }).indexOf(String(current));
      var n = options[(i + (e.key === "ArrowRight" ? 1 : options.length - 1)) % options.length];
      pick(n.value, true);
      buttons.filter(function (b) { return b.dataset.value === String(n.value); })[0].focus();
      e.preventDefault();
    });
    pick(initial, false);
    return { el: wrap, value: function () { return current; }, set: function (v) { pick(v, false); } };
  }

  var FE_CAM_NOTES = {
    auto: "Footage above your main clip that shares its sound gets synced as a second camera.",
    one: "",
    multi: "Camera 1 on the lowest track (its sound is used), camera 2 on the track above, anywhere. They're lined up by sound first, then Claude cuts between them."
  };

  function fullEditCard() {
    if (busy || job || pendingChoice) return;
    var typed = input.value.trim();
    input.value = "";
    var mode = SCEFullEdit.MODES[localStorage.getItem("sce-fe-mode")] ? localStorage.getItem("sce-fe-mode") : "talking";
    var aiNow = claude.setting() === "chatgpt" ? "chatgpt" : "claude";
    var c = card("Full edit", (aiNow === "chatgpt" ? "ChatGPT" : "Claude") + " edits the whole video");
    c.el.classList.add("fe-card");
    var body = el("div", "card-rows fe-form");

    body.appendChild(el("div", "fe-label", "Kind of video"));
    var kind = segmented("Kind of video", [
      { value: "talking", label: "Talking", title: "You talk to the camera; B-roll goes over you" },
      { value: "voiceover", label: "Voiceover", title: "A voice over visuals, no talking head" },
      { value: "music", label: "Music only", title: "Music with video on top, no voice" }
    ], mode, function (v) {
      localStorage.setItem("sce-fe-mode", v);
      hint.textContent = FE_HINTS[v];
      ta.placeholder = FE_PLACEHOLDER[v];
      refreshAuto();
      camRow.hidden = v !== "talking";
    });
    body.appendChild(kind.el);
    var hint = el("div", "hint fe-hint", FE_HINTS[mode]);
    body.appendChild(hint);

    var ta = document.createElement("textarea");
    ta.className = "fe-brief";
    ta.rows = 6;
    ta.placeholder = FE_PLACEHOLDER[mode];
    ta.setAttribute("aria-label", "Script and idea");
    ta.value = typed;
    body.appendChild(ta);

    var lenRow = el("div", "fe-len");
    lenRow.appendChild(el("div", "fe-label", "Length"));
    var length = segmented("Length", [
      { value: "auto", label: "Auto" }, { value: "30", label: "30s" }, { value: "45", label: "45s" },
      { value: "60", label: "60s" }, { value: "90", label: "90s" }
    ], localStorage.getItem("sce-fe-len") || "auto", function (v) { localStorage.setItem("sce-fe-len", v); refreshAuto(); });
    length.el.classList.add("fe-seg-small");
    lenRow.appendChild(length.el);
    var autoNote = el("div", "fe-len-note", "");
    lenRow.appendChild(autoNote);
    body.appendChild(lenRow);
    function autoSeconds() {
      var u = SCEStyle.usual(kind.value());
      return u.fixedCount && u.duration ? Math.round(u.duration) : 0;
    }
    function refreshAuto() {
      var a = autoSeconds();
      autoNote.textContent = length.value() !== "auto" ? "" : a ? "Auto: about " + a + "s, where you took your past " + SCEFullEdit.MODES[kind.value()].toLowerCase() + " edits."
        : "Auto: as long as the script needs.";
    }
    refreshAuto();

    // Cameras: one, or two and more filmed at once (synced by their sound before the edit).
    var camRow = el("div", "fe-len fe-cams-row");
    camRow.appendChild(el("div", "fe-label", "Cameras"));
    var cams = segmented("Cameras", [
      { value: "auto", label: "Auto", title: "If footage above camera 1 shares its sound, it's synced as a second camera" },
      { value: "one", label: "One", title: "One camera: anything on V2 is left as it is" },
      { value: "multi", label: "Two or more", title: "Camera 1 on the lowest track, camera 2 and 3 on the tracks above it, anywhere: they're lined up by sound first" }
    ], localStorage.getItem("sce-fe-cams") || "auto", function (v) { localStorage.setItem("sce-fe-cams", v); camNote.textContent = FE_CAM_NOTES[v]; });
    cams.el.classList.add("fe-seg-small");
    camRow.appendChild(cams.el);
    var camNote = el("div", "fe-len-note", FE_CAM_NOTES[cams.value()]);
    camRow.appendChild(camNote);
    camRow.hidden = mode !== "talking";
    body.appendChild(camRow);

    // Clips from: the whole project, or only the bins he picks (the footage timeline always counts).
    var savedBins = [];
    try { savedBins = JSON.parse(localStorage.getItem("sce-fe-bins") || "[]") || []; } catch (e) { savedBins = []; }
    var binRow = el("div", "fe-len fe-bins-row");
    binRow.appendChild(el("div", "fe-label", "Clips from"));
    var binChips = el("div", "fe-bins");
    binChips.setAttribute("role", "group");
    binChips.setAttribute("aria-label", "Bins to take clips from");
    var binNote = el("div", "fe-len-note", "");
    var chosen = {};
    savedBins.forEach(function (b) { chosen[b] = true; });
    var scope = segmented("Clips from", [
      { value: "all", label: "Whole project", title: "Any clip in any bin" },
      { value: "bins", label: "Only these bins", title: "Only clips in the bins you tick (and what's on the footage timeline)" }
    ], savedBins.length ? "bins" : "all", function (v) {
      localStorage.setItem("sce-fe-bins", v === "bins" ? JSON.stringify(Object.keys(chosen)) : "[]");
      paintBins();
    });
    scope.el.classList.add("fe-seg-small");
    binRow.appendChild(scope.el);
    binRow.appendChild(binChips);
    binRow.appendChild(binNote);
    body.appendChild(binRow);
    var binList = null;
    function paintBins() {
      var on = scope.value() === "bins";
      binChips.hidden = !on;
      binNote.textContent = "";
      if (!on) return;
      if (!binList) {
        binNote.textContent = "Reading your bins…";
        evalHost("sce_projectMedia()").then(function (pm) {
          var count = {};
          (pm.media || []).forEach(function (m) {
            if (m.kind === "audio") return;
            var parts = String(m.bin || "").split("/").filter(Boolean);
            for (var i = 1; i <= parts.length; i++) { var k = parts.slice(0, i).join("/"); count[k] = (count[k] || 0) + 1; }
          });
          binList = Object.keys(count).sort().map(function (k) { return { name: k, n: count[k] }; });
          paintBins();
        }, function () { binList = []; paintBins(); });
        return;
      }
      binChips.textContent = "";
      if (!binList.length) { binNote.textContent = "No bins with clips in this project: it will use every clip."; return; }
      binList.slice(0, 40).forEach(function (b) {
        var depth = b.name.split("/").length - 1;
        var chip = el("button", "fe-bin" + (chosen[b.name] ? " on" : ""), b.name.split("/").pop());
        chip.type = "button";
        chip.title = b.name + " · " + b.n + " clip" + (b.n === 1 ? "" : "s");
        chip.setAttribute("aria-pressed", chosen[b.name] ? "true" : "false");
        if (depth) chip.dataset.depth = String(Math.min(depth, 3));
        chip.appendChild(el("span", "fe-bin-n", String(b.n)));
        chip.addEventListener("click", function () {
          if (chosen[b.name]) delete chosen[b.name]; else chosen[b.name] = true;
          localStorage.setItem("sce-fe-bins", JSON.stringify(Object.keys(chosen)));
          chip.classList.toggle("on", !!chosen[b.name]);
          chip.setAttribute("aria-pressed", chosen[b.name] ? "true" : "false");
          noteBins();
        });
        binChips.appendChild(chip);
      });
      noteBins();
    }
    function noteBins() {
      var n = Object.keys(chosen).length;
      binNote.textContent = n ? n + " bin" + (n === 1 ? "" : "s") + " picked, plus what's on your footage timeline." : "Pick at least one bin, or it uses the whole project.";
    }
    paintBins();

    // Guideline first: questions in easy words, then a full edit plan he approves.
    var guideRow = el("div", "fe-len fe-guide-row");
    guideRow.appendChild(el("div", "fe-label", "Plan first"));
    var guide = segmented("Plan first", [
      { value: "ask", label: "Ask me, then plan", title: "A few easy questions, then a full edit guideline you check before it edits" },
      { value: "skip", label: "Skip", title: "Edit straight from what you typed" }
    ], localStorage.getItem("sce-fe-guide") || "ask", function (v) {
      localStorage.setItem("sce-fe-guide", v);
      guideNote.textContent = FE_GUIDE_NOTES[v];
      go.textContent = v === "ask" ? "Next: a few questions" : "Edit the whole video";
    });
    guide.el.classList.add("fe-seg-small");
    guideRow.appendChild(guide.el);
    var guideNote = el("div", "fe-len-note", FE_GUIDE_NOTES[guide.value()]);
    guideRow.appendChild(guideNote);
    body.appendChild(guideRow);

    // Who edits: starts on whoever the chat switch is on, and can be changed for this edit only.
    var aiRow = el("div", "fe-len fe-ai-row");
    aiRow.appendChild(el("div", "fe-label", "Edited by"));
    var ai = segmented("Edited by", [
      { value: "claude", label: "Claude", title: "Claude edits it, with Artlist and Epidemic Sound for music and sound effects" },
      { value: "chatgpt", label: "ChatGPT", title: "ChatGPT edits it, on your ChatGPT plan" }
    ], aiNow, function (v) {
      aiNote.textContent = FE_AI_NOTES[v];
      c.meta.textContent = (v === "chatgpt" ? "ChatGPT" : "Claude") + " edits the whole video";
    });
    ai.el.classList.add("fe-seg-small");
    aiRow.appendChild(ai.el);
    var aiNote = el("div", "fe-len-note", FE_AI_NOTES[aiNow]);
    aiRow.appendChild(aiNote);
    body.appendChild(aiRow);

    c.el.appendChild(body);
    var foot = el("div", "card-foot");
    var go = el("button", "btn primary", guide.value() === "ask" ? "Next: a few questions" : "Edit the whole video");
    var no = el("button", "btn", "Cancel");
    go.type = no.type = "button";
    foot.appendChild(go);
    foot.appendChild(no);
    c.el.appendChild(foot);
    append(c.el);
    ta.focus();
    function close(text) {
      c.el.classList.add("done");
      c.meta.textContent = text;
      ta.disabled = true;
      body.querySelectorAll("button").forEach(function (b) { b.disabled = true; });
      foot.remove();
    }
    go.addEventListener("click", function () {
      if (busy || job) return;
      var lenV = length.value();
      var settings = { mode: kind.value(), target: lenV === "auto" ? autoSeconds() : Number(lenV),
        bins: scope.value() === "bins" ? Object.keys(chosen) : [], cameras: kind.value() === "talking" ? cams.value() : "one", ai: ai.value() };
      if (settings.ai === "chatgpt" && !(claude.chatgpt && claude.chatgpt.installed() && claude.chatgpt.loginInfo().loggedIn)) {
        if (!claude.chatgpt || !claude.chatgpt.installed()) return addNote("ChatGPT isn't set up on this PC yet (Codex is missing). Pick Claude for this edit, or open Settings › AI provider.", "error");
        addNote("Sign in to ChatGPT first, then press the button again.");
        return signInChatGPT();
      }
      var asking = guide.value() === "ask";
      close((settings.ai === "chatgpt" ? "ChatGPT · " : "") + SCEFullEdit.MODES[settings.mode] + (settings.target ? ", about " + settings.target + "s" : "") +
        (settings.bins.length ? ", " + settings.bins.length + " bin" + (settings.bins.length === 1 ? "" : "s") : "") + (asking ? " · planning first" : " · started"));
      if (asking) guidelineFlow(ta.value.trim(), settings);
      else runFullEdit(ta.value.trim(), settings);
    });
    no.addEventListener("click", function () { close("cancelled"); });
  }


  // ---------- guideline before a Full edit ----------
  // He says in plain words what the video is; Claude asks a few easy questions, writes the full edit
  // guideline (every script line numbered, the shot for each, sound, look, checks), he approves or
  // changes it, and Full edit follows it as the master. Runs on its own Claude process (askAside).
  function askGuide(prompt) {
    if (window.SCE_DEV && window.__guideReply) return Promise.resolve(window.__guideReply(prompt));
    if (feAi === "chatgpt") return askChatGPT(prompt);
    return askAside(prompt);
  }

  // Full edit on ChatGPT: who edits the current Full edit ("claude" or "chatgpt").
  var feAi = "claude";
  var FE_AI_NOTES = {
    claude: "Claude edits it and gets music and sound effects from Artlist and Epidemic Sound.",
    chatgpt: "ChatGPT edits it. It can't reach Artlist or Epidemic Sound: it uses music already in your project, or marks where music and sound effects go."
  };
  // A one-off question to ChatGPT (with pictures if given). Claude answers if ChatGPT can't.
  function askChatGPT(prompt, images) {
    return new Promise(function (resolve, reject) {
      var text = "";
      claude.send(prompt, {
        onText: function (t) { text += t; },
        onNotice: function (n) { addNote(n); },
        onDone: function (r) { resolve((r && r.text) || text); },
        onError: reject
      }, { useChatGPT: true, oneShot: true, fresh: true, images: images || [], tools: "Read", model: "sonnet" });
    });
  }

  function guidelineFlow(words, settings) {
    if (busy || job) return;
    feAi = settings.ai === "chatgpt" ? "chatgpt" : "claude";
    var mode = SCEFullEdit.MODES[settings.mode] ? settings.mode : "talking";
    var ctx = { words: words, mode: mode, target: settings.target, cameras: settings.cameras, bins: settings.bins };
    var info = null;
    setBusy(true, "full-edit");
    setMood("thinking", "Reading your footage…");
    var step = addProgress("Looking at your timeline and project so my questions are about your real footage…");
    evalHost("sce_getSequenceInfo()").then(function (i) {
      info = i;
      ctx.sequence = { name: i.name, duration: i.duration };
      ctx.footage = SCEFullEdit.inventory(i);
      return evalHost("sce_projectMedia()").catch(function () { return { media: [] }; });
    }).then(function (pm) {
      ctx.media = pm.media || [];
      var audioOn = info.tracks.some(function (t) { return t.kind === "audio" && t.clips.length; });
      if (!(mode === "talking" || (mode === "voiceover" && audioOn))) return null;
      // The transcript is kept, so the Full edit after this doesn't listen again.
      setMood("thinking", "Listening to what's said…");
      return analysisForActiveSequence().catch(function () { return null; });
    }).then(function (a) {
      if (a && a.segments) ctx.transcript = a.segments.map(function (s) { return "[" + s.start.toFixed(1) + "] " + s.text; }).join("\n");
      setMood("thinking", "Thinking of what to ask you…");
      step.textContent = "Read " + (ctx.footage || []).length + " clip" + ((ctx.footage || []).length === 1 ? "" : "s") + " on “" + info.name + "”" +
        (ctx.media.length ? " and " + ctx.media.length + " in the project" : "") + (ctx.transcript ? ", plus what's said" : "") + ".";
      return askGuide(SCEGuideline.questionsPrompt(ctx));
    }).then(function (reply) {
      setBusy(false);
      setMood("idle", "Waiting for you");
      var parsed = SCEGuideline.parseQuestions(reply);
      if (!parsed.questions.length) {
        if (parsed.understood) addProgress("Got it: " + parsed.understood);
        return writeGuideline(ctx, parsed.understood, [], settings, info);
      }
      return guideQuestionsCard(parsed).then(function (answers) {
        if (answers === null) return;   // cancelled
        writeGuideline(ctx, parsed.understood, answers, settings, info);
      });
    }).catch(function (err) {
      setBusy(false);
      setMood("idle", "Waiting for you");
      addNote("Couldn't plan the edit (" + err.message + "). You can still run Full edit with Plan first on Skip.", "error");
    });
  }

  // Resolves [{ q, a }] (empty answers when he skips), or null when he cancels.
  function guideQuestionsCard(parsed) {
    return new Promise(function (resolve) {
      var c = card("Before I edit", parsed.questions.length + " quick question" + (parsed.questions.length === 1 ? "" : "s"));
      c.el.classList.add("gl-card");
      var body = el("div", "card-rows gl-qs");
      if (parsed.understood) {
        var got = el("div", "gl-understood");
        got.appendChild(el("span", "gl-understood-k", "What I understood"));
        got.appendChild(el("span", "", parsed.understood));
        body.appendChild(got);
      }
      var fields = parsed.questions.map(function (q, n) {
        var row = el("div", "gl-q");
        var label = el("label", "gl-q-text", (n + 1) + ". " + q.q);
        var inp = document.createElement("input");
        inp.type = "text";
        inp.className = "gl-q-input";
        inp.id = "gl-q-" + n + "-" + Date.now().toString(36);
        label.htmlFor = inp.id;
        inp.placeholder = q.options.length ? "Pick one, or type your own answer" : "Type your answer";
        row.appendChild(label);
        if (q.options.length) {
          var chips = el("div", "gl-chips");
          chips.setAttribute("role", "group");
          chips.setAttribute("aria-label", q.q);
          var btns = q.options.map(function (o) {
            var b = el("button", "gl-chip", o);
            b.type = "button";
            b.setAttribute("aria-pressed", "false");
            b.addEventListener("click", function () {
              inp.value = o;
              paint();
              inp.focus();
            });
            chips.appendChild(b);
            return b;
          });
          function paint() {
            btns.forEach(function (b) {
              var on = b.textContent === inp.value.trim();
              b.classList.toggle("on", on);
              b.setAttribute("aria-pressed", on ? "true" : "false");
            });
          }
          inp.addEventListener("input", paint);
          row.appendChild(chips);
        }
        row.appendChild(inp);
        inp.addEventListener("keydown", function (e) {
          if (e.key !== "Enter") return;
          e.preventDefault();
          var next = fields[n + 1];
          if (next) next.inp.focus(); else go.click();
        });
        body.appendChild(row);
        return { q: q.q, inp: inp };
      });
      c.el.appendChild(body);
      var foot = el("div", "card-foot");
      var go = el("button", "btn primary", "Write the edit plan");
      var skip = el("button", "btn", "Skip questions");
      var no = el("button", "btn ghost", "Cancel");
      go.type = skip.type = no.type = "button";
      foot.appendChild(go);
      foot.appendChild(skip);
      foot.appendChild(no);
      c.el.appendChild(foot);
      append(c.el);
      if (fields[0]) fields[0].inp.focus();
      function done(meta, value) {
        c.el.classList.add("done");
        c.meta.textContent = meta;
        body.querySelectorAll("input,button").forEach(function (x) { x.disabled = true; });
        foot.remove();
        resolve(value);
      }
      go.addEventListener("click", function () {
        var answers = fields.map(function (f) { return { q: f.q, a: f.inp.value.trim() }; });
        var n = answers.filter(function (a) { return a.a; }).length;
        done(n + " of " + fields.length + " answered", answers);
      });
      skip.addEventListener("click", function () { done("skipped", []); });
      no.addEventListener("click", function () { done("cancelled", null); });
    });
  }

  function writeGuideline(ctx, understood, answers, settings, info) {
    setBusy(true, "full-edit");
    setMood("thinking", "Writing the edit plan…");
    var step = addProgress("Writing the full edit plan: every line in order, the shot for each, sound and look…");
    return askGuide(SCEGuideline.guidelinePrompt(ctx, understood, answers)).then(function (reply) {
      setBusy(false);
      setMood("idle", "Waiting for you");
      var text = SCEGuideline.cleanGuideline(reply);
      if (text.length < 200) throw new Error("the plan came back empty");
      step.remove();
      guidelineCard(ctx, text, settings, info);
    }).catch(function (err) {
      setBusy(false);
      setMood("idle", "Waiting for you");
      addNote("Couldn't write the edit plan (" + err.message + "). Press Full edit to try again.", "error");
    });
  }

  // Saved next to the project (Sadek Editor/Guidelines) so he can open or reuse it. Returns the path or null.
  function saveGuideline(info, text) {
    try {
      var fs = require("fs");
      var dir = path.join(info && info.projectPath ? path.dirname(info.projectPath) : path.join(require("os").homedir(), "Music"), "Sadek Editor", "Guidelines");
      fs.mkdirSync(dir, { recursive: true });
      var name = String((info && info.name) || "Video").replace(/[\\/:*?"<>|]+/g, " ").trim() + " - edit plan.txt";
      var file = path.join(dir, name);
      fs.writeFileSync(file, text, "utf8");
      return file;
    } catch (e) { return null; }
  }

  function guidelineCard(ctx, text, settings, info) {
    var lines = SCEGuideline.scriptLines(text);
    var c = card("Edit plan", (lines ? lines + " script line" + (lines === 1 ? "" : "s") + " · " : "") + "check it, then I edit by it");
    c.el.classList.add("gl-card", "gl-plan");
    var view = el("div", "gl-text");
    view.setAttribute("tabindex", "0");
    view.setAttribute("aria-label", "Edit plan");
    var editor = document.createElement("textarea");
    editor.className = "gl-editor";
    editor.setAttribute("aria-label", "Edit plan text");
    editor.hidden = true;
    function paint() {
      view.textContent = "";
      text.split(/\r?\n/).forEach(function (line) {
        var heading = /^\s*(\d+\.\s*)?[A-Z][A-Z0-9 #&/'()\-–,]{3,}:?\s*$/.test(line) && !/^\s*S\d+/.test(line);
        var cls = heading ? "gl-h" : /^\s*S\d+\b/.test(line) ? "gl-s" : /^\s*\[/.test(line) ? "gl-pause" : "gl-l";
        view.appendChild(el("div", cls, line || "\u00a0"));
      });
    }
    paint();
    c.el.appendChild(view);
    c.el.appendChild(editor);

    var changeRow = el("div", "gl-change");
    changeRow.hidden = true;
    var changeIn = document.createElement("input");
    changeIn.type = "text";
    changeIn.className = "gl-q-input";
    changeIn.placeholder = "What should change? e.g. “end on the case closing”, “no music”, “use clip 12 for the hook”";
    changeIn.setAttribute("aria-label", "What should change");
    var changeGo = el("button", "btn small primary", "Update the plan");
    changeGo.type = "button";
    changeRow.appendChild(changeIn);
    changeRow.appendChild(changeGo);
    c.el.appendChild(changeRow);

    var foot = el("div", "card-foot");
    var go = el("button", "btn primary", "Edit with this plan");
    var change = el("button", "btn", "Change something");
    var hand = el("button", "btn", "Edit the text");
    var no = el("button", "btn ghost", "Cancel");
    [go, change, hand, no].forEach(function (b) { b.type = "button"; foot.appendChild(b); });
    c.el.appendChild(foot);
    append(c.el);
    go.focus();

    function sync() {
      if (!editor.hidden) { text = editor.value.trim(); }
    }
    hand.addEventListener("click", function () {
      if (editor.hidden) {
        editor.value = text;
        editor.hidden = false;
        view.hidden = true;
        hand.textContent = "Done editing";
        editor.style.height = Math.min(520, Math.max(220, view.scrollHeight)) + "px";
        editor.focus();
      } else {
        sync();
        editor.hidden = true;
        view.hidden = false;
        hand.textContent = "Edit the text";
        paint();
      }
    });
    change.addEventListener("click", function () {
      changeRow.hidden = !changeRow.hidden;
      if (!changeRow.hidden) changeIn.focus();
    });
    function revise() {
      var want = changeIn.value.trim();
      if (!want || busy) return;
      sync();
      changeGo.disabled = changeIn.disabled = true;
      c.el.classList.add("pending");
      setBusy(true, "full-edit");
      setMood("thinking", "Updating the plan…");
      askGuide(SCEGuideline.revisePrompt(ctx, text, want)).then(function (reply) {
        var next = SCEGuideline.cleanGuideline(reply);
        if (next.length < 200) throw new Error("the update came back empty");
        text = next;
        if (!editor.hidden) editor.value = text;
        paint();
        lines = SCEGuideline.scriptLines(text);
        c.meta.textContent = "updated: " + want.slice(0, 60) + (want.length > 60 ? "…" : "");
        changeIn.value = "";
      }).catch(function (err) {
        addNote("Couldn't update the plan (" + err.message + "). Use “Edit the text” to change it yourself.", "error");
      }).then(function () {
        setBusy(false);
        setMood("idle", "Waiting for you");
        c.el.classList.remove("pending");
        changeGo.disabled = changeIn.disabled = false;
        changeIn.focus();
      });
    }
    changeGo.addEventListener("click", revise);
    changeIn.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); revise(); } });

    function close(meta) {
      c.el.classList.add("done");
      c.meta.textContent = meta;
      editor.disabled = changeIn.disabled = true;
      changeRow.hidden = true;
      foot.remove();
    }
    go.addEventListener("click", function () {
      if (busy || job) return;
      sync();
      var file = saveGuideline(info, text);
      try { localStorage.setItem("sce-fe-last-plan", text); } catch (e) {}
      close("approved" + (file ? " · saved" : ""));
      if (file) addProgress("Saved the plan as “" + path.basename(file) + "” in Sadek Editor › Guidelines, next to your project.");
      runFullEdit(SCEGuideline.asBrief(text, ctx.words), Object.assign({}, settings, { guideline: true }));
    });
    no.addEventListener("click", function () { close("cancelled"); });
  }

  var feRun = null;   // the Full edit in progress: { files, looked, placed, built, captions }

  // ---------- Sync cameras ----------
  // The camera map of a synced sequence (by its id, or "last"), kept so a Continue, a later
  // chat or switch_angle still knows which file is which camera and how far apart they are.
  function camMapFor(id) {
    try { return JSON.parse(localStorage.getItem("sce-cams-" + id) || "null"); } catch (e) { return null; }
  }

  function camOffsetText(d) {
    var s = Math.abs(d);
    var t = s < 60 ? s.toFixed(s < 10 ? 3 : 2) + " s" : clock(s);
    return d === 0 ? "same start as camera 1" : "rolled " + t + (d > 0 ? " before" : " after") + " camera 1";
  }

  // Lines the other cameras up with camera 1 by their sound and builds "<footage> - cameras synced",
  // a copy of the footage sequence with every angle above camera 1, picture only. The footage
  // sequence itself never changes. Resolves { info } of the synced copy, or null to go on as is.
  function syncCameras(info, want) {
    var known = camMapFor(info.id);
    if (known && known.pairs && known.pairs.length) {
      feRun.cameras = known;
      localStorage.setItem("sce-cams-last", JSON.stringify(known));
      feEnter("fe_sync", "Cameras already synced", 1);
      addProgress("“" + info.name + "” is already a synced camera sequence: " + (known.cameras.length + 1) + " cameras.");
      return Promise.resolve(null);
    }
    feEnter("fe_sync", "Listening to every camera", 0);
    setMood("listening", "Syncing the cameras by their sound…");
    var result = null, durations = {};
    return SCECamSync.sync(info, {
      stopped: function () { return !feRun || feRun.stopped; },
      onProgress: function (done, total, label) { feEnter("fe_sync", label, total ? done / total * 0.85 : 0.85); }
    }).then(function (r) {
      result = r;
      if (!r.pairs.length) {
        var why = r.unmatched.map(function (u) { return path.basename(u.file) + " (" + u.why + ")"; }).slice(0, 4).join(", ");
        if (want === "multi") addNote("Couldn't sync the cameras: " + why + ". The edit goes on with camera 1 only. Check that camera 2 recorded sound and filmed the same take.", "error");
        else addProgress("The footage above camera 1 isn't a second camera (its sound doesn't match camera 1), so it stays as it is.");
        return null;
      }
      var files = [];
      r.pairs.forEach(function (p) { if (files.indexOf(p.b) === -1) files.push(p.b); });
      return Promise.all(files.map(function (f) {
        return SCEFullEdit._internal.probe(f).then(function (d) { durations[f] = d; }, function () { /* unknown: placements trust the clip */ });
      })).then(function () { return true; });
    }).then(function (go) {
      if (!go) return null;
      var places = SCECamSync.placements(info, result, durations);
      if (!places.length) {
        addNote("The cameras match, but camera 2 wasn't rolling during the parts of camera 1 on the timeline, so there's nothing to cut to.", "error");
        return null;
      }
      var removeFiles = [];
      result.pairs.forEach(function (p) { if (removeFiles.indexOf(p.b) === -1) removeFiles.push(p.b); });
      feEnter("fe_sync", "Lining the cameras up on the timeline", 0.9);
      var job = { sourceId: info.id, name: info.name + " - cameras synced", remove: removeFiles, placements: places };
      return evalHost("sce_camSyncCopy(" + JSON.stringify(JSON.stringify(job)) + ")").then(function (made) {
        return evalHost("sce_getSequenceInfo()").then(function (synced) {
          var tracks = {};
          (made.placed || []).forEach(function (p) { if (!tracks[p.camera]) tracks[p.camera] = p.track; });
          var map = {
            footageId: made.id, name: made.name, sourceId: info.id, sourceName: info.name, at: Date.now(),
            main: result.main, mainTrack: result.mainTrack,
            cameras: result.cameras.filter(function (k) { return result.pairs.some(function (p) { return p.camera === k.n; }); })
              .map(function (k) { return { n: k.n, track: tracks[k.n] || "V" + k.track, files: k.files }; }),
            pairs: result.pairs.map(function (p) {
              return { a: p.a, b: p.b, camera: p.camera, d: p.d, score: p.score, margin: p.margin, overlap: p.overlap, match: p.match, fine: p.fine };
            }),
            durations: durations, unmatched: result.unmatched
          };
          localStorage.setItem("sce-cams-" + made.id, JSON.stringify(map));
          localStorage.setItem("sce-cams-last", JSON.stringify(map));
          feRun.cameras = map;
          feRun.footageId = made.id;
          feRun.footageName = made.name;
          feEnter("fe_sync", "Cameras synced", 1);
          renderCamSync(map, made);
          return { info: synced };
        });
      });
    }).catch(function (err) {
      if (/^Stopped/.test(err.message)) throw err;
      addNote("Syncing the cameras failed (" + err.message + "). The edit goes on with camera 1 only.", "error");
      return null;
    });
  }

  // The card that says which camera is which, how far apart they were and how sure the match is.
  function renderCamSync(map, made) {
    var n = map.cameras.length + 1;
    var c = card("Cameras synced", n + " cameras · matched by sound");
    c.el.classList.add("cam-card");
    var list = el("div", "cam-list");
    function row(num, track, files, detail, badge, badgeKind) {
      var r = el("div", "cam-row");
      var chip = el("span", "cam-chip", String(num));
      chip.setAttribute("aria-label", "Camera " + num);
      r.appendChild(chip);
      var mid = el("div", "cam-mid");
      var top = el("div", "cam-top");
      top.appendChild(el("span", "cam-name", "Camera " + num));
      top.appendChild(el("span", "cam-track", track));
      if (badge) top.appendChild(el("span", "cam-badge " + badgeKind, badge));
      mid.appendChild(top);
      mid.appendChild(el("div", "cam-files", files));
      if (detail) mid.appendChild(el("div", "cam-detail", detail));
      r.appendChild(mid);
      list.appendChild(r);
    }
    row(1, "V" + (map.mainTrack || 1), map.main.map(function (f) { return path.basename(f); }).join(", "), "Its sound is the sound of the edit.", "Sound", "sound");
    map.cameras.forEach(function (k) {
      var pairs = map.pairs.filter(function (p) { return p.camera === k.n; });
      var strong = pairs.every(function (p) { return p.match === "strong"; });
      var first = pairs[0];
      row(k.n, k.track, pairs.map(function (p) { return path.basename(p.b); }).filter(function (v, i, a) { return a.indexOf(v) === i; }).join(", "),
        camOffsetText(first.d) + (first.fine ? ", to the frame" : ", to about a frame"),
        strong ? "Sure match" : "Good match", strong ? "strong" : "ok");
    });
    c.el.appendChild(list);
    (map.unmatched || []).forEach(function (u) {
      c.el.appendChild(el("div", "fe-warn", path.basename(u.file) + " (camera " + u.camera + ") was left out: " + u.why + "."));
    });
    c.el.appendChild(el("div", "hint fe-hint", "Made “" + made.name + "” with every angle above camera 1, picture only. Your footage sequence is untouched. " +
      "Claude cuts between the angles in the edit; you can also ask in chat, like “camera 2 from 0:12 to 0:18”."));
    append(c.el);
  }

  // Moves the Full edit bar forward only (Claude sometimes looks back at a clip late on).
  function feEnter(id, label, fraction) {
    if (!job || !feRun) return;
    var at = -1;
    job.stages.forEach(function (s, i) { if (s.id === id) at = i; });
    if (at === -1) return;
    if (at > job.at || !job.entered) job.enter(id, label);
    if (at === job.at) job.set(typeof fraction === "number" ? fraction : undefined, label);
  }

  function feProgress(name, args) {
    if (!feRun) return;
    if (name === "listen_to_footage") {
      if (!feRun.built) feEnter("fe_plan", "Listening to " + path.basename(String(args.path)));
    } else if (name === "look_at_footage") {
      // The panel watched every clip before the run; this is Claude checking a moment up close.
      feRun.looked[String(args.path)] = true;
      if (!feRun.built) feEnter("fe_plan", "Checking " + path.basename(String(args.path)));
    } else if (name === "music_beats") {
      feEnter("fe_music", "Finding the beat");
    } else if (name === "new_edit_sequence") {
      feRun.built = true;
      feEnter("fe_build", "Making the new sequence");
    } else if (name === "switch_angle") {
      feRun.built = true;
      feEnter("fe_build", "Camera " + args.camera + " at " + clock(Number(args.start) || 0));
    } else if (name === "place_clip" || name === "remove_clip") {
      if (/^A[34]$/i.test(String(args.track))) return feEnter("fe_music", "Placing " + (/^A4$/i.test(String(args.track)) ? "a sound effect" : "the music"));
      feRun.placed++;
      feEnter("fe_build", "Placing clip " + feRun.placed + (/^V[2-9]/i.test(String(args.track)) ? " (B-roll)" : ""));
    } else if (name === "download_to_project" || /artlist|epidemic/i.test(name)) {
      feEnter("fe_music");
    } else if (name === "music_ducking" || name === "smooth_music_ending" || name === "add_captions" || /premiere-pro/i.test(name)) {
      feEnter("fe_finish", TOOL_TEXT[name] ? TOOL_TEXT[name](args) : null);
    } else if (name === "look_at_timeline" && feRun.built) {
      feEnter("fe_check", "Watching the finished edit");
    }
  }

  // A soft two-note chime made in the panel (no sound file), rising when done, falling on a problem.
  function chime(ok) {
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      var ctx = new Ctx();
      (ok ? [659.25, 987.77] : [523.25, 392]).forEach(function (f, i) {
        var o = ctx.createOscillator(), g = ctx.createGain();
        var t = ctx.currentTime + i * 0.17;
        o.type = "sine";
        o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.16, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
        o.connect(g); g.connect(ctx.destination);
        o.start(t); o.stop(t + 1);
      });
      setTimeout(function () { try { ctx.close(); } catch (e) { /* gone */ } }, 1600);
    } catch (e) { /* no audio: the notification still shows */ }
  }

  // Windows notification, so he sees it from any app.
  function notifyWindows(title, text) {
    function psq(v) { return "'" + String(v).replace(/'/g, "''").replace(/[\r\n]+/g, " ").slice(0, 220) + "'"; }
    var ps = [
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
      "$x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
      "$n = $x.GetElementsByTagName('text')",
      "$n.Item(0).AppendChild($x.CreateTextNode(" + psq(title) + ")) > $null",
      "$n.Item(1).AppendChild($x.CreateTextNode(" + psq(text) + ")) > $null",
      "$id = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show((New-Object Windows.UI.Notifications.ToastNotification $x))"
    ].join("; ");
    try {
      require("child_process").execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden",
        "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")], { windowsHide: true }, function () {});
    } catch (e) { /* the chime and the card still say it */ }
  }

  function signalDone(ok, title, text) {
    chime(ok);
    notifyWindows(title, text);
  }

  // Music ducking without the card: finds the music and the voice, then ducks (medium by default).
  function autoDuck(strength) {
    var S = SCEDuck.SETTINGS;
    var level = S.strengths[strength] !== undefined ? strength : "medium";
    var plan, tempDir, wav;
    return evalHost("sce_duckPlan()").then(function (p) {
      plan = p;
      if (!plan.music.length) throw new Error("No music clip found to duck (music must be in a Music folder or named like music).");
      if (!plan.voiceTracks.length) { var skip = new Error("skip"); skip.skip = noVoiceReason(plan); throw skip; }
      tempDir = path.join(SCEClaude.TEMP_DIR, "duck-" + Date.now());
      fs.mkdirSync(tempDir, { recursive: true });
      wav = path.join(tempDir, "voice-only.wav");
      return evalHost("sce_duckExport(" + JSON.stringify(wav) + "," + JSON.stringify(SCEEnhance.presetFor(plan.sampleRate, tempDir)) + "," + JSON.stringify(JSON.stringify(plan)) + ")");
    }).then(function () {
      return SCEDuck.listen((SCEAnalyze.whereExe && SCEAnalyze.whereExe("ffmpeg")) || "ffmpeg", wav, tempDir, plan.end);
    }).then(function (heard) {
      if (!heard.phrases.length) throw new Error("No speech heard on " + plan.voiceTracks.map(function (t) { return "A" + t; }).join(", ") + ".");
      var request = {
        sequenceId: plan.sequenceId,
        music: plan.music.map(function (m) { return { track: m.track, start: m.start }; }),
        regions: heard.phrases.map(function (p) { return [Math.round(p[0] * 100) / 100, Math.round(p[1] * 100) / 100]; }),
        gapDb: S.gapDb, duckDb: S.strengths[level], attack: S.attack, release: S.release,
        eq: { freq: heard.hz, q: S.eq.q, boost: S.eq.boost }
      };
      return evalHost("sce_applyDuck(" + JSON.stringify(JSON.stringify(request)) + ")").then(function (r) {
        return { ducked: r.done.length, keyframes: r.keys, strength: level, eqNotchHz: heard.hz, problems: r.problems };
      });
    }).catch(function (err) {
      // No voice (a music-only video): nothing to do, not a failure.
      if (err.skip) return { skipped: true, reason: err.skip };
      throw err;
    });
  }

  // Smooth music ending (Echo out) without the card, on the music clip that ends last.
  function autoEnding() {
    var plan, info, clip, ending;
    return evalHost("sce_endingPlan()").then(function (p) {
      plan = p;
      return evalHost("sce_getHostInfo()");
    }).then(function (i) {
      info = i;
      clip = pickEndingClip(plan);
      if (!clip) throw new Error("No music clip found for the ending.");
      var tempDir = path.join(SCEClaude.TEMP_DIR, "ending-" + Date.now());
      fs.mkdirSync(tempDir, { recursive: true });
      var roomAfter = clip.nextStart >= 0 ? clip.nextStart - clip.end : Infinity;
      return SCEEnding.renderEcho({ ffmpeg: (SCEAnalyze.whereExe && SCEAnalyze.whereExe("ffmpeg")) || "ffmpeg", clip: clip, endAt: clip.end,
        fps: plan.fps, tempDir: tempDir, outDir: tempDir, name: clip.name, roomAfter: roomAfter });
    }).then(function (e) {
      ending = e;
      var outDir = SCEEnding.outFolder(info.projectPath);
      var stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
      var base = String(clip.name).replace(/\.[a-z0-9]{2,4}$/i, "").replace(/[<>:"/\\|?*]/g, " ").trim().slice(0, 60) || "Music";
      var file = path.join(outDir, base + " - echo ending " + stamp + ".wav");
      fs.copyFileSync(e.file, file);
      var request = { sequenceId: plan.sequenceId, music: { track: clip.track, start: clip.start }, at: e.at, file: file, sfx: [] };
      return evalHost("sce_applyEnding(" + JSON.stringify(JSON.stringify(request)) + ")");
    }).then(function (res) {
      return { clip: clip.name, cutAt: ending.cutAt, onBeat: !!ending.beatSure, ringsOutUntil: ending.endAt, problems: res.problems };
    });
  }

  // A hidden one-off Claude call: the clip catalogue asks Claude what each frame sheet shows.
  // Its own Claude process, so watching clips never collides with the chat or the edit itself.
  var catBridge = null;
  function catalogBridge() { if (!catBridge) catBridge = new SCEClaude.ClaudeBridge(); return catBridge; }
  function feAsk(prompt) {
    if (feAi === "chatgpt") {
      // ChatGPT gets the frame sheets attached as pictures (it can't open files itself).
      var sheets = [];
      prompt.replace(/  sheet: (.+)/g, function (m, p) { sheets.push(p.trim()); return m; });
      prompt = prompt.replace("Open every sheet with the Read tool and look closely.", "The sheets are attached as pictures, in the same order as the clips below. Look closely.");
      return askChatGPT(prompt, sheets).catch(function (err) { if (FE_LIMIT_RE.test(err.message)) err.fatal = true; throw err; });
    }
    return new Promise(function (resolve, reject) {
      var text = "";
      catalogBridge().send(prompt, {
        onText: function (chunk) { text += chunk; },
        onDone: function (r) { resolve((r && r.text) || text); },
        onError: function (err) { if (FE_LIMIT_RE.test(err.message)) err.fatal = true; reject(err); }
      }, { tools: "Read", model: "sonnet", fresh: true, claudeOnly: true });
    });
  }

  var FE_LIMIT_RE = /usage limit|limit reached|hit your (usage )?limit|out of (extra )?usage|rate.?limit|too many requests|\b429\b|overloaded|\b529\b|session limit|weekly limit|credit balance|quota/i;

  // settings: { mode: talking | voiceover | music, target: seconds or 0 }
  // again: { footageId, reason, cont } when it runs again after a stop ("Continue" or "Try again").
  function runFullEdit(brief, settings, again) {
    settings = settings || { mode: "talking", target: 0 };
    var mode = SCEFullEdit.MODES[settings.mode] ? settings.mode : "talking";
    feAi = settings.ai === "chatgpt" ? "chatgpt" : "claude";
    var who = feAi === "chatgpt" ? "ChatGPT" : "Claude";
    if (feAi === "claude" && claude.mode() !== "cli") {
      return addNote("Full edit needs Claude Code on this PC (it drives Premiere through the timeline tools).", "error");
    }
    if (!tools) return addNote("The timeline tools aren't running (Node.js is needed), so " + who + " can't edit yet.", "error");
    setBusy(true, "full-edit");
    setMood("thinking", "Getting to know your footage…");
    var info, items = [], heard = null;
    // After a stop the half-built edit may be open: go back to the footage sequence first.
    var opened = again && again.footageId
      ? evalHost("sce_openSequence(" + JSON.stringify(again.footageId) + ")").catch(function () {})
      : Promise.resolve();
    opened.then(function () { return evalHost("sce_getSequenceInfo()"); }).then(function (i) {
      info = i;
      var count = i.tracks.reduce(function (n, t) { return n + t.clips.length; }, 0);
      var audioOn = i.tracks.some(function (t) { return t.kind === "audio" && t.clips.length; });
      if (mode === "talking" && !count) { var empty = new Error("empty"); empty.emptySequence = i.name; throw empty; }
      var listen = mode === "talking" || (mode === "voiceover" && audioOn);
      // Two or more cameras: synced by sound before anything else, so the transcript and the
      // edit work from one timeline where every angle sits at the same moment.
      var camWant = mode === "talking" ? (settings.cameras || "auto") : "one";
      var camPlan = camWant !== "one" ? SCECamSync.cameras(i) : null;
      var syncing = !!(camPlan && (camPlan.others.length || camMapFor(i.id)));
      if (camWant === "multi" && !syncing) {
        addNote("You picked two or more cameras, but only V" + camPlan.mainTrack + " has footage. Put camera 2 on V" + (camPlan.mainTrack + 1) + " of “" + i.name + "” (anywhere, it doesn't need to line up) and run it again. Going on with one camera.");
      }
      feRun = { files: 1, looked: {}, placed: 0, built: false, captions: null, footageId: i.id, footageName: i.name, started: Date.now(),
        mode: mode, settings: settings, brief: brief, items: [], checked: false, stopped: false, cameras: null };
      startJob("full-edit", "Full edit", (syncing ? stages(["fe_sync"]) : []).concat(listen ? listenStages() : [])
        .concat(stages(["fe_watch", "fe_plan", "fe_build", "fe_music", "fe_finish", "fe_check"])),
        Math.max(i.duration / 60, 0.5));
      addProgress(SCEFullEdit.MODES[mode] + " video" + (settings.target ? ", about " + settings.target + "s" : "") + ", from “" + i.name + "”" +
        (count ? " (" + clock(i.duration) + ")" : "") + "." + (mode === "voiceover" && !audioOn ? " No voice on the timeline: it will lay the shots to the script and leave A1 for your voice." : ""));
      // A clean point to go back to before anything changes.
      return evalHost("sce_saveProject()").then(function () { addProgress("Saved your project first, so you can always go back."); }, function () {}).then(function () {
        if (!syncing) return null;
        return syncCameras(info, camWant).then(function (r) { if (r) info = r.info; });
      }).then(function () {
        if (!listen) return null;
        return analysisForActiveSequence().catch(function (err) {
          addNote("No transcript (" + err.message + "); " + who + " will go by the footage and the script.");
          return null;
        });
      });
    }).then(function (a) {
      heard = a;
      feEnter("fe_watch", "Finding every clip in the project", 0);
      setMood("thinking", "Watching every clip…");
      return evalHost("sce_projectMedia()").catch(function () { return { media: [] }; });
    }).then(function (pm) {
      items = SCECatalog.mergeItems(SCEFullEdit.inventory(info), pm.media || []);
      if (feRun.cameras) {
        // The other cameras are the talking footage from another angle, not B-roll to watch.
        var camFiles = {};
        feRun.cameras.pairs.forEach(function (p) { camFiles[String(p.b).toLowerCase()] = true; });
        items = items.filter(function (it) { return !camFiles[String(it.path).toLowerCase()]; });
      }
      if (settings.bins && settings.bins.length) {
        var all = items.length;
        items = SCECatalog.inBins(items, settings.bins);
        addProgress("Only clips from " + settings.bins.map(function (b) { return "“" + b + "”"; }).join(", ") + " (" + items.length + " of " + all + ").");
      }
      feRun.items = items;
      if (!items.length) {
        addNote("There are no video clips or stills in this project, so there's nothing to put on screen yet.");
        return items;
      }
      addProgress("Watching " + items.length + " clip" + (items.length === 1 ? "" : "s") + " in the project" + (pm.capped ? " (the first 800)" : "") + " so it knows what each one shows.");
      return SCECatalog.build(items, {
        sheetDir: path.join(SCEClaude.TEMP_DIR, "sheets"),
        ask: feAsk,
        stopped: function () { return !feRun || feRun.stopped; },
        onProgress: function (done, total, label) {
          feEnter("fe_watch", total ? "Watching clip " + Math.min(done + 1, total) + " of " + total : label, total ? done / total : 1);
        }
      });
    }).then(function () {
      if (!feRun || feRun.stopped) throw new Error("Stopped.");
      var seen = items.filter(function (it) { return it.seen; }).length;
      if (items.length) {
        addProgress("Watched " + seen + " of " + items.length + " clips" + (seen < items.length ? "; " + who + " will look at the other " + (items.length - seen) + " itself" : "") + ".");
      }
      feEnter("fe_plan", mode === "music" ? "Planning the shots" : "Matching shots to the words", 0);
      if (feAi === "chatgpt") return [];   // ChatGPT has no Artlist / Epidemic Sound
      return claude.listMcpServers().catch(function () { return []; });
    }).then(function (servers) {
      var ct = SCEFullEdit.connectorTools(servers);
      if (feAi === "chatgpt") {
        addNote("ChatGPT is editing this one. It can't reach Artlist or Epidemic Sound, so it uses music already in your project or marks where music and sound effects go.");
      } else if (!ct.music) {
        var signedOut = !(claude.accountInfo() || {}).loggedIn;
        addNote(signedOut
          ? "Claude Code is signed out, so Artlist and Epidemic Sound can't be reached: Claude will mark where music and sound effects go instead. Click “Sign in to Claude” at the top to fix it."
          : "No Artlist or Epidemic Sound connector is available, so Claude will mark where music and sound effects go instead.");
      }
      var transcript = heard ? heard.segments.map(function (s) { return "[" + s.start.toFixed(2) + "-" + s.end.toFixed(2) + "] " + s.text; }).join("\n") : "";
      var words = heard && heard.words ? heard.words : [];
      var extras = { guideline: !!settings.guideline, music: ct.music, premierePro: ct.premierePro, mode: mode, target: settings.target || 0, words: words, hasVoice: !!heard, cameras: feRun.cameras,
        catalog: SCECatalog.toPrompt(items), matches: mode === "music" ? "" : SCECatalog.matches(items, words) };
      var prompt = SCEFullEdit.buildPrompt(info, brief, transcript, extras) + SCEStyle.profile(mode) +
        (window.SCELearn ? SCELearn.profile(mode) : "") + SCEMemory.profile("rough-cut");
      feRun.scriptOnly = mode === "voiceover" && !heard;
      if (again && again.cont) {
        prompt += "\n\nCONTINUE WHERE IT STOPPED: an earlier run of this Full edit stopped part way" + (again.reason ? " (" + String(again.reason).slice(0, 160) + ")" : "") +
          ". It may already have made a new sequence named like \"" + info.name + " - Full edit\" with part of the edit in it. First list_sequences. If there is one, open_sequence the newest, " +
          "then get_clips and look_at_timeline to see what is done, and carry on from there: don't start over and don't redo what is already right. If there is none, start at step 3.";
      }
      var cfg = tools.ensureConfig ? tools.ensureConfig() : tools.configPath;
      var opts = { premiere: cfg, tools: "Read", model: "opus", claudeOnly: true, keepSession: true, useChatGPT: feAi === "chatgpt",
        onFail: function (err) { finishFullEdit(false, err.message); } };
      if (feAi !== "chatgpt" && (ct.allow.length || ct.deny.length)) opts.mcp = { allow: ct.allow, deny: ct.deny };
      feRun.ai = feAi;
      setBusy(false);
      var label = (again && again.cont ? "Full edit, continuing" : "Full edit") + " (" + SCEFullEdit.MODES[mode] + (feAi === "chatgpt" ? ", by ChatGPT" : "") + ")" +
        (brief ? ": " + (brief.length > 160 ? brief.slice(0, 160) + "…" : brief) : "");
      send(prompt, label, opts, function (text) { finishFullEdit(true, text); });
    }).catch(function (err) {
      if (err.emptySequence !== undefined) return fullEditEmpty(err.emptySequence, brief, settings);
      failWith("Full edit")(err);
      finishFullEdit(false, err.message);
    });
  }

  // Talking edit on an empty sequence: not a bug, so no red note. He picks how to go on:
  // the same brief as a Voiceover or Music-only edit (clips come from the project), or he adds his clip.
  function fullEditEmpty(name, brief, settings) {
    setBusy(false);
    setMood("idle", "Waiting for you");
    askChoice("“" + (name || "This sequence").trim() + "” is empty, and a Talking edit cuts the talking clip on V1. How do you want to go on?", [
      { label: "Voiceover edit", value: "voiceover", hint: "shots from the project, A1 left for your voice" },
      { label: "Music-only edit", value: "music", hint: "shots cut on the beat" },
      { label: "I'll add my clip", value: "", hint: "then press Full edit again" }
    ]).then(function (mode) {
      if (!mode) return addNote("Drop your talking clip on V1 of “" + (name || "the sequence").trim() + "”, then press Full edit again.");
      try { localStorage.setItem("sce-fe-mode", mode); } catch (e) {}
      var next = {};
      Object.keys(settings || {}).forEach(function (k) { next[k] = settings[k]; });
      next.mode = mode;
      runFullEdit(brief, next);
    });
  }

  // Where the picture is missing in a built edit: too little B-roll for a talking video, or gaps
  // (black) in a voiceover or music video. Null when it looks right.
  function feGap(info, run) {
    var dur = info.duration;
    if (!(dur > 3)) return null;
    if (run.mode === "talking") {
      var st = SCEStyle.stats(info);
      if (!st || st.brollCoverage === null) return null;
      var u = SCEStyle.usual("talking");
      var want = u.brollCoverage !== null ? u.brollCoverage : 40;
      if (st.brollCoverage >= Math.max(10, want * 0.5)) return null;
      return {
        short: "Adding the missing B-roll",
        say: "B-roll covers only " + st.brollCoverage + "% of the edit (you usually have about " + Math.round(want) + "%).",
        prompt: "CHECK: in the new edit, B-roll on V2 covers only " + st.brollCoverage + "% of the video; the editor normally uses about " + Math.round(want) + "%. " +
          "Add the missing B-roll now, in this same sequence, on V2 with video_only true: go through what he says and, over each word or idea that a clip in the catalogue shows, " +
          "place that shot starting on the word. Keep his face for the first second of the hook. Then get_clips and look_at_timeline, and say in two lines what you added."
      };
    }
    var spans = [];
    info.tracks.forEach(function (t) {
      if (t.kind !== "video") return;
      t.clips.forEach(function (c) { if (c.end - c.start > 0.04) spans.push([c.start, c.end]); });
    });
    spans.sort(function (a, b) { return a[0] - b[0]; });
    var holes = [], at = 0;
    spans.forEach(function (s) {
      if (s[0] - at > 0.12) holes.push([at, s[0]]);
      at = Math.max(at, s[1]);
    });
    if (dur - at > 0.12) holes.push([at, dur]);
    var missing = holes.reduce(function (n, h) { return n + h[1] - h[0]; }, 0);
    if (missing / dur < 0.05) return null;
    var where = holes.slice(0, 8).map(function (h) { return clock(h[0]) + "–" + clock(h[1]); }).join(", ");
    return {
      short: "Filling the gaps in the picture",
      say: "The picture is missing for " + missing.toFixed(1) + "s (" + where + ").",
      prompt: "CHECK: the picture of the new edit has gaps (black) at " + where + " (sequence time). Fill every gap on V1 with place_clip (video_only true) using a shot that shows what is " +
        (run.mode === "music" ? "next in the idea, cut on the beat" : "said there, starting on the word") + ". Then get_clips and say in two lines what you added."
    };
  }

  // After the run: one check that the picture is there (B-roll for talking, no gaps otherwise),
  // then the done signal, the finish card, what was built (to learn from his fixes) and captions.
  function finishFullEdit(ok, text) {
    var run = feRun;
    if (!run) return;
    if (!ok) {
      feRun = null;
      if (job) endJob("fail", "Didn't finish");
      signalDone(false, "Full edit stopped", String(text || "Something went wrong").slice(0, 160));
      return renderFullEditStopped(run, text);
    }
    evalHost("sce_getSequenceInfo()").then(function (info) {
      var isNew = info.id !== run.footageId;
      var gap = isNew ? feGap(info, run) : null;
      if (gap && !run.checked) {
        run.checked = true;
        addProgress(gap.say + " Asking " + (run.ai === "chatgpt" ? "ChatGPT" : "Claude") + " to fix that before it's done.");
        feEnter("fe_check", gap.short);
        var cfg = tools && (tools.ensureConfig ? tools.ensureConfig() : tools.configPath);
        var again = function () { finishFullEdit(true, text); };
        return send(gap.prompt, null, { premiere: cfg, tools: "Read", model: "opus", claudeOnly: true, useChatGPT: run.ai === "chatgpt", onFail: again }, again);
      }
      feRun = null;
      if (isNew) {
        SCEStyle.rememberFullEdit(info, run.mode);
        if (window.SCELearn) SCELearn.rememberBuild(info, run.mode);
      }
      if (job) endJob("done", isNew ? "“" + info.name + "” is ready" : "Done");
      var minutes = Math.max(1, Math.round((Date.now() - run.started) / 60000));
      signalDone(true, "Full edit is ready", (isNew ? info.name + ", " + clock(info.duration) : "Your edit") + " (took " + minutes + " min). Back to Premiere to watch it.");
      renderFullEditDone(info, isNew, run, gap);
      if (run.captions) setTimeout(function () { if (!busy && !job) captions(run.captions); }, 600);
    }, function () {
      feRun = null;
      if (job) endJob("done", "Done");
      signalDone(true, "Full edit is ready", "Back to Premiere to watch it.");
    });
  }

  function renderFullEditStopped(run, reason) {
    var msg = String(reason || "");
    var stopped = msg === "Stopped.";
    var limit = FE_LIMIT_RE.test(msg);
    var c = card("Full edit stopped", run.built ? "part of the edit is built" : "nothing built yet");
    c.el.classList.add("fe-stopped");
    c.el.appendChild(el("div", "hint fe-hint", stopped ? "You stopped it." + (run.built ? " What it built so far is still in the new sequence." : "")
      : limit ? "Claude hit its usage limit. When it resets, Continue picks up from where it stopped, so nothing is done twice."
      : "It stopped: " + msg.slice(0, 220)));
    var seen = (run.items || []).filter(function (it) { return it.seen; }).length;
    if (seen) c.el.appendChild(el("div", "fe-sub", "It already watched " + seen + " clip" + (seen === 1 ? "" : "s") + " and remembers them, so the next run starts faster."));
    var foot = el("div", "card-foot");
    function button(label, primary, cont) {
      var b = el("button", "btn" + (primary ? " primary" : ""), label);
      b.type = "button";
      b.addEventListener("click", function () {
        if (busy || job) return addNote("Wait for the current job to finish first.");
        foot.remove();
        c.meta.textContent = cont ? "continuing" : "trying again";
        runFullEdit(run.brief, run.settings, { footageId: run.footageId, reason: msg, cont: cont });
      });
      foot.appendChild(b);
    }
    if (run.built) button("Continue where it stopped", true, true);
    button("Try again", !run.built, false);
    c.el.appendChild(foot);
    append(c.el);
    // Out of usage: it carries on by itself when the limit resets.
    if (limit) {
      var auto = retryWhenLifted({ message: msg }, "the Full edit", function () {
        if (!foot.parentNode) return;   // he already pressed Continue or Try again
        foot.remove();
        c.meta.textContent = "continuing";
        runFullEdit(run.brief, run.settings, { footageId: run.footageId, reason: msg, cont: !!run.built });
      });
      foot.addEventListener("click", function () { if (limitWait === auto) auto.cancel(); }, true);
    }
  }

  function renderFullEditDone(info, isNew, run, gap) {
    var c = card("Full edit ready", isNew ? SCEFullEdit.MODES[run.mode] + " · " + clock(info.duration) : "");
    c.el.classList.add("fe-done");
    var st = isNew ? SCEStyle.stats(info) : null;
    var usual = SCEStyle.usual(run.mode);
    var rows = el("div", "fe-stats");
    // value, his usual for it (null = unknown), how far off counts as far
    function stat(label, value, shown, usualValue, unit, far) {
      if (value === null || value === undefined) return;
      var d = el("div", "fe-stat");
      d.appendChild(el("span", "fe-stat-v", shown));
      d.appendChild(el("span", "fe-stat-l", label));
      if (usualValue !== null && usualValue !== undefined) {
        var off = Math.abs(value - usualValue) > far;
        var u = el("span", "fe-stat-u" + (off ? " off" : ""), (off ? (value > usualValue ? "↑ " : "↓ ") : "≈ ") + "you " + Math.round(usualValue * 10) / 10 + unit);
        u.title = off ? "Far from how you usually edit" : "Close to how you usually edit";
        d.appendChild(u);
      }
      rows.appendChild(d);
    }
    if (st) {
      stat("length", info.duration, clock(info.duration), usual.duration, "s", Math.max(5, (usual.duration || 0) * 0.2));
      stat(run.mode === "talking" ? "talking shot" : "shot", st.talkShot, st.talkShot + "s", usual.talkShot, "s", 0.5);
      if (run.mode === "talking") stat("B-roll", st.brollCoverage, st.brollCoverage + "%", usual.brollCoverage, "%", 20);
      stat("cuts / min", st.cutsPerMin, String(st.cutsPerMin), usual.cutsPerMin, "", Math.max(6, (usual.cutsPerMin || 0) * 0.3));
    }
    if (rows.children.length) c.el.appendChild(rows);
    if (gap) c.el.appendChild(el("div", "fe-warn", gap.say + " Claude couldn't fill it: put more clips that show what you say in the project, or add them yourself."));
    c.el.appendChild(el("div", "hint fe-hint", isNew
      ? "Built in “" + info.name + "”. Your footage sequence is untouched. Change anything you like: what you fix here teaches the next " + SCEFullEdit.MODES[run.mode].toLowerCase() + " Full edit."
      : "Done. Have a look in Premiere."));

    // What it watched, and which clips made it into the edit.
    var items = run.items || [];
    if (items.length) {
      var usedPaths = [];
      info.tracks.forEach(function (t) { t.clips.forEach(function (cl) { if (cl.mediaPath) usedPaths.push(cl.mediaPath); }); });
      var list = SCECatalog.seenList(items, usedPaths);
      var used = list.filter(function (x) { return x.used; }).length;
      list.sort(function (a, b) { return (b.used ? 1 : 0) - (a.used ? 1 : 0); });
      var det = document.createElement("details");
      det.className = "fe-seen";
      var sum = document.createElement("summary");
      sum.appendChild(el("span", "fe-seen-t", "What it saw"));
      sum.appendChild(el("span", "fe-seen-n", items.length + " clip" + (items.length === 1 ? "" : "s") + " watched · " + used + " used"));
      det.appendChild(sum);
      var box = el("div", "fe-seen-list");
      list.slice(0, 250).forEach(function (x) {
        var row = el("div", "fe-seen-row" + (x.used ? " used" : ""));
        var top = el("div", "fe-seen-head");
        top.appendChild(el("span", "fe-seen-name", x.name));
        if (x.used) top.appendChild(el("span", "fe-badge", "in the edit"));
        row.appendChild(top);
        row.appendChild(el("div", "fe-seen-what", x.what + (x.talking ? " (talking to camera)" : "")));
        row.title = x.path;
        box.appendChild(row);
      });
      det.appendChild(box);
      c.el.appendChild(det);
    }

    var foot = el("div", "card-foot");
    var play = el("button", "btn primary", "Play from the start");
    play.type = "button";
    play.addEventListener("click", function () {
      evalHost("sce_setPlayhead(0)").then(function () { return evalHost("sce_playSequence()"); }).catch(function () {});
    });
    foot.appendChild(play);
    if (isNew) {
      var back = el("button", "btn", "Open the footage");
      back.type = "button";
      back.addEventListener("click", function () { evalHost("sce_openSequence(" + JSON.stringify(run.footageId) + ")").catch(function (e) { addNote(e.message, "error"); }); });
      foot.appendChild(back);
    }
    if (isNew && run.scriptOnly) {
      c.el.appendChild(el("div", "fe-sub", "Laid to the script, before your voice existed. Record it, put it on A1 of this edit, then Re-sync: every shot moves to start on the word it shows."));
      var resync = el("button", "btn", "Re-sync to my voice");
      resync.type = "button";
      resync.title = "After your recorded voice is on A1 of “" + info.name + "”: listens to it and moves each shot onto its word";
      resync.addEventListener("click", function () { resyncToVoice(info, run, resync); });
      foot.appendChild(resync);
    }
    c.el.appendChild(foot);
    append(c.el);
  }

  // A script-only voiceover edit, once his real voice is on A1: hear it, then move every shot so it
  // starts on the word it shows (same Claude session, so it knows why each shot is there).
  function resyncToVoice(info, run, button) {
    if (busy || job) return addNote("Wait for the current job to finish first.");
    if (!tools) return addNote("The timeline tools aren't running, so Claude can't move the shots.", "error");
    button.disabled = true;
    evalHost("sce_openSequence(" + JSON.stringify(info.id) + ")").then(function () {
      return evalHost("sce_getSequenceInfo()");
    }).then(function (seq) {
      var voice = seq.tracks.some(function (t) {
        return t.kind === "audio" && t.clips.some(function (c) { return !/music|song|bgm|sfx|whoosh|riser/i.test(c.name + " " + (c.mediaPath || "")); });
      });
      if (!voice) throw new Error("No voice on “" + seq.name + "” yet. Put your recorded voiceover on A1 of this edit, then press Re-sync again.");
      addProgress("Listening to your voice on “" + seq.name + "”, then moving each shot onto its word.");
      return analysisForActiveSequence();
    }).then(function (a) {
      var transcript = a.segments.map(function (s) { return "[" + s.start.toFixed(2) + "-" + s.end.toFixed(2) + "] " + s.text; }).join("\n");
      var words = SCEFullEdit.wordLines ? SCEFullEdit.wordLines(a.words) : "";
      var prompt = "RE-SYNC TO HIS VOICE: The editor recorded the voiceover and put it on the audio of the edit you built (\"" + info.name + "\", open now). " +
        "You laid the shots to the script before the voice existed, so they no longer land on the words. Here is what he actually says, with times in this sequence:\n" +
        transcript + (words ? "\n\nWORD TIMES:\n" + words : "") +
        "\n\nDo this in this sequence only: get_clips, then for every shot on V1 and up, find the words it was chosen for and move it (remove_clip, then place_clip with the same file and source in/out, video_only true) " +
        "so it starts on that word; trim or extend the neighbours so there are no gaps or black frames, and make the picture end with his last word. Keep the music and sound effects " +
        "where they are unless a hit has to follow its shot. Don't touch the voice. Then look_at_timeline over the whole edit and say in three lines what moved.";
      var cfg = tools.ensureConfig ? tools.ensureConfig() : tools.configPath;
      send(prompt, "Re-sync to my voice", { premiere: cfg, tools: "Read", model: "opus", claudeOnly: true, keepSession: true, useChatGPT: run.ai === "chatgpt",
        onFail: function () { button.disabled = false; } }, function () {
        button.disabled = false;
        button.textContent = "Re-sync again";
        evalHost("sce_getSequenceInfo()").then(function (now) { if (window.SCELearn && now.id === info.id) SCELearn.rememberBuild(now, run.mode); }, function () {});
      });
    }).catch(function (err) {
      button.disabled = false;
      addNote(err.message, /^No voice/.test(err.message) ? "" : "error");
    });
  }

  // ---------- music ----------
  // brief: what to look for; similarTo: a track for "More like this".
  function music(brief, similarTo) {
    if (busy || job) return;
    if (brief === undefined) {
      brief = input.value.trim();
      input.value = "";
    }
    setBusy(true, "music");
    sequenceMinutes().then(function (minutes) {
      startJob("music", "Music", listenStages().concat(stages(["search", "pick"])), minutes);
      return Promise.all([analysisForActiveSequence(), SCEMusic.getToolConfig(claude)]);
    }).then(function (r) {
      var a = r[0];
      var config = claude.mode() === "cli" ? r[1] : { artlist: false, epidemic: false, mcp: null };
      setBusy(false);
      job.enter("search");
      if (!config.mcp) {
        var signedOut = claude.mode() === "cli" && !(claude.accountInfo() || {}).loggedIn;
        addNote(signedOut
          ? "Claude Code is signed out on this PC, so Artlist and Epidemic Sound can't be reached and you'll get search terms instead of tracks. Click “Sign in to Claude” at the top, then press Music again."
          : "No Artlist or Epidemic Sound connector is available, so you'll get search terms instead of specific tracks.");
      }
      var label = similarTo ? "More like “" + similarTo.title + "”" : "Find music" + (brief ? ": " + brief : "");
      // Artlist and Epidemic Sound only exist on Claude, so real tracks need it; Sonnet answers sooner.
      send(SCEMusic.buildPrompt(a, brief, config, similarTo), label,
        config.mcp ? { mcp: config.mcp, model: "sonnet", hidden: true } : { fast: true, hidden: true }, function (text, result) {
          var found = SCEMusic.parseSuggestions(text, result.toolText, a.sequence.duration);
          if (!found) {
            endJob("fail", "Didn't finish");
            return addNote("Couldn't read the track list.", "error");
          }
          endJob("done", (found.picks.length + found.others.length) + " tracks found");
          renderMusic(found, brief);
        });
    }).catch(failWith("Music"));
  }

  // ---------- track player ----------
  // One shared player. Previews are decoded to a local file so every format plays here.
  var player = null;     // { track, peaks, button, onChange }

  function stopPreview() {
    preview.pause();
    if (player) player.button.classList.remove("playing");
    if (player) player.button.innerHTML = ICONS.play;
    player = null;
    document.querySelectorAll(".player").forEach(function (p) { p.hidden = true; });
  }

  function previewSrc(file) {
    return /^https?:/.test(file) ? file : "file:///" + encodeURI(file.replace(/\\/g, "/"));
  }

  function loudnessBars(canvas, peaks, progress) {
    var ctx = canvas.getContext("2d");
    var ratio = window.devicePixelRatio || 1;
    var w = canvas.clientWidth, h = canvas.clientHeight;
    canvas.width = w * ratio;
    canvas.height = h * ratio;
    ctx.scale(ratio, ratio);
    var css = getComputedStyle(document.documentElement);
    var bar = w / peaks.length;
    peaks.forEach(function (p, i) {
      ctx.fillStyle = (i + 0.5) / peaks.length <= progress ? css.getPropertyValue("--wax") : css.getPropertyValue("--border-strong");
      var height = Math.max(2, p * h);
      ctx.fillRect(i * bar, (h - height) / 2, Math.max(1, bar - 1), height);
    });
  }

  function musicPlayer() {
    var box = el("div", "player");
    box.hidden = true;
    var name = el("div", "player-name");
    var wave = document.createElement("canvas");
    wave.className = "player-wave";
    var time = el("div", "player-time");
    box.appendChild(name);
    box.appendChild(wave);
    box.appendChild(time);
    function paint() {
      if (!player || player.box !== box) return;
      var d = preview.duration || player.track.duration || 1;
      loudnessBars(wave, player.peaks, preview.currentTime / d);
      time.textContent = clock(preview.currentTime).replace(/\.\d$/, "") + " / " + clock(d).replace(/\.\d$/, "");
    }
    wave.addEventListener("click", function (e) {
      if (!player || !preview.duration) return;
      var r = wave.getBoundingClientRect();
      preview.currentTime = (e.clientX - r.left) / r.width * preview.duration;
      paint();
    });
    return { el: box, name: name, paint: paint };
  }

  function togglePreview(t, button, ui, onFail) {
    if (player && player.track === t) {
      if (preview.paused) preview.play(); else preview.pause();
      button.innerHTML = preview.paused ? ICONS.play : ICONS.pause;
      return;
    }
    stopPreview();
    button.classList.add("loading");
    var wanted = t;
    pendingPreview = wanted;
    SCEMusic.previewFile(t.previewUrl, SCEClaude.TEMP_DIR).then(function (file) {
      if (pendingPreview !== wanted) return;
      var peaks = SCEMusic.readPeaks(file, 90);
      preview.src = previewSrc(file);
      preview.currentTime = 0;
      player = { track: t, peaks: peaks, button: button, box: ui.el, paint: ui.paint };
      return preview.play().then(function () {
        if (t.hook && t.hook < (preview.duration || Infinity)) preview.currentTime = t.hook;
        button.classList.remove("loading");
        button.innerHTML = ICONS.pause;
        ui.name.textContent = t.title + (t.artist ? " · " + t.artist : "");
        ui.el.hidden = false;
        ui.paint();
        scrollDown();
      });
    }).catch(function (err) {
      button.classList.remove("loading");
      player = null;
      onFail("Couldn't play this preview: " + String(err.message).slice(0, 110));
    });
  }

  var pendingPreview = null;
  preview.addEventListener("timeupdate", function () {
    if (player && player.paint) player.paint();
  });
  preview.addEventListener("ended", function () {
    if (player) player.button.innerHTML = ICONS.play;
  });

  // ---------- download ----------
  function downloadTrack(t, row) {
    var actions = row.querySelector(".track-actions");
    var bar = el("div", "row-job");
    var label = el("span", "row-job-step", "Getting your licence link…");
    var pct = el("span", "row-job-pct", "0%");
    var track = el("div", "row-job-track");
    var fill = el("div", "row-job-fill");
    track.appendChild(fill);
    bar.appendChild(label);
    bar.appendChild(pct);
    bar.appendChild(track);
    actions.hidden = true;
    row.appendChild(bar);

    var progress = new SCEProgress.Job([
      { id: "link", label: "Getting your licence link…", base: 20 },
      { id: "file", label: "Downloading…", base: 15 },
      { id: "import", label: "Adding it to your project…", base: 2 }
    ], 1, function (p) {
      label.textContent = p.step;
      pct.textContent = p.percent + "%";
      fill.style.width = p.percent + "%";
    });

    evalHost("sce_getHostInfo()").then(function (info) {
      return SCEMusic.download(t, claude, info.projectPath, function (stage, fraction, text) {
        progress.enter(stage);
        progress.set(fraction, text ? "Downloading " + text : null);
      });
    }).then(function (r) {
      progress.enter("import");
      return evalHost("sce_importMusic(" + JSON.stringify(r.file) + ")").then(function () { return r; }, function (err) {
        r.importError = err.message;
        return r;
      });
    }).then(function (r) {
      progress.end("done", "Done");
      bar.remove();
      t.file = r.file;
      showDownloaded(t, row, r);
    }).catch(function (err) {
      progress.end("fail", "");
      bar.remove();
      actions.hidden = false;
      row.appendChild(el("div", "track-note error", "Download failed: " + String(err.message).slice(0, 180)));
    });
  }

  function showDownloaded(t, row, r) {
    var done = el("div", "track-done");
    var mark = el("span", "track-done-text");
    mark.innerHTML = ICONS.check;
    mark.appendChild(document.createTextNode(r.importError ? "Saved. Import it by hand" : "In your Music bin"));
    done.appendChild(mark);
    var add = el("button", "btn small", "Add to timeline at " + clock(t.startAt || 0).replace(/\.\d$/, ""));
    add.type = "button";
    add.addEventListener("click", function () {
      add.disabled = true;
      evalHost("sce_placeMusic(" + JSON.stringify(t.file) + "," + Number(t.startAt || 0) + ")").then(function (p) {
        add.textContent = "On " + p.track;
      }).catch(function (err) {
        add.disabled = false;
        addNote(err.message, "error");
      });
    });
    if (!r.importError) done.appendChild(add);
    var show = el("a", "", "Show file");
    show.addEventListener("click", function () {
      require("child_process").execFile("explorer.exe", ["/select,", t.file]);
    });
    done.appendChild(show);
    row.querySelector(".track-actions").remove();
    row.appendChild(done);
    if (r.watermarked) row.appendChild(el("div", "track-note error", "This file is watermarked: your plan doesn't cover this download."));
    scrollDown();
  }

  // ---------- music picker ----------
  function trackRow(t, ui, brief) {
    var row = el("div", "track");
    row.dataset.platform = t.platform;
    var play = el("button", "art");
    play.type = "button";
    play.setAttribute("aria-label", "Play " + (t.title || t.search));
    if (t.artworkUrl) play.style.backgroundImage = "url(\"" + t.artworkUrl + "\")";
    var note = null;
    if (t.previewUrl) {
      play.innerHTML = ICONS.play;
      play.addEventListener("click", function () {
        if (note) note.remove();
        togglePreview(t, play, ui, function (message) {
          note = el("div", "track-note error", message);
          row.appendChild(note);
        });
      });
    } else {
      play.disabled = true;
    }
    row.appendChild(play);

    var info = el("div", "track-info");
    var name = el("div", "track-name");
    name.appendChild(el("strong", "", t.verified ? t.title : "“" + t.search + "”"));
    info.appendChild(name);
    var facts = t.verified
      ? [t.artist, t.bpm ? t.bpm + " BPM" : "", t.duration ? clock(t.duration).replace(/\.\d$/, "") : "", t.energy ? t.energy + " energy" : ""]
      : ["search term", t.bpm ? t.bpm + " BPM" : "", t.energy ? t.energy + " energy" : ""];
    info.appendChild(el("div", "track-facts", facts.filter(Boolean).join(" · ")));
    if (t.why) info.appendChild(el("div", "track-why", t.why));
    row.appendChild(info);
    row.appendChild(el("span", "tag source " + (t.platform === "Artlist" ? "artlist" : "epidemic"), t.platform === "Artlist" ? "Artlist" : "Epidemic"));

    var actions = el("div", "track-actions");
    if (t.verified) {
      var get = el("button", "btn small icon", "Download");
      get.type = "button";
      get.insertAdjacentHTML("afterbegin", ICONS.download);
      get.title = "Saves a WAV next to your project and adds it to a Music bin. Counts as one download on your " + t.platform + " plan.";
      get.addEventListener("click", function () { downloadTrack(t, row); });
      actions.appendChild(get);
      var like = el("a", "", "More like this");
      like.addEventListener("click", function () { music(brief || "", t); });
      actions.appendChild(like);
    }
    var open = el("a", "", (t.pageUrl ? "Open on " : t.verified ? "Find on " : "Search ") + t.platform);
    open.addEventListener("click", function () { openExternal(t.pageUrl || t.searchUrl); });
    actions.appendChild(open);
    row.appendChild(actions);
    return row;
  }

  function renderMusic(found, brief) {
    var c = card("Music", found.picks.length + found.others.length + " tracks");
    c.el.classList.add("picker");

    // Search again from here, without going back to the chat box.
    var again = document.createElement("form");
    again.className = "picker-search";
    var field = document.createElement("input");
    field.type = "text";
    field.placeholder = "Describe it: dark, slow piano…";
    field.setAttribute("aria-label", "Describe the music");
    field.value = brief || "";
    var go = el("button", "btn small", "Search");
    go.type = "submit";
    again.appendChild(field);
    again.appendChild(go);
    again.addEventListener("submit", function (e) {
      e.preventDefault();
      music(field.value.trim());
    });
    c.el.appendChild(again);

    var filters = el("div", "card-tools");
    var rowsEl = el("div", "card-rows");
    var ui = musicPlayer();
    var showing = "all";
    function applyFilter() {
      rowsEl.querySelectorAll(".track").forEach(function (r) {
        r.hidden = showing !== "all" && r.dataset.platform !== showing;
      });
      filters.querySelectorAll(".btn").forEach(function (b) { b.classList.toggle("on", b.dataset.show === showing); });
    }
    [["All", "all"], ["Artlist", "Artlist"], ["Epidemic", "Epidemic Sound"]].forEach(function (f) {
      var b = el("button", "btn small", f[0]);
      b.type = "button";
      b.dataset.show = f[1];
      b.addEventListener("click", function () { showing = f[1]; applyFilter(); });
      filters.appendChild(b);
    });
    c.el.appendChild(filters);

    found.picks.forEach(function (t) { rowsEl.appendChild(trackRow(t, ui, brief)); });
    c.el.appendChild(rowsEl);
    if (found.others.length) {
      var more = el("button", "picker-more", "Show " + found.others.length + " more from these searches");
      more.type = "button";
      more.addEventListener("click", function () {
        more.remove();
        found.others.forEach(function (t) { rowsEl.appendChild(trackRow(t, ui, brief)); });
        applyFilter();
      });
      rowsEl.appendChild(more);
    }
    c.el.appendChild(ui.el);
    applyFilter();
    append(c.el);
    return { paint: ui.paint };
  }

  // ---------- settings ----------
  function openSettings(status) {
    var s = SCEClaude.loadSettings();
    $("set-provider").value = s.provider || "auto";
    $("set-gemini-model").value = s.geminiModel || SCEGemini.DEFAULT_MODEL;
    $("set-transcriber").value = s.transcriber || "auto";
    $("set-gemini-key").placeholder = s.geminiKey ? "saved (…" + s.geminiKey.slice(-4) + ")" : "AIza…";
    $("set-eleven-key").placeholder = s.elevenKey ? "saved (…" + s.elevenKey.slice(-4) + ")" : "sk_…";
    $("api-key").placeholder = s.apiKey ? "saved" : "sk-ant-…";
    $("anthropic-group").hidden = claude.mode() === "cli";
    paintChatgptHelp();
    setSettingsStatus(status || "", "");
    settingsEl.hidden = false;
  }

  // Under the AI provider menu when ChatGPT is picked: is it ready, and if not, the one thing to do.
  function paintChatgptHelp() {
    var help = $("chatgpt-help");
    if ($("set-provider").value !== "chatgpt" || !claude.chatgpt) { help.hidden = true; return; }
    help.hidden = false;
    help.className = "set-help";
    if (!claude.chatgpt.installed()) {
      help.className = "set-help warn";
      help.textContent = "ChatGPT runs through Codex, which isn't on this PC yet. In a terminal: npm install -g @openai/codex, then codex login. Until then Claude answers.";
      return;
    }
    var login = claude.chatgpt.loginInfo();
    if (!login.loggedIn) {
      help.className = "set-help warn";
      help.textContent = "Not signed in to ChatGPT yet. Until you are, Claude answers. ";
      var go = el("button", "btn small primary", "Sign in to ChatGPT");
      go.type = "button";
      go.addEventListener("click", signInChatGPT);
      help.appendChild(go);
      return;
    }
    help.textContent = "Ready: signed in to Codex with " + (login.how || "ChatGPT") + ". Chat and the timeline tools use ChatGPT; Music and Full edit's music stay on Claude (they need Artlist and Epidemic). If ChatGPT can't answer, Claude does, and says so.";
  }

  function setSettingsStatus(text, kind) {
    var st = $("set-status");
    st.textContent = text;
    st.className = "set-status" + (kind ? " " + kind : "");
  }

  function saveSettingsForm() {
    var s = SCEClaude.loadSettings();
    s.provider = $("set-provider").value;
    s.geminiModel = $("set-gemini-model").value;
    s.transcriber = $("set-transcriber").value;
    [["set-gemini-key", "geminiKey"], ["set-eleven-key", "elevenKey"], ["api-key", "apiKey"]].forEach(function (f) {
      var v = $(f[0]).value.trim();
      if (v) s[f[1]] = v;
      if (v && f[1] === "elevenKey") delete s.elevenPausedUntil;   // a new key gets a fresh try
      $(f[0]).value = "";
    });
    SCEClaude.saveSettings(s);
    refreshEngine(true);
    openSettings("Saved.");
    $("set-status").className = "set-status ok";
    showAccount();
  }

  function testKey(kind) {
    var field = kind === "gemini" ? "set-gemini-key" : "set-eleven-key";
    var key = $(field).value.trim() || SCEClaude.loadSettings()[kind === "gemini" ? "geminiKey" : "elevenKey"];
    if (!key) return setSettingsStatus("Paste a key first.", "err");
    setSettingsStatus("Testing…", "");
    (kind === "gemini" ? SCEGemini.testKey(key) : SCEElevenLabs.testKey(key)).then(function (r) {
      if (!r.ok) return setSettingsStatus("That key didn't work: " + r.message, "err");
      if (kind === "gemini") {
        var want = $("set-gemini-model").value;
        var has = r.models.indexOf(want) !== -1;
        setSettingsStatus("Gemini key works. " + (has ? want + " is available." : want + " isn't listed for this key; pick another model.") + " Press Save.", has ? "ok" : "err");
      } else {
        SCEClaude.pauseEleven(false);   // credits are back
        setSettingsStatus("ElevenLabs key can transcribe. Press Save.", "ok");
      }
    });
  }

  // ---------- account ----------
  // lastProvider: who answered the last request ("gemini" shows the Gemini pill).
  // ---------- Claude | ChatGPT switch under the message box ----------
  // One tap changes who answers; it's the same setting as Settings › AI provider. Claude goes back to
  // whatever Claude setting he had before (Auto or Claude only).
  function paintAiSwitch() {
    var sw = $("ai-switch");
    if (!sw) return;
    var setting = claude.setting();
    var gptReady = claude.chatgpt && claude.chatgpt.installed() && claude.chatgpt.loginInfo().loggedIn;
    sw.querySelectorAll("button").forEach(function (b) {
      var on = b.getAttribute("data-ai") === "chatgpt" ? setting === "chatgpt" : setting === "auto" || setting === "claude";
      b.setAttribute("aria-pressed", on ? "true" : "false");
      b.classList.toggle("warn", on && b.getAttribute("data-ai") === "chatgpt" && !gptReady);
    });
    var who = setting === "chatgpt" ? "ChatGPT" : setting === "gemini" ? "Gemini" : "Claude";
    $("input").placeholder = (window.SCEShell ? SCEShell.t("ask") : "Ask " + who) + "…";   // the switch below says who answers
    $("input").title = who + " answers (switch below the box)";
    sw.classList.toggle("locked", !!busy);
  }

  function switchAi(to) {
    if (busy) return addNote("Wait for this answer to finish, then switch.");
    var s = SCEClaude.loadSettings();
    var was = claude.setting();
    if ((to === "chatgpt") === (was === "chatgpt")) return;
    if (to === "chatgpt") {
      if (!claude.chatgpt || !claude.chatgpt.installed()) {
        openSettings();
        $("set-provider").value = "chatgpt";
        return paintChatgptHelp();
      }
      s.claudeProvider = was;              // where Claude goes back to
      s.provider = "chatgpt";
    } else {
      s.provider = s.claudeProvider === "claude" ? "claude" : "auto";
    }
    SCEClaude.saveSettings(s);
    showAccount();
    if (!settingsEl.hidden) openSettings();
    var talked = !!$("messages").querySelector(".msg.user");
    addNote((to === "chatgpt" ? "ChatGPT answers now" : "Claude answers now") +
      (talked ? ". It starts fresh: it doesn't see what you said to " + (to === "chatgpt" ? "Claude" : "ChatGPT") + " in this chat." : ".") +
      (to === "chatgpt" ? " Music stays on Claude." : ""));
    if (to === "chatgpt" && !claude.chatgpt.loginInfo().loggedIn) signInChatGPT();
    $("input").focus();
  }

  function showAccount(lastProvider) {
    setTimeout(paintServices, 0);
    setTimeout(paintAiSwitch, 0);
    var mode = claude.mode();
    var label = accountEl.querySelector(".label");
    var next = claude.provider();
    if (next === "chatgpt" || lastProvider === "chatgpt") {
      var gl = claude.chatgpt.loginInfo();
      accountEl.className = "account " + (gl.loggedIn ? "ok" : "warn") + " chatgpt";
      label.textContent = gl.loggedIn ? "ChatGPT" : "ChatGPT · signed out";
      accountEl.title = gl.loggedIn ? "Using ChatGPT through Codex (" + (gl.how || "ChatGPT") + " login). Music stays on Claude. Change in Settings."
        : "Not signed in to ChatGPT. Click to sign in with your ChatGPT account. Claude answers until then.";
      if (!gl.loggedIn) {
        label.textContent = "Sign in to ChatGPT";
        accountEl.classList.add("clickable");
      }
    } else if (next === "gemini" || lastProvider === "gemini") {
      accountEl.className = "account ok gemini";
      label.textContent = "Gemini";
      accountEl.title = "Using Gemini (" + (SCEClaude.loadSettings().geminiModel || SCEGemini.DEFAULT_MODEL) + ")" +
        (claude.setting() === "auto" ? "; Claude is tried again after its limit resets" : "") + ". Change in Settings.";
    } else if (mode === "cli") {
      var info = claude.accountInfo();
      if (info && info.loggedIn) {
        accountEl.className = "account ok";
        label.textContent = "Claude " + (info.plan ? info.plan.charAt(0).toUpperCase() + info.plan.slice(1) : "");
        accountEl.title = "Claude Code · " + info.email;
      } else {
        accountEl.className = "account warn";
        label.textContent = "Sign in to Claude";
        accountEl.title = "Claude Code is signed out, so chat falls back to Gemini and Music can't reach Artlist or Epidemic Sound. Click to sign in.";
        accountEl.classList.add("clickable");
      }
    } else if (mode === "api") {
      accountEl.className = "account ok";
      label.textContent = "API key";
    } else {
      accountEl.className = "account warn";
      label.textContent = "Not connected";
      accountEl.title = "Open Settings (gear icon) to add a Claude or Gemini key.";
    }
  }

  // ---------- music ducking ----------
  // The video's method plus ducking: music at about -10 dB, a dip under every phrase, and a Simple
  // Parametric EQ notch on the music where this voice sits (Q 4, -18 dB). Plan card first; Undo
  // puts the music volume back.
  // Why there's no voice to duck under, in plain words, from what each audio track holds.
  function noVoiceReason(plan) {
    var info = plan.trackInfo || [];
    var parts = info.filter(function (t) { return t.clips; }).map(function (t) {
      var what = t.voice ? (t.muted ? "voice, but muted" : "voice") : t.music && !t.sfx ? "music" : t.sfx && !t.music ? "sound effects" : "music and sound effects";
      return "A" + t.track + " " + what;
    });
    var mutedVoice = info.filter(function (t) { return t.voice && t.muted; });
    if (mutedVoice.length) {
      return "The voice track" + (mutedVoice.length > 1 ? "s are" : " is") + " muted (" + mutedVoice.map(function (t) { return "A" + t.track; }).join(", ") +
        "), so there's nothing to hear. Unmute it and run Music ducking again.";
    }
    return "There's no voice in this sequence, only " + (parts.length ? parts.join(", ") : "empty tracks") +
      ". Nothing to duck under: if it's a music-only video, the music can stay as it is. If the voice is there, it may be named or filed like music; rename it or move it out of the Music bin.";
  }

  function duckMusic() {
    if (busy || job) return;
    var plan, tempDir, wav;
    setBusy(true, "music");
    setMood("listening", "Finding the music and the voice…");
    evalHost("sce_duckPlan()").then(function (p) {
      plan = p;
      if (!plan.music.length) throw new Error("I couldn't tell which clips are music. Select your music clips in the timeline, then press Music › Music ducking again.");
      if (!plan.voiceTracks.length) { var why = new Error(noVoiceReason(plan)); why.quiet = true; throw why; }
      startJob("music", "Music ducking", stages(["export", "listen", "duck"]), plan.end / 60);
      tempDir = path.join(SCEClaude.TEMP_DIR, "duck-" + Date.now());
      fs.mkdirSync(tempDir, { recursive: true });
      wav = path.join(tempDir, "voice-only.wav");
      var preset = SCEEnhance.presetFor(plan.sampleRate, tempDir);
      job.enter("export", "Exporting your voice without the music");
      setStatus("Exporting your voice without the music (Premiere is busy until this finishes)…");
      return evalHost("sce_duckExport(" + JSON.stringify(wav) + "," + JSON.stringify(preset) + "," + JSON.stringify(JSON.stringify(plan)) + ")");
    }).then(function () {
      job.enter("listen", "Finding where you speak");
      setMood("listening", "Finding where you speak…");
      var ffmpeg = SCEAnalyze.whereExe ? SCEAnalyze.whereExe("ffmpeg") : "ffmpeg";
      return SCEDuck.listen(ffmpeg || "ffmpeg", wav, tempDir, plan.end);
    }).then(function (heard) {
      endJob("done", heard.phrases.length + " phrases found");
      setBusy(false);
      setMood("idle", "Ready");
      if (!heard.phrases.length) return addNote("I couldn't hear any speech on the voice tracks (" + plan.voiceTracks.map(function (t) { return "A" + t; }).join(", ") + "), so there's nothing to duck under.", "error");
      renderDuck(plan, heard);
    }).catch(function (err) {
      if (job) endJob("fail", "Didn't finish");
      setBusy(false);
      setMood(err.quiet ? "idle" : "error", err.quiet ? "Nothing to duck" : "Music ducking didn't run");
      addNote(err.message, err.quiet ? "" : "error");
    });
  }

  function renderDuck(plan, heard) {
    var S = SCEDuck.SETTINGS;
    var strength = "medium";
    var c = card("Music ducking", plan.music.length + " music clip" + (plan.music.length === 1 ? "" : "s"));
    var rows = el("div", "card-rows");
    function info(title, detail) {
      var r = el("div", "row static");
      r.appendChild(el("span", ""));
      r.appendChild(el("div", "line1", title));
      r.appendChild(el("span", "card-meta", ""));
      if (detail !== undefined) r.appendChild(el("div", "detail", detail));
      rows.appendChild(r);
      return r;
    }
    var musicNames = plan.music.slice(0, 3).map(function (m) { return m.name + " (A" + m.track + ")"; }).join(", ") + (plan.music.length > 3 ? " and " + (plan.music.length - 3) + " more" : "");
    info("🎵 Music: " + musicNames, plan.bySelection ? "The clips you selected." : "Found by name or Music folder. Select clips first to choose them yourself.");
    info("🗣 Your voice: " + heard.phrases.length + " phrases, " + (function (t) { return t >= 60 ? Math.floor(t / 60) + " min " + (t % 60) + " s" : t + " s"; })(Math.round(heard.speechSeconds)) + " of talking", "On " + plan.voiceTracks.map(function (t) { return "A" + t; }).join(", ") + ". Short breaths are joined so the music doesn't pump between words.");
    var levelRow = info("", "");
    var eqOn = true;
    var eqRow = info("", "Simple Parametric EQ on the music: a notch where your voice sits, so it isn't fighting the music (the video's trick)." + (heard.measured ? "" : " No clear peak in your voice, so the video's 1,500 Hz is used."));
    function paint() {
      var gap = S.gapDb, low = S.gapDb + S.strengths[strength];
      levelRow.querySelector(".line1").textContent = "🔉 Music " + gap + " dB between phrases, " + low + " dB under your voice";
      levelRow.querySelector(".detail").textContent = "Dips " + S.attack + " s before you speak and comes back over " + S.release + " s. If you already set the music quieter than " + gap + " dB, your level is kept for the gaps.";
      eqRow.querySelector(".line1").textContent = eqOn ? "🎚 EQ notch: " + heard.hz.toLocaleString() + " Hz, Q " + S.eq.q + ", " + S.eq.boost + " dB" : "🎚 EQ notch: off";
    }
    c.el.appendChild(rows);
    var tools = el("div", "card-tools");
    ["light", "medium", "strong"].forEach(function (k) {
      var b = el("button", "btn small" + (k === strength ? " primary" : ""), k.charAt(0).toUpperCase() + k.slice(1) + " (" + S.strengths[k] + " dB)");
      b.type = "button";
      b.addEventListener("click", function () {
        strength = k;
        [].forEach.call(tools.querySelectorAll(".strength"), function (x) { x.classList.remove("primary"); });
        b.classList.add("primary");
        paint();
      });
      b.classList.add("strength");
      tools.appendChild(b);
    });
    var eqBtn = el("button", "btn small", "EQ notch: on");
    eqBtn.type = "button";
    eqBtn.addEventListener("click", function () { eqOn = !eqOn; eqBtn.textContent = "EQ notch: " + (eqOn ? "on" : "off"); paint(); });
    tools.appendChild(eqBtn);
    c.el.insertBefore(tools, rows);
    paint();
    var result = el("div", "result", "Nothing changes until you press Duck the music. Undo puts the music volume back.");
    c.el.appendChild(result);
    var foot = el("div", "card-foot");
    var go = el("button", "btn primary", "Duck the music");
    go.type = "button";
    go.addEventListener("click", function () {
      if (busy || job) return;
      c.el.classList.add("done");
      setBusy(true, "music");
      setMood("writing", "Ducking the music…");
      result.textContent = "Adding volume keyframes" + (eqOn ? " and the EQ notch" : "") + "…";
      var request = {
        sequenceId: plan.sequenceId,
        music: plan.music.map(function (m) { return { track: m.track, start: m.start }; }),
        regions: heard.phrases.map(function (p) { return [Math.round(p[0] * 100) / 100, Math.round(p[1] * 100) / 100]; }),
        gapDb: S.gapDb, duckDb: S.strengths[strength], attack: S.attack, release: S.release,
        eq: eqOn ? { freq: heard.hz, q: S.eq.q, boost: S.eq.boost } : null
      };
      evalHost("sce_applyDuck(" + JSON.stringify(JSON.stringify(request)) + ")").then(function (r) {
        setBusy(false);
        setMood("done", "Music ducked");
        var lines = ["Ducked " + r.done.length + " music clip" + (r.done.length === 1 ? "" : "s") + " (" + r.keys + " volume keyframes)."];
        if (eqOn) {
          var ok = r.notches.filter(function (n) { return n.added; });
          var centreSet = ok.some(function (n) { return n.set && Object.keys(n.set).some(function (k) { return /center/i.test(k); }); });
          if (!ok.length) lines.push("The EQ notch wasn't added" + (r.notches[0] && r.notches[0].why ? " (" + r.notches[0].why + ")" : "") + ".");
          else if (centreSet) lines.push("EQ notch at " + heard.hz + " Hz, Q " + S.eq.q + ", " + S.eq.boost + " dB is on the music. Toggle it in Effect Controls to hear the difference.");
          else lines.push("Simple Parametric EQ is on the music, but Premiere didn't let me set its numbers: in Effect Controls set Center " + heard.hz + " Hz, Q " + S.eq.q + ", Boost " + S.eq.boost + " dB.");
        }
        if (r.problems.length) lines.push("Skipped: " + r.problems.join("; ") + ".");
        result.textContent = lines.join(" ");
        if (window.console) console.log("duck notches", JSON.stringify(r.notches));
        var undo = el("button", "btn small", "Undo volume");
        undo.type = "button";
        undo.addEventListener("click", function () {
          undo.remove();
          evalHost("sce_undoDuck(" + JSON.stringify(plan.sequenceId) + "," + JSON.stringify(JSON.stringify(r.done)) + ")").then(function (u) {
            result.textContent = "Put the volume of " + u.back + " music clip" + (u.back === 1 ? "" : "s") + " back as it was." + (eqOn ? " The EQ notch is still on: delete it in Effect Controls if you don't want it." : "");
          }, function (err) { addNote("Undo didn't work: " + err.message, "error"); });
        });
        result.appendChild(document.createTextNode(" "));
        result.appendChild(undo);
      }, failWith("Music ducking"));
    });
    var cancel = el("button", "btn", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", function () { c.el.classList.add("done"); result.textContent = "Cancelled. Nothing changed."; });
    foot.appendChild(go);
    foot.appendChild(cancel);
    c.el.appendChild(foot);
    append(c.el);
  }

  // ---------- smooth music ending ----------
  // His flow: click the music clip, Music › Smooth music ending, Start Echo out.
  // The ending is worked out from the clip's own end: it cuts just after the beat there and lets
  // the reverb ring out into the distance after it. lib/ending.js has the steps from his reference
  // video. (Pitch down was taken off in v1.23.0.)
  // Undo puts the clip back in one click.
  function musicEnding() {
    if (busy || job) return;
    setBusy(true, "music");
    setMood("listening", "Finding your music clip…");
    var plan;
    evalHost("sce_endingPlan()").then(function (p) {
      plan = p;
      return evalHost("sce_getHostInfo()");
    }).then(function (info) {
      setBusy(false);
      setMood("idle", "Ready");
      var clip = pickEndingClip(plan);
      if (!clip) throw new Error("I couldn't find a music clip. Click your music clip in the timeline to select it, then press Music › Smooth music ending again.");
      renderEnding(plan, info, clip);
    }).catch(function (err) {
      setBusy(false);
      setMood("error", "Smooth music ending didn't run");
      addNote(err.message, "error");
    });
  }

  // The clip he clicked; with nothing selected, the music clip that ends last.
  function pickEndingClip(plan) {
    var selected = plan.music.filter(function (m) { return m.selected; });
    var pool = selected.length ? selected : plan.music;
    var real = pool.filter(function (m) { return m.mediaPath && !m.nested; });
    var list = (real.length ? real : pool).slice().sort(function (a, b) { return b.end - a.end; });
    return list[0] || null;
  }

  function clockOf(s) {
    var m = Math.floor(s / 60), r = s - m * 60;
    return m + ":" + (r < 10 ? "0" : "") + r.toFixed(1);
  }

  function renderEnding(plan, info, clip) {
    var E = SCEEnding;
    var ffmpeg = (SCEAnalyze.whereExe && SCEAnalyze.whereExe("ffmpeg")) || "ffmpeg";
    var tempDir = path.join(SCEClaude.TEMP_DIR, "ending-" + Date.now());
    fs.mkdirSync(tempDir, { recursive: true });
    var undoInfo = null, working = false;

    var c = card("Smooth music ending", "");
    var rows = el("div", "card-rows");
    var r = el("div", "row static");
    r.appendChild(el("span", ""));
    r.appendChild(el("div", "line1", "🎵 " + clip.name + " (A" + clip.track + ")"));
    r.appendChild(el("span", "card-meta", "ends " + clockOf(clip.end)));
    r.appendChild(el("div", "detail", clip.selected ? "The clip you selected. The ending is built from where this clip ends."
      : "Nothing was selected, so I took the music clip that ends last. To use another one, click it in the timeline and press Smooth music ending again."));
    rows.appendChild(r);
    c.el.appendChild(rows);

    // One way to end it now (Pitch down was taken off): Echo out, as in his reference video.
    var pick = el("div", "ending-pick");
    var echoInfo = el("div", "ending-choice on");
    echoInfo.appendChild(el("span", "ending-choice-title", "🌫 Echo out"));
    echoInfo.appendChild(el("span", "ending-choice-text", "Cuts on the beat where your clip ends, then the song rings out into the distance in a big reverb."));
    pick.appendChild(echoInfo);
    c.el.appendChild(pick);
    var start = el("button", "btn primary", "Start Echo out");
    start.type = "button";

    var result = el("div", "result", "Press Start.");
    c.el.appendChild(result);
    var foot = el("div", "card-foot");
    var undo = el("button", "btn primary", "↶ Undo");
    undo.type = "button";
    undo.hidden = true;
    var close = el("button", "btn", "Close");
    close.type = "button";
    foot.appendChild(start);
    foot.appendChild(undo);
    foot.appendChild(close);
    c.el.appendChild(foot);

    function lock(on) {
      working = on;
      start.disabled = on || !!undoInfo;
    }

    start.addEventListener("click", function () {
      if (working || undoInfo || busy || job) return;
      lock(true);
      setBusy(true, "music");
      setMood("writing", "Finding the beat and adding the echo…");
      result.textContent = "Listening to the end of the song for the right beat…";
      // Room after the clip on its track, so the reverb tail never runs over the next clip.
      var roomAfter = clip.nextStart >= 0 ? clip.nextStart - clip.end : Infinity;
      var o = { ffmpeg: ffmpeg, clip: clip, endAt: clip.end, fps: plan.fps, tempDir: tempDir, outDir: tempDir, name: clip.name, roomAfter: roomAfter };
      var ending;
      E.renderEcho(o).then(function (e) {
        ending = e;
        result.textContent = "Putting it on the timeline…";
        // Files stay with the project, in Music\Endings.
        var outDir = E.outFolder(info.projectPath);
        var stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
        var base = String(clip.name).replace(/\.[a-z0-9]{2,4}$/i, "").replace(/[<>:"/\\|?*]/g, " ").trim().slice(0, 60) || "Music";
        var file = path.join(outDir, base + " - echo ending " + stamp + ".wav");
        fs.copyFileSync(e.file, file);
        var request = { sequenceId: plan.sequenceId, music: { track: clip.track, start: clip.start }, at: e.at, file: file, sfx: [] };
        return evalHost("sce_applyEnding(" + JSON.stringify(JSON.stringify(request)) + ")");
      }).then(function (res) {
        undoInfo = { sequenceId: plan.sequenceId, music: { track: clip.track, start: clip.start }, oldEnd: res.oldEnd, placed: res.placed };
        setBusy(false);
        lock(false);
        setMood("done", "Music ending added");
        var lines = [];
        lines.push("Done. " + (ending.beatSure ? "Cut on the beat at " + clockOf(ending.beatAt) : "No clear beat there, so it cuts at " + clockOf(ending.cutAt)) +
          " and the reverb rings out into the distance until " + clockOf(ending.endAt) + ".");
        if (res.problems.length) lines.push("Skipped: " + res.problems.join("; ") + ".");
        lines.push("Play it back. Not right? Press Undo.");
        result.textContent = lines.join(" ");
        start.hidden = true;
        undo.hidden = false;
      }).catch(function (err) {
        setBusy(false);
        lock(false);
        setMood("error", "The ending wasn't added");
        result.textContent = "Nothing changed. " + err.message;
        addNote("Smooth music ending: " + err.message, "error");
      });
    });

    undo.addEventListener("click", function () {
      if (!undoInfo || working) return;
      working = true;
      undo.disabled = true;
      evalHost("sce_undoEnding(" + JSON.stringify(JSON.stringify(undoInfo)) + ")").then(function (back) {
        undoInfo = null;
        undo.disabled = false;
        undo.hidden = true;
        start.hidden = false;
        lock(false);
        result.textContent = back.restored
          ? "Undone: your music is back as it was. Press Start to try again."
          : "Removed the ending, but I couldn't find your music clip to lengthen it again: drag its end back out (or press Ctrl+Z in Premiere).";
      }, function (err) {
        working = false;
        undo.disabled = false;
        addNote("Undo didn't work: " + err.message + " Press Ctrl+Z in Premiere instead.", "error");
      });
    });

    close.addEventListener("click", function () { c.el.classList.add("done"); });
    append(c.el);
  }

  // ---------- organize project ----------
  // Only loose items at the top of the Project panel move, each into his own bin for that kind
  // (found by name; made only when he has none). Bins, things already in bins and sequences are
  // never touched, nothing is deleted, and Undo puts the moved items back at the top.
  function organize() {
    if (busy || job) return;
    setBusy(true, "organize");
    setMood("thinking", "Looking at the loose items in the Project panel…");
    evalHost("sce_organizePlan()").then(function (plan) {
      setBusy(false);
      setMood("idle", "Ready");
      var order = ["Footage", "Audio", "Music", "Sound Effects", "Images", "Graphics"];
      var c = card("Organize project", plan.loose + " loose item" + (plan.loose === 1 ? "" : "s") + " at the top");
      var rows = el("div", "card-rows");
      order.forEach(function (kind) {
        var moving = plan.moves.filter(function (m) { return m.kind === kind; });
        if (!moving.length) return;
        var t = plan.targets[kind];
        var r = el("div", "row static");
        r.appendChild(el("span", ""));
        var line = el("div", "line1");
        var names = { Footage: ["clip", "clips"], Audio: ["audio file", "audio files"], Music: ["music track", "music tracks"], "Sound Effects": ["sound effect", "sound effects"], Images: ["image", "images"], Graphics: ["graphic", "graphics"] }[kind];
        line.appendChild(el("span", "", moving.length + " " + names[moving.length === 1 ? 0 : 1] + " → 📁 " + t.path.join(" / ")));
        if (t.create) line.appendChild(el("span", "tag", "new folder"));
        r.appendChild(line);
        r.appendChild(el("span", "card-meta", ""));
        r.appendChild(el("div", "detail", moving.slice(0, 4).map(function (m) { return m.name; }).join(", ") + (moving.length > 4 ? " and " + (moving.length - 4) + " more" : "")));
        rows.appendChild(r);
      });
      c.el.appendChild(rows);
      var stay = plan.stayingCount ? " " + plan.stayingCount + " loose item" + (plan.stayingCount === 1 ? "" : "s") + " (sequences and anything unknown) stay where " + (plan.stayingCount === 1 ? "it is" : "they are") + "." : "";
      var result = el("div", "result", plan.moves.length
        ? plan.moves.length + " loose item" + (plan.moves.length === 1 ? "" : "s") + " move into your folders." + stay + " Nothing inside your folders is touched, no folder is deleted, and Undo puts them back."
        : "Nothing loose to sort: everything at the top is a folder or a sequence." + stay);
      c.el.appendChild(result);
      var foot = el("div", "card-foot");
      if (plan.moves.length) {
        var go = el("button", "btn primary", "Organize");
        go.type = "button";
        go.addEventListener("click", function () {
          if (busy || job) return;
          c.el.classList.add("done");
          setBusy(true, "organize");
          result.textContent = "Moving " + plan.moves.length + " items…";
          var moves = plan.moves.map(function (m) { return { id: m.id, to: m.to, name: m.name }; });
          evalHost("sce_organizeApply(" + JSON.stringify(JSON.stringify(moves)) + ")").then(function (r) {
            setBusy(false);
            setMood("done", "Project organized");
            result.textContent = "Moved " + r.moved + " loose item" + (r.moved === 1 ? "" : "s") + " into your folders" +
              (r.made.length ? " (made " + r.made.map(function (p) { return "“" + p.join(" / ") + "”"; }).join(", ") + ")" : "") + "." +
              (r.failed.length ? " Didn't move: " + r.failed.join(", ") + "." : "");
            var undo = el("button", "btn small", "Undo");
            undo.type = "button";
            undo.addEventListener("click", function () {
              undo.remove();
              evalHost("sce_organizeUndo(" + JSON.stringify(JSON.stringify(r.done)) + "," + JSON.stringify(JSON.stringify(r.made)) + ")").then(function (u) {
                result.textContent = "Put " + u.back + " item" + (u.back === 1 ? "" : "s") + " back at the top of the Project panel.";
              }, function (err) { addNote("Undo didn't work: " + err.message, "error"); });
            });
            result.appendChild(document.createTextNode(" "));
            result.appendChild(undo);
          }, failWith("Organizing the project"));
        });
        foot.appendChild(go);
      }
      var cancel = el("button", "btn", plan.moves.length ? "Cancel" : "Close");
      cancel.type = "button";
      cancel.addEventListener("click", function () { c.el.classList.add("done"); if (plan.moves.length) result.textContent = "Cancelled. Nothing moved."; });
      foot.appendChild(cancel);
      c.el.appendChild(foot);
      append(c.el);
    }).catch(failWith("Organize"));
  }

  // ---------- most-used effects ----------
  // Counts the effects on every clip of every sequence, remembers the counts per project (so the
  // top 5 is across all his projects), and applies a clicked effect to the selected clips.
  function fxKey(e) { return e.kind + ":" + e.name; }
  function fxTotals(s) {
    var u = s.fxUsage || {};
    var totals = {};
    Object.keys(u.projects || {}).forEach(function (p) {
      var m = u.projects[p];
      Object.keys(m).forEach(function (k) { totals[k] = (totals[k] || 0) + m[k]; });
    });
    Object.keys(u.applied || {}).forEach(function (k) { totals[k] = (totals[k] || 0) + u.applied[k]; });
    return totals;
  }

  var allEffects = null;   // every effect Premiere has, for search (asked once per session)
  function effects() {
    if (busy || job) return;
    setMood("thinking", "Counting your effects…");
    Promise.all([
      evalHost("sce_effectUsage()"),
      allEffects ? Promise.resolve({ effects: allEffects }) : evalHost("sce_effectNames()").catch(function () { return { effects: [] }; })
    ]).then(function (r) {
      setMood("idle", "Ready");
      allEffects = r[1].effects;
      var s = SCEClaude.loadSettings();
      s.fxUsage = s.fxUsage || { projects: {}, applied: {} };
      s.fxUsage.projects = s.fxUsage.projects || {};
      var here = {};
      r[0].effects.forEach(function (e) { here[fxKey(e)] = e.count; });
      if (r[0].project) s.fxUsage.projects[r[0].project] = here;
      SCEClaude.saveSettings(s);
      renderEffects(fxTotals(s), Object.keys(s.fxUsage.projects).length);
    }).catch(failWith("Most-used effects"));
  }

  function renderEffects(totals, projects) {
    var c = card("Most-used effects", projects > 1 ? "across " + projects + " projects" : "in this project");
    var ranked = Object.keys(totals).map(function (k) {
      var i = k.indexOf(":");
      return { kind: k.slice(0, i), name: k.slice(i + 1), count: totals[k] };
    }).sort(function (a, b) { return b.count - a.count; });
    var result = el("div", "result", "Select clips (or an adjustment layer) in the timeline, then click an effect to add it.");

    function apply(e) {
      result.textContent = "Adding " + e.name + "…";
      evalHost("sce_applyEffect(" + JSON.stringify(e.name) + "," + JSON.stringify(e.kind) + ")").then(function (r) {
        result.textContent = "Added " + r.effect + " to " + r.applied + " clip" + (r.applied === 1 ? "" : "s") + (r.clips.length ? " (" + r.clips.join(", ") + (r.applied > r.clips.length ? "…" : "") + ")" : "") + ". Ctrl+Z undoes it.";
        var s = SCEClaude.loadSettings();
        s.fxUsage = s.fxUsage || { projects: {}, applied: {} };
        s.fxUsage.applied = s.fxUsage.applied || {};
        s.fxUsage.applied[fxKey(e)] = (s.fxUsage.applied[fxKey(e)] || 0) + 1;
        SCEClaude.saveSettings(s);
      }, function (err) { result.textContent = err.message; });
    }

    function fxRow(e, rank) {
      var r = el("div", "row fx-row");
      r.appendChild(el("span", "fx-rank", rank ? String(rank) : ""));
      var line = el("div", "line1");
      line.appendChild(el("span", "", e.name));
      if (e.kind === "audio") line.appendChild(el("span", "tag", "audio"));
      r.appendChild(line);
      r.appendChild(el("span", "card-meta", e.count ? "used " + e.count + "×" : ""));
      r.title = "Add " + e.name + " to the selected " + (e.kind === "audio" ? "audio clips" : "clips");
      r.addEventListener("click", function () { apply(e); });
      return r;
    }

    var top = el("div", "card-rows");
    if (ranked.length) ranked.slice(0, 5).forEach(function (e, i) { top.appendChild(fxRow(e, i + 1)); });
    else top.appendChild(el("div", "result", "No effects on any clip in this project yet. Search below to add one."));
    c.el.appendChild(top);

    var tools = el("div", "card-tools");
    var search = el("input", "fx-search");
    search.type = "search";
    search.placeholder = "Search any effect (e.g. lumetri, blur, crop)…";
    search.setAttribute("aria-label", "Search effects");
    tools.appendChild(search);
    c.el.appendChild(tools);
    var found = el("div", "card-rows");
    c.el.appendChild(found);
    search.addEventListener("input", function () {
      var q = search.value.trim().toLowerCase();
      found.textContent = "";
      if (!q) return;
      var seen = {};
      var hits = ranked.concat((allEffects || []).map(function (e) { return { kind: e.kind, name: e.name, count: 0 }; }))
        .filter(function (e) {
          var k = fxKey(e);
          if (seen[k] || e.name.toLowerCase().indexOf(q) === -1) return false;
          seen[k] = true;
          return true;
        }).slice(0, 8);
      if (!hits.length) found.appendChild(el("div", "result", "No effect matches “" + search.value + "”."));
      hits.forEach(function (e) { found.appendChild(fxRow(e, 0)); });
    });
    search.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") { var first = found.querySelector(".fx-row"); if (first) first.click(); }
    });
    c.el.appendChild(result);
    append(c.el);
    setTimeout(function () { try { search.focus(); } catch (e) { /* panel not focused */ } }, 50);
  }

  // ---------- speech-to-text status line ----------
  // "Speech: ElevenLabs · 41,200 credits left" / "Speech: Adobe Podcast (ElevenLabs is out of credits)".
  // Credits are asked for at start, after Settings and after each job (at most once a minute).
  var creditsSeen = null, creditsAt = 0;
  function fmtCredits(n) { return n >= 10000 ? Math.round(n / 1000) + "k" : String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ","); }
  function fmtDay(ms) { var d = new Date(ms); return ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()] + " " + d.getDate(); }

  // The header pill: "ElevenLabs 41.2k" with a bar of what's left this month.
  function paintCredits(s, c) {
    var pill = $("credits");
    if (!pill) return;
    pill.hidden = !s.elevenKey;
    if (!s.elevenKey) return;
    var num = $("credits-num"), fill = $("credits-fill");
    pill.classList.remove("warn", "low", "unknown");
    if (!c) { num.textContent = "…"; fill.style.width = "0"; pill.title = "Checking ElevenLabs credits…"; return; }
    if (!c.ok) {
      pill.classList.add("unknown");
      num.textContent = "?";
      fill.style.width = "0";
      pill.title = "Can't read your ElevenLabs credits: " + c.message + ". Click to fix it.";
      return;
    }
    var n = c.left;
    num.textContent = n >= 1000 ? (n / 1000).toFixed(n >= 100000 ? 0 : 1).replace(/\.0$/, "") + "k" : String(n);
    var pct = c.limit ? Math.max(0, Math.min(100, Math.round(n / c.limit * 100))) : 0;
    fill.style.width = pct + "%";
    if (n < 3000) pill.classList.add("low"); else if (pct < 20) pill.classList.add("warn");
    pill.title = n.toLocaleString() + " of " + (c.limit || 0).toLocaleString() + " ElevenLabs credits left" +
      (c.tier ? " (" + c.tier + " plan)" : "") + (c.resetsAt ? ". Refills " + fmtDay(c.resetsAt) : "") + ". Click to refresh.";
  }

  $("credits").addEventListener("click", function () {
    var c = creditsSeen;
    if (c && !c.ok && /permission|can't read/i.test(c.message)) {
      addNote("To show your ElevenLabs credits, the key needs one more permission. On the page that just opened, edit your API key, set User to Read, and save. Then press the credits pill again.");
      openExternal("https://elevenlabs.io/app/settings/api-keys");
      return;
    }
    $("credits-num").textContent = "…";
    refreshEngine(true);
  });

  // ---------- services line: what each service can do right now ----------
  var svcSeen = { servers: null, at: 0, checking: false };
  function hhmm(t) { var d = new Date(t); return d.getHours() + ":" + (d.getMinutes() < 10 ? "0" : "") + d.getMinutes(); }
  function paintServices() {
    var line = $("svc-line");
    if (!line) return;
    function set(name, state, label, title) {
      var s = line.querySelector('[data-svc="' + name + '"]');
      if (!s) return;
      s.className = "svc " + state;
      s.querySelector(".svc-l").textContent = label;
      s.title = title;
    }
    var now = Date.now();
    var mode = claude.claude.mode();
    var info = mode === "cli" ? claude.accountInfo() : null;
    if (mode === "none") set("claude", "off", "Claude", "Claude Code isn't on this PC and there's no API key.");
    else if (mode === "cli" && !(info && info.loggedIn)) set("claude", "warn", "Claude · signed out", "Claude Code is signed out. Click the account pill at the top to sign in.");
    else if (claude.fallbackUntil > now) set("claude", "warn", "Claude · back " + hhmm(claude.fallbackUntil), "Claude hit its usage limit; Gemini covers until about " + hhmm(claude.fallbackUntil) + ", then Claude takes over again by itself.");
    else if (limitWait && limitWait.at) set("claude", "warn", "Claude · back " + hhmm(limitWait.at), "Claude hit its usage limit. What stopped carries on by itself at " + hhmm(limitWait.at) + ".");
    else set("claude", "ok", "Claude", mode === "cli" ? "Claude Code" + (info && info.plan ? " · " + info.plan : "") + ": ready" : "Anthropic API key: ready");
    // ChatGPT shows only when he picked it, so the line stays short otherwise.
    var gpt = line.querySelector('[data-svc="chatgpt"]');
    if (gpt) gpt.style.display = claude.setting() === "chatgpt" ? "" : "none";   // .svc's display beats [hidden]
    if (claude.setting() === "chatgpt") {
      var g = claude.chatgpt;
      var gi = g && g.installed() ? g.loginInfo() : null;
      if (!gi) set("chatgpt", "off", "ChatGPT · not installed", "Codex isn't on this PC: npm install -g @openai/codex, then codex login. Claude answers until then.");
      else if (!gi.loggedIn) set("chatgpt", "warn", "ChatGPT · signed out", "Click “Sign in to ChatGPT” at the top. Claude answers until then.");
      else if (claude.chatgptUntil > now) set("chatgpt", "warn", "ChatGPT · back " + hhmm(claude.chatgptUntil), "ChatGPT hit its usage limit; Claude answers until about " + hhmm(claude.chatgptUntil) + ".");
      else set("chatgpt", "ok", "ChatGPT", "ChatGPT through Codex: ready.");
    }
    var gem = claude.gemini && claude.gemini.configured();
    if (!gem) set("gemini", "off", "Gemini · no key", "No Gemini key: nothing takes over when Claude hits its limit. Add one in Settings.");
    else if (claude.geminiUntil > now) set("gemini", "warn", "Gemini · back " + hhmm(claude.geminiUntil), "Gemini's free quota ran out; Claude does its jobs until about " + hhmm(claude.geminiUntil) + ".");
    else set("gemini", "ok", "Gemini", "Gemini key set: takes over when Claude hits its limit.");
    var list = svcSeen.servers;
    ["artlist", "epidemic"].forEach(function (n) {
      var nice = n === "artlist" ? "Artlist" : "Epidemic";
      if (mode !== "cli") return set(n, "off", nice, nice + " is reached through Claude Code's connectors, which aren't available here.");
      if (!list) return set(n, "wait", nice, "Checking the " + nice + " connector…");
      var s = list.filter(function (x) { return new RegExp(n, "i").test(x.name); })[0];
      if (!s) set(n, "off", nice, "No " + nice + " connector in Claude Code: music and sound effects from " + nice + " can't be found.");
      else if (!s.connected) set(n, "warn", nice + " · off", "The " + nice + " connector isn't connected (it may need you to sign in again in Claude).");
      else set(n, "ok", nice, nice + " connector: connected.");
    });
  }
  function refreshServices(force) {
    paintServices();
    if (claude.claude.mode() !== "cli" || svcSeen.checking) return;
    if (!force && svcSeen.servers && Date.now() - svcSeen.at < 10 * 60000) return;
    svcSeen.checking = true;
    claude.listMcpServers().then(function (s) { svcSeen.servers = s || []; }, function () { svcSeen.servers = svcSeen.servers || []; })
      .then(function () { svcSeen.checking = false; svcSeen.at = Date.now(); paintServices(); });
  }

  function paintEngine() {
    var el = $("engine-line");
    if (!el) return;
    var s = SCEClaude.loadSettings();
    var first = SCEAdobeTx.engines(s)[0];
    var parts = [];
    var kind = "ok";
    var c = creditsSeen;
    var credit = c && c.ok ? fmtCredits(c.left) + " ElevenLabs credits left" + (c.left === 0 && c.resetsAt ? " (refills " + fmtDay(c.resetsAt) + ")" : "") : "";
    if (first === "eleven") {
      parts.push("Speech: ElevenLabs" + (credit ? " · " + credit.replace(" ElevenLabs", "") : ""));
      if (c && c.ok && c.left < 3000) kind = "warn";
    } else if (first === "adobe" || first === "gemini") {
      parts.push("Speech: " + (first === "adobe" ? "Adobe Podcast" : "Gemini"));
      if (first === "adobe" && SCEAdobeTx.geminiEnabled(s)) parts.push("Arabic: Gemini");
      if (s.elevenKey && (s.transcriber || "auto") === "auto") parts.push(credit || "ElevenLabs out of credits");
      kind = "ok";
    } else {
      parts.push("Speech: whisper (on this PC)");
      if (s.elevenKey) parts.push(credit || SCEClaude.sttReason(s).replace(/,.*$/, ""));
      kind = s.transcriber === "whisper" ? "ok" : "warn";   // his own choice isn't an alert
    }
    paintCredits(s, c);
    el.className = "engine-line " + kind;
    el.querySelector(".label").textContent = parts.join(" · ");
    el.title = (c && !c.ok && s.elevenKey ? "ElevenLabs credits unknown: " + c.message + ". " : "") +
      "Which service turns speech into text. Click to change it in Settings.";
  }

  function refreshEngine(force) {
    paintEngine();
    var s = SCEClaude.loadSettings();
    if (!s.elevenKey) return;
    if (!force && Date.now() - creditsAt < 60000) return;
    creditsAt = Date.now();
    SCEElevenLabs.credits(s.elevenKey).then(function (c) {
      creditsSeen = c;
      // Nothing left: skip ElevenLabs before a job fails on it; credits back: try it again.
      var paused = Date.now() < (Number(s.elevenPausedUntil) || 0);
      if (c.ok && c.left < 50 && !paused) SCEClaude.pauseEleven(true);
      if (c.ok && c.left >= 50 && paused) SCEClaude.pauseEleven(false);
      paintEngine();
    });
  }

  // ---------- improve audio ----------
  // Adobe Podcast Enhance Speech v2 at Sadek's settings, driven in a hidden (headless) browser
  // (enhance/run.js). The cleaned voice goes on a new track at the same time; the original is muted.
  var enhanceRun = null;

  function trackList(numbers) {
    return numbers.map(function (n) { return "A" + n; }).join(", ");
  }

  function improveAudio() {
    if (busy || job) return;
    var nodeExe = SCETools.whereNode();
    if (!nodeExe) return addNote("Improve Audio needs Node.js. Install it (winget install OpenJS.NodeJS.LTS), then restart Premiere.", "error");
    var hostInfo, plan, line, source, output;
    setBusy(true, "improve-audio");
    evalHost("sce_getHostInfo()").then(function (info) {
      if (!info.activeSequenceId) throw new Error("Open a sequence in the timeline first.");
      hostInfo = info;
      return evalHost("sce_enhancePlan()");
    }).then(function (p) {
      plan = p;
      var seconds = plan.end - plan.start;
      if (seconds <= 0) throw new Error("There is no audio in that range.");
      if (seconds > 2 * 3600) throw new Error("That's over 2 hours, Adobe Podcast's limit per file. Select a shorter part and try again.");
      startJob("improve-audio", "Improve Audio", stages(["export", "upload", "enhance", "fetch", "place"]), seconds / 60);
      line = addProgress(plan.mode === "selection"
        ? "Cleaning " + plan.selected.length + " selected clip" + (plan.selected.length === 1 ? "" : "s") + " on " + trackList(plan.tracks) + " (" + clock(plan.start) + "–" + clock(plan.end) + ")…"
        : "Cleaning the voice on " + trackList(plan.tracks) + " (" + clock(plan.start) + "–" + clock(plan.end) + ")…");
      setMood("listening", "Exporting the voice…");
      var onStep = stepper(line);
      var tempDir = path.join(SCEClaude.TEMP_DIR, "enhance-" + Date.now());
      fs.mkdirSync(tempDir, { recursive: true });
      var name = SCEEnhance.safeName(plan.sequence) + " " + SCEEnhance.stamp();
      source = path.join(tempDir, name + " voice.wav");
      output = path.join(SCEEnhance.outputDir(hostInfo.projectPath), name + " - Enhanced.wav");
      var preset = SCEEnhance.presetFor(plan.sampleRate, tempDir);
      onStep("Exporting the voice… (Premiere is busy until this finishes)", "export");
      var expected = seconds * (plan.sampleRate || 48000) * 4;
      var watch = setInterval(function () {
        try { onStep(null, "export", Math.min(0.98, fs.statSync(source).size / expected)); } catch (e) { /* not started */ }
      }, 500);
      return evalHost("sce_exportEnhanceSource(" + JSON.stringify(source) + "," + JSON.stringify(preset) + "," + JSON.stringify(JSON.stringify(plan)) + ")")
        .then(function (r) { clearInterval(watch); return r; }, function (err) { clearInterval(watch); throw err; })
        .then(function () {
          setMood("listening", "Adobe Podcast is cleaning the voice…");
          enhanceRun = SCEEnhance.runEnhancer(nodeExe, source, output, seconds, function (msg) {
            if (msg.stage === "login") {
              setMood("thinking", "Sign in to Adobe Podcast");
              onStep("Adobe signed you out. Sign in in the Adobe Podcast window that just opened (one time). The job carries on by itself, hidden, after that.", "upload");
            } else if (msg.stage === "connect" || msg.stage === "upload") onStep(msg.text + "…", "upload");
            else if (msg.stage === "enhance") onStep(msg.text + "…", "enhance");
            else if (msg.stage === "settings" || msg.stage === "download") onStep(msg.text + "…", "fetch");
          });
          return enhanceRun.promise;
        });
    }).then(function (result) {
      enhanceRun = null;
      // His rule (Nov 11, LOCKED: never change this when improving other tools): the cleaned voice
      // goes on a new audio track at plan.start, lined up, and the original is switched off
      // (tracks muted, or only the selected clips disabled). Nothing is deleted.
      job.enter("place", "Putting it on your timeline");
      setMood("writing", "Putting the enhanced audio on your timeline…");
      return evalHost("sce_placeEnhanced(" + JSON.stringify(output) + "," + JSON.stringify(JSON.stringify(plan)) + ")").then(function (r) {
        line.textContent = "Adobe Podcast cleaned the voice (Speech 17%, Music 0%, Background 0%).";
        addNote("“" + r.name + "” is on " + r.track + " at " + clock(r.at) + ", lined up with the original. " +
          (r.silenced.length ? "Switched off the original: " + r.silenced.join(", ") + ". " : "") +
          "Unmute it to compare, or Ctrl+Z to undo.");
        endJob("done", "Enhanced audio on " + r.track);
        setBusy(false);
        setMood("done", "Audio improved");
        return result;
      });
    }).catch(function (err) {
      enhanceRun = null;
      if (err && err.login) setStatus("Sign in to Adobe Podcast, then press Improve Audio again");
      failWith("Improve Audio")(err);
    });
  }

  function stopWork() {
    if (feRun) feRun.stopped = true;
    if (catBridge) catBridge.cancel();
    if (enhanceRun) enhanceRun.cancel();
    claude.cancel();
  }

  // ---------- voice ----------
  // Like Claude's dictation: click the mic (or Ctrl+Space) and the box turns into a red recording
  // bar with your live waveform and a timer. ✓ (or Enter, or the mic again) turns it into text IN
  // THE BOX, so you read it and press Enter yourself. ✕ or Esc throws it away. Nothing is sent.
  var micBtn = $("mic");
  var recorderEl = $("recorder");
  var waveEl = $("rec-wave");
  var voiceState = null;   // null | "starting" | recorder | "working"
  var wave = { levels: [], timer: null, started: 0, frame: null };

  function micLook(state) {
    micBtn.classList.toggle("listening", state === "listening");
    micBtn.classList.toggle("working", state === "working");
    micBtn.setAttribute("aria-label", state === "listening" ? "Done talking" : "Speak");
    form.classList.toggle("recording", state === "listening" || state === "working");
    form.classList.toggle("transcribing", state === "working");
    recorderEl.hidden = !(state === "listening" || state === "working");
    if (window.SCESadi) {
      if (state === "listening") SCESadi.setMood("listening");
      else if (state === "working") SCESadi.setMood("thinking");
      else SCESadi.panelMood(mascotEl.getAttribute("data-mood"));
    }
    if (state === "listening") startWave(); else stopWave(state === "working");
  }

  // Bars scroll in from the right, one per level reading, like a voice memo.
  function drawWave() {
    wave.frame = null;
    var dpr = window.devicePixelRatio || 1;
    var w = waveEl.clientWidth, h = waveEl.clientHeight;
    if (!w || !h) return;
    if (waveEl.width !== Math.round(w * dpr)) { waveEl.width = Math.round(w * dpr); waveEl.height = Math.round(h * dpr); }
    var g = waveEl.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    var step = 4, bar = 2, n = Math.floor(w / step);
    var color = getComputedStyle(recorderEl).getPropertyValue("--wave").trim() || "#f3f0e7";
    g.fillStyle = color;
    var list = wave.levels.slice(-n);
    for (var i = 0; i < list.length; i++) {
      var v = Math.max(0.06, Math.min(1, Math.sqrt(list[i])));
      var bh = Math.max(2, v * (h - 2));
      var x = w - (list.length - i) * step;
      g.globalAlpha = 0.35 + 0.65 * (i / Math.max(1, list.length - 1));
      g.fillRect(x, (h - bh) / 2, bar, bh);
    }
    g.globalAlpha = 1;
  }

  function startWave() {
    wave.levels = [];
    wave.started = Date.now();
    $("rec-time").textContent = "0:00";
    clearInterval(wave.timer);
    wave.timer = setInterval(function () {
      var s = Math.floor((Date.now() - wave.started) / 1000);
      $("rec-time").textContent = Math.floor(s / 60) + ":" + (s % 60 < 10 ? "0" : "") + (s % 60);
    }, 250);
  }

  function stopWave(keep) {
    clearInterval(wave.timer);
    wave.timer = null;
    if (!keep) wave.levels = [];
  }

  function onLevel(level) {
    wave.levels.push(level);
    if (wave.levels.length > 400) wave.levels.splice(0, 100);
    if (!wave.frame) wave.frame = requestAnimationFrame(drawWave);
  }

  // The words go in the box after anything already typed there.
  function putInBox(text) {
    var now = input.value.replace(/\s+$/, "");
    input.value = now ? now + " " + text : text;
    input.dispatchEvent(new Event("input"));
    try { input.focus(); input.setSelectionRange(input.value.length, input.value.length); } catch (e) { /* not focused */ }
  }

  function listen() {
    if (voiceState === "starting" || voiceState === "working") return;
    if (voiceState) return voiceState.stop();   // mic again: done talking
    var ffmpeg = SCEAnalyze.whereExe("ffmpeg");
    var settings = SCEClaude.loadSettings();
    var before = statusEl.textContent;
    voiceState = "starting";
    micLook("listening");
    setStatus("Opening the mic…");
    SCEVoice.record(ffmpeg, onLevel, { manual: true }).then(function (rec) {
      voiceState = rec;
      setStatus("Recording · press ✓ when you're done");
      return rec.done;
    }).then(function (recording) {
      if (!recording) {
        voiceState = null;
        micLook(null);
        setStatus(before);
        return null;
      }
      voiceState = "working";
      micLook("working");
      setStatus("Turning your voice into text…");
      return SCEVoice.transcribe(recording, settings, ffmpeg);
    }).then(function (heard) {
      voiceState = null;
      micLook(null);
      setStatus(before);
      if (!heard) return;
      if (!heard.text) return addNote("Didn't catch that. Try again a little closer to the mic.");
      if (heard.engine === "whisper" && heard.note !== "no key") addNote("ElevenLabs couldn't do this one (" + heard.note + "), so whisper did.");
      // An open question with buttons is answered by voice; everything else waits in the box.
      if (pendingChoice) {
        var o = spokenChoice(heard.text);
        if (o) return pendingChoice.pick(o);
      }
      putInBox(heard.text);
    }).catch(function (err) {
      voiceState = null;
      micLook(null);
      setStatus(before);
      addNote("Voice: " + err.message, "error");
    });
  }

  function cancelListening() {
    if (voiceState && voiceState.cancel) voiceState.cancel();
  }
  $("rec-ok").addEventListener("click", function () { if (voiceState && voiceState.stop) voiceState.stop(); });
  $("rec-cancel").addEventListener("click", cancelListening);

  // Picks the option whose words the editor said ("talking head", "interview", "slow"...).
  function spokenChoice(text) {
    var said = text.toLowerCase();
    var best = null, bestScore = 0;
    pendingChoice.options.forEach(function (o) {
      var words = o.label.toLowerCase().split(/[^a-z؀-ۿ]+/).filter(function (w) { return w.length > 3; });
      var score = words.filter(function (w) { return said.indexOf(w) !== -1; }).length;
      if (score > bestScore) { best = o; bestScore = score; }
    });
    return best;
  }

  function runSpoken(text) {
    if (pendingChoice) {
      var o = spokenChoice(text);
      if (o) return pendingChoice.pick(o);
    }
    if (!job && memoryCommand(text, "voice")) return;
    var capFix = SCECaptions.fixCommand(text);
    if (capFix && !busy && !job) { addNote("🎙 “" + text + "”"); return checkCaptions(capFix); }
    var cmd = SCEVoice.parseCommand(text);
    if (cmd && cmd.tool === "stop") { if (busy || job) stopWork(); return addNote("Stopped."); }
    if (cmd && cmd.tool === "new-chat") return $("new-chat").click();
    if ((busy || job) && cmd) return addNote("Still working on the last job. Say “stop” first, or wait for it to finish.");
    if (cmd) {
      addNote("🎙 “" + text + "”");
      if (cmd.tool === "music") return music(cmd.brief);
      if (cmd.tool === "duck") return duckMusic();
      if (cmd.tool === "ending") return musicEnding();
      return $(cmd.tool).click();
    }
    if (busy) {
      // Don't lose what was said: it waits in the box until the current reply is done.
      input.value = text;
      input.dispatchEvent(new Event("input"));
      return addNote("Still answering, so your words are in the box. Press Enter when it's done.");
    }
    send(text, "🎙 " + text, chatOptions());
  }

  micBtn.addEventListener("click", listen);
  document.addEventListener("keydown", function (e) {
    if (e.ctrlKey && (e.code === "Space" || e.key === " ")) { e.preventDefault(); listen(); return; }
    if (voiceState && voiceState.cancel) {
      if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); cancelListening(); }
      else if (e.key === "Enter") { e.preventDefault(); e.stopImmediatePropagation(); voiceState.stop(); }
    }
  }, true);

  // ---------- wiring ----------
  form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (busy) return stopWork();
    var prompt = input.value.trim();
    if (!prompt) return;
    input.value = "";
    input.style.height = "";
    if (!job && memoryCommand(prompt, "chat")) return;
    // "change Brite to Bright in the captions": straight to Check captions with that word filled in.
    var capFix = SCECaptions.fixCommand(prompt);
    if (capFix && !job) { addUser(prompt); return checkCaptions(capFix); }
    // A tool's name typed on its own ("most used effects", "organize", "captions") runs the tool.
    var typed = SCEVoice.parseCommand(prompt);
    if (typed && typed.tool !== "stop" && typed.tool !== "new-chat" && !job) {
      if (typed.tool === "music") return music(typed.brief);
      if (typed.tool === "duck") return duckMusic();
      if (typed.tool === "ending") return musicEnding();
      return $(typed.tool).click();
    }
    lastTool = "chat";
    send(prompt, prompt, chatOptions());
  });

  input.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  input.addEventListener("input", function () {
    input.style.height = "";
    input.style.height = Math.min(input.scrollHeight, 120) + "px";
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && busy) stopWork();
  });

  messagesEl.addEventListener("click", function (e) {
    var ts = e.target.closest && e.target.closest("a.ts[data-t]");
    if (ts) { e.preventDefault(); jump(ts.getAttribute("data-t")); }
  });

  $("new-chat").addEventListener("click", function () {
    if (busy) claude.cancel();
    claude.reset();
    stopPreview();
    showWelcome();
    setMood("idle", "Ready");
  });

  $("save-key").addEventListener("click", saveSettingsForm);
  $("set-provider").addEventListener("change", paintChatgptHelp);
  $("ai-switch").addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("button[data-ai]");
    if (b) switchAi(b.getAttribute("data-ai"));
  });
  $("open-settings").addEventListener("click", function () { if (settingsEl.hidden) openSettings(); else settingsEl.hidden = true; });
  $("close-settings").addEventListener("click", function () { settingsEl.hidden = true; });
  $("test-gemini").addEventListener("click", function () { testKey("gemini"); });
  $("test-eleven").addEventListener("click", function () { testKey("eleven"); });
  // Signed out: open a terminal that runs the Claude Code sign-in, then look again when he comes back.
  // Signed out of ChatGPT (picked in Settings): the sign-in page opens in his browser, and the panel
  // checks every few seconds until he's in, so he doesn't have to come back and click anything.
  var gptWatch = null;
  function signInChatGPT() {
    if (!claude.chatgpt || !claude.chatgpt.installed()) return openSettings();
    try { claude.chatgpt.openLogin(); }
    catch (e) { return addNote("Couldn't open the ChatGPT sign-in: " + e.message + ". In a terminal, run: codex.cmd login", "error"); }
    addNote("The ChatGPT sign-in opened in your browser. Sign in with your ChatGPT account (or click Continue if you're already signed in there). I'll notice when you're done.");
    clearInterval(gptWatch);
    var until = Date.now() + 5 * 60000;
    gptWatch = setInterval(function () {
      claude.chatgpt.forgetLogin();
      var ok = claude.chatgpt.loginInfo().loggedIn;
      if (!ok && Date.now() < until) return;
      clearInterval(gptWatch);
      gptWatch = null;
      showAccount();
      if (!settingsEl.hidden) paintChatgptHelp();
      addNote(ok ? "Signed in to ChatGPT. Your messages go to ChatGPT now." : "Still not signed in to ChatGPT. Click “Sign in to ChatGPT” at the top to try again.", ok ? "" : "error");
    }, 3000);
  }

  accountEl.addEventListener("click", function () {
    if (claude.setting() === "chatgpt" && claude.chatgpt && claude.chatgpt.installed() && !claude.chatgpt.loginInfo().loggedIn) return signInChatGPT();
    var info = claude.mode() === "cli" ? claude.accountInfo() : null;
    if (claude.mode() === "cli" && !(info && info.loggedIn)) {
      try {
        require("child_process").exec("start \"Claude sign-in\" cmd /k \"\"" + claude.claude.claudePath + "\" auth login\"", { windowsHide: true });
        addNote("A sign-in window opened. Finish signing in to Claude in your browser, then come back here.");
      } catch (e) {
        addNote("Couldn't open the sign-in window: " + e.message + ". In a terminal, run: claude auth login", "error");
      }
      return;
    }
    openSettings();
  });
  // Coming back to the panel (after signing in, say) refreshes the badge and the music connectors.
  window.addEventListener("focus", function () {
    if (claude.chatgpt) claude.chatgpt.forgetLogin();
    var was = accountEl.querySelector(".label").textContent;
    showAccount();
    if (was === "Sign in to Claude" && accountEl.querySelector(".label").textContent !== was) SCEMusic.resetToolConfig && SCEMusic.resetToolConfig();
  });
  settingsEl.addEventListener("click", function (e) {
    var a = e.target.closest && e.target.closest("a[data-url]");
    if (a) { e.preventDefault(); openExternal(a.getAttribute("data-url")); }
  });
  claude.onProviderChange = function () { showAccount(); };

  $("full-edit").addEventListener("click", fullEditCard);
  $("rough-cut").addEventListener("click", roughCut);
  $("captions").addEventListener("click", function () { captions(); });   // never pass the click event as a language
  // One Music button, two jobs: suggest tracks, or duck the music under the voice.
  $("music").addEventListener("click", function () {
    if (busy || job || pendingChoice) return;
    if (input.value.trim()) return music();   // a typed brief means he wants tracks
    askChoice("Music:", [
      { label: "Suggest music", value: "suggest" },
      { label: "Music ducking", value: "duck" },
      { label: "Smooth music ending", value: "ending" }
    ]).then(function (v) { if (v === "duck") duckMusic(); else if (v === "ending") musicEnding(); else music(); });
  });
  $("improve-audio").addEventListener("click", improveAudio);
  $("organize").addEventListener("click", organize);
  $("effects").addEventListener("click", effects);

  window.addEventListener("unload", function () {
    if (enhanceRun) enhanceRun.cancel();
    claude.cancel();
    if (tools && tools.server) tools.server.close();
    try { fs.rmSync(SCEClaude.TEMP_DIR, { recursive: true, force: true }); } catch (e) { /* best effort */ }
  });

  // Design preview only (dev/preview.html sets SCE_DEV): exposes renderers to show every state.
  if (window.SCE_DEV) {
    window.__sce = { send: send, failWith: failWith, setMood: setMood, addActivity: addActivity, addNote: addNote, addProgress: addProgress,
      approveScript: approveScript, renderCutList: renderCutList, renderMusic: renderMusic, startJob: startJob, endJob: endJob, getJob: function () { return job; },
      renderCaptionFixes: renderCaptionFixes, askChoice: askChoice, openSettings: openSettings,
      showBrief: showBrief, runSpoken: runSpoken, micLook: micLook, scoreHook: scoreHook, onLevel: onLevel, paintCredits: paintCredits,
      fullEditCard: fullEditCard, renderFullEditDone: renderFullEditDone, renderFullEditStopped: renderFullEditStopped, renderCamSync: renderCamSync, fullEditEmpty: fullEditEmpty,
      guidelineFlow: guidelineFlow, checkCaptions: checkCaptions, checkCaptionsCard: checkCaptionsCard, captions: captions, finishCaptions: finishCaptions, captionTrackNote: captionTrackNote, guideQuestionsCard: guideQuestionsCard, guidelineCard: guidelineCard };
  }

  window.SCE_openSettings = function () { openSettings(); };
  window.SCE_showWelcome = function () { if (messagesEl.querySelector(".welcome")) showWelcome(); };
  showWelcome();
  if (window.SCESadi) SCESadi.setMood("welcome");   // he waves hello when the panel opens
  showAccount();
  refreshEngine(true);
  $("engine-line").addEventListener("click", function () { openSettings(); });
  $("svc-line").addEventListener("click", function () { refreshServices(true); });
  refreshServices(false);
  setInterval(function () { refreshServices(false); }, 60000);   // limit times come and go
  // Listing connectors can take a while, so it happens now rather than when Music is pressed.
  if (claude.mode() === "cli") SCEMusic.getToolConfig(claude);
  if (claude.provider() === "none") openSettings("Claude Code isn't installed. Add a Gemini key (or an Anthropic API key) to get started.");
  startTools();
  startWatching();
  evalHost("sce_getHostInfo()").then(function (info) {
    if (window.SCEShell) SCEShell.project(info);
    setStatus(info.activeSequence ? "Ready" : "Ready · open a sequence");   // Sadi finishes his hello by himself
  }).catch(function () {
    setMood("error", "Can't reach Premiere");
  });
  // The sequence name in the header stays current (cheap: one host call a minute and on focus).
  function refreshProjectName() {
    if (!window.SCEShell || busy || job) return;
    evalHost("sce_getHostInfo()").then(SCEShell.project, function () {});
  }
  setInterval(refreshProjectName, 60000);
  window.addEventListener("focus", refreshProjectName);
})();
