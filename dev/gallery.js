// Design preview only: with #gallery in the URL, renders every card and mascot mood with the real renderers.
window.addEventListener("load", function () {
  if (location.hash !== "#gallery" || !window.__sce) return;
  var s = window.__sce;
  var moods = window.SCESadi ? SCESadi.MOODS : [];
  var strip = document.createElement("div");
  strip.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;justify-content:center;padding:4px 0 8px";
  moods.forEach(function (m) {
    var w = SCESadi.still(m, 52);   // Sadi's first frame in every mood (frame 20 shows the props)
    var c = document.createElement("canvas"); c.width = 48; c.height = 44;
    var ctx = c.getContext("2d");
    SCESadi.draw(m, 20, 2).forEach(function (p) { ctx.fillStyle = p[4]; ctx.fillRect(p[0], p[1], p[2], p[3]); });
    w.src = c.toDataURL();
    var box = document.createElement("div");
    box.style.cssText = "text-align:center;font-size:10.5px;color:#999;width:60px";
    box.appendChild(w);
    box.appendChild(document.createTextNode(m));
    strip.appendChild(box);
  });
  var messages = document.getElementById("messages");
  messages.innerHTML = "";
  messages.appendChild(strip);

  s.addActivity("Reading the timeline");
  s.addActivity("Cutting 4 ranges (6.2s)");
  s.addActivity("Adding 1 marker");
  var a = { sequence: { name: "Interview Ep 12", duration: 612.4, id: "S1", fps: 30 }, model: "ElevenLabs + whisper fillers", fillersAdded: 1 };
  s.runSpoken("Can you do the rough cut please");
  var brief = { topic: "Editing a short film", summary: "A filmmaker revisits the first cut of a short film.",
    kind: "emotional", pace: "slow", paceWhy: "Give each memory room to land.",
    keyMoments: [{ start: 23.9, end: 36.9, why: "First cut" }, { start: 137, end: 150.2, why: "Final scene" }], offTopic: [] };
  s.showBrief(brief);
  var cuts = [
    { start: 0.47, end: 4.37, kinds: ["retake"], reason: "retake: first attempt at the hook, abandoned", text: "So the biggest mistake people make is -", checked: true },
    { start: 9.27, end: 9.53, kinds: ["filler"], reason: "filler \"um\"", text: "um", checked: true },
    { start: 11.77, end: 14.3, kinds: ["silence"], reason: "silence 2.8s", text: "", checked: true },
    { start: 70.8, end: 93.5, kinds: ["off-topic"], reason: "off-topic: crew asking for a retake", text: "we'll go again from the top", checked: false }
  ];
  s.renderCutList(a, cuts, { pace: "slow", brief: brief, build: function () { return cuts; } });
  s.renderCaptionFixes({ sequence: { name: "Interview Ep 12" } }, [{}, {}, {}], [
    { id: 2, start: 2.56, before: "You have a position problem.", after: "You have a positioning problem.", why: "misheard" },
    { id: 9, start: 31.2, before: "and shallah this works", after: "inshallah this works", why: "Arabic word" }
  ], { projectPath: "" });
  // No media services or downloads are used for the sample project.
  window.__hookReply = '```json\n{"score": 6, "verdict": "Good line, slow start", "why": "The claim lands at second 4, after a warm-up.", "fix": "Open on the result.", "better": [{"start": 137, "line": "I cut my favorite scene and the story finally worked.", "why": "Emotional payoff, works cold"}]}\n```';
  var hw = "So when we made our first film we had to decide what to leave out of the cut".split(" ").map(function (t, i) { return { text: t, start: 5 + i * 0.4, end: 5 + i * 0.4 + 0.3 }; });
  s.scoreHook({ words: hw, segments: [{ start: 137, text: "I cut my favorite scene and the story finally worked." }], sequence: a.sequence }, [], brief);
  s.paintCredits({ elevenKey: "x" }, { ok: true, left: 41200, limit: 100000, tier: "creator", resetsAt: Date.now() + 9 * 864e5 });
  s.approveScript("var seq = app.project.activeSequence;\nfor (var i = 0; i < seq.videoTracks.numTracks; i++) {\n  seq.videoTracks[i].setLocked(0);\n}\nseq.name;", "Unlocks every video track in the open sequence.");
  localStorage.setItem("sce-fe-cams", "multi");
  s.fullEditCard();
  s.renderCamSync({ main: ["D:/Demo/A001_C004.MP4"], cameras: [{ n: 2, track: "V2" }, { n: 3, track: "V3" }],
    pairs: [{ a: "A", b: "D:/Demo/B001_C002.MP4", camera: 2, d: 3.217, match: "strong", fine: true },
      { a: "A", b: "D:/Demo/B001_C003.MP4", camera: 2, d: -612, match: "strong", fine: true },
      { a: "A", b: "D:/Demo/CameraC1.MOV", camera: 3, d: -14.48, match: "ok", fine: true }],
    unmatched: [{ file: "D:/Demo/CameraC2.MOV", camera: 3, why: "no sound to match by" }] }, { name: "Interview Ep 12 - cameras synced" });
  s.setMood("cutting", "Cutting 12/40…");
  var job = s.startJob("rough-cut", "Rough cut", [
    { id: "export", label: "Exporting the sequence audio", base: 6 },
    { id: "transcribe", label: "Transcribing with ElevenLabs", base: 8 },
    { id: "plan", label: "Planning the cuts", base: 10 }
  ], 10);
  window.__demoJob = job;
});
