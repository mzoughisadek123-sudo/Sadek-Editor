// Sadi, the panel's pixel editor (v1.38.0). Drawn from the Sadi-Live kit: coral body, red Tunisian
// chechia, yellow headphones, animated gaze, eyelids and mouth. Each loop is 48 frames at 20 fps.
// Moods follow the panel's real events (main.js setMood / talk / stage), never timers that fake work.
// One shared clock draws only the canvases that are on screen; it stops when the panel is hidden,
// when animations are off (Settings › Sadi) or when Windows asks for reduced motion.
(function (root) {
  "use strict";

  var MOODS = ["welcome", "idle", "listening", "thinking", "editing", "music", "speaking", "done", "attention", "confused"];

  // ---------- the drawing: a 48 x 44 pixel grid, straight from Sadi-Live.html ----------
  var K = "#2b2221", P = "#e88d68", Y = "#ffce61", W = "#ffebc7", R = "#ce323c", B = "#68b8cd", G = "#80dbb6";
  var BLINK = { welcome: 33, idle: 33, listening: 19, thinking: 29, editing: 37, music: 15, speaking: 40, done: 32, attention: 23, confused: 23 };
  var TALK = [0, 0, 1, 2, 3, 2, 0, 1, 3, 1, 0, 0, 2, 1, 0, 3, 2, 1, 0, 0, 0, 0, 0, 0];

  function draw(m, f, mouthIn) {
    var t = Math.floor(f / 2);
    var a = [];
    var welcome = m === "welcome", idle = m === "idle" || m === "speaking", speak = m === "speaking";
    var ready = welcome || idle, l = m === "listening", h = m === "thinking", e = m === "editing", u = m === "music";
    var d = m === "done", conf = m === "confused", v = m === "attention" || conf;
    var w = Math.sin(t * Math.PI / 12), beat = Math.sin(t * Math.PI / 3);
    var jump = d ? Math.round(Math.max(0, w) * 5) : 0;
    var x = 8 + (u ? Math.round(2 * w) : v && t < 6 ? t % 2 * 2 - 1 : l && t > 5 && t < 20 ? 2 : 0);
    var y = 11 - jump + (u || e ? Math.round(beat) : w < -0.4 ? 1 : 0);   // the idle bob is his breathing
    function q(i, j, bw, bh, c) { a.push([i, j, bw, bh, c || K]); }
    function r(i, j, bw, bh, c) { q(i + x, j + y, bw, bh, c); }
    function star(i, j, c) { q(i - 2, j, 5, 1, c); q(i, j - 2, 1, 5, c); }

    q(13 + jump, 39, 22 - 2 * jump, 1, "#1a1817");   // shadow
    for (var s = 0; s < 2; s++) {
      var foot = u ? ((s ? beat : -beat) > 0 ? 2 : 0) : jump ? 2 : 0;
      r(s ? 20 : 9, 23, 3, 4 - foot, P); r(s ? 20 : 8, 26 - foot, 4, 2, W);
      var lift = d && jump || l && s && t > 4 && t < 21 || welcome && !s && t < 12 || h && !s;
      var j = lift ? (welcome ? 13 + Math.round(2 * beat) : d ? 11 : h ? 19 : 14) : e ? 21 + Math.round(beat * (s ? 1 : -1)) : u ? 18 + Math.round(beat * 3) : 21;
      var i = lift ? (s ? 31 : -2) : s ? 28 : 1;
      r(s ? 25 : i, 18, Math.abs(i - (s ? 25 : 6)) + 1, 2, P); r(i, Math.min(j, 18), 2, Math.abs(j - 18) + 1, P); r(i - 1, j, 4, 3, W);
    }
    r(6, 6, 20, 18, P); r(7, 24, 18, 1, "#ae5846"); r(7, 6, 18, 1, "#cc7058");   // body, plain forehead
    r(4, 5, 2, 11, Y); r(26, 5, 2, 11, Y); r(6, 4, 20, 2, Y);                      // headphone band
    r(9, -2, 14, 7, R); r(11, -3, 10, 1, "#ee5050"); r(8, 1, 16, 4, R); r(8, 4, 16, 2, "#9e2332"); r(10, -1, 2, 4, "#f55452"); r(12, -2, 3, 1, "#f55452");   // chechia
    [1, 26].forEach(function (k) { r(k, 13, 5, 6, "#af722c"); r(k, 12, 5, 6, Y); r(k + 1, 13, 1, 3, W); });   // cups

    var blink = Math.abs(f - BLINK[m]);
    if (idle && !speak && Math.abs(f - 9) < 3) blink = Math.min(blink, Math.abs(f - 9));   // idle blinks twice a loop
    var gaze = l ? 1 : h ? (t < 10 ? -1 : 1) : conf ? (t % 12 < 6 ? -1 : 1) : t < 5 ? 0 : t < 10 ? 1 : t < 16 ? 0 : t < 20 ? -1 : 0;
    [11, 19].forEach(function (k) {
      var z = k + gaze, jj = h ? 11 : 12;
      if (blink < 1) r(k - 1, jj + 3, 4, 1);
      else if ((d || u) && t > 2 && t < 9) { r(k - 1, jj + 2, 4, 1); r(k - 1, jj + 3, 1, 1); r(k + 2, jj + 3, 1, 1); }
      else { var ht = blink === 1 ? 2 : blink === 2 ? 4 : 5; r(z, jj + Math.floor((5 - ht) / 2), 2, ht); if (ht === 5) r(z, jj, 1, 1, W); }
      if (e) { r(k - 3, 10, 8, 1); r(k - 3, 17, 8, 1); r(k - 3, 11, 1, 6); r(k + 4, 11, 1, 6); }   // editing glasses
      else if (conf) r(k - 1, 9 - (k === 11 ? 1 : 0) + (k === 19 && t % 12 < 6 ? 1 : 0), 4, 1, "#853e33");   // one brow up: puzzled
      else r(k - 1, 9 - (v || h && k === 19 || welcome && t < 6 ? 1 : 0), 4, 1, "#853e33");
      r(k === 11 ? 8 : 21, 18, 3, 1, "#ffac88");   // cheeks
    });

    var mouth = welcome ? TALK[t] : speak ? (mouthIn || 0) : 0;
    if (l || h || e) mouth = t > 6 && t < 10 ? 1 : 0;
    if (conf) { r(15, 20, 3, 1); r(14, 19, 1, 1); }   // a crooked "hmm"
    else if (v || h || l) r(15 + (h ? 1 : 0), 19, v ? 3 : 2, 1 + mouth);
    else if (e) r(14, 20, 4, 1 + mouth);
    else { r(13, 19, 1, 1); r(18, 19, 1, 1); r(14, 20, 4, 1 + mouth); if (mouth > 1) r(15, 20 + mouth, 2, 1, "#fc837c"); }

    if (h) { r(3, 20, 7, 4, W); r(4, 20, 5, 1, "#573726"); r(9, 21, 2, 2, W); r(4, 24, 4, 1, B); for (var c = 0; c < 3; c++) if (t > c * 5) r(26 + 3 * c, 2 - 2 * c, 2, 2, W); }   // coffee + steam
    if (l) for (var n = 0; n < 4; n++) { var bh = 2 + Math.round(5 * Math.abs(Math.sin(t * 0.7 + n))); q(36 + 2 * n, 9 - Math.floor(bh / 2), 1, bh, B); }
    if (e) { q(9, 34, 30, 4, K); q(10, 35, 10, 2, B); q(21, 35, 7, 2, Y); q(29, 35, 9, 2, G); q(10 + t, 33, 1, 6, W); }   // timeline + playhead
    if (u) for (var o = 0; o < 2; o++) { var k2 = (t + 12 * o) % 24, bx = o ? 39 : 3, cy = 23 - Math.floor(k2 * 0.8); q(bx, cy, 1, 5, Y); q(bx - 2, cy + 4, 3, 2, Y); q(bx, cy, 3, 1, Y); }
    if (d) for (var z2 = 0; z2 < 12; z2++) q(z2 % 2 ? 38 + z2 % 6 : 3 + z2 % 6, (t * 2 + z2 * 7) % 38, 2, 2, [Y, G, R, B][z2 % 4]);
    if (m === "attention" && t < 19) { q(38, 4, 3, 7, Y); q(38, 13, 3, 2, Y); }
    if (conf && t < 20) { q(38, 3, 4, 1, Y); q(41, 4, 1, 3, Y); q(39, 7, 2, 1, Y); q(39, 8, 1, 2, Y); q(39, 11, 1, 2, Y); }   // "?"
    if (welcome && t > 10 && t < 20) star(38, 10, Y);
    if (speak && mouthIn) { q(37, 12, 1, 1, W); q(39, 10, 2, 1, W); q(39, 14, 2, 1, W); }   // little sound marks
    return a;
  }

  function paint(ctx, mood, f, mouth) {
    ctx.clearRect(0, 0, 48, 44);
    var list = draw(mood, f, mouth);
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      ctx.fillStyle = p[4];
      ctx.fillRect(p[0], p[1], p[2], p[3]);
    }
  }

  // ---------- words: Derja plus English, French or Arabic ----------
  var DERJA = {
    welcome: ["عسلامة! آش باش نركّبو اليوم؟", "Aslema!"], idle: ["لاباس؟ حاضر", "Labes? 7adher"],
    listening: ["نسمع فيك، تفضّل", "Nesma3 fik"], thinking: ["خلّيني نخمّم شوَيّة", "Khallini nkhamem"],
    editing: ["توّا نقصّو الزايد", "Taw n9ossou ez-zeyed"], music: ["ياخي شنوّة هالجوّ!", "Chnowa hal jaw!"],
    speaking: ["هاو نحكيلك", "Haw n7kilek"], done: ["يعطيك الصحّة، كمّلنا!", "Ya3tik essa77a!"],
    attention: ["ثَمّة حاجة تستحقّك", "Famma 7aja testa7a9ek"], confused: ["شنوّة صار؟ ما فهمتش", "Chnowa sar?"]
  };
  var LINES = {
    en: {
      welcome: ["What are we editing today?"], idle: ["Ready when you are.", "The timeline won't cut itself. Well… unless you ask me."],
      listening: ["I'm listening."], thinking: ["Let me think. Coffee first.", "Thinking. The coffee is not optional."],
      editing: ["Working on the cut.", "Trimming the extra bits. You're welcome."], music: ["Finding the beat.", "Looking for something better than another lo-fi loop."],
      speaking: ["Here's what I think."], done: ["That's a wrap!", "Done. Try to act surprised."],
      attention: ["One step needs you."], confused: ["Hmm, that didn't work. Details are in the chat.", "Well, that's not what I planned. Details in the chat."]
    },
    fr: {
      welcome: ["On monte quoi aujourd'hui ?"], idle: ["Prêt quand tu l'es.", "La timeline ne va pas se couper toute seule… sauf si tu me le demandes."],
      listening: ["Je t'écoute."], thinking: ["Laisse-moi réfléchir. Café d'abord.", "Je réfléchis. Le café n'est pas négociable."],
      editing: ["Je travaille sur le montage.", "Je coupe le superflu. De rien."], music: ["Je cherche le bon rythme.", "Je cherche mieux qu'une énième boucle lo-fi."],
      speaking: ["Voilà ce que j'en pense."], done: ["C'est dans la boîte !", "Fini. Fais semblant d'être surpris."],
      attention: ["Une étape a besoin de toi."], confused: ["Hmm, ça n'a pas marché. Les détails sont dans le chat.", "Bon, ce n'était pas prévu. Détails dans le chat."]
    },
    ar: {
      welcome: ["شنوّة نركّبو اليوم؟"], idle: ["حاضر وقتلّي تحبّ.", "الـ timeline ما تقصّش وحدها… كان ما تقلّيش."],
      listening: ["نسمع فيك."], thinking: ["خلّيني نخمّم. القهوة قبل.", "نخمّم. القهوة موش اختيارية."],
      editing: ["نخدم على المونتاج.", "نقصّ في الزايد. مرحبا بيك."], music: ["نلوّج على الإيقاع.", "نلوّج على حاجة خير من lo-fi آخر."],
      speaking: ["هاو شنوّة نخمّم."], done: ["كمّلنا!", "كمّلنا. اعمل روحك متفاجئ."],
      attention: ["فمّا خطوة تستحقّك."], confused: ["ممم، ما خدمتش. التفاصيل في الشات.", "هذا موش اللي خطّطتلو. التفاصيل في الشات."]
    }
  };
  var NAMES = {
    en: { welcome: "Welcome", idle: "Ready", listening: "Listening", thinking: "Thinking", editing: "Editing", music: "Music", speaking: "Speaking", done: "Done", attention: "Needs you", confused: "Confused" },
    fr: { welcome: "Bienvenue", idle: "Prêt", listening: "Écoute", thinking: "Réflexion", editing: "Montage", music: "Musique", speaking: "Parle", done: "Terminé", attention: "Besoin de toi", confused: "Perplexe" },
    ar: { welcome: "مرحبا", idle: "حاضر", listening: "يسمع", thinking: "يخمّم", editing: "يركّب", music: "موسيقى", speaking: "يحكي", done: "كمّل", attention: "يستنّاك", confused: "محيّر" }
  };

  // ---------- settings (saved with the panel's other settings) ----------
  var DEFAULTS = { anim: true, talk: true, derja: true, personality: "sarcastic", lang: "en", aiLang: "auto" };
  function settings() {
    var s = {};
    try { s = (root.SCEClaude && root.SCEClaude.loadSettings().sadi) || {}; } catch (e) { s = {}; }
    var out = {};
    Object.keys(DEFAULTS).forEach(function (k) { out[k] = s[k] === undefined ? DEFAULTS[k] : s[k]; });
    return out;
  }
  function save(patch) {
    if (!root.SCEClaude) return;
    var all = root.SCEClaude.loadSettings();
    var s = all.sadi || {};
    Object.keys(patch).forEach(function (k) { s[k] = patch[k]; });
    all.sadi = s;
    root.SCEClaude.saveSettings(all);
    cache = null;
    applyAnim();
    if (root.SCESadi.onChange) root.SCESadi.onChange(settings());
  }
  var cache = null;
  function opts() { if (!cache) cache = settings(); return cache; }

  function line(mood, lang) {
    var o = opts();
    lang = lang || o.lang;
    var set = (LINES[lang] || LINES.en)[mood] || LINES.en.idle;
    // The sarcastic line shows now and then, never on every state change.
    var pick = o.personality === "sarcastic" && set.length > 1 && Math.random() < 0.4 ? set[1] : set[0];
    return pick;
  }

  // What the AI hears about Sadi's personality. Only chat turns get it (options.chat); jobs that
  // return data (cut lists, captions, JSON) never do.
  function persona(options) {
    if (!options || !options.chat) return "";
    var o = opts();
    if (o.personality === "off") return "";
    var lang = o.aiLang === "fr" ? "Reply in French (Québec-friendly; keep English editing terms as they are)."
      : o.aiLang === "ar" ? "Reply in Arabic (Tunisian-friendly, simple Modern Standard Arabic; keep Premiere and editing terms in English)."
      : o.aiLang === "en" ? "Reply in English." : "Reply in the language the user writes in (English, French or Arabic).";
    var tone = o.personality === "pro" ? "Calm and professional: no jokes."
      : o.personality === "friendly" ? "Friendly, warm and encouraging; no sarcasm."
      : "Friendly, smart and creative, slightly sarcastic (light teasing between friends, never mean, never about his work's worth).";
    var derja = o.derja && o.personality !== "pro"
      ? " You are Tunisian: now and then (at most once in a reply, not in every reply) use a short Derja expression such as Aslema, Behi, Barcha, Yezzi, Ya3tik essa77a or Chnowa, written in Latin letters unless you reply in Arabic."
      : "";
    return "\n\nPersonality: in this panel you also go by Sadi, its pixel-art mascot (a Tunisian video editor in a red chechia with yellow headphones). " +
      tone + derja + " You speak like an editor: B-roll, J- and L-cuts, pacing, ducking, LUFS, retakes. " + lang +
      " Stay as short and precise as before. Personality never changes facts, numbers, timestamps or tool use. " +
      "When asked for JSON, a cut list, captions, a transcript, a translation or any fixed format, output exactly that format with no persona and no Derja.";
  }

  // ---------- canvases ----------
  var items = [];         // { canvas, ctx, mood, follow, size }
  var mood = "idle";      // the panel's current mood
  var mouthQueue = [];    // mouth shapes from the words being written
  var clock = 0, timer = null, welcomeLeft = 0;
  var reduce = root.matchMedia ? root.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };

  // SCE_FORCE_MOTION: design preview only, to watch the loops in a browser that asks for reduced motion.
  function animOn() { return opts().anim && (!reduce.matches || !!root.SCE_FORCE_MOTION); }

  function make(size, fixedMood, label) {
    var c = document.createElement("canvas");
    c.width = 48; c.height = 44;
    c.className = "sadi";
    c.style.width = size + "px";
    c.style.height = Math.round(size * 44 / 48) + "px";
    c.setAttribute("role", "img");
    var it = { canvas: c, ctx: c.getContext("2d"), mood: fixedMood || null, follow: !fixedMood, label: label || "" };
    items.push(it);
    paintOne(it, 0);
    label3(it);
    tick();
    return c;
  }

  function moodOf(it) { return it.follow ? mood : it.mood; }
  function label3(it) {
    var m = moodOf(it);
    it.canvas.setAttribute("aria-label", "Sadi: " + (NAMES[opts().lang] || NAMES.en)[m]);
  }
  function paintOne(it, f) {
    var m = moodOf(it);
    var mouth = m === "speaking" && it.follow ? (mouthQueue.length ? mouthQueue[0] : 0) : 0;
    paint(it.ctx, m, f, mouth);
  }

  // A still picture for reply avatars (no clock needed).
  function still(m, size) {
    var c = document.createElement("canvas");
    c.width = 48; c.height = 44;
    paint(c.getContext("2d"), m || "idle", 0, 0);
    var img = document.createElement("img");
    img.src = c.toDataURL();
    img.className = "sadi";
    img.alt = "";
    img.style.width = size + "px";
    img.style.height = Math.round(size * 44 / 48) + "px";
    return img;
  }

  function visible(it) {
    var c = it.canvas;
    if (!c.isConnected || !c.offsetParent) return false;
    return !c.closest("dialog:not([open])");
  }

  function frame() {
    timer = null;
    items = items.filter(function (it) { return it.canvas.isConnected || it.keep; });
    if (document.hidden) return;   // visibilitychange starts it again
    var any = false;
    clock = (clock + 1) % 48;
    if (mood === "speaking" && mouthQueue.length) mouthQueue.shift();
    if (mood === "speaking" && !mouthQueue.length && !streaming) setMood(lastWorking || "idle");
    if (welcomeLeft > 0 && --welcomeLeft === 0 && mood === "welcome") setMood("idle");
    items.forEach(function (it) {
      if (!visible(it)) return;
      any = true;
      paintOne(it, clock);
    });
    // Idle he only blinks and breathes, so half the frame rate is enough (less CPU beside Premiere).
    if (any && animOn()) timer = setTimeout(frame, mood === "idle" ? 100 : 50);
  }
  function tick() {
    if (timer || !animOn()) return;
    timer = setTimeout(frame, 50);
  }
  function applyAnim() {
    if (!animOn()) {
      clearTimeout(timer); timer = null;
      if (mood === "welcome") mood = "idle";
      items.forEach(function (it) { paintOne(it, 0); });   // a still Sadi, still readable by his label
    } else tick();
  }
  document.addEventListener("visibilitychange", function () { if (!document.hidden) tick(); });
  if (reduce.addEventListener) reduce.addEventListener("change", applyAnim);

  // ---------- moods from the panel's real events ----------
  var lastWorking = null, streaming = false, sayTimer = null;
  var PANEL = { idle: "idle", thinking: "thinking", listening: "listening", cutting: "editing", searching: "music", writing: "speaking", done: "done", error: "confused", attention: "attention", welcome: "welcome" };

  function setMood(m) {
    if (MOODS.indexOf(m) === -1) m = "idle";
    if (m === "welcome" && !animOn()) m = "idle";
    var changed = m !== mood;
    mood = m;
    if (m !== "speaking") mouthQueue.length = 0;
    if (m === "welcome") welcomeLeft = 96;   // two loops, then he settles into idle
    if (m !== "speaking" && m !== "idle" && m !== "done" && m !== "confused" && m !== "attention" && m !== "welcome") lastWorking = m;
    if (m === "idle" || m === "done" || m === "confused") lastWorking = null;
    clock = 0;
    items.forEach(function (it) { label3(it); if (!animOn()) paintOne(it, 0); });
    if (changed && root.SCESadi.onMood) root.SCESadi.onMood(m, line(m));
    tick();
  }

  // The panel's own moods (main.js setMood) → Sadi's.
  function panelMood(p) {
    var m = PANEL[p] || "idle";
    if (m === "speaking") { streaming = true; if (mood === "speaking") return; }
    else streaming = false;
    setMood(m);
  }

  // Words arriving from the AI move his mouth: one shape per few letters, open on vowels.
  function talk(chunk) {
    if (!chunk) return;
    streaming = true;
    var s = String(chunk).replace(/\s+/g, " ");
    for (var i = 0; i < s.length && mouthQueue.length < 80; i += 3) {
      var ch = s.charAt(i).toLowerCase();
      mouthQueue.push(/[aeoàâéèêô]/.test(ch) ? 3 : /[iuyîûü]/.test(ch) ? 2 : /[ ,.;:!?\n]/.test(ch) ? 0 : 1);
    }
    if (mood !== "speaking") setMood("speaking");
  }
  function quiet() { streaming = false; }

  root.SCESadi = {
    MOODS: MOODS, DERJA: DERJA, NAMES: NAMES, LINES: LINES,
    make: make, still: still, draw: draw,
    mood: function () { return mood; },
    setMood: setMood, panelMood: panelMood, talk: talk, quiet: quiet,
    line: line, derja: function (m) { return DERJA[m] || DERJA.idle; },
    persona: persona, settings: function () { return opts(); }, save: save,
    animOn: animOn, wake: tick,
    fixed: function (canvas, m) {   // change the mood of one canvas (the studio preview)
      items.forEach(function (it) { if (it.canvas === canvas) { it.mood = m; it.follow = false; label3(it); paintOne(it, 0); } });
      clock = 0; tick();
    },
    onMood: null, onChange: null
  };
})(typeof window !== "undefined" ? window : this);
