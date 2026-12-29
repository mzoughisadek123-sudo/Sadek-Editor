// The panel's shell (v1.38.0): Chat / Tools / History / Settings pages, the header alert, Ctrl+K
// search, the History of real jobs, and Sadi's place in the header, the welcome and Settings.
// main.js keeps doing all the work; this file only arranges and reports what it does.
(function (root) {
  "use strict";
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  var Sadi = root.SCESadi;

  // ---------- a few words in English, French or Arabic (Sadi's language) ----------
  var T = {
    en: { chat: "Chat", tools: "Tools", history: "History", settings: "Settings", toolsTitle: "Editing tools",
      toolsSub: "Pick one job, or let Full edit build the whole video. Each tool shows its plan before it changes anything.",
      findTool: "Find a tool · Ctrl K", welcome: "Aslema!", ask: "Ask Sadi" },
    fr: { chat: "Chat", tools: "Outils", history: "Historique", settings: "Réglages", toolsTitle: "Outils de montage",
      toolsSub: "Choisis une tâche, ou laisse Full edit monter toute la vidéo. Chaque outil montre son plan avant de toucher à quoi que ce soit.",
      findTool: "Trouver un outil · Ctrl K", welcome: "Aslema !", ask: "Demande à Sadi" },
    ar: { chat: "الشات", tools: "الأدوات", history: "السجلّ", settings: "الإعدادات", toolsTitle: "أدوات المونتاج",
      toolsSub: "اختار خدمة وحدة، ولا خلّي Full edit يركّب الفيديو الكلّ. كل أداة تورّيك الخطّة قبل ما تبدّل حاجة.",
      findTool: "لوّج على أداة · Ctrl K", welcome: "عسلامة!", ask: "اسأل سعدي" }
  };
  function lang() { return Sadi ? Sadi.settings().lang : "en"; }
  function t(k) { var l = T[lang()] || T.en; return l[k] || T.en[k] || k; }
  function translate() {
    var l = lang();
    document.querySelectorAll("[data-t]").forEach(function (n) {
      n.textContent = t(n.getAttribute("data-t"));
      if (l === "ar") { n.setAttribute("dir", "rtl"); n.setAttribute("lang", "ar-TN"); }
      else { n.removeAttribute("dir"); n.setAttribute("lang", l); }
    });
  }

  // ---------- pages ----------
  var view = "chat", back = "chat";
  var settingsEl = $("settings");
  function go(v, opts) {
    if (["chat", "tools", "history", "settings"].indexOf(v) === -1) v = "chat";
    if (v !== "settings") back = v;
    view = v;
    ["chat", "tools", "history", "settings"].forEach(function (k) {
      $("view-" + k).hidden = k !== v;
    });
    document.querySelectorAll(".nav-b").forEach(function (b) {
      var on = b.getAttribute("data-view") === v;
      b.classList.toggle("on", on);
      if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
      if (on && v === "chat") b.classList.remove("unread");
    });
    // main.js opens and closes Settings with the section's hidden flag; keep it in step.
    if (v === "settings" && settingsEl.hidden) { syncing = true; settingsEl.hidden = false; syncing = false; }
    if (v !== "settings" && !settingsEl.hidden) { syncing = true; settingsEl.hidden = true; syncing = false; }
    if (v === "history") renderHistory();
    if (v === "settings" && opts && opts.section) openSection(opts.section);
    if (v === "chat" && !(opts && opts.keepFocus)) { var inp = $("input"); if (inp && !inp.disabled) setTimeout(function () { inp.focus(); }, 0); }
    if (Sadi) Sadi.wake();
  }
  var syncing = false;
  new MutationObserver(function () {
    if (syncing) return;
    if (!settingsEl.hidden && view !== "settings") go("settings");
    else if (settingsEl.hidden && view === "settings") go(back === "settings" ? "chat" : back);
  }).observe(settingsEl, { attributes: true, attributeFilter: ["hidden"] });

  $("nav").addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest(".nav-b");
    if (!b) return;
    var v = b.getAttribute("data-view");
    if (v === "settings" && typeof root.SCE_openSettings === "function") return root.SCE_openSettings();   // fills the form
    go(v);
  });
  // A tool always reports in the chat, so pressing one shows the chat.
  $("view-tools").addEventListener("click", function (e) {
    var tile = e.target.closest && e.target.closest(".tile");
    if (tile && !tile.disabled) go("chat", { keepFocus: true });
  }, true);
  $("composer-tools").addEventListener("click", function () { go("tools"); });
  $("tools-find").addEventListener("click", function () { openPalette(); });

  // Something new in the chat while he's on another page: a dot on Chat.
  new MutationObserver(function () {
    if (view === "chat") return;
    var b = document.querySelector('.nav-b[data-view="chat"]');
    if (b) b.classList.add("unread");
  }).observe($("messages"), { childList: true });

  // ---------- settings sections: one open at a time ----------
  function openSection(name) {
    document.querySelectorAll(".set-sec").forEach(function (d) { d.open = d.getAttribute("data-sec") === name; });
    var d = document.querySelector('.set-sec[data-sec="' + name + '"]');
    if (d) setTimeout(function () { d.scrollIntoView({ block: "nearest" }); }, 0);
  }
  document.querySelectorAll(".set-sec").forEach(function (d) {
    d.addEventListener("toggle", function () {
      if (!d.open) return;
      document.querySelectorAll(".set-sec").forEach(function (o) { if (o !== d) o.open = false; });
    });
  });

  // ---------- header: alert only when something needs him ----------
  function alerts() {
    var list = [];
    var acc = $("account");
    if (acc && acc.classList.contains("warn")) list.push(acc.querySelector(".label").textContent);
    document.querySelectorAll("#svc-line .svc.warn").forEach(function (s) {
      if (s.style.display !== "none") list.push(s.querySelector(".svc-l").textContent);
    });
    var eng = $("engine-line");
    if (eng && eng.classList.contains("warn")) list.push(eng.querySelector(".label").textContent);
    var cr = $("credits");
    if (cr && !cr.hidden && cr.classList.contains("low")) list.push("ElevenLabs credits low");
    return list;
  }
  var alertTimer = null;
  function paintAlert() {
    alertTimer = null;
    var list = alerts();
    var a = $("alert");
    a.hidden = !list.length;
    $("alert-l").textContent = list.length === 1 ? "1 alert" : list.length + " alerts";
    a.title = list.length ? list.join(" · ") + ". Click for details." : "";
    var sum = $("conn-sum");
    if (sum) sum.textContent = list.length ? list.join(" · ") : "Everything that's set up is working";
  }
  function soonAlert() { if (!alertTimer) alertTimer = setTimeout(paintAlert, 80); }
  ["account", "svc-line", "engine-line", "credits"].forEach(function (id) {
    var n = $(id);
    if (n) new MutationObserver(soonAlert).observe(n, { attributes: true, subtree: true, childList: true, characterData: true });
  });
  $("alert").addEventListener("click", function () {
    if (typeof root.SCE_openSettings === "function") root.SCE_openSettings();
    go("settings", { section: "connections" });
  });

  function project(info) {
    var p = $("project");
    var name = info && (info.activeSequence || info.project) || "";
    if (p.textContent !== name) p.textContent = name ? String(name).replace(/\.prproj$/i, "") : "";
    p.title = info && info.project ? "Project: " + info.project + (info.activeSequence ? " · Sequence: " + info.activeSequence : "") : "";
    if (info && info.activeSequence) currentSeq = info.activeSequence;
  }

  // ---------- Sadi in the header, the welcome and the studio ----------
  var sayTimer = null;
  function sayLine(m, text) {
    var say = $("sadi-say");
    if (!say || !Sadi) return;
    var o = Sadi.settings();
    if (!o.talk) { say.classList.remove("on"); return; }
    var d = Sadi.derja(m);
    var useDerja = o.derja && (m === "welcome" || m === "done" || m === "listening" || Math.random() < 0.35);
    var words = useDerja ? (o.lang === "ar" ? d[0] : d[1]) : text;
    say.textContent = words;
    if (o.lang === "ar" || (useDerja && o.lang === "ar")) { say.setAttribute("dir", "rtl"); say.setAttribute("lang", "ar-TN"); }
    else { say.removeAttribute("dir"); say.setAttribute("lang", useDerja ? "aeb-Latn" : o.lang); }
    say.title = d[0] + " · " + d[1];
    say.classList.add("on");
    clearTimeout(sayTimer);
    var keep = m === "thinking" || m === "editing" || m === "music" || m === "listening" || m === "speaking";
    if (!keep) sayTimer = setTimeout(function () { say.classList.remove("on"); }, 4200);
  }
  if (Sadi) {
    $("mascot").appendChild(Sadi.make(34));
    Sadi.onMood = function (m, text) { sayLine(m, text); };
    Sadi.onChange = function () { translate(); paintSadiSettings(); $("input").placeholder = t("ask") + "…"; var w = document.querySelector(".welcome"); if (w && root.SCE_showWelcome) root.SCE_showWelcome(); };
  }
  $("mascot").addEventListener("click", function () { openStudio(); });

  function welcomeSadi() {
    var box = el("div", "sadi-big");
    var btn = el("button", "sadi-btn big");
    btn.type = "button";
    btn.setAttribute("aria-label", "Meet Sadi");
    btn.title = "Meet Sadi";
    btn.style.width = "auto"; btn.style.height = "auto";
    if (Sadi) btn.appendChild(Sadi.make(132));
    btn.addEventListener("click", function () { openStudio(); });
    box.appendChild(btn);
    return box;
  }

  // Meet Sadi: a preview of every mood. It only shows the animations; nothing runs.
  var lastFocus = null;
  function remember() { lastFocus = document.activeElement; }
  function restore() { if (lastFocus && lastFocus.focus && lastFocus.isConnected) lastFocus.focus(); lastFocus = null; }
  var studioTimer = null;
  function openStudio(start, play) {
    if (!Sadi) return;
    var dlg = $("sadi-studio");
    var order = ["welcome", "idle", "listening", "thinking", "editing", "music", "speaking", "done", "attention", "confused"];
    var m = start || "welcome";
    clearTimeout(studioTimer);
    dlg.innerHTML = "";
    var o = Sadi.settings();
    var d = Sadi.derja(m);
    dlg.appendChild(el("div", "tag", "Sadi / Tunis · " + (order.indexOf(m) + 1) + " / " + order.length));
    var c = Sadi.make(176);
    dlg.appendChild(c);
    Sadi.fixed(c, m);
    var ar = el("p", "studio-ar", d[0]); ar.setAttribute("dir", "rtl"); ar.setAttribute("lang", "ar-TN");
    dlg.appendChild(ar);
    dlg.appendChild(el("h2", "", d[1]));
    dlg.appendChild(el("p", "studio-line", (Sadi.NAMES[o.lang] || Sadi.NAMES.en)[m] + " · " + Sadi.line(m)));
    var chips = el("div", "chips-wrap");
    order.forEach(function (k) {
      var b = el("button", "chip" + (k === m ? " on" : ""), (Sadi.NAMES[o.lang] || Sadi.NAMES.en)[k]);
      b.type = "button";
      b.addEventListener("click", function () { openStudio(k, false); });
      chips.appendChild(b);
    });
    dlg.appendChild(chips);
    var acts = el("div", "studio-acts");
    var p = el("button", "btn primary small", play ? "Pause tour" : "Play all");
    p.type = "button";
    p.addEventListener("click", function () { openStudio(m, !play); });
    var x = el("button", "btn small", "Close");
    x.type = "button";
    x.addEventListener("click", function () { dlg.close(); });
    acts.appendChild(p); acts.appendChild(x);
    dlg.appendChild(acts);
    dlg.appendChild(el("p", "studio-note", Sadi.animOn() ? "A preview only: in the panel Sadi follows what the tools are really doing." : "Animations are off (Settings › Sadi, or Windows reduced motion): Sadi stays still."));
    if (!dlg.open) { remember(); dlg.showModal(); }
    if (play) studioTimer = setTimeout(function () { if (dlg.open) openStudio(order[(order.indexOf(m) + 1) % order.length], true); }, 2400);
  }
  $("sadi-studio").addEventListener("close", function () { clearTimeout(studioTimer); $("sadi-studio").innerHTML = ""; restore(); });

  // ---------- Settings › Sadi ----------
  function paintSadiSettings() {
    var box = $("sadi-settings");
    if (!box || !Sadi) return;
    var o = Sadi.settings();
    box.innerHTML = "";
    var prev = el("div", "sadi-preview-row");
    var b = el("button", "btn small", "Meet Sadi");
    b.type = "button";
    b.addEventListener("click", function () { openStudio(); });
    prev.appendChild(Sadi.still("idle", 44));
    prev.appendChild(el("span", "set-help", "Sadi shows what the panel is really doing: listening to your mic, thinking, editing the timeline, finding music, done, or stuck."));
    prev.appendChild(b);
    box.appendChild(prev);
    function toggle(key, label, help) {
      var r = el("label", "toggle-row");
      var s = el("span", "", label);
      if (help) s.appendChild(el("small", "", help));
      var i = el("input", "switch");
      i.type = "checkbox";
      i.checked = !!o[key];
      i.addEventListener("change", function () { var p = {}; p[key] = i.checked; Sadi.save(p); });
      r.appendChild(s); r.appendChild(i);
      box.appendChild(r);
    }
    function select(key, label, list, help) {
      var r = el("label", "set-row", label);
      var s = el("select");
      list.forEach(function (x) { var op = el("option", "", x[1]); op.value = x[0]; if (o[key] === x[0]) op.selected = true; s.appendChild(op); });
      s.addEventListener("change", function () { var p = {}; p[key] = s.value; Sadi.save(p); });
      r.appendChild(s);
      box.appendChild(r);
      if (help) box.appendChild(el("p", "set-help", help));
    }
    toggle("anim", "Animations", "Off: Sadi stays still. Windows' reduced-motion setting also stops them.");
    toggle("talk", "Sadi's little lines", "A short line beside the status, in the language below.");
    toggle("derja", "Tunisian Derja", "Aslema, Ya3tik essa77a… now and then, in Sadi's lines and the AI's replies.");
    select("personality", "Personality", [["sarcastic", "Friendly, smart, a little sarcastic"], ["friendly", "Friendly, no sarcasm"], ["pro", "Calm and professional"], ["off", "Off: the AI replies as before"]],
      "Changes how the chat replies sound, never what the tools do. Cut lists, captions and other data stay exact.");
    select("lang", "Sadi's language", [["en", "English"], ["fr", "Français"], ["ar", "العربية (تونسي)"]], "Sadi's lines and the page names. Tool cards stay in English for now.");
    select("aiLang", "AI replies in", [["auto", "The language I write in"], ["en", "English"], ["fr", "French"], ["ar", "Arabic"]]);
    box.appendChild(el("p", "set-help", "Saved as soon as you change them."));
  }

  // ---------- History: every job the panel ran, per sequence ----------
  var KEY = "sce-history", MAX = 150, currentSeq = null, seqFilter = null;
  function load() { try { return JSON.parse(localStorage.getItem(KEY) || "[]") || []; } catch (e) { return []; } }
  function store(list) { try { localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX))); } catch (e) { /* full: keep going */ } }
  var hist = {
    start: function (rec) {
      var list = load();
      var r = { id: "h" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), title: rec.title || "Job", tool: rec.tool || null,
        provider: rec.provider || "", state: "running", start: Date.now(), end: null, seq: currentSeq, steps: [] };
      list.unshift(r);
      store(list);
      if (view === "history") renderHistory();
      return r.id;
    },
    update: function (id, patch) {
      var list = load();
      list.forEach(function (r) { if (r.id === id) Object.keys(patch).forEach(function (k) { r[k] = patch[k]; }); });
      store(list);
      if (view === "history") renderHistory();
    },
    end: function (id, state, steps, extra) {
      var p = { state: state === "done" ? "done" : "fail", end: Date.now(), steps: (steps || []).slice(0, 40) };
      if (extra) Object.keys(extra).forEach(function (k) { p[k] = extra[k]; });
      hist.update(id, p);
    },
    // A chat turn that changed the timeline, recorded whole once it's answered.
    chat: function (rec) {
      var id = hist.start(rec);
      hist.end(id, "done", rec.steps, { start: rec.start || Date.now(), domId: rec.domId || null });
    }
  };
  // Jobs that were running when the panel closed didn't finish.
  (function () {
    var list = load(), changed = false;
    list.forEach(function (r) { if (r.state === "running") { r.state = "fail"; r.note = "The panel closed before it finished."; changed = true; } });
    if (changed) store(list);
  })();

  function ago(ts) {
    var s = Math.round((Date.now() - ts) / 1000);
    if (s < 60) return "just now";
    if (s < 3600) return Math.floor(s / 60) + " min ago";
    var d = new Date(ts);
    return d.getHours() + ":" + (d.getMinutes() < 10 ? "0" : "") + d.getMinutes();
  }
  function dur(r) {
    if (!r.end) return "running";
    var s = Math.max(0, Math.round((r.end - r.start) / 1000));
    return s < 60 ? s + "s" : Math.floor(s / 60) + "m " + (s % 60) + "s";
  }
  function dayOf(ts) {
    var d = new Date(ts), now = new Date();
    if (d.toDateString() === now.toDateString()) return "Today";
    var y = new Date(now.getTime() - 86400000);
    if (d.toDateString() === y.toDateString()) return "Yesterday";
    return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  }
  function renderHistory() {
    var box = $("history");
    if (!box) return;
    var list = load();
    box.innerHTML = "";
    box.appendChild(el("h1", "page-h", t("history")));
    box.appendChild(el("p", "page-p", "Every job this panel ran, newest first, with how long it took and who did it."));
    var seqs = [];
    list.forEach(function (r) { if (r.seq && seqs.indexOf(r.seq) === -1) seqs.push(r.seq); });
    var bar = el("div", "hist-tools");
    var sel = el("select");
    sel.setAttribute("aria-label", "Show jobs for");
    var all = el("option", "", "All sequences"); all.value = ""; sel.appendChild(all);
    seqs.forEach(function (s) { var o = el("option", "", s); o.value = s; sel.appendChild(o); });
    if (seqFilter === null) seqFilter = currentSeq && seqs.indexOf(currentSeq) !== -1 ? currentSeq : "";
    sel.value = seqFilter;
    sel.addEventListener("change", function () { seqFilter = sel.value; renderHistory(); });
    bar.appendChild(sel);
    bar.appendChild(el("span", "push"));
    if (list.length) {
      var clr = el("button", "btn small", "Clear history");
      clr.type = "button";
      clr.addEventListener("click", function () {
        if (clr.dataset.sure) { store([]); seqFilter = null; renderHistory(); return; }
        clr.dataset.sure = "1"; clr.textContent = "Clear all? Click again";
        setTimeout(function () { if (clr.isConnected) { delete clr.dataset.sure; clr.textContent = "Clear history"; } }, 3000);
      });
      bar.appendChild(clr);
    }
    box.appendChild(bar);
    var shown = list.filter(function (r) { return !seqFilter || r.seq === seqFilter; });
    if (!shown.length) {
      box.appendChild(el("div", "hist-empty", list.length ? "Nothing for this sequence yet." : "Nothing yet. Jobs you run (Rough cut, Captions, Music, Full edit…) show up here."));
      return;
    }
    var lastDay = "";
    shown.forEach(function (r) {
      var day = dayOf(r.start);
      if (day !== lastDay) { box.appendChild(el("div", "hist-day", day)); lastDay = day; }
      var d = el("details", "hist-item " + r.state);
      var s = el("summary");
      s.appendChild(el("span", "hist-mark"));
      var main = el("span", "hist-main");
      main.appendChild(el("span", "hist-title", r.title));
      var meta = [ago(r.start), dur(r), r.state === "fail" ? "didn't finish" : r.state === "running" ? "" : "done"];
      if (r.provider) meta.push(r.provider);
      if (r.seq && !seqFilter) meta.push(r.seq);
      main.appendChild(el("span", "hist-meta", meta.filter(Boolean).join(" · ")));
      s.appendChild(main);
      d.appendChild(s);
      var body = el("div", "hist-body");
      if (r.steps && r.steps.length) {
        var ol = el("ol", "hist-steps");
        r.steps.forEach(function (x) { ol.appendChild(el("li", "", x)); });
        body.appendChild(ol);
      } else body.appendChild(el("div", "", r.state === "running" ? "Working…" : "No steps were recorded."));
      if (r.note) body.appendChild(el("div", "hist-note", r.note));
      var acts = el("div", "hist-acts");
      var dom = r.domId && document.getElementById(r.domId);
      if (dom) {
        var show = el("button", "btn small", "Show in chat");
        show.type = "button";
        show.addEventListener("click", function () {
          go("chat", { keepFocus: true });
          if (dom.tagName === "DETAILS") dom.open = true;
          dom.scrollIntoView({ block: "center" });
        });
        acts.appendChild(show);
      }
      var tile = r.tool && document.getElementById(r.tool);
      if (tile && tile.classList.contains("tile") && r.state !== "running") {
        var again = el("button", "btn small", "Run again");
        again.type = "button";
        again.disabled = tile.disabled;
        again.addEventListener("click", function () { if (!tile.disabled) { go("chat", { keepFocus: true }); tile.click(); } });
        acts.appendChild(again);
      }
      body.appendChild(acts);
      body.appendChild(el("div", "hist-note", "To reverse a change, use the Undo button on its card in the chat (where the tool has one) or Ctrl+Z in Premiere. History never undoes anything by itself."));
      d.appendChild(body);
      box.appendChild(d);
    });
  }

  // ---------- Ctrl+K: find a tool, a page or a setting ----------
  function items() {
    var out = [];
    document.querySelectorAll(".view-tools .tile").forEach(function (b) {
      var name = (b.querySelector(".tile-t, .fe-title") || b).textContent.trim();
      out.push({ label: name, kind: "Tool", run: function () { if (b.disabled) return; go("chat", { keepFocus: true }); b.click(); } });
    });
    [["chat", "Chat"], ["tools", "Tools"], ["history", "History"]].forEach(function (p) {
      out.push({ label: t(p[0]), kind: "Page", run: function () { go(p[0]); } });
    });
    document.querySelectorAll(".set-sec").forEach(function (d) {
      var name = d.querySelector(".sec-t").textContent;
      out.push({ label: name, kind: "Settings", run: function () { if (root.SCE_openSettings) root.SCE_openSettings(); go("settings", { section: d.getAttribute("data-sec") }); } });
    });
    out.push({ label: "New chat", kind: "Action", run: function () { $("new-chat").click(); } });
    out.push({ label: "Meet Sadi", kind: "Action", run: function () { openStudio(); } });
    return out;
  }
  function openPalette() {
    var dlg = $("palette");
    dlg.innerHTML = "";
    var inp = el("input", "pal-input");
    inp.type = "search";
    inp.placeholder = "Find a tool, page or setting";
    inp.setAttribute("aria-label", "Find a tool, page or setting");
    var ul = el("ul", "pal-list");
    ul.setAttribute("role", "listbox");
    dlg.appendChild(inp);
    dlg.appendChild(ul);
    var all = items(), hits = [], at = 0;
    function paint() {
      var q = inp.value.trim().toLowerCase();
      hits = all.filter(function (x) { return !q || x.label.toLowerCase().indexOf(q) !== -1 || x.kind.toLowerCase().indexOf(q) !== -1; });
      at = Math.min(at, Math.max(0, hits.length - 1));
      ul.innerHTML = "";
      if (!hits.length) { ul.appendChild(el("li", "pal-none", "No matches")); return; }
      hits.forEach(function (x, i) {
        var li = el("li", "pal-item" + (i === at ? " on" : ""), x.label);
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", i === at ? "true" : "false");
        li.appendChild(el("small", "", x.kind));
        li.addEventListener("click", function () { pick(i); });
        ul.appendChild(li);
      });
      var on = ul.children[at];
      if (on && on.scrollIntoView) on.scrollIntoView({ block: "nearest" });
    }
    function pick(i) {
      var x = hits[i];
      dlg.close();
      if (x) setTimeout(x.run, 0);
    }
    inp.addEventListener("input", function () { at = 0; paint(); });
    inp.addEventListener("keydown", function (e) {
      if (e.key === "ArrowDown") { e.preventDefault(); at = Math.min(hits.length - 1, at + 1); paint(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); at = Math.max(0, at - 1); paint(); }
      else if (e.key === "Enter") { e.preventDefault(); pick(at); }
    });
    paint();
    remember();
    dlg.showModal();
    inp.focus();
  }
  $("palette").addEventListener("close", function () { $("palette").innerHTML = ""; restore(); });
  $("open-search").addEventListener("click", openPalette);
  // Only while the panel has focus; Premiere's own shortcuts are untouched.
  document.addEventListener("keydown", function (e) {
    if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === "k" || e.key === "K")) {
      e.preventDefault();
      if (!$("palette").open) openPalette();
    }
  });

  var VERSION = "1.39.1";   // keep in step with CSXS/manifest.xml
  if ($("nav-foot")) $("nav-foot").textContent = "Premiere Pro · v" + VERSION;

  translate();
  paintSadiSettings();
  paintAlert();

  root.SCEShell = {
    VERSION: VERSION, go: go, view: function () { return view; }, t: t, project: project, welcomeSadi: welcomeSadi,
    openStudio: openStudio, openPalette: openPalette, openSection: openSection, hist: hist, renderHistory: renderHistory,
    paintAlert: paintAlert, translate: translate
  };
})(typeof window !== "undefined" ? window : this);
