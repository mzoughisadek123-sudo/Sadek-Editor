// Timeline tools for chat. The panel runs a tiny HTTP server on 127.0.0.1 (random port + token);
// mcp/premiere-mcp.js, started by Claude Code as an MCP server, forwards tool calls here.
// Every tool maps to a fixed Premiere function, except run_script, which needs the user's approval.
(function (root) {
  var http = require("http");
  var crypto = require("crypto");
  var fs = require("fs");
  var path = require("path");

  var MARKER_COLORS = ["green", "red", "purple", "orange", "yellow", "white", "blue", "cyan"];

  var TOOLS = [
    { name: "get_timeline", description: "Snapshot of the open sequence: name, duration, fps, size, playhead, tracks (muted/locked, clip counts) and selected clips. Call this first when you need to know the timeline.",
      inputSchema: { type: "object", properties: {} } },
    { name: "get_clips", description: "Every clip on every track of the open sequence with start/end (sequence seconds), source in/out and media path.",
      inputSchema: { type: "object", properties: {} } },
    { name: "get_transcript", description: "Transcript of the open sequence as timestamped phrases (sequence seconds). words true gives every word with the second it starts; use start and end to read a long video in parts. Transcribes first if needed, which takes a little while.",
      inputSchema: { type: "object", properties: { start: { type: "number" }, end: { type: "number" }, words: { type: "boolean", description: "time every word instead of every phrase" } } } },
    { name: "set_playhead", description: "Move the playhead to a time in seconds.",
      inputSchema: { type: "object", properties: { seconds: { type: "number" } }, required: ["seconds"] } },
    { name: "add_markers", description: "Add markers to the open sequence.",
      inputSchema: { type: "object", properties: { markers: { type: "array", items: { type: "object", properties: {
        seconds: { type: "number" }, name: { type: "string" }, comment: { type: "string" },
        color: { type: "string", enum: MARKER_COLORS }, duration: { type: "number", description: "seconds; omit for a point marker" } },
        required: ["seconds"] } } }, required: ["markers"] } },
    { name: "ripple_delete", description: "Remove time ranges from EVERY track of the open sequence and close the gaps (Premiere's Extract), keeping all tracks in sync. Use for silences, mistakes or whole sections. Times are sequence seconds.",
      inputSchema: { type: "object", properties: { ranges: { type: "array", items: { type: "object", properties: {
        start: { type: "number" }, end: { type: "number" } }, required: ["start", "end"] } } }, required: ["ranges"] } },
    { name: "razor", description: "Cut every track at a time (seconds), without removing anything.",
      inputSchema: { type: "object", properties: { seconds: { type: "number" } }, required: ["seconds"] } },
    { name: "set_track", description: "Mute/unmute or lock/unlock a track, e.g. track \"A2\" or \"V1\".",
      inputSchema: { type: "object", properties: { track: { type: "string" }, mute: { type: "boolean" }, lock: { type: "boolean" } }, required: ["track"] } },
    { name: "set_clip_volume", description: "Set the volume (dB, -96 to +15, 0 = unchanged) of the audio clip under a time on an audio track, e.g. track \"A2\".",
      inputSchema: { type: "object", properties: { track: { type: "string" }, seconds: { type: "number" }, db: { type: "number" } }, required: ["track", "seconds", "db"] } },
    { name: "place_media", description: "Import a file from disk (if needed) and put it on a track at a time. mode \"overwrite\" (default) or \"insert\" (pushes later clips right).",
      inputSchema: { type: "object", properties: { path: { type: "string" }, track: { type: "string" }, seconds: { type: "number" },
        mode: { type: "string", enum: ["overwrite", "insert"] } }, required: ["path", "track", "seconds"] } },
    { name: "list_sequences", description: "All sequences in the project, with ids and which one is open.",
      inputSchema: { type: "object", properties: {} } },
    { name: "open_sequence", description: "Open a sequence by id (from list_sequences).",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
    { name: "duplicate_sequence", description: "Copy the open sequence (optionally with a new name) and open the copy. Use before risky experiments.",
      inputSchema: { type: "object", properties: { name: { type: "string" } } } },
    { name: "look_at_footage", description: "See a media file: makes a sheet of frames from it (source seconds start..end, whole file by default) and returns the sheet's path. Open the sheet with the Read tool.",
      inputSchema: { type: "object", properties: { path: { type: "string" }, start: { type: "number" }, end: { type: "number" },
        frames: { type: "number", description: "1-24, default 12" } }, required: ["path"] } },
    { name: "listen_to_footage", description: "Hear a media file, on the timeline or not: every word with the source second it starts, the language (Arabic, English, French...), the pauses, and who speaks when the service can tell. Up to 10 minutes per call; use start and end (source seconds) for one part.",
      inputSchema: { type: "object", properties: { path: { type: "string" }, start: { type: "number" }, end: { type: "number" } }, required: ["path"] } },
    { name: "look_at_timeline", description: "See what the open sequence shows between start and end (sequence seconds, whole sequence by default): a sheet of frames from the top visible clip at evenly spaced times. Open the sheet with the Read tool.",
      inputSchema: { type: "object", properties: { start: { type: "number" }, end: { type: "number" }, frames: { type: "number", description: "1-24, default 12" } } } },
    { name: "new_edit_sequence", description: "Make a new empty sequence with the open sequence's settings (at least V1-V3 and A1-A4) and open it, to build an edit in. The footage sequence is not changed.",
      inputSchema: { type: "object", properties: { name: { type: "string" } } } },
    { name: "place_clip", description: "Put part of a file on a track of the open sequence: source seconds in..out (whole file if omitted) placed at sequence seconds, overwriting what is there. video_only drops the clip's audio (for B-roll on V2). Returns where it ends.",
      inputSchema: { type: "object", properties: { path: { type: "string" }, track: { type: "string" }, seconds: { type: "number" },
        in: { type: "number" }, out: { type: "number" }, video_only: { type: "boolean" } }, required: ["path", "track", "seconds"] } },
    { name: "switch_angle", description: "Multicam: show another camera's angle on V1 between start and end (sequence seconds of the open edit). Only after Sadek Edit synced the cameras. It swaps the picture to that camera at the exact same moment and keeps the sound as it is. camera 1 goes back to the main camera.",
      inputSchema: { type: "object", properties: { start: { type: "number" }, end: { type: "number" }, camera: { type: "number", description: "2, 3... or 1 for the main camera" } }, required: ["start", "end", "camera"] } },
    { name: "remove_clip", description: "Remove the clip under a time on one track of the open sequence, leaving a gap (no ripple).",
      inputSchema: { type: "object", properties: { track: { type: "string" }, seconds: { type: "number" } }, required: ["track", "seconds"] } },
    { name: "download_to_project", description: "Download a music or sound-effect file from a link (from an Artlist or Epidemic Sound download tool) into the project's Music or SFX folder. Returns the local path for place_clip.",
      inputSchema: { type: "object", properties: { url: { type: "string" }, name: { type: "string", description: "Title - artist, used as the file name" },
        kind: { type: "string", enum: ["music", "sfx"] } }, required: ["url", "name"] } },
    { name: "music_ducking", description: "Sadek Edit's Music ducking on the open sequence: finds the music clips (in a Music folder) and his voice, then dips the music under every phrase with volume keyframes and adds an EQ notch where his voice sits. Run it after the music is placed. Premiere is busy while it exports the voice.",
      inputSchema: { type: "object", properties: { strength: { type: "string", enum: ["light", "medium", "strong"] } } } },
    { name: "smooth_music_ending", description: "Sadek Edit's Smooth music ending (Echo out) on the music clip that ends last: cuts on the beat where the clip ends and lets the song ring out in a reverb. Trim the music to where it should end first.",
      inputSchema: { type: "object", properties: {} } },
    { name: "music_beats", description: "Find the beats of a music file (tempo, every beat, downbeats, the strongest hits) in source seconds of the file, to cut visuals on the beat.",
      inputSchema: { type: "object", properties: { path: { type: "string" }, start: { type: "number", description: "source second to start from (default 0)" },
        end: { type: "number", description: "source second to stop at (default: up to 5 minutes)" } }, required: ["path"] } },
    { name: "add_zoom", description: "A slow push-in (or pull-out) on the video clip under a time: keyframes Motion Scale from `from` % at the clip's start to `to` % at its end (eased). The default: 100 to 108-115 on talking shots and key B-roll.",
      inputSchema: { type: "object", properties: { track: { type: "string", description: "V1, V2..." }, seconds: { type: "number", description: "a sequence time inside the clip" },
        from: { type: "number", description: "scale % at the start, default 100" }, to: { type: "number", description: "scale % at the end, default 110" } }, required: ["track", "seconds"] } },
    { name: "add_effect", description: "Add a Premiere video effect by its exact name (\"Lumetri Color\", \"Gaussian Blur\", \"Warp Stabilizer\", \"Sharpen\"...) to the video clip under a time. Its settings stay at their defaults.",
      inputSchema: { type: "object", properties: { track: { type: "string" }, seconds: { type: "number" }, name: { type: "string" } }, required: ["track", "seconds", "name"] } },
    { name: "add_transition", description: "Add a video transition (\"Cross Dissolve\", \"Dip to Black\", \"Dip to White\", \"Film Dissolve\") at the start or end of the video clip under a time. Use sparingly: the editor mostly cuts.",
      inputSchema: { type: "object", properties: { track: { type: "string" }, seconds: { type: "number" }, name: { type: "string" },
        at: { type: "string", enum: ["start", "end"] }, duration: { type: "number", description: "seconds, default 0.4" } }, required: ["track", "seconds"] } },
    { name: "project_clips", description: "Every video clip and still in the project (all bins) with what each one shows, from Sadek Edit's clip catalogue. Optional words: only clips that show them. watch true also watches clips never watched before (slower, uses Claude).",
      inputSchema: { type: "object", properties: { words: { type: "string", description: "e.g. \"pizza oven dough\"" }, bins: { type: "array", items: { type: "string" } }, watch: { type: "boolean" } } } },
    { name: "add_captions", description: "Sadek Edit's Captions for the finished edit. They are made right after you finish (they need the final audio), so call this once, near the end.",
      inputSchema: { type: "object", properties: { language: { type: "string", enum: ["en", "fr", "fren", "ar", "mix"], description: "en English, fr French, fren English + French (two lines, English on top, French under; the speech can be French or English), ar Arabic, mix Arabic + English" } }, required: ["language"] } },
    { name: "run_script", description: "Run custom Premiere Pro ExtendScript (ES3 JavaScript, app/qe DOM) for anything the other tools cannot do. The user sees the code and must approve it, so keep it short and explain it plainly. The value of the last expression is returned as a string.",
      inputSchema: { type: "object", properties: { code: { type: "string" }, explanation: { type: "string", description: "One or two plain sentences for the editor: what it changes." } }, required: ["code", "explanation"] } }
  ];

  function fullEdit() {
    return (root && root.SCEFullEdit) || require("./fulledit.js");
  }

  function evalHost(cs, call) {
    return cs.evalScript(call).then(function (raw) {
      var result = JSON.parse(raw);
      if (result && result.error) throw new Error(result.error);
      return result;
    });
  }

  function q(value) {
    return JSON.stringify(value);
  }

  function parseTrack(label) {
    var m = String(label || "").trim().toUpperCase().match(/^([VA])(\d+)$/);
    if (!m) throw new Error("Tracks look like V1 or A2; got \"" + label + "\".");
    return { kind: m[1] === "A" ? "audio" : "video", number: Number(m[2]) };
  }

  function clock(seconds) {
    var m = Math.floor(seconds / 60);
    var s = seconds - m * 60;
    return m + ":" + (s < 10 ? "0" : "") + s.toFixed(1);
  }

  // hooks: { getTranscript(): Promise<analysis>, approveScript(code, explanation): Promise<bool>,
  //          onTool(name, args), extractRanges(seqId, ranges, onStep) }
  function createHandlers(cs, hooks) {
    return {
      get_timeline: function () { return evalHost(cs, "sce_getTimelineState()"); },
      get_clips: function () { return evalHost(cs, "sce_getSequenceInfo()"); },
      get_transcript: function (args) {
        args = args || {};
        return hooks.getTranscript().then(function (a) {
          var from = Number(args.start) || 0, to = Number(args.end) > from ? Number(args.end) : Infinity;
          function inside(x) { return x.end > from && x.start < to; }
          if (args.words) {
            var picked = (a.words || []).filter(inside);
            var some = picked.slice(0, 1500);
            return { sequence: a.sequence.name, duration: a.sequence.duration, language: a.language || undefined,
              words: fullEdit().wordLines(some),
              note: "Each word follows the sequence second it starts." + (picked.length > some.length ? " Cut off here: call again with start " + picked[1500].start.toFixed(2) + "." : "") };
          }
          return {
            sequence: a.sequence.name,
            duration: a.sequence.duration,
            language: a.language || undefined,
            transcript: a.segments.filter(inside).map(function (s) { return "[" + s.start.toFixed(2) + "-" + s.end.toFixed(2) + "] " + s.text; }).join("\n")
          };
        });
      },
      set_playhead: function (a) { return evalHost(cs, "sce_setPlayhead(" + Number(a.seconds) + ")"); },
      add_markers: function (a) {
        var list = (a.markers || []).map(function (m) {
          var color = MARKER_COLORS.indexOf(m.color);
          return { seconds: Number(m.seconds), name: m.name || "", comment: m.comment || "",
            duration: m.duration ? Number(m.duration) : 0, color: color === -1 ? undefined : color };
        });
        return evalHost(cs, "sce_addMarkersActive(" + q(JSON.stringify(list)) + ")");
      },
      ripple_delete: function (a) {
        return evalHost(cs, "sce_getTimelineState()").then(function (state) {
          var locked = state.tracks.filter(function (t) { return t.locked; }).map(function (t) { return t.track; });
          if (locked.length) throw new Error("Unlock " + locked.join(", ") + " first; Extract would skip locked tracks and break sync.");
          var ranges = (a.ranges || []).map(function (r) {
            return { inFrame: Math.round(Number(r.start) * state.fps), outFrame: Math.round(Number(r.end) * state.fps) };
          }).filter(function (r) { return r.outFrame - r.inFrame >= 1 && r.inFrame >= 0; });
          return hooks.extractRanges(state.id, ranges, function () {}).then(function (res) {
            return { removedRanges: ranges.length, removedSeconds: res.removedFrames / state.fps };
          });
        });
      },
      razor: function (a) { return evalHost(cs, "sce_razorAt(" + Number(a.seconds) + ")"); },
      set_track: function (a) {
        var t = parseTrack(a.track);
        var mute = typeof a.mute === "boolean" ? String(a.mute) : "null";
        var lock = typeof a.lock === "boolean" ? String(a.lock) : "null";
        return evalHost(cs, "sce_setTrackState(" + q(t.kind) + "," + t.number + "," + mute + "," + lock + ")");
      },
      set_clip_volume: function (a) {
        var t = parseTrack(a.track);
        if (t.kind !== "audio") throw new Error("Volume works on audio tracks (A1, A2…).");
        var db = Math.max(-96, Math.min(15, Number(a.db)));
        return evalHost(cs, "sce_setClipVolume(" + t.number + "," + Number(a.seconds) + "," + db + ")");
      },
      place_media: function (a) {
        var t = parseTrack(a.track);
        return evalHost(cs, "sce_importAndPlace(" + q(String(a.path)) + "," + q(t.kind) + "," + t.number + "," +
          Number(a.seconds) + "," + q(a.mode === "insert" ? "insert" : "overwrite") + ")");
      },
      list_sequences: function () { return evalHost(cs, "sce_listSequences()"); },
      open_sequence: function (a) { return evalHost(cs, "sce_openSequence(" + q(String(a.id)) + ")"); },
      duplicate_sequence: function (a) { return evalHost(cs, "sce_duplicateActive(" + q(a.name || "") + ")"); },
      look_at_footage: function (a) {
        return fullEdit().lookAtFootage(a, hooks.sheetDir());
      },
      listen_to_footage: function (a) {
        if (!hooks.listenToFootage) throw new Error("Listening to files is not available here.");
        return hooks.listenToFootage(a || {});
      },
      look_at_timeline: function (a) {
        return evalHost(cs, "sce_getSequenceInfo()").then(function (info) {
          return fullEdit().lookAtTimeline(info, a, hooks.sheetDir());
        });
      },
      new_edit_sequence: function (a) {
        return evalHost(cs, "sce_newEditSequence(" + q(a.name || "") + ",3,4)");
      },
      place_clip: function (a) {
        var t = parseTrack(a.track);
        var hasIn = typeof a.in === "number" && typeof a.out === "number" && a.out > a.in;
        return evalHost(cs, "sce_placeClip(" + q(String(a.path)) + "," + q(t.kind) + "," + t.number + "," + Number(a.seconds) + "," +
          (hasIn ? Number(a.in) : -1) + "," + (hasIn ? Number(a.out) : -1) + "," + (a.video_only ? "true" : "false") + ")");
      },
      switch_angle: function (a) {
        var map = hooks.cameras ? hooks.cameras() : null;
        if (!map || !map.pairs || !map.pairs.length) throw new Error("No synced cameras: Sadek Edit syncs them at the start of a Full edit (put camera 2 on V2 of the footage sequence).");
        var sync = (root && root.SCECamSync) || require("./camsync.js");
        var cam = Math.round(Number(a.camera));
        var s = Number(a.start), e = Number(a.end);
        if (!(e > s)) throw new Error("end must be after start.");
        return evalHost(cs, "sce_getSequenceInfo()").then(function (info) {
          var v1 = info.tracks.filter(function (t) { return t.kind === "video" && t.index === 0; })[0];
          var pieces = [], skipped = [];
          (v1 ? v1.clips : []).forEach(function (c) {
            var lo = Math.max(s, c.start), hi = Math.min(e, c.end);
            if (hi - lo < 0.04 || !c.mediaPath) return;
            var src = c.inPoint + (lo - c.start);
            var m = sync.toCamera(map, c.mediaPath, src, cam);
            if (!m) return skipped.push(clock(lo) + "-" + clock(hi) + (sync.toCamera(map, c.mediaPath, src, 1) ? ": camera " + cam + " wasn't rolling" : ": not camera footage"));
            if (m.file === c.mediaPath) return;
            var dur = (map.durations || {})[m.file] || Infinity;
            var len = Math.min(hi - lo, dur - m.t);
            if (len < 0.04) return skipped.push(clock(lo) + ": camera " + cam + " stopped");
            pieces.push({ file: m.file, track: 1, seconds: isFinite(dur) ? dur : 0, at: lo, in: Math.round(m.t * 10000) / 10000, out: Math.round((m.t + len) * 10000) / 10000 });
          });
          if (!pieces.length) return { switched: 0, skipped: skipped, note: skipped.length ? "Nothing switched." : "Already on camera " + cam + " there." };
          return evalHost(cs, "sce_camSwitch(" + q(JSON.stringify(pieces)) + ")").then(function (r) {
            return { switched: r.switched.length, camera: cam, start: s, end: e, skipped: skipped, problems: r.problems };
          });
        });
      },
      remove_clip: function (a) {
        var t = parseTrack(a.track);
        return evalHost(cs, "sce_removeClipAt(" + q(t.kind) + "," + t.number + "," + Number(a.seconds) + ")");
      },
      download_to_project: function (a) {
        if (!hooks.downloadFile) throw new Error("Downloads are not available here.");
        return hooks.downloadFile(String(a.url), String(a.name || "download"), a.kind === "sfx" ? "sfx" : "music").then(function (file) {
          return { path: file };
        });
      },
      music_ducking: function (a) {
        if (!hooks.autoDuck) throw new Error("Music ducking is not available here.");
        return hooks.autoDuck(a.strength || "medium");
      },
      smooth_music_ending: function () {
        if (!hooks.autoEnding) throw new Error("Smooth music ending is not available here.");
        return hooks.autoEnding();
      },
      music_beats: function (a) {
        var beats = (root && root.SCEBeats) || require("./beats.js");
        return beats.beatsOf(String(a.path || ""), a.start, a.end);
      },
      add_zoom: function (a) {
        var t = parseTrack(a.track);
        if (t.kind !== "video") throw new Error("Zooms go on video tracks (V1, V2…).");
        var from = typeof a.from === "number" ? a.from : 100, to = typeof a.to === "number" ? a.to : 110;
        from = Math.max(10, Math.min(400, from)); to = Math.max(10, Math.min(400, to));
        return evalHost(cs, "sce_addZoom(" + t.number + "," + Number(a.seconds) + "," + from + "," + to + ")");
      },
      add_effect: function (a) {
        var t = parseTrack(a.track);
        if (t.kind !== "video") throw new Error("Video effects go on video tracks (V1, V2…).");
        return evalHost(cs, "sce_addEffect(" + t.number + "," + Number(a.seconds) + "," + q(String(a.name || "")) + ")");
      },
      add_transition: function (a) {
        var t = parseTrack(a.track);
        if (t.kind !== "video") throw new Error("Transitions here go on video tracks (V1, V2…).");
        var d = typeof a.duration === "number" ? Math.max(0.1, Math.min(3, a.duration)) : 0.4;
        return evalHost(cs, "sce_addTransition(" + t.number + "," + Number(a.seconds) + "," + q(String(a.name || "Cross Dissolve")) + "," +
          (a.at === "end" ? "true" : "false") + "," + d + ")");
      },
      project_clips: function (a) {
        if (!hooks.projectClips) throw new Error("The clip catalogue is not available here.");
        return hooks.projectClips(a || {});
      },
      add_captions: function (a) {
        if (!hooks.queueCaptions) throw new Error("Captions are not available here.");
        return hooks.queueCaptions(a.language || "en");
      },
      run_script: function (a) {
        return hooks.approveScript(String(a.code || ""), String(a.explanation || "")).then(function (ok) {
          if (!ok) return { declined: true, note: "The editor declined this script. Do not retry it; ask what they want instead." };
          return evalHost(cs, "sce_runApprovedScript(" + q(String(a.code)) + ")");
        });
      }
    };
  }

  // Starts the tool server and writes the MCP config Claude Code needs. Resolves with
  // { port, configPath } or null when Node.js (needed to run the MCP bridge) is missing.
  function start(cs, hooks, tempDir) {
    var nodeExe = whereNode();
    if (!nodeExe) return Promise.resolve(null);
    var token = crypto.randomBytes(16).toString("hex");
    var handlers = createHandlers(cs, hooks);

    var server = http.createServer(function (req, res) {
      function reply(status, body) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      }
      if (req.headers["x-sce-token"] !== token) return reply(403, { error: "forbidden" });
      if (req.method === "GET" && req.url === "/tools") return reply(200, TOOLS);
      if (req.method !== "POST" || req.url !== "/call") return reply(404, { error: "not found" });
      var body = "";
      req.on("data", function (c) { body += c; });
      req.on("end", function () {
        var call;
        try { call = JSON.parse(body); } catch (e) { return reply(400, { error: "bad json" }); }
        var handler = handlers[call.name];
        if (!handler) return reply(200, { error: "Unknown tool " + call.name });
        if (hooks.onTool) hooks.onTool(call.name, call.arguments || {});
        Promise.resolve()
          .then(function () { return handler(call.arguments || {}); })
          .then(function (result) { reply(200, { result: result }); })
          .catch(function (err) { reply(200, { error: err.message }); });
      });
    });

    return new Promise(function (resolve, reject) {
      server.on("error", reject);
      server.listen(0, "127.0.0.1", function () {
        var port = server.address().port;
        if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
        var configPath = path.join(tempDir, "premiere-mcp.json");
        var script = path.join(__dirnameOfPanel(), "mcp", "premiere-mcp.js");
        var configText = JSON.stringify({
          mcpServers: { premiere: { command: nodeExe, args: [script], env: { SCE_PORT: String(port), SCE_TOKEN: token } } }
        });
        fs.writeFileSync(configPath, configText);
        // The temp folder can be wiped while the panel is open (another panel instance closing
        // clears it on unload), so rewrite the config before each chat if it has gone missing.
        function ensureConfig() {
          try {
            if (!fs.existsSync(configPath)) {
              if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
              fs.writeFileSync(configPath, configText);
            }
          } catch (e) { /* the chat will report it */ }
          return configPath;
        }
        resolve({ port: port, configPath: configPath, ensureConfig: ensureConfig, server: server });
      });
    });
  }

  // The panel's client folder, whether loaded in CEP (window.location) or from Node (tests).
  function __dirnameOfPanel() {
    if (typeof window !== "undefined" && window.location && window.location.protocol === "file:") {
      return path.dirname(decodeURIComponent(window.location.pathname).replace(/^\/([A-Za-z]:)/, "$1"));
    }
    return path.join(__dirname, "..");
  }

  function whereNode() {
    try {
      var out = require("child_process").execFileSync("where", ["node"], { encoding: "utf8", windowsHide: true });
      var hit = out.split(/\r?\n/).filter(function (l) { return /\.exe$/i.test(l.trim()); })[0];
      if (hit) return hit.trim();
    } catch (e) { /* not on PATH */ }
    var standard = "C:\\Program Files\\nodejs\\node.exe";
    return fs.existsSync(standard) ? standard : null;
  }

  var api = { start: start, TOOLS: TOOLS, createHandlers: createHandlers, whereNode: whereNode, _internal: { createHandlers: createHandlers, parseTrack: parseTrack } };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCETools = api;
})(typeof window !== "undefined" ? window : null);
