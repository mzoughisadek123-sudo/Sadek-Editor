// Full edit: Claude edits the whole video. He puts all his footage on one timeline and pastes the
// script and idea; Claude reads the transcript, looks at frame sheets of every clip, builds a new
// sequence (the footage sequence is never changed) with the talking parts, B-roll, music and
// sound effects, using the panel's timeline tools plus his Artlist / Epidemic Sound connectors.
(function (root) {
  var childProcess = require("child_process");
  var fs = require("fs");
  var path = require("path");

  var TILE = 320;          // each frame is fitted into a TILE x TILE square
  var MAX_FRAMES = 24;

  function whereExe(name) {
    try {
      var out = childProcess.execFileSync("where", [name], { encoding: "utf8", windowsHide: true });
      var hit = out.split(/\r?\n/).filter(function (l) { return /\.exe$/i.test(l.trim()); })[0];
      return hit ? hit.trim() : null;
    } catch (e) {
      return null;
    }
  }

  function run(exe, args, timeoutMs) {
    return new Promise(function (resolve, reject) {
      childProcess.execFile(exe, args, { windowsHide: true, timeout: timeoutMs || 60000, maxBuffer: 1 << 24 }, function (err, stdout, stderr) {
        if (err) return reject(new Error(String(stderr || err.message).trim().split(/\r?\n/).slice(-2).join(" ")));
        resolve(String(stdout));
      });
    });
  }

  function probeDuration(file) {
    var ffprobe = whereExe("ffprobe");
    if (!ffprobe) return Promise.reject(new Error("ffprobe was not found; pass start and end."));
    return run(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]).then(function (out) {
      var d = parseFloat(out);
      if (!(d > 0)) throw new Error("Could not read the length of " + path.basename(file));
      return d;
    });
  }

  function clock(seconds) {
    var m = Math.floor(seconds / 60);
    var s = seconds - m * 60;
    return m + ":" + (s < 10 ? "0" : "") + s.toFixed(1);
  }

  // shots: [{ file, at }] -> one JPG sheet, frames left to right, top to bottom.
  function sheet(shots, outDir, label) {
    var ffmpeg = whereExe("ffmpeg");
    if (!ffmpeg) return Promise.reject(new Error("ffmpeg was not found on PATH."));
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    var stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    var fit = "scale=" + TILE + ":" + TILE + ":force_original_aspect_ratio=decrease,pad=" + TILE + ":" + TILE + ":(ow-iw)/2:(oh-ih)/2:color=black";
    var frames = shots.map(function (s, i) { return path.join(outDir, stamp + "-" + i + ".jpg"); });
    // Four at a time: one ffmpeg per frame with a fast seek is quicker than decoding the whole span.
    var queue = shots.map(function (s, i) { return i; });
    function worker() {
      if (!queue.length) return Promise.resolve();
      var i = queue.shift();
      var s = shots[i];
      return run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-ss", Math.max(0, s.at).toFixed(3), "-i", s.file,
        "-frames:v", "1", "-vf", fit, "-q:v", "4", frames[i]], 30000).catch(function () {
        // Past the end or an unreadable frame: a black tile keeps the order right.
        return run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=" + TILE + "x" + TILE,
          "-frames:v", "1", frames[i]], 15000);
      }).then(worker);
    }
    var cols = Math.min(4, shots.length);
    var rows = Math.ceil(shots.length / cols);
    var out = path.join(outDir, "sheet-" + (label || "frames") + "-" + stamp + ".jpg");
    return Promise.all([worker(), worker(), worker(), worker()]).then(function () {
      return run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-framerate", "1", "-start_number", "0",
        "-i", path.join(outDir, stamp + "-%d.jpg"), "-vf", "tile=" + cols + "x" + rows, "-frames:v", "1", "-q:v", "4", out], 60000);
    }).then(function () {
      frames.forEach(function (f) { try { fs.unlinkSync(f); } catch (e) { /* temp */ } });
      return out;
    });
  }

  function spread(start, end, count) {
    var n = Math.max(1, Math.min(MAX_FRAMES, Math.round(count) || 12));
    var step = (end - start) / n;
    var times = [];
    for (var i = 0; i < n; i++) times.push(start + step * (i + 0.5));
    return times;
  }

  // A source file between start and end (source seconds; the whole file by default).
  function lookAtFootage(args, outDir) {
    var file = String(args.path || "");
    if (!fs.existsSync(file)) return Promise.reject(new Error("File not found: " + file));
    var start = Math.max(0, Number(args.start) || 0);
    var endP = Number(args.end) > start ? Promise.resolve(Number(args.end)) : probeDuration(file);
    return endP.then(function (end) {
      var times = spread(start, end, args.frames);
      return sheet(times.map(function (t) { return { file: file, at: t }; }), outDir, "footage").then(function (out) {
        return { sheet: out, file: path.basename(file), frames: times.map(function (t) { return Number(t.toFixed(2)); }),
          note: "Open the sheet with the Read tool. Frames run left to right, top to bottom, at these source seconds." };
      });
    });
  }

  // The top visible video clip at a sequence time, as { file, at } in its source.
  function shotAt(info, t) {
    var video = info.tracks.filter(function (tr) { return tr.kind === "video"; }).sort(function (a, b) { return b.index - a.index; });
    for (var i = 0; i < video.length; i++) {
      var clips = video[i].clips;
      for (var c = 0; c < clips.length; c++) {
        var clip = clips[c];
        if (clip.mediaPath && clip.start <= t && t < clip.end && /\.(mp4|mov|mxf|m4v|avi|mkv|mts|webm|braw|r3d|jpg|jpeg|png)$/i.test(clip.mediaPath)) {
          return { file: clip.mediaPath, at: clip.inPoint + (t - clip.start), track: "V" + (video[i].index + 1) };
        }
      }
    }
    return null;
  }

  // What the open sequence shows between start and end (sequence seconds), clip by clip.
  function lookAtTimeline(info, args, outDir) {
    var start = Math.max(0, Number(args.start) || 0);
    var end = Number(args.end) > start ? Math.min(Number(args.end), info.duration) : info.duration;
    if (!(end > start)) return Promise.reject(new Error("The sequence is empty."));
    var times = spread(start, end, args.frames);
    var shots = [];
    var shown = [];
    times.forEach(function (t) {
      var s = shotAt(info, t);
      if (s) { shots.push(s); shown.push({ at: Number(t.toFixed(2)), track: s.track, file: path.basename(s.file) }); }
      else shown.push({ at: Number(t.toFixed(2)), empty: true });
    });
    if (!shots.length) return Promise.resolve({ frames: shown, note: "Nothing visible in that range." });
    return sheet(shots, outDir, "timeline").then(function (out) {
      return { sheet: out, frames: shown.filter(function (f) { return !f.empty; }),
        gaps: shown.filter(function (f) { return f.empty; }).map(function (f) { return f.at; }),
        note: "Open the sheet with the Read tool. Frames run left to right, top to bottom, in this order." };
    });
  }

  // The footage on the timeline, one line per media file, for the opening prompt.
  function inventory(info) {
    var byFile = {};
    var order = [];
    info.tracks.forEach(function (tr) {
      tr.clips.forEach(function (c) {
        if (!c.mediaPath) return;
        var k = c.mediaPath;
        if (!byFile[k]) { byFile[k] = { path: k, uses: [], video: false, audio: false }; order.push(k); }
        byFile[k][tr.kind] = true;
        byFile[k].uses.push((tr.kind === "video" ? "V" : "A") + (tr.index + 1) + " " + clock(c.start) + "-" + clock(c.end) +
          " (source " + c.inPoint.toFixed(1) + "-" + c.outPoint.toFixed(1) + "s)");
      });
    });
    return order.map(function (k) { return byFile[k]; });
  }

  // The three kinds of video he picks on the card.
  var MODES = {
    talking: "Talking",
    voiceover: "Voiceover",
    music: "Music only"
  };

  // Word-timed transcript: one line per phrase, each word with the second it starts.
  // words: [{ start, end, text }]. Long footage falls back to the phrase lines.
  function wordLines(words, maxWords) {
    if (!words || !words.length || words.length > (maxWords || 2500)) return "";
    var out = [], cur = [], last = null;
    words.forEach(function (w) {
      var text = String(w.text || "").trim();
      if (!text) return;
      if (cur.length && (w.start - last > 0.6 || cur.length >= 14)) { out.push(cur.join(" ")); cur = []; }
      cur.push(Number(w.start).toFixed(2) + " " + text);
      last = w.end || w.start;
    });
    if (cur.length) out.push(cur.join(" "));
    return out.join("\n");
  }

  // extras: { music, premierePro, mode, target (seconds or 0), catalog, matches, words, hasVoice }
  function buildPrompt(info, brief, transcriptText, extras) {
    extras = extras || {};
    var mode = MODES[extras.mode] ? extras.mode : "talking";
    var files = inventory(info);
    var timed = wordLines(extras.words);
    var hasVoice = extras.hasVoice !== undefined ? !!extras.hasVoice : !!(transcriptText || timed);
    var scriptOnly = mode === "voiceover" && !hasVoice;
    var lines = [];
    lines.push("FULL EDIT. Edit this whole video from start to finish, in Premiere, by yourself.");
    lines.push("KIND OF VIDEO (the editor picked it): " + MODES[mode].toUpperCase() +
      (mode === "talking" ? ": he talks to the camera, B-roll goes over him."
        : mode === "music" ? ": music with visuals on top, no voice and no talking."
        : scriptOnly ? ": a voiceover over visuals, but the voice is not recorded yet (only the script below)."
        : ": a voiceover over visuals, no talking head on screen."));
    if (extras.target > 0) lines.push("TARGET LENGTH: about " + Math.round(extras.target) + " seconds (stay within 10%). Cut to fit; never pad." +
      (extras.guideline ? " Never drop a script line of the guideline to hit it: the guideline wins." : ""));
    lines.push("");
    lines.push(extras.guideline ? "THE EDIT GUIDELINE (the editor answered questions about this video and approved this plan; follow it line by line, it overrides anything below that disagrees):" : "THE EDITOR'S SCRIPT AND IDEA:");
    lines.push(String(brief || "(none given: work out the story from the footage" + (hasVoice ? " and transcript" : "") + ")").trim());
    lines.push("");
    lines.push("FOOTAGE SEQUENCE \"" + info.name + "\" (id " + info.id + "), " + clock(info.duration) + ", " + info.width + "x" + info.height +
      " at " + Number(info.fps).toFixed(2) + " fps. Never change it.");
    if (files.length) {
      lines.push("Media on it (" + files.length + " files):");
      files.forEach(function (f, i) {
        lines.push((i + 1) + ". " + f.path + " [" + (f.video ? "video" : "") + (f.video && f.audio ? "+" : "") + (f.audio ? "audio" : "") + "] used at " +
          f.uses.slice(0, 4).join("; ") + (f.uses.length > 4 ? "; +" + (f.uses.length - 4) + " more" : ""));
      });
    }
    lines.push("");
    var cams = extras.cameras && extras.cameras.pairs && extras.cameras.pairs.length && mode === "talking" ? extras.cameras : null;
    if (cams) {
      lines.push("CAMERAS: this was filmed on " + (cams.cameras.length + 1) + " cameras at once. Sadek Edit already synced them by sound, to the frame, in this footage sequence:");
      lines.push("- Camera 1 on V" + (cams.mainTrack || 1) + ": " + cams.main.map(function (f) { return path.basename(f); }).join(", ") + ". Its audio is the ONLY sound of the edit.");
      cams.cameras.forEach(function (k) {
        var files = cams.pairs.filter(function (p) { return p.camera === k.n; }).map(function (p) { return path.basename(p.b); });
        lines.push("- Camera " + k.n + " on " + k.track + ", picture only: " + files.filter(function (v, i, a) { return a.indexOf(v) === i; }).join(", ") + ". Same moment as camera 1 under it.");
      });
      lines.push("How to use them: build the talking part on V1/A1 from CAMERA 1 exactly as below (place_clip with its audio). Then switch angles with switch_angle {start, end, camera} " +
        "(new-sequence seconds): it swaps the picture on V1 to that camera at the exact same moment and keeps camera 1's sound. Never place another camera's file yourself, never take its sound. " +
        "Cut angles like a multicam editor: open on the best angle for the hook, switch at a new sentence or idea, on a punchline or a strong word, and to hide a jump cut between two kept takes " +
        "(the cut point between two V1 clips is the best place to change angle). Hold an angle at least 2 to 3 s, usually 4 to 8 s, and keep going back and forth; about half the talking time on camera 1. " +
        "Camera files are NOT B-roll: B-roll still goes on V2 over whichever angle is on V1.");
      lines.push("");
    }
    if (extras.catalog) {
      lines.push("EVERY CLIP IN THE PROJECT, ALREADY WATCHED (the panel looked at frames of each one; source seconds):");
      lines.push(extras.catalog);
      lines.push("");
    }
    if (timed) {
      lines.push("WHAT IS SAID, WORD BY WORD (each word with the footage-sequence second it starts):");
      lines.push(timed);
      lines.push("");
    } else if (transcriptText) {
      lines.push("TRANSCRIPT OF THE FOOTAGE SEQUENCE (sequence seconds):");
      lines.push(transcriptText);
      lines.push("");
    }
    if (extras.matches) {
      lines.push("LIKELY MATCHES (words said -> clips that seem to show them; check before using):");
      lines.push(extras.matches);
      lines.push("");
    }

    lines.push("THE MOST IMPORTANT RULE: THE PICTURES SHOW WHAT IS BEING SAID.");
    if (mode === "music") {
      lines.push("There are no words, so the pictures follow the script's order and the music: every shot is chosen for what it shows, in an order that tells the story of the idea.");
    } else {
      lines.push("When the voice names or describes something you have footage of (it says \"pizza\" and a clip shows pizza), cut to that shot ON that word (start it 0 to 0.2 s before the word) and hold it while that thing is talked about. " +
        "Use the source seconds of the moment that shows it best (the catalogue's moments and best part). Go line by line through the " + (scriptOnly ? "script" : "words above") +
        " and pick the shot for each idea. Never put an unrelated shot over a line just to fill it; when nothing shows the words, use the shot closest in meaning or mood" +
        (mode === "talking" ? ", or stay on his face." : ".") + " Don't reuse the same moment twice unless the script repeats itself.");
    }
    lines.push("");
    lines.push("HOW TO WORK:");
    lines.push("1. Read the catalogue and the " + (mode === "music" ? "script" : scriptOnly ? "script" : "words") + ". Use look_at_footage only to check a moment before you use it (exact in and out) or for clips marked not watched; don't re-watch everything.");
    lines.push("To HEAR a clip, use listen_to_footage (path, start, end): every word with its source second, the language and the pauses. Use it whenever the plan needs a line, a recitation or a handoff checked by ear, " +
      "or a word time is missing. For exact word times on the footage sequence call get_transcript with start, end and words true. If you still can't tell who is speaking or which take is meant, " +
      "place your best choice, add a CHECK marker there and carry on: never stop with the edit unbuilt.");
    lines.push("2. Plan the edit in a short list: " + (mode === "talking" ? "the order of the spoken parts, the best take of each line (usually the last clean one), "
      : mode === "voiceover" && !scriptOnly ? "the voice parts in order (best take of each line), " : "") +
      "which shot goes under which words and why (word -> clip, source seconds), the music and the sound effects.");
    if (mode === "talking") {
      lines.push("3. new_edit_sequence, then build it with place_clip. The talking footage goes on V1 with its audio on A1, back to back with no gaps, in script order, cutting out mistakes, retakes, long pauses and fillers " +
        "(source in/out seconds: footage-sequence time minus clip start plus clip source in). B-roll goes on V2 with video_only true, each shot starting on the word it shows. " +
        "How long B-roll shots are and how much of the video they cover: follow HOW THE EDITOR EDITS below (his real numbers). If there is no profile yet: short shots (about 1 to 2 s) over most of the body, the first second of the hook on his face. A2 stays free.");
    } else if (scriptOnly) {
      lines.push("3. There is no recorded voice. Time the script at about 2.6 words a second with a short beat between lines (or fit the target length). new_edit_sequence, then add_markers: one marker per line at the second it will be said, the line as the name. " +
        "Then cover the whole length on V1 with place_clip (video_only true), no gaps, no black: each shot starts where the words it shows will be said. Leave A1 empty for his voice.");
    } else if (mode === "voiceover") {
      lines.push("3. new_edit_sequence, then put the voice on A1 only: place_clip each kept part of the voice file on track A1 (audio only), back to back, in script order, cutting mistakes, retakes, long pauses and fillers " +
        "(source in/out seconds: footage-sequence time minus clip start plus clip source in). Never show a talking head or the picture of the voice file. " +
        "Then cover the whole length on V1 with visuals (place_clip with video_only true), no gaps and no black frames: each shot starts on the word it shows. Use V2 only for a quick insert on top. " +
        "Shot lengths: follow HOW THE EDITOR EDITS below; if there is no profile yet, about 1 to 2.5 s a shot.");
    } else {
      lines.push("3. Music first, it sets the cuts. " + (extras.music
        ? "Search " + extras.music + " for one track that fits the idea (instrumental unless the script asks for vocals), download it, download_to_project the link, then new_edit_sequence and place_clip it on A3 from 0 (in/out to fit the target length; start it at a strong part). set_clip_volume A3 about -6 dB: it is the only sound."
        : "No Artlist or Epidemic Sound connector is available: if a music file is on the footage sequence or in the project's Music bin, use that on A3; otherwise new_edit_sequence, cut at a steady pace of about 0.6 to 1.2 s a shot and add a marker at 0 saying what song to drop in.") +
        " Then call music_beats on the music file and cut the visuals on V1 (place_clip with video_only true) to the beat: every cut on a beat, the big changes on downbeats, the best shots on the strongHits, no gaps and no black. " +
        "Open on the strongest shot (the hook) and build to a payoff shot at the end, on a downbeat. Do NOT run music_ducking: there is no voice.");
    }
    if (mode !== "music") {
      if (extras.music) {
        lines.push("4. Music: search " + extras.music + ", pick one instrumental that fits the idea and pace, download it, then download_to_project the link and place_clip it on A3 from 0 (trim with in/out to the video length). " +
          (scriptOnly ? "Set it with set_clip_volume on A3 (about -20 dB) and trim it to end with the video, then smooth_music_ending. No music_ducking yet (no voice)."
            : "Set it with set_clip_volume on A3 (about -18 dB), trim it to end with the video, then run music_ducking (medium) so it dips under the voice, and smooth_music_ending so it rings out instead of stopping dead."));
      } else {
        lines.push("4. Music: no Artlist or Epidemic Sound connector is available in this run, so add markers on the new sequence where music should start and change, and tell the editor what to search for.");
      }
    } else if (extras.music) {
      lines.push("4. Trim the music to end with the last shot, then smooth_music_ending so it rings out.");
    }
    lines.push("5. Sound effects on A4 (about -12 dB): how many follows HOW THE EDITOR EDITS below and his past Full edits of this kind (if he took them out before, use none). When used: subtle only (a whoosh on a big change, a soft hit on a key word). Quiet and felt, never cheesy." +
      (extras.music ? " Search and download them the same way as the music." : " Without a connector, mark where they'd go."));
    lines.push("Finishing touches: use add_zoom, add_effect and add_transition the way HOW HE FINISHES below says (his zooms, his effects by name, transitions only if he uses them). " +
      "If nothing is learned yet: a slow push-in (add_zoom 100 to 108) on the hook and on a few key talking shots, no effects, straight cuts.");
    lines.push("Captions: call add_captions (en, ar or mix, by the language spoken) only when the script or idea asks for captions; they are made after you finish.");
    if (cams) lines.push("3b. Angles: once the talking part is on V1/A1 and before the B-roll, go through it and switch_angle where an angle change helps (see CAMERAS above).");
    lines.push("6. Check your work: get_clips on the new sequence and look_at_timeline over the whole thing. Fix gaps, black frames, shots that don't show what is said at that moment" +
      (mode === "talking" ? ", jump cuts that need B-roll over them, and missing B-roll (the build is not done while V2 is empty)" : "") + ".");
    lines.push("7. Finish with a short summary: the length, the structure with timestamps, which shot you put under which words, the music and sound effects, and anything you could not do.");
    lines.push("");
    if (extras.guideline) lines.push("GUIDELINE FIRST: in step 2 your plan starts with every script line of the guideline (S1, S2...) and the take you use for it. The edit is not done until each one is on the timeline in order, or has a \"MISSING: S#\" marker. Where the guideline and HOW THE EDITOR EDITS disagree, the guideline wins.");
    lines.push("RULES: work only in the new sequence. Never ripple_delete or edit the footage sequence. Do not ask questions; make the editor's call and say what you chose. Use run_script only when nothing else can do it (the editor has to approve it).");
    if (extras.premierePro) lines.push("For anything add_zoom, add_effect and add_transition can't do (effect settings, other keyframes) you can also use the premiere-pro tools (search_tools, then invoke_tool), on the new sequence only.");
    return lines.join("\n");
  }

  // Connector tools a Full edit may use: search and download music and sound effects, nothing that
  // spends generation credits or uploads. Every other server stays off, except the premiere-pro
  // bridge, which gives transitions and effects when its panel is running.
  var ARTLIST = ["search_music", "get_track", "download_track", "search_sfx"];
  var EPIDEMIC = ["SearchRecordings", "SearchSimilarToRecording", "SearchExternalReferences", "DownloadRecording",
    "SearchSoundEffects", "SearchSimilarToSoundEffect", "DownloadSoundEffect"];
  // Everything else those servers offer (AI generation that spends credits, uploads, edits).
  var ARTLIST_OFF = ["add_style_kit_item", "clone_voice", "confirm_upload", "create_folder", "create_project", "create_style_kit",
    "delete_style_kit_item", "download_generation", "generate_3d_model", "generate_batch", "generate_image", "generate_music",
    "generate_video", "generate_voiceover", "render_draft", "update_style_kit_item", "upload_audio", "upload_image", "upload_video",
    "upload_widget", "ae_catalog", "ae_comp_info", "ae_context", "ae_do", "ae_import_asset", "ae_layer_info", "ae_project_export_json",
    "ae_project_import_json", "ae_project_info", "ae_render_frame", "ae_save_project", "ae_version_info"];
  var EPIDEMIC_OFF = ["DownloadRecordingEdit", "EditRecording", "PollEditRecordingJob"];
  function connectorTools(servers) {
    var allow = [];
    var deny = [];
    var found = { artlist: false, epidemic: false, premierePro: false };
    servers.forEach(function (s) {
      if (s.connected && /artlist/i.test(s.name) && !found.artlist) {
        found.artlist = true;
        ARTLIST.forEach(function (t) { allow.push(s.prefix + "__" + t); });
        ARTLIST_OFF.forEach(function (t) { deny.push(s.prefix + "__" + t); });
      } else if (s.connected && /epidemic/i.test(s.name) && !found.epidemic) {
        found.epidemic = true;
        EPIDEMIC.forEach(function (t) { allow.push(s.prefix + "__" + t); });
        EPIDEMIC_OFF.forEach(function (t) { deny.push(s.prefix + "__" + t); });
      } else if (s.connected && /^premiere[-_ ]?pro$/i.test(s.name) && !found.premierePro) {
        found.premierePro = true;
        allow.push(s.prefix);
      } else {
        deny.push(s.prefix);
      }
    });
    var names = [];
    if (found.artlist) names.push("Artlist (search_music with vocals INSTRUMENTAL, search_sfx, download_track)");
    if (found.epidemic) names.push("Epidemic Sound (SearchRecordings, SearchSoundEffects, DownloadRecording, DownloadSoundEffect)");
    return { allow: allow, deny: deny, music: names.join(" or "), premierePro: found.premierePro };
  }

  var api = {
    lookAtFootage: lookAtFootage,
    lookAtTimeline: lookAtTimeline,
    inventory: inventory,
    buildPrompt: buildPrompt,
    connectorTools: connectorTools,
    wordLines: wordLines,
    MODES: MODES,
    _internal: { spread: spread, shotAt: shotAt, sheet: sheet, probe: probeDuration }
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEFullEdit = api;
})(typeof window !== "undefined" ? window : null);
