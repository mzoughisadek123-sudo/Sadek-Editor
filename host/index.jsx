// ExtendScript side of Sadek Editor Claude.
// The panel may only call the functions defined here; Claude never runs arbitrary ExtendScript.

// Premiere's ExtendScript engine has no JSON object, so results are serialized by hand.
function sce_json(value) {
  if (value === null || value === undefined) return "null";
  var type = typeof value;
  if (type === "number") return isFinite(value) ? String(value) : "null";
  if (type === "boolean") return value ? "true" : "false";
  if (type === "string") {
    return '"' + value.replace(/[\\"\u0000-\u001f]/g, function (c) {
      var map = { '"': '\\"', "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t" };
      return map[c] || "\\u" + ("0000" + c.charCodeAt(0).toString(16)).slice(-4);
    }) + '"';
  }
  var parts = [];
  if (value instanceof Array) {
    for (var i = 0; i < value.length; i++) parts.push(sce_json(value[i]));
    return "[" + parts.join(",") + "]";
  }
  for (var key in value) {
    if (value.hasOwnProperty(key)) parts.push(sce_json(key) + ":" + sce_json(value[key]));
  }
  return "{" + parts.join(",") + "}";
}

function sce_error(message) {
  return sce_json({ error: message });
}

// Input always comes from the panel's own JSON.stringify, so evaluating it as a literal is safe.
function sce_parse(text) {
  return eval("(" + String(text).replace(new RegExp("\\u2028", "g"), "\\u2028").replace(new RegExp("\\u2029", "g"), "\\u2029") + ")");
}

function sce_findSequence(id) {
  for (var i = 0; i < app.project.sequences.numSequences; i++) {
    if (app.project.sequences[i].sequenceID === id) return app.project.sequences[i];
  }
  return null;
}

// Makes the sequence active (QE edits only work on the active sequence).
function sce_activate(id) {
  var active = app.project.activeSequence;
  if (active && active.sequenceID === id) return active;
  if (!sce_findSequence(id)) return null;
  app.project.openSequence(id);
  active = app.project.activeSequence;
  return active && active.sequenceID === id ? active : null;
}

function sce_timecode(seq, frame) {
  var t = new Time();
  t.ticks = String(frame * Number(seq.timebase));
  var settings = seq.getSettings();
  return t.getFormatted(settings.videoFrameRate, settings.videoDisplayFormat);
}

var SCE_TICKS_PER_SECOND = 254016000000;

function sce_getHostInfo() {
  var seq = app.project ? app.project.activeSequence : null;
  return sce_json({
    app: "Premiere Pro",
    version: app.version,
    build: app.build,
    project: app.project ? app.project.name : null,
    projectPath: app.project ? app.project.path : null,
    activeSequence: seq ? seq.name : null,
    activeSequenceId: seq ? seq.sequenceID : null
  });
}

function sce_readTrack(track, index, kind) {
  var clips = [];
  for (var i = 0; i < track.clips.numItems; i++) {
    var clip = track.clips[i];
    var mediaPath = null;
    try { mediaPath = clip.projectItem ? clip.projectItem.getMediaPath() : null; } catch (e) { /* nested sequence or graphic */ }
    clips.push({
      name: clip.name,
      start: clip.start.seconds,
      end: clip.end.seconds,
      inPoint: clip.inPoint.seconds,
      outPoint: clip.outPoint.seconds,
      mediaPath: mediaPath || null
    });
  }
  return { kind: kind, index: index, name: track.name, muted: track.isMuted(), clips: clips };
}

// Everything Claude needs to know about the active sequence's structure.
function sce_getSequenceInfo() {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No active sequence. Open a sequence in the timeline first.");

  var tracks = [];
  var i;
  for (i = 0; i < seq.videoTracks.numTracks; i++) tracks.push(sce_readTrack(seq.videoTracks[i], i, "video"));
  for (i = 0; i < seq.audioTracks.numTracks; i++) tracks.push(sce_readTrack(seq.audioTracks[i], i, "audio"));

  var markers = [];
  var m = seq.markers.getFirstMarker();
  while (m) {
    markers.push({ start: m.start.seconds, end: m.end.seconds, name: m.name, comments: m.comments });
    m = seq.markers.getNextMarker(m);
  }

  var settings = seq.getSettings();
  return sce_json({
    name: seq.name,
    id: seq.sequenceID,
    fps: SCE_TICKS_PER_SECOND / Number(seq.timebase),
    duration: Number(seq.end) / SCE_TICKS_PER_SECOND,
    width: settings.videoFrameWidth,
    height: settings.videoFrameHeight,
    inPoint: Number(seq.getInPoint()),
    outPoint: Number(seq.getOutPoint()),
    tracks: tracks,
    markers: markers
  });
}

// Renders the whole active sequence's mix to a WAV file. Blocks Premiere until done.
function sce_exportSequenceAudio(outPath, presetPath) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No active sequence.");
  if (!new File(presetPath).exists) return sce_error("WAV export preset not found: " + presetPath);

  var ENCODE_ENTIRE = 0;
  var result = seq.exportAsMediaDirect(outPath, presetPath, ENCODE_ENTIRE);
  if (result && result !== "No Error") return sce_error("Audio export failed: " + result);
  if (!new File(outPath).exists) return sce_error("Audio export produced no file.");
  return sce_json({ path: outPath });
}

// Clones the source sequence as "<name> - Rough Cut vN" (en dash) and leaves the copy active.
// The source sequence itself is never edited.
// label: what the copy is ("Rough Cut" by default); the copy is "<name> - <label> vN".
function sce_duplicateSequence(sourceId, label) {
  var src = sce_activate(sourceId);
  if (!src) return sce_error("The analyzed sequence is no longer in the project. Run it again.");

  // Built from a char code so this file stays pure ASCII (ExtendScript may not read it as UTF-8).
  var suffix = " " + String.fromCharCode(8211) + " " + (label || "Rough Cut") + " v";
  var base = src.name;
  var at = base.lastIndexOf(suffix);
  if (at !== -1 && /^\d+$/.test(base.substring(at + suffix.length))) base = base.substring(0, at);
  var version = 0;
  var before = {};
  for (var i = 0; i < app.project.sequences.numSequences; i++) {
    var s = app.project.sequences[i];
    before[s.sequenceID] = true;
    if (s.name.indexOf(base + suffix) === 0) {
      var n = parseInt(s.name.substring((base + suffix).length), 10);
      if (n > version) version = n;
    }
  }

  src.clone();
  var dup = null;
  for (i = 0; i < app.project.sequences.numSequences; i++) {
    if (!before[app.project.sequences[i].sequenceID]) dup = app.project.sequences[i];
  }
  if (!dup) return sce_error("Premiere did not create the duplicate sequence.");

  dup.name = base + suffix + (version + 1);
  dup = sce_activate(dup.sequenceID);
  if (!dup) return sce_error("Could not open the duplicate sequence.");

  // Extract skips locked tracks, which would push them out of sync.
  var locked = [];
  var tracks = [], t;
  for (t = 0; t < dup.videoTracks.numTracks; t++) tracks.push({ track: dup.videoTracks[t], label: "V" + (t + 1) });
  for (t = 0; t < dup.audioTracks.numTracks; t++) tracks.push({ track: dup.audioTracks[t], label: "A" + (t + 1) });
  for (t = 0; t < tracks.length; t++) {
    if (tracks[t].track.isLocked()) locked.push(tracks[t].label);
    try { tracks[t].track.setTargeted(true, true); } catch (e) { /* older API */ }
  }
  if (locked.length) {
    return sce_error("Unlock track(s) " + locked.join(", ") + " and try again. \"" + dup.name + "\" was created but not cut.");
  }

  return sce_json({ id: dup.sequenceID, name: dup.name, timebase: dup.timebase });
}

// Ripple-removes frame ranges from every track of the sequence with Premiere's Extract.
// rangesJson: [{inFrame, outFrame}] sorted last-to-first. outOffset corrects out-frame inclusivity.
// Returns how many frames each extract actually removed, measured from the sequence end.
function sce_applyCutList(sequenceId, rangesJson, outOffset) {
  var seq = sce_activate(sequenceId);
  if (!seq) return sce_error("Could not open the rough-cut sequence.");
  app.enableQE();
  var qeSeq = qe.project.getActiveSequence();
  if (!qeSeq) return sce_error("Premiere's editing interface (QE) is unavailable.");

  var ranges = sce_parse(rangesJson);
  var tpf = Number(seq.timebase);
  var removed = [];
  var ends = [];
  for (var i = 0; i < ranges.length; i++) {
    var endBefore = Number(seq.end);
    ends.push(Math.round(endBefore / tpf));
    qeSeq.extract(sce_timecode(seq, ranges[i].inFrame), sce_timecode(seq, ranges[i].outFrame + outOffset));
    removed.push(Math.round((endBefore - Number(seq.end)) / tpf));
  }
  return sce_json({ removed: removed, ends: ends });
}

// Smooth cuts: a very short fade on the audio either side of every Rough cut edit point, so the
// joins don't click or pop. Only Volume > Level keyframes are added; nothing moves or changes length.
// timesJson: edit points in sequence seconds. fadeSeconds: length of each fade (rounded to frames).
// Keyframe times are the clip's own media time (inPoint + time into the clip).
function sce_smoothCuts(sequenceId, timesJson, fadeSeconds) {
  var seq = sce_activate(sequenceId);
  if (!seq) return sce_error("Could not open the rough-cut sequence.");
  var times = sce_parse(timesJson);
  var frame = Number(seq.timebase) / SCE_TICKS_PER_SECOND;
  var fade = Math.max(frame, Math.round(Number(fadeSeconds) / frame) * frame);
  function T(s) { var t = new Time(); t.seconds = s; return t; }
  function near(a) {
    for (var i = 0; i < times.length; i++) if (Math.abs(a - times[i]) < frame / 2) return true;
    return false;
  }
  function level(clip) {
    for (var c = 0; c < clip.components.numItems; c++) {
      var comp = clip.components[c];
      if (comp.displayName !== "Volume") continue;
      for (var p = 0; p < comp.properties.numItems; p++) if (comp.properties[p].displayName === "Level") return comp.properties[p];
    }
    return null;
  }
  function key(prop, t, v) { prop.addKey(T(t)); prop.setValueAtKey(T(t), v, true); }

  var faded = 0, skipped = [];
  for (var a = 0; a < seq.audioTracks.numTracks; a++) {
    var track = seq.audioTracks[a];
    if (track.isLocked()) continue;
    for (var i = 0; i < track.clips.numItems; i++) {
      var clip = track.clips[i];
      var s = clip.start.seconds, e = clip.end.seconds;
      var head = near(s), tail = near(e);
      if (!head && !tail) continue;
      if (e - s < fade * 2 + frame) continue;   // too short to fade both ways
      var lvl = level(clip);
      if (!lvl) { skipped.push("A" + (a + 1) + " " + clip.name); continue; }
      try {
        var mIn = clip.inPoint.seconds;
        var mOut = mIn + (e - s);
        var was = lvl.isTimeVarying();
        var full = was ? lvl.getValueAtTime(T(mIn + (e - s) / 2)) : lvl.getValue();
        if (!was) lvl.setTimeVarying(true);
        if (!was) key(lvl, mIn + (e - s) / 2, full);   // keeps the level between the fades
        if (head) { key(lvl, mIn, 0); key(lvl, mIn + fade, full); }
        if (tail) { key(lvl, mOut - frame - fade, full); key(lvl, mOut - frame, 0); }
        faded++;
      } catch (err) {
        skipped.push("A" + (a + 1) + " " + clip.name + ": " + err);
      }
    }
  }
  return sce_json({ faded: faded, fade: fade, skipped: skipped.slice(0, 5) });
}

function sce_findItemByPath(item, filePath) {
  var want = filePath.replace(/\\/g, "/").toLowerCase();
  for (var i = 0; i < item.children.numItems; i++) {
    var child = item.children[i];
    if (child.type === ProjectItemType.BIN) {
      var found = sce_findItemByPath(child, filePath);
      if (found) return found;
    } else {
      var p = "";
      try { p = child.getMediaPath(); } catch (e) { /* not a file-backed item */ }
      if (p && p.replace(/\\/g, "/").toLowerCase() === want) return child;
    }
  }
  return null;
}

// Imports an SRT and adds it to the active sequence as a new subtitle caption track.
// Existing caption tracks are left untouched.
function sce_importCaptions(srtPath) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No active sequence.");
  if (!new File(srtPath).exists) return sce_error("Caption file not found: " + srtPath);

  app.project.importFiles([srtPath], true, app.project.rootItem, false);
  var item = sce_findItemByPath(app.project.rootItem, srtPath);
  if (!item) return sce_json({ imported: false, trackCreated: false });

  // Straight onto the timeline (his ask). Premiere versions differ in the format argument and in
  // what createCaptionTrack returns, so each form is tried and only a thrown error counts as failure.
  var created = false, why = "";
  var formats = [];
  try { if (typeof Sequence !== "undefined" && Sequence.CAPTION_FORMAT_SUBTITLE !== undefined) formats.push(Sequence.CAPTION_FORMAT_SUBTITLE); } catch (e0) { /* no constant */ }
  formats.push("Subtitle");
  formats.push(null);
  for (var f = 0; f < formats.length && !created; f++) {
    try {
      var r = formats[f] === null ? seq.createCaptionTrack(item, 0) : seq.createCaptionTrack(item, 0, formats[f]);
      created = r !== false;
    } catch (e) { why = String(e); }
  }
  return sce_json({ imported: true, trackCreated: !!created, error: created ? "" : why });
}

// Caption files (.srt) imported into the project, for Check captions: { files: [{ path, name }], sequence }.
function sce_captionFiles() {
  if (!app.project) return sce_error("No project is open.");
  var out = [], seen = {}, queue = [app.project.rootItem];
  while (queue.length && out.length < 200) {
    var bin = queue.shift();
    var kids = bin.children;
    for (var i = 0; i < kids.numItems; i++) {
      var c = kids[i];
      if (c.type === ProjectItemType.BIN) { queue.push(c); continue; }
      var p = "";
      try { p = String(c.getMediaPath() || ""); } catch (e) { p = ""; }
      if (!p || !/\.srt$/i.test(p) || seen[p.toLowerCase()]) continue;
      seen[p.toLowerCase()] = true;
      out.push({ path: p, name: c.name });
    }
  }
  var seq = app.project.activeSequence;
  return sce_json({ files: out, sequence: seq ? seq.name : null, projectPath: app.project.path });
}

// markersJson: [{seconds, name, comments}]
function sce_addMarkers(sequenceId, markersJson) {
  var seq = sce_activate(sequenceId);
  if (!seq) return sce_error("Could not open the rough-cut sequence.");
  var markers = sce_parse(markersJson);
  for (var i = 0; i < markers.length; i++) {
    var m = seq.markers.createMarker(markers[i].seconds);
    m.name = markers[i].name;
    m.comments = markers[i].comments;
    if (markers[i].color !== undefined) { try { m.setColorByIndex(Number(markers[i].color)); } catch (e) { /* older API */ } }
  }
  return sce_json({ added: markers.length });
}

// ---------------------------------------------------------------------------
// Timeline tools for chat. Each acts on the active (open) sequence; Ctrl+Z undoes them.
// Track numbers from the panel are 1-based (V1, A1) and converted here.

function sce_secondsToTime(seconds) {
  var t = new Time();
  t.seconds = seconds;
  return t;
}

function sce_trackOf(seq, kind, number) {
  var list = kind === "audio" ? seq.audioTracks : seq.videoTracks;
  var index = Number(number) - 1;
  if (index < 0 || index >= list.numTracks) return null;
  return list[index];
}

function sce_trackLabel(kind, number) {
  return (kind === "audio" ? "A" : "V") + number;
}

// Light snapshot: playhead, tracks and selection (sce_getSequenceInfo has full clip detail).
function sce_getTimelineState() {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No sequence is open.");
  var tracks = [];
  var i, t;
  for (i = 0; i < seq.videoTracks.numTracks; i++) {
    t = seq.videoTracks[i];
    tracks.push({ track: "V" + (i + 1), name: t.name, clips: t.clips.numItems, muted: t.isMuted(), locked: t.isLocked() });
  }
  for (i = 0; i < seq.audioTracks.numTracks; i++) {
    t = seq.audioTracks[i];
    tracks.push({ track: "A" + (i + 1), name: t.name, clips: t.clips.numItems, muted: t.isMuted(), locked: t.isLocked() });
  }
  var selection = [];
  try {
    var sel = seq.getSelection();
    for (i = 0; i < sel.length; i++) {
      selection.push({ name: sel[i].name, start: sel[i].start.seconds, end: sel[i].end.seconds, type: sel[i].mediaType });
    }
  } catch (e) { /* older API */ }
  var settings = seq.getSettings();
  return sce_json({
    name: seq.name,
    id: seq.sequenceID,
    fps: SCE_TICKS_PER_SECOND / Number(seq.timebase),
    duration: Number(seq.end) / SCE_TICKS_PER_SECOND,
    width: settings.videoFrameWidth,
    height: settings.videoFrameHeight,
    playhead: Number(seq.getPlayerPosition().ticks) / SCE_TICKS_PER_SECOND,
    tracks: tracks,
    selection: selection
  });
}

function sce_setPlayhead(seconds) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No sequence is open.");
  seq.setPlayerPosition(String(Math.round(Number(seconds) * SCE_TICKS_PER_SECOND)));
  return sce_json({ playhead: Number(seconds) });
}

// markersJson: [{seconds, name, comment, color (0-7), duration}]
function sce_addMarkersActive(markersJson) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No sequence is open.");
  var list = sce_parse(markersJson), added = 0, already = 0, problems = [];
  for (var i = 0; i < list.length; i++) {
    var at = Number(list[i].seconds);
    try {
      // The same marker sent again (a retry) is updated, never doubled.
      var m = list[i].name ? sce_findMarker(seq, at, list[i].name) : null;
      if (m) already++; else { m = seq.markers.createMarker(at); added++; }
      if (list[i].name) m.name = list[i].name;
      if (list[i].comment) m.comments = list[i].comment;
      if (list[i].duration) sce_setMarkerEnd(m, at + Number(list[i].duration));
      if (list[i].color !== undefined) { try { m.setColorByIndex(Number(list[i].color)); } catch (e) { /* older API */ } }
    } catch (err) {
      problems.push((list[i].name || "Marker") + " at " + at + "s: " + err.message);
    }
  }
  return sce_json({ added: added, alreadyThere: already, problems: problems });
}

function sce_findMarker(seq, at, name) {
  var m = seq.markers.getFirstMarker();
  while (m) {
    if (m.name === String(name) && Math.abs(m.start.seconds - at) < 0.02) return m;
    m = seq.markers.getNextMarker(m);
  }
  return null;
}

// Premiere 2027 takes the end in seconds and throws on a Time object; older versions want the Time.
function sce_setMarkerEnd(m, seconds) {
  try { m.end = seconds; } catch (e) { m.end = sce_secondsToTime(seconds); }
}

// Only for a sequence just made as an empty copy: it must not carry the source's markers.
function sce_clearMarkers(seq) {
  var list = [], m = seq.markers.getFirstMarker();
  while (m) { list.push(m); m = seq.markers.getNextMarker(m); }
  for (var i = list.length - 1; i >= 0; i--) { try { seq.markers.deleteMarker(list[i]); } catch (e) { /* stays */ } }
}

// Razor every track at a time.
function sce_razorAt(seconds) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No sequence is open.");
  app.enableQE();
  var qeSeq = qe.project.getActiveSequence();
  var fps = SCE_TICKS_PER_SECOND / Number(seq.timebase);
  var frame = Math.round(Number(seconds) * fps);
  var tc = sce_timecode(seq, frame);
  for (var i = 0; i < qeSeq.numVideoTracks; i++) qeSeq.getVideoTrackAt(i).razor(tc);
  for (i = 0; i < qeSeq.numAudioTracks; i++) qeSeq.getAudioTrackAt(i).razor(tc);
  return sce_json({ razoredAt: frame / fps });
}

// kind: "video"|"audio"; number: 1-based; mute/lock: true, false, or null to leave unchanged.
function sce_setTrackState(kind, number, mute, lock) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No sequence is open.");
  var track = sce_trackOf(seq, kind, number);
  if (!track) return sce_error("There is no track " + sce_trackLabel(kind, number) + ".");
  if (mute !== null && mute !== undefined) track.setMute(mute ? 1 : 0);
  if (lock !== null && lock !== undefined) track.setLocked(lock ? 1 : 0);
  return sce_json({ track: sce_trackLabel(kind, number), muted: track.isMuted(), locked: track.isLocked() });
}

// Sets Volume > Level of the audio clip under `seconds` on audio track `number`, in dB.
// Premiere stores the level as 10^((dB - 15) / 20): 0 dB = 0.1778, +15 dB = 1.0.
function sce_setClipVolume(number, seconds, db) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No sequence is open.");
  var track = sce_trackOf(seq, "audio", number);
  if (!track) return sce_error("There is no track A" + number + ".");
  var at = Number(seconds);
  for (var i = 0; i < track.clips.numItems; i++) {
    var clip = track.clips[i];
    if (at < clip.start.seconds || at >= clip.end.seconds) continue;
    for (var c = 0; c < clip.components.numItems; c++) {
      var comp = clip.components[c];
      if (comp.displayName !== "Volume") continue;
      for (var p = 0; p < comp.properties.numItems; p++) {
        if (comp.properties[p].displayName === "Level") {
          comp.properties[p].setValue(Math.pow(10, (Number(db) - 15) / 20), true);
          return sce_json({ clip: clip.name, db: Number(db) });
        }
      }
    }
    return sce_error("That clip has no Volume > Level control.");
  }
  return sce_error("No clip on A" + number + " at " + at + "s.");
}

// Imports a file if needed and places it on a track. mode: "overwrite" (default) or "insert".
function sce_importAndPlace(filePath, kind, number, seconds, mode) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No sequence is open.");
  if (!new File(filePath).exists) return sce_error("File not found: " + filePath);
  var track = sce_trackOf(seq, kind, number);
  if (!track) return sce_error("There is no track " + sce_trackLabel(kind, number) + ".");
  var item = sce_findItemByPath(app.project.rootItem, filePath);
  if (!item) {
    app.project.importFiles([filePath], true, app.project.rootItem, false);
    item = sce_findItemByPath(app.project.rootItem, filePath);
  }
  if (!item) return sce_error("Premiere could not import " + filePath);
  if (mode === "insert") track.insertClip(item, Number(seconds));
  else track.overwriteClip(item, Number(seconds));
  return sce_json({ placed: item.name, track: sce_trackLabel(kind, number), at: Number(seconds), mode: mode || "overwrite" });
}

function sce_musicBin() {
  var root = app.project.rootItem;
  for (var i = 0; i < root.children.numItems; i++) {
    if (root.children[i].type === ProjectItemType.BIN && root.children[i].name === "Music") return root.children[i];
  }
  return root.createBin("Music");
}

function sce_importMusic(filePath) {
  if (!new File(filePath).exists) return sce_error("File not found: " + filePath);
  var item = sce_findItemByPath(app.project.rootItem, filePath);
  if (!item) {
    app.project.importFiles([filePath], true, sce_musicBin(), false);
    item = sce_findItemByPath(app.project.rootItem, filePath);
  }
  if (!item) return sce_error("Premiere could not import " + filePath);
  return sce_json({ name: item.name });
}

// Puts music on the first unlocked audio track that is empty from `seconds` on, adding a track
// when none is, so it can never overwrite dialogue.
function sce_placeMusic(filePath, seconds) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No sequence is open.");
  var item = sce_findItemByPath(app.project.rootItem, filePath);
  if (!item) return sce_error("That track is no longer in the project.");
  var at = Number(seconds);
  var track = null;
  var number = 0;
  for (var i = 0; i < seq.audioTracks.numTracks && !track; i++) {
    var t = seq.audioTracks[i];
    if (t.isLocked()) continue;
    var free = true;
    for (var c = 0; c < t.clips.numItems; c++) {
      if (t.clips[c].end.seconds > at) { free = false; break; }
    }
    if (free) { track = t; number = i + 1; }
  }
  if (!track) {
    // Same call as sce_placeEnhanced: without the index Premiere inserts the track at the top and
    // shifts every track down. The new one is found by id.
    var oldIds = [];
    for (i = 0; i < seq.audioTracks.numTracks; i++) oldIds.push(seq.audioTracks[i].id);
    app.enableQE();
    qe.project.getActiveSequence().addTracks(0, seq.videoTracks.numTracks, 1, 1, seq.audioTracks.numTracks, 0, 0);
    for (i = 0; i < seq.audioTracks.numTracks && !number; i++) {
      if (!sce_inList(oldIds, seq.audioTracks[i].id)) number = i + 1;
    }
    if (!number) return sce_error("Premiere would not add an audio track for the music.");
    track = seq.audioTracks[number - 1];
  }
  track.overwriteClip(item, at);
  return sce_json({ track: "A" + number, at: at });
}

function sce_listSequences() {
  var out = [];
  var active = app.project.activeSequence;
  for (var i = 0; i < app.project.sequences.numSequences; i++) {
    var s = app.project.sequences[i];
    out.push({ name: s.name, id: s.sequenceID, open: !!(active && active.sequenceID === s.sequenceID) });
  }
  return sce_json(out);
}

function sce_openSequence(id) {
  var seq = sce_activate(id);
  if (!seq) return sce_error("No sequence with that id.");
  return sce_json({ opened: seq.name, id: seq.sequenceID });
}

function sce_cloneAndFind(src) {
  var before = {};
  var i;
  for (i = 0; i < app.project.sequences.numSequences; i++) before[app.project.sequences[i].sequenceID] = true;
  src.clone();
  for (i = 0; i < app.project.sequences.numSequences; i++) {
    if (!before[app.project.sequences[i].sequenceID]) return app.project.sequences[i];
  }
  return null;
}

// Clones the active sequence (optionally renamed) and opens the copy.
function sce_duplicateActive(newName) {
  var src = app.project.activeSequence;
  if (!src) return sce_error("No sequence is open.");
  var dup = sce_cloneAndFind(src);
  if (!dup) return sce_error("Premiere did not create the copy.");
  if (newName) dup.name = newName;
  dup = sce_activate(dup.sequenceID);
  return sce_json({ id: dup.sequenceID, name: dup.name });
}

// A script Claude wrote, run only after the user approved it in the panel.
function sce_runApprovedScript(code) {
  try {
    var result = eval(String(code));
    return sce_json({ result: result === undefined ? null : String(result) });
  } catch (e) {
    return sce_error("Script error: " + e.toString() + (e.line ? " (line " + e.line + ")" : ""));
  }
}

// ---------- Improve Audio (Adobe Podcast Enhance Speech) ----------

function sce_isMusicPath(p) {
  return /[\\\/](music|sfx|sound ?effects?)[\\\/]/i.test(String(p || ""));
}

function sce_inList(list, value) {
  for (var i = 0; i < list.length; i++) if (list[i] === value) return true;
  return false;
}

function sce_clipSelected(clip) {
  try { return clip.isSelected(); } catch (e) { return false; }
}

// Works out what Improve Audio cleans. Selected audio clips win; otherwise every unmuted audio
// track that has clips, except tracks holding only music/SFX files (the panel's own Music folder).
function sce_enhancePlan() {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No active sequence. Open a sequence in the timeline first.");
  var tracks = [];
  var selected = [];
  var start = null;
  var end = null;
  var i, c, t, clip;
  for (i = 0; i < seq.audioTracks.numTracks; i++) {
    t = seq.audioTracks[i];
    for (c = 0; c < t.clips.numItems; c++) {
      clip = t.clips[c];
      if (sce_clipSelected(clip)) selected.push({ track: i + 1, start: clip.start.seconds, end: clip.end.seconds, name: clip.name });
    }
  }
  var mode = selected.length ? "selection" : "tracks";
  var skippedEnhanced = 0;
  if (mode === "selection") {
    for (i = 0; i < selected.length; i++) {
      if (start === null || selected[i].start < start) start = selected[i].start;
      if (end === null || selected[i].end > end) end = selected[i].end;
      if (!sce_inList(tracks, selected[i].track)) tracks.push(selected[i].track);
    }
  } else {
    for (i = 0; i < seq.audioTracks.numTracks; i++) {
      t = seq.audioTracks[i];
      if (t.isMuted() || t.clips.numItems === 0) continue;
      var onlyMusic = true;
      for (c = 0; c < t.clips.numItems; c++) {
        var mp = "";
        try { mp = t.clips[c].projectItem ? t.clips[c].projectItem.getMediaPath() : ""; } catch (e2) { mp = ""; }
        if (!sce_isMusicPath(mp)) { onlyMusic = false; break; }
      }
      var onlyEnhanced = true;
      for (c = 0; c < t.clips.numItems; c++) {
        var ep = "";
        try { ep = t.clips[c].projectItem ? t.clips[c].projectItem.getMediaPath() : ""; } catch (e4) { ep = ""; }
        if (!/[\\\/]Enhanced Audio[\\\/]/i.test(ep)) { onlyEnhanced = false; break; }
      }
      if (onlyEnhanced) { skippedEnhanced++; continue; }
      if (onlyMusic) continue;
      tracks.push(i + 1);
      for (c = 0; c < t.clips.numItems; c++) {
        clip = t.clips[c];
        if (start === null || clip.start.seconds < start) start = clip.start.seconds;
        if (end === null || clip.end.seconds > end) end = clip.end.seconds;
      }
    }
  }
  if (!tracks.length && skippedEnhanced) return sce_error("This sequence's voice is already improved (the Enhanced Audio track). To redo it, delete that track and unmute the original, or select the clips to clean.");
  if (!tracks.length) return sce_error("There is no audio to clean: every audio track is empty, muted or music.");
  var rate = 48000;
  try {
    var sr = seq.getSettings().audioSampleRate;
    rate = Math.round(sr && sr.seconds ? 1 / sr.seconds : Number(sr)) || 48000;
  } catch (e3) { rate = 48000; }
  if (rate < 8000 || rate > 192000) rate = 48000;
  return sce_json({ mode: mode, tracks: tracks, start: start, end: end, selected: selected, sequenceId: seq.sequenceID, sequence: seq.name, sampleRate: rate });
}

// Renders only the planned audio (other tracks muted, unselected clips disabled for a moment)
// between plan.start and plan.end, then puts every mute, clip and in/out point back.
function sce_exportEnhanceSource(outPath, presetPath, planJson) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No active sequence.");
  var plan = sce_parse(planJson);
  if (seq.sequenceID !== plan.sequenceId) return sce_error("The active sequence changed. Open " + plan.sequence + " and try again.");
  if (!new File(presetPath).exists) return sce_error("WAV export preset not found: " + presetPath);
  var mutes = [];
  var disabled = [];
  var i, c, t, clip;
  var oldIn = seq.getInPoint();
  var oldOut = seq.getOutPoint();
  var result = null;
  var failure = null;
  try {
    for (i = 0; i < seq.audioTracks.numTracks; i++) {
      t = seq.audioTracks[i];
      var use = sce_inList(plan.tracks, i + 1);
      mutes.push(t.isMuted());
      t.setMute(use ? 0 : 1);
      if (!use || plan.mode !== "selection") continue;
      for (c = 0; c < t.clips.numItems; c++) {
        clip = t.clips[c];
        if (sce_clipSelected(clip) || clip.end.seconds <= plan.start || clip.start.seconds >= plan.end) continue;
        try { if (!clip.disabled) { clip.disabled = true; disabled.push(clip); } } catch (e2) { /* older Premiere */ }
      }
    }
    seq.setInPoint(plan.start);
    seq.setOutPoint(plan.end);
    var ENCODE_IN_TO_OUT = 1;
    result = seq.exportAsMediaDirect(outPath, presetPath, ENCODE_IN_TO_OUT);
  } catch (err) {
    failure = err.toString();
  }
  for (i = 0; i < disabled.length; i++) { try { disabled[i].disabled = false; } catch (e3) { /* keep going */ } }
  for (i = 0; i < mutes.length; i++) { try { seq.audioTracks[i].setMute(mutes[i] ? 1 : 0); } catch (e4) { /* keep going */ } }
  try { seq.setInPoint(oldIn); seq.setOutPoint(oldOut); } catch (e5) { /* keep going */ }
  if (failure) return sce_error("Audio export failed: " + failure);
  if (result && result !== "No Error") return sce_error("Audio export failed: " + result);
  if (!new File(outPath).exists) return sce_error("Audio export produced no file.");
  return sce_json({ path: outPath });
}

function sce_enhancedBin() {
  var root = app.project.rootItem;
  for (var i = 0; i < root.children.numItems; i++) {
    if (root.children[i].type === ProjectItemType.BIN && root.children[i].name === "Enhanced Audio") return root.children[i];
  }
  return root.createBin("Enhanced Audio");
}

// Imports the enhanced file, puts it on a new audio track at plan.start and silences the original:
// whole tracks are muted; in selection mode only the selected clips are disabled. Nothing is deleted.
// Improve Audio (his choice, Nov 9): the cleaned voice only goes into the Project panel, in the
// "Enhanced Audio" bin, for him to drag on himself. Nothing on the timeline changes.
function sce_importEnhanced(filePath) {
  if (!new File(filePath).exists) return sce_error("File not found: " + filePath);
  var bin = sce_enhancedBin();
  var item = sce_findItemByPath(app.project.rootItem, filePath);
  if (!item) {
    app.project.importFiles([filePath], true, bin, false);
    item = sce_findItemByPath(app.project.rootItem, filePath);
  }
  if (!item) return sce_error("Premiere could not import " + filePath);
  return sce_json({ name: item.name, bin: bin ? bin.name : "" });
}

function sce_placeEnhanced(filePath, planJson) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No sequence is open.");
  var plan = sce_parse(planJson);
  if (seq.sequenceID !== plan.sequenceId) return sce_error("The active sequence changed. Open " + plan.sequence + " and try again.");
  if (!new File(filePath).exists) return sce_error("File not found: " + filePath);
  var item = sce_findItemByPath(app.project.rootItem, filePath);
  if (!item) {
    app.project.importFiles([filePath], true, sce_enhancedBin(), false);
    item = sce_findItemByPath(app.project.rootItem, filePath);
  }
  if (!item) return sce_error("Premiere could not import " + filePath);
  // Tracks are found by id, not position: Premiere may insert the new track above the others,
  // which shifts every track number down by one.
  var i, c, t, clip;
  var oldIds = [];
  var planIds = [];
  for (i = 0; i < seq.audioTracks.numTracks; i++) {
    oldIds.push(seq.audioTracks[i].id);
    if (sce_inList(plan.tracks, i + 1)) planIds.push(seq.audioTracks[i].id);
  }
  app.enableQE();
  var before = seq.audioTracks.numTracks;
  var STEREO = 1;
  qe.project.getActiveSequence().addTracks(0, seq.videoTracks.numTracks, 1, STEREO, before, 0, 0);
  if (seq.audioTracks.numTracks <= before) return sce_error("Premiere would not add an audio track.");
  var number = 0;
  for (i = 0; i < seq.audioTracks.numTracks && !number; i++) {
    if (!sce_inList(oldIds, seq.audioTracks[i].id)) number = i + 1;
  }
  if (!number) number = seq.audioTracks.numTracks;
  var track = seq.audioTracks[number - 1];
  track.overwriteClip(item, Number(plan.start));
  var silenced = [];
  for (i = 0; i < seq.audioTracks.numTracks; i++) {
    t = seq.audioTracks[i];
    if (i === number - 1 || !sce_inList(planIds, t.id)) continue;
    if (plan.mode === "selection") {
      for (c = 0; c < t.clips.numItems; c++) {
        clip = t.clips[c];
        if (!sce_clipSelected(clip)) continue;
        try { clip.disabled = true; silenced.push(clip.name); } catch (e2) { t.setMute(1); silenced.push("A" + (i + 1)); }
      }
    } else {
      t.setMute(1);
      silenced.push("A" + (i + 1));
    }
  }
  return sce_json({ track: "A" + number, at: Number(plan.start), silenced: silenced, name: item.name });
}

// ---------- Organize project ----------
// His rules (Nov 9): only LOOSE items at the top of the Project panel move. Anything already in a
// bin stays exactly where it is, sequences never move, no bin is ever deleted. Each loose item goes
// into HIS bin for that kind, found by name anywhere in his structure (shallowest first); a new bin
// is made at the top only when he has none.
var SCE_VIDEO_EXT = /\.(mp4|mov|mxf|mts|m2ts|avi|mkv|r3d|braw|mpg|mpeg|wmv|webm|3gp|m4v|insv|lrv|hevc|h264|dng|crm)$/i;
var SCE_IMAGE_EXT = /\.(jpg|jpeg|png|tif|tiff|psd|gif|bmp|heic|webp|ai|svg|exr|dpx|tga|eps)$/i;
var SCE_AUDIO_EXT = /\.(wav|mp3|aif|aiff|m4a|aac|flac|ogg|wma|opus|bwf)$/i;
var SCE_GRAPHIC_EXT = /\.(mogrt|aegraphic|prtl|srt|vtt|scc|aep)$/i;
var SCE_SFX_WORDS = /(^|[^a-z])(sfx|sound ?effects?|soundfx|foley|whoosh|swoosh|riser|impact|hit|click|pop|ding|swipe|transition)([^a-z]|$)/i;
var SCE_MUSIC_WORDS = /(^|[^a-z])(music|songs?|tracks?|artlist|epidemic|musicbed|soundstripe|bgm|beat)([^a-z]|$)/i;

// Bin-name patterns per kind, best first. "_" and digits count as separators ("05_SFX" matches).
function sce_orgWords(list) { return new RegExp("(^|[^a-z])(" + list + ")([^a-z]|$)", "i"); }
var SCE_ORG_KINDS = {
  "Sound Effects": { make: "Sound Effects", find: [sce_orgWords("sound ?effects?|sfx|sound ?fx|soundfx"), sce_orgWords("foley")] },
  "Music": { make: "Music", find: [sce_orgWords("music"), sce_orgWords("songs?|bgm|soundtracks?")] },
  "Images": { make: "Images", find: [sce_orgWords("images?|imgs?"), sce_orgWords("photos?|pictures?|pics|stills?")] },
  "Graphics": { make: "Graphics", find: [sce_orgWords("graphics?|gfx"), sce_orgWords("mogrts?|titles?|overlays?|motion ?graphics")] },
  "Footage": { make: "Footage", find: [sce_orgWords("footages?"), sce_orgWords("videos?|media|raw|rushes"), sce_orgWords("clips|a[ -]?roll|b[ -]?roll")] },
  "Audio": { make: "Audio", find: [sce_orgWords("audio"), sce_orgWords("vo|voice ?overs?|voice|dialogue")] }
};

function sce_orgSeconds(item) {
  try { var o = item.getOutPoint(), i = item.getInPoint(); return Number(o.seconds) - Number(i.seconds); } catch (e) { return -1; }
}

// Which kind a loose item is; null for sequences and anything unknown (those stay put).
function sce_orgKind(item) {
  try { if (item.isSequence()) return null; } catch (e) { /* older API */ }
  var p = "";
  try { p = String(item.getMediaPath() || ""); } catch (e2) { p = ""; }
  var where = (p + " " + String(item.name || "")).replace(/\\/g, "/");
  if (!p) return "Graphics";   // adjustment layers, color mattes, titles, bars and tone
  if (SCE_GRAPHIC_EXT.test(p)) return "Graphics";
  if (SCE_IMAGE_EXT.test(p)) return "Images";
  if (SCE_VIDEO_EXT.test(p)) return "Footage";
  if (SCE_AUDIO_EXT.test(p)) {
    if (SCE_SFX_WORDS.test(where)) return "Sound Effects";
    if (SCE_MUSIC_WORDS.test(where)) return "Music";
    var secs = sce_orgSeconds(item);
    if (secs > 0 && secs <= 12) return "Sound Effects";
    return "Audio";
  }
  return null;
}

// Every bin with its path of names, shallowest first.
function sce_orgBins() {
  var out = [], queue = [{ bin: app.project.rootItem, path: [] }];
  while (queue.length) {
    var at = queue.shift();
    for (var i = 0; i < at.bin.children.numItems; i++) {
      var c = at.bin.children[i];
      if (c.type !== ProjectItemType.BIN) continue;
      var path = at.path.concat([c.name]);
      out.push({ bin: c, path: path, name: c.name });
      queue.push({ bin: c, path: path });
    }
  }
  return out;
}

// His bin for a kind: the best-matching name pattern wins, shallowest bin within it.
// "Enhanced Audio" (made by Improve Audio) is never a target.
function sce_orgTarget(kind, bins) {
  var spec = SCE_ORG_KINDS[kind];
  for (var p = 0; p < spec.find.length; p++) {
    for (var b = 0; b < bins.length; b++) {
      if (bins[b].name === "Enhanced Audio") continue;
      if (kind === "Audio" && (SCE_ORG_KINDS["Sound Effects"].find[0].test(bins[b].name) || SCE_ORG_KINDS.Music.find[0].test(bins[b].name))) continue;
      if (spec.find[p].test(bins[b].name)) return { path: bins[b].path, create: false };
    }
  }
  return { path: [spec.make], create: true };
}

function sce_organizePlan() {
  if (!app.project) return sce_error("No project is open.");
  var bins = sce_orgBins();
  var root = app.project.rootItem;
  var moves = [], targets = {}, loose = 0, staying = [];
  for (var i = 0; i < root.children.numItems; i++) {
    var it = root.children[i];
    if (it.type === ProjectItemType.BIN) continue;
    loose++;
    var kind = sce_orgKind(it);
    if (!kind) { staying.push(it.name); continue; }
    if (!targets[kind]) targets[kind] = sce_orgTarget(kind, bins);
    moves.push({ id: it.nodeId, name: it.name, kind: kind, to: targets[kind].path, create: targets[kind].create });
  }
  return sce_json({ moves: moves, targets: targets, loose: loose, staying: staying.slice(0, 20), stayingCount: staying.length, project: app.project.name });
}

function sce_orgFindBin(parent, name) {
  for (var i = 0; i < parent.children.numItems; i++) {
    var c = parent.children[i];
    if (c.type === ProjectItemType.BIN && c.name === name) return c;
  }
  return null;
}

// Walks a path of bin names from the top, making only the bins that don't exist yet.
function sce_orgEnsureBin(names, made) {
  var at = app.project.rootItem;
  for (var i = 0; i < names.length; i++) {
    if (!names[i]) continue;
    var next = sce_orgFindBin(at, names[i]);
    if (!next) {
      at.createBin(names[i]);
      next = sce_orgFindBin(at, names[i]);
      if (next && made) made.push(names.slice(0, i + 1));
    }
    if (!next) return null;
    at = next;
  }
  return at;
}

function sce_orgFindItem(bin, nodeId) {
  for (var i = 0; i < bin.children.numItems; i++) {
    var c = bin.children[i];
    if (c.nodeId === nodeId) return c;
    if (c.type === ProjectItemType.BIN) { var hit = sce_orgFindItem(c, nodeId); if (hit) return hit; }
  }
  return null;
}

// movesJson: [{id, to: [bin names], name}]. Only items still loose at the top are moved.
function sce_organizeApply(movesJson) {
  var moves = sce_parse(movesJson);
  var root = app.project.rootItem;
  var done = [], failed = [], made = [];
  for (var i = 0; i < moves.length; i++) {
    var it = null;
    for (var r = 0; r < root.children.numItems; r++) if (root.children[r].nodeId === moves[i].id) it = root.children[r];
    if (!it) { failed.push((moves[i].name || moves[i].id) + " (no longer loose)"); continue; }
    var target = sce_orgEnsureBin(moves[i].to, made);
    if (!target) { failed.push(it.name); continue; }
    try { it.moveBin(target); done.push({ id: it.nodeId }); } catch (e) { failed.push(it.name); }
  }
  return sce_json({ moved: done.length, done: done, made: made, failed: failed.slice(0, 10) });
}

// Undo: the moved items go back to the top; bins this tool made are removed only if empty.
function sce_organizeUndo(doneJson, madeJson) {
  var done = sce_parse(doneJson), made = madeJson ? sce_parse(madeJson) : [], back = 0;
  var root = app.project.rootItem;
  for (var i = 0; i < done.length; i++) {
    var it = sce_orgFindItem(root, done[i].id);
    if (!it) continue;
    try { it.moveBin(root); back++; } catch (e) { /* skip */ }
  }
  for (var m = made.length - 1; m >= 0; m--) {
    var at = root;
    for (var k = 0; k < made[m].length && at; k++) at = sce_orgFindBin(at, made[m][k]);
    if (at && at.children.numItems === 0) { try { at.deleteBin(); } catch (e2) { /* leave it */ } }
  }
  return sce_json({ back: back });
}

// ---------- Most-used effects ----------
// Built-in controls every clip has; they are not effects he chose.
var SCE_FX_SKIP = ["Motion", "Opacity", "Time Remapping", "Volume", "Channel Volume", "Panner", "Vector Motion", "Audio Clip Mixer", "Balance"];

// Counts the effects on every clip of every sequence in this project.
function sce_effectUsage() {
  if (!app.project) return sce_error("No project is open.");
  var counts = {};
  for (var s = 0; s < app.project.sequences.numSequences; s++) {
    var seq = app.project.sequences[s];
    var groups = [{ list: seq.videoTracks, kind: "video" }, { list: seq.audioTracks, kind: "audio" }];
    for (var g = 0; g < groups.length; g++) {
      for (var t = 0; t < groups[g].list.numTracks; t++) {
        var clips = groups[g].list[t].clips;
        for (var c = 0; c < clips.numItems; c++) {
          var comps = clips[c].components;
          for (var k = 0; k < comps.numItems; k++) {
            var name = comps[k].displayName;
            if (!name || sce_inList(SCE_FX_SKIP, name)) continue;
            var key = groups[g].kind + ":" + name;
            if (!counts[key]) counts[key] = { name: name, kind: groups[g].kind, count: 0 };
            counts[key].count++;
          }
        }
      }
    }
  }
  var list = [];
  for (var x in counts) if (counts.hasOwnProperty(x)) list.push(counts[x]);
  return sce_json({ project: app.project.path, effects: list });
}

// Every effect name Premiere offers (for the search box).
function sce_effectNames() {
  app.enableQE();
  var v = [], a = [];
  try { v = qe.project.getVideoEffectList(); } catch (e) { v = []; }
  try { a = qe.project.getAudioEffectList(); } catch (e2) { a = []; }
  var out = [], i;
  for (i = 0; i < v.length; i++) out.push({ name: String(v[i]), kind: "video" });
  for (i = 0; i < a.length; i++) out.push({ name: String(a[i]), kind: "audio" });
  return sce_json({ effects: out });
}

// Applies one effect to every selected clip of that kind in the open sequence
// (footage or an adjustment layer for video effects, audio clips for audio effects).
function sce_applyEffect(name, kind) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("Open a sequence first.");
  app.enableQE();
  var qeSeq = qe.project.getActiveSequence();
  var fx = kind === "audio" ? qe.project.getAudioEffectByName(name) : qe.project.getVideoEffectByName(name);
  if (!fx) return sce_error("Premiere has no " + kind + " effect called \"" + name + "\".");
  var list = kind === "audio" ? seq.audioTracks : seq.videoTracks;
  var applied = 0, names = [];
  for (var t = 0; t < list.numTracks; t++) {
    var clips = list[t].clips;
    for (var c = 0; c < clips.numItems; c++) {
      var clip = clips[c];
      if (!clip.isSelected()) continue;
      var qeTrack = kind === "audio" ? qeSeq.getAudioTrackAt(t) : qeSeq.getVideoTrackAt(t);
      var start = Number(clip.start.seconds);
      for (var q = 0; q < qeTrack.numItems; q++) {
        var it = qeTrack.getItemAt(q);
        if (!it || it.type === "Empty") continue;
        if (Math.abs(Number(it.start.secs) - start) < 0.01) {
          if (kind === "audio") it.addAudioEffect(fx); else it.addVideoEffect(fx);
          applied++;
          if (names.length < 3) names.push(clip.name);
          break;
        }
      }
    }
  }
  if (!applied) return sce_error("Select the " + (kind === "audio" ? "audio clips" : "clips or adjustment layer") + " in the timeline first, then click the effect.");
  return sce_json({ applied: applied, clips: names, effect: name, kind: kind });
}

// ---------- Music ducking ----------
// From "Better voiceovers with background music" (Adventures in Video): bring the music to about
// -10 dB, find where the voice sits (around 1,500 Hz), and carve a notch there on the music with
// Simple Parametric EQ (Q 4, Boost -18 dB). On top of that the music dips further under every
// phrase (Volume > Level keyframes) and comes back up in the gaps.

// Music = selected audio clips; otherwise clips whose file is in a music folder, named like music,
// or sitting in a Music bin in the Project panel.
var SCE_DUCK_MUSIC = /(^|[^a-z])(music|songs?|bgm|soundtracks?|artlist|epidemic|musicbed|soundstripe|instrumental)([^a-z]|$)/i;
function sce_duckIsMusic(clip) {
  var p = "", tree = "";
  try { p = clip.projectItem ? String(clip.projectItem.getMediaPath() || "") : ""; } catch (e) { p = ""; }
  try { tree = clip.projectItem ? String(clip.projectItem.treePath || "") : ""; } catch (e2) { tree = ""; }
  if (/[\\\/](sfx|sound ?effects?)[\\\/]/i.test(p)) return false;
  return SCE_DUCK_MUSIC.test(p.replace(/\\/g, "/")) || SCE_DUCK_MUSIC.test(String(clip.name || "")) ||
    /\\[^\\]*(music|songs?|bgm)[^\\]*\\/i.test(tree);
}

function sce_duckPlan() {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("Open a sequence in the timeline first.");
  var music = [], selected = [], i, c, t, clip;
  for (i = 0; i < seq.audioTracks.numTracks; i++) {
    t = seq.audioTracks[i];
    for (c = 0; c < t.clips.numItems; c++) if (sce_clipSelected(t.clips[c])) selected.push({ track: i + 1, clip: t.clips[c] });
  }
  var bySelection = selected.length > 0;
  if (bySelection) {
    // Premiere selects linked audio too (the voice under a selected video clip): when some of the
    // selected clips look like music, only those are the music.
    var looks = [];
    for (i = 0; i < selected.length; i++) if (sce_duckIsMusic(selected[i].clip)) looks.push(selected[i]);
    var pick = looks.length ? looks : selected;
    for (i = 0; i < pick.length; i++) music.push(pick[i]);
  } else {
    for (i = 0; i < seq.audioTracks.numTracks; i++) {
      t = seq.audioTracks[i];
      for (c = 0; c < t.clips.numItems; c++) if (sce_duckIsMusic(t.clips[c])) music.push({ track: i + 1, clip: t.clips[c] });
    }
  }
  var musicTracks = [], out = [];
  for (i = 0; i < music.length; i++) {
    clip = music[i].clip;
    if (!sce_inList(musicTracks, music[i].track)) musicTracks.push(music[i].track);
    out.push({ track: music[i].track, start: clip.start.seconds, end: clip.end.seconds, name: clip.name });
  }
  // Voice = every unmuted audio track holding a clip that is not music or a sound effect (Enhanced
  // Audio included: it is the voice). A track can hold both the voice and the music: its music clips
  // are switched off while the voice is exported (sce_duckExport). trackInfo says what each track is.
  var voice = [], mixed = [], trackInfo = [];
  for (i = 0; i < seq.audioTracks.numTracks; i++) {
    t = seq.audioTracks[i];
    var nVoice = 0, nMusic = 0, nSfx = 0;
    for (c = 0; c < t.clips.numItems; c++) {
      var mp = "";
      try { mp = t.clips[c].projectItem ? t.clips[c].projectItem.getMediaPath() : ""; } catch (e3) { mp = ""; }
      var isPicked = false;
      for (var k = 0; k < music.length; k++) if (music[k].clip.nodeId === t.clips[c].nodeId) isPicked = true;
      if (isPicked || sce_duckIsMusic(t.clips[c])) nMusic++;
      else if (/[\\\/](sfx|sound ?effects?)[\\\/]/i.test(mp)) nSfx++;
      else nVoice++;
    }
    var muted = t.isMuted();
    trackInfo.push({ track: i + 1, clips: t.clips.numItems, voice: nVoice, music: nMusic, sfx: nSfx, muted: muted });
    if (muted || !nVoice) continue;
    voice.push(i + 1);
    if (nMusic) mixed.push(i + 1);
  }
  var rate = 48000;
  try {
    var sr = seq.getSettings().audioSampleRate;
    rate = Math.round(sr && sr.seconds ? 1 / sr.seconds : Number(sr)) || 48000;
  } catch (e4) { rate = 48000; }
  if (rate < 8000 || rate > 192000) rate = 48000;
  return sce_json({ music: out, bySelection: bySelection, voiceTracks: voice, mixedTracks: mixed, trackInfo: trackInfo, mode: "tracks", tracks: voice,
    start: 0, end: Number(seq.end) / SCE_TICKS_PER_SECOND, sequenceId: seq.sequenceID, sequence: seq.name, sampleRate: rate });
}

// Exports only the voice for ducking: music clips that share a track with the voice are switched
// off around the normal voice export, then switched back on.
function sce_duckExport(outPath, presetPath, planJson) {
  var seq = app.project.activeSequence;
  var plan = sce_parse(planJson);
  var off = [], i, c;
  if (seq && plan.mixedTracks) {
    for (i = 0; i < plan.mixedTracks.length; i++) {
      var t = seq.audioTracks[plan.mixedTracks[i] - 1];
      if (!t) continue;
      for (c = 0; c < t.clips.numItems; c++) {
        var clip = t.clips[c];
        var isMusic = sce_duckIsMusic(clip);
        for (var m = 0; m < plan.music.length && !isMusic; m++) {
          if (plan.music[m].track === plan.mixedTracks[i] && Math.abs(plan.music[m].start - clip.start.seconds) < 0.01) isMusic = true;
        }
        try { if (isMusic && !clip.disabled) { clip.disabled = true; off.push(clip); } } catch (e) { /* older Premiere */ }
      }
    }
  }
  var r;
  try { r = sce_exportEnhanceSource(outPath, presetPath, planJson); }
  finally { for (i = 0; i < off.length; i++) { try { off[i].disabled = false; } catch (e2) { /* keep going */ } } }
  return r;
}

function sce_duckLevelParam(clip) {
  for (var c = 0; c < clip.components.numItems; c++) {
    var comp = clip.components[c];
    if (comp.displayName !== "Volume") continue;
    for (var p = 0; p < comp.properties.numItems; p++) if (comp.properties[p].displayName === "Level") return comp.properties[p];
  }
  return null;
}
function sce_dbToLevel(db) { return Math.pow(10, (Number(db) - 15) / 20); }
function sce_levelToDb(v) { return v > 0 ? 20 * Math.log(v) / Math.LN10 + 15 : -96; }

function sce_duckFindClip(seq, track, start) {
  var t = seq.audioTracks[track - 1];
  if (!t) return null;
  for (var c = 0; c < t.clips.numItems; c++) if (Math.abs(t.clips[c].start.seconds - start) < 0.01) return t.clips[c];
  return null;
}

// Adds Simple Parametric EQ to the clip and sets Center / Q / Boost. Premiere may report the
// controls in Hz/dB or as 0..1 values; only the first is set, the second is reported back.
function sce_duckNotch(seq, qeSeq, track, start, clip, eq) {
  var fx = qe.project.getAudioEffectByName("Simple Parametric EQ");
  if (!fx) return { added: false, why: "Premiere has no effect called Simple Parametric EQ" };
  var comp = null, c;
  for (c = 0; c < clip.components.numItems; c++) if (clip.components[c].displayName === "Simple Parametric EQ") comp = clip.components[c];
  if (!comp) {
    var qt = qeSeq.getAudioTrackAt(track - 1), item = null;
    for (var q = 0; q < qt.numItems; q++) {
      var it = qt.getItemAt(q);
      if (it && it.type !== "Empty" && Math.abs(Number(it.start.secs) - start) < 0.01) { item = it; break; }
    }
    if (!item) return { added: false, why: "couldn't find the clip for the EQ" };
    item.addAudioEffect(fx);
    for (c = 0; c < clip.components.numItems; c++) if (clip.components[c].displayName === "Simple Parametric EQ") comp = clip.components[c];
  }
  if (!comp) return { added: false, why: "the EQ didn't appear on the clip" };
  var seen = {}, set = {};
  for (var p = 0; p < comp.properties.numItems; p++) {
    var prop = comp.properties[p], name = prop.displayName, v;
    try { v = prop.getValue(); } catch (e) { v = null; }
    seen[name] = v;
    var want = /center/i.test(name) ? eq.freq : /^q$/i.test(name) ? eq.q : /boost|gain/i.test(name) ? eq.boost : null;
    if (want === null || typeof v !== "number") continue;
    // A value already above 1 (e.g. 1000 Hz) means real units; 0..1 values would need Premiere's curve.
    if (/center/i.test(name) && v <= 1) continue;
    try { prop.setValue(want, true); set[name] = prop.getValue(); } catch (e2) { set[name] = "failed: " + e2; }
  }
  return { added: true, seen: seen, set: set };
}

// jobJson: { sequenceId, music:[{track,start}], regions:[[s,e]], gapDb, duckDb, attack, release, eq:{freq,q,boost} }
function sce_applyDuck(jobJson) {
  var job = sce_parse(jobJson);
  var seq = sce_activate(job.sequenceId);
  if (!seq) return sce_error("The sequence changed. Open it and try again.");
  app.enableQE();
  var qeSeq = qe.project.getActiveSequence();
  function T(s) { var t = new Time(); t.seconds = s; return t; }
  var done = [], problems = [], keys = 0, notches = [];
  for (var m = 0; m < job.music.length; m++) {
    var mc = job.music[m];
    var clip = sce_duckFindClip(seq, mc.track, mc.start);
    if (!clip) { problems.push("A" + mc.track + " clip at " + mc.start.toFixed(1) + "s moved"); continue; }
    var lvl = sce_duckLevelParam(clip);
    if (!lvl) { problems.push(clip.name + " has no Volume > Level"); continue; }
    var was = lvl.isTimeVarying();
    var orig = was ? lvl.getValueAtTime(T(clip.inPoint.seconds)) : lvl.getValue();
    if (was) { try { lvl.setTimeVarying(false); } catch (e0) { /* keep */ } }
    // Gaps: about -10 dB (or lower if he had already turned it down); under the voice: lower still.
    var origDb = sce_levelToDb(orig);
    var gapDb = Math.min(origDb, Number(job.gapDb));
    var duckDb = gapDb + Number(job.duckDb);
    var gap = sce_dbToLevel(gapDb), low = sce_dbToLevel(duckDb);
    var s = clip.start.seconds, e = clip.end.seconds, mIn = clip.inPoint.seconds;
    // (a function expression: ExtendScript dislikes function declarations inside loops)
    var key = function (seqT, v) {
      var mt = mIn + Math.max(0, Math.min(e - s, seqT - s));
      lvl.addKey(T(mt)); lvl.setValueAtKey(T(mt), v, true); keys++;
    };
    try {
      lvl.setTimeVarying(true);
      key(s, gap);
      for (var r = 0; r < job.regions.length; r++) {
        var a = job.regions[r][0], b = job.regions[r][1];
        if (b <= s || a >= e) continue;
        var downFrom = Math.max(s, a - job.attack), upTo = Math.min(e, b + job.release);
        if (downFrom > s) key(downFrom, gap);
        key(Math.max(s, a), low);
        key(Math.min(e, b), low);
        if (upTo < e) key(upTo, gap);
      }
      done.push({ track: mc.track, start: s, orig: orig, was: was, name: clip.name, gapDb: Math.round(gapDb * 10) / 10, duckDb: Math.round(duckDb * 10) / 10 });
    } catch (err) {
      problems.push(clip.name + ": " + err);
    }
    if (job.eq) {
      try { notches.push(sce_duckNotch(seq, qeSeq, mc.track, s, clip, job.eq)); } catch (e5) { notches.push({ added: false, why: String(e5) }); }
    }
  }
  return sce_json({ done: done, keys: keys, problems: problems.slice(0, 6), notches: notches });
}

// Puts each music clip's volume back as it was (the EQ notch stays; Ctrl+Z or Effect Controls removes it).
function sce_undoDuck(sequenceId, doneJson) {
  var seq = sce_activate(sequenceId);
  if (!seq) return sce_error("The sequence changed. Open it and try again.");
  var done = sce_parse(doneJson), back = 0;
  for (var i = 0; i < done.length; i++) {
    var clip = sce_duckFindClip(seq, done[i].track, done[i].start);
    var lvl = clip && sce_duckLevelParam(clip);
    if (!lvl) continue;
    try { lvl.setTimeVarying(false); lvl.setValue(done[i].orig, true); back++; } catch (e) { /* skip */ }
  }
  return sce_json({ back: back });
}

// ---------- smooth music ending ----------
// The panel renders the echo ending (reverb tail) to a WAV; here the music clip is trimmed where
// the WAV starts and the WAV goes straight after it on the same track. Undo puts the clip back and
// removes what was added. (sfx in the job is still supported but nothing sends it since Pitch down went.)

// Music clips (selected audio, else music by name/folder/bin), where the video ends, the playhead.
function sce_endingPlan() {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("Open a sequence in the timeline first.");
  var picked = [], i, c, t, clip;
  for (i = 0; i < seq.audioTracks.numTracks; i++) {
    t = seq.audioTracks[i];
    for (c = 0; c < t.clips.numItems; c++) if (sce_clipSelected(t.clips[c])) picked.push({ track: i + 1, clip: t.clips[c] });
  }
  var bySelection = picked.length > 0;
  if (!bySelection) {
    for (i = 0; i < seq.audioTracks.numTracks; i++) {
      t = seq.audioTracks[i];
      for (c = 0; c < t.clips.numItems; c++) if (sce_duckIsMusic(t.clips[c])) picked.push({ track: i + 1, clip: t.clips[c] });
    }
  }
  var music = [];
  for (i = 0; i < picked.length; i++) {
    clip = picked[i].clip;
    var mp = "";
    try { mp = clip.projectItem ? String(clip.projectItem.getMediaPath() || "") : ""; } catch (e) { mp = ""; }
    // Speed from Premiere itself (start/end vs in/out points don't match reliably for audio).
    var speed = 1, reversed = false, nested = false;
    try { speed = Number(clip.getSpeed()) || 1; } catch (e2) { speed = 1; }
    try { reversed = !!clip.isSpeedReversed(); } catch (e3) { reversed = false; }
    try { nested = !!(clip.projectItem && clip.projectItem.isSequence()); } catch (e4) { nested = false; }
    // The next clip on the same track, so the echo's reverb tail never runs over it.
    var nextStart = -1, tr = seq.audioTracks[picked[i].track - 1];
    for (c = 0; c < tr.clips.numItems; c++) {
      var s0 = tr.clips[c].start.seconds;
      if (s0 >= clip.end.seconds - 0.001 && (nextStart < 0 || s0 < nextStart)) nextStart = s0;
    }
    music.push({ track: picked[i].track, start: clip.start.seconds, end: clip.end.seconds, inPoint: clip.inPoint.seconds,
      outPoint: clip.outPoint.seconds, name: clip.name, mediaPath: mp, speed: speed, reversed: reversed, nested: nested,
      selected: sce_clipSelected(clip), nextStart: nextStart });
  }
  var videoEnd = 0;
  for (i = 0; i < seq.videoTracks.numTracks; i++) {
    t = seq.videoTracks[i];
    for (c = 0; c < t.clips.numItems; c++) if (t.clips[c].end.seconds > videoEnd) videoEnd = t.clips[c].end.seconds;
  }
  var seqEnd = Number(seq.end) / SCE_TICKS_PER_SECOND;
  return sce_json({ sequenceId: seq.sequenceID, sequence: seq.name, fps: SCE_TICKS_PER_SECOND / Number(seq.timebase),
    videoEnd: videoEnd || seqEnd, seqEnd: seqEnd, playhead: Number(seq.getPlayerPosition().ticks) / SCE_TICKS_PER_SECOND,
    music: music, bySelection: bySelection });
}

function sce_endingSeconds(s) {
  var t = new Time();
  t.seconds = Number(s);
  return t;
}

// First unlocked audio track with nothing between from and to (adds one at the bottom if none).
function sce_endingFreeTrack(seq, from, to) {
  var i, c;
  for (i = 0; i < seq.audioTracks.numTracks; i++) {
    var t = seq.audioTracks[i];
    if (t.isLocked()) continue;
    var free = true;
    for (c = 0; c < t.clips.numItems; c++) {
      if (t.clips[c].start.seconds < to && t.clips[c].end.seconds > from) { free = false; break; }
    }
    if (free) return i + 1;
  }
  var oldIds = [];
  for (i = 0; i < seq.audioTracks.numTracks; i++) oldIds.push(seq.audioTracks[i].id);
  app.enableQE();
  qe.project.getActiveSequence().addTracks(0, seq.videoTracks.numTracks, 1, 1, seq.audioTracks.numTracks, 0, 0);
  for (i = 0; i < seq.audioTracks.numTracks; i++) if (!sce_inList(oldIds, seq.audioTracks[i].id)) return i + 1;
  return 0;
}

function sce_endingImport(filePath, kind, made) {
  var item = sce_findItemByPath(app.project.rootItem, filePath);
  if (item) return item;
  var bin = sce_orgEnsureBin(sce_orgTarget(kind, sce_orgBins()).path, made) || app.project.rootItem;
  app.project.importFiles([filePath], true, bin, false);
  return sce_findItemByPath(app.project.rootItem, filePath);
}

// job: {sequenceId, music:{track, start}, at, file, sfx:[{file, at, db}]}
function sce_applyEnding(jobJson) {
  var job = sce_parse(jobJson);
  var seq = sce_activate(job.sequenceId);
  if (!seq) return sce_error("The sequence changed. Open it and try again.");
  var clip = sce_duckFindClip(seq, job.music.track, job.music.start);
  if (!clip) return sce_error("The music clip moved. Press Smooth music ending again.");
  if (!new File(job.file).exists) return sce_error("The rendered ending is missing: " + job.file);
  var made = [], i;
  var item = sce_endingImport(job.file, "Music", made);
  if (!item) return sce_error("Premiere could not import the ending.");
  var oldEnd = clip.end.seconds;
  clip.end = sce_endingSeconds(job.at);
  if (Math.abs(clip.end.seconds - job.at) > 0.02) {
    clip.end = sce_endingSeconds(oldEnd);
    return sce_error("Premiere didn't let me trim the music clip, so nothing changed.");
  }
  var track = seq.audioTracks[job.music.track - 1];
  track.overwriteClip(item, job.at);
  var placed = [{ track: job.music.track, start: job.at }];
  var sfxOut = [], problems = [];
  for (i = 0; i < (job.sfx || []).length; i++) {
    var x = job.sfx[i];
    var sfxItem = sce_endingImport(x.file, "Sound Effects", made);
    if (!sfxItem) { problems.push("couldn't import " + x.file); continue; }
    var n = sce_endingFreeTrack(seq, x.at, x.at + (x.length || 2));
    if (!n) { problems.push("no free track for " + x.name); continue; }
    seq.audioTracks[n - 1].overwriteClip(sfxItem, x.at);
    var put = sce_duckFindClip(seq, n, x.at);
    if (put && x.db) {
      var lvl = sce_duckLevelParam(put);
      try { if (lvl) lvl.setValue(sce_dbToLevel(x.db), true); } catch (e) { problems.push("level of " + x.name); }
    }
    placed.push({ track: n, start: x.at });
    sfxOut.push({ name: x.name, track: "A" + n, at: x.at });
  }
  return sce_json({ oldEnd: oldEnd, placed: placed, sfx: sfxOut, problems: problems, track: "A" + job.music.track });
}

// undo: {sequenceId, music:{track, start}, oldEnd, placed:[{track, start}]}
function sce_undoEnding(undoJson) {
  var u = sce_parse(undoJson);
  var seq = sce_activate(u.sequenceId);
  if (!seq) return sce_error("The sequence changed. Open it and try again.");
  var removed = 0, i;
  for (i = u.placed.length - 1; i >= 0; i--) {
    var p = sce_duckFindClip(seq, u.placed[i].track, u.placed[i].start);
    if (p) { try { p.remove(false, false); removed++; } catch (e) { /* already gone */ } }
  }
  var clip = sce_duckFindClip(seq, u.music.track, u.music.start);
  if (clip) clip.end = sce_endingSeconds(u.oldEnd);
  return sce_json({ removed: removed, restored: !!clip });
}

// ---------- Full edit (Claude builds the whole video in a new sequence) ----------

// Adds tracks at the bottom of each stack until there are at least videoWanted / audioWanted.
function sce_feAddTracks(seq, videoWanted, audioWanted) {
  app.enableQE();
  var qs = qe.project.getActiveSequence();
  var v = Number(videoWanted) - seq.videoTracks.numTracks;
  var a = Number(audioWanted) - seq.audioTracks.numTracks;
  if (v > 0) qs.addTracks(v, seq.videoTracks.numTracks, 0, 1, seq.audioTracks.numTracks, 0, 0);
  if (a > 0) qs.addTracks(0, seq.videoTracks.numTracks, a, 1, seq.audioTracks.numTracks, 0, 0);
}

// Copies the open sequence (same size, frame rate and audio setup), empties the copy and opens it.
// The footage sequence itself is never changed.
function sce_newEditSequence(name, videoTracks, audioTracks) {
  var src = app.project.activeSequence;
  if (!src) return sce_error("No sequence is open.");
  var dup = sce_cloneAndFind(src);
  if (!dup) return sce_error("Premiere did not create the new sequence.");
  dup.name = name ? String(name) : src.name + " - Full edit";
  dup = sce_activate(dup.sequenceID);
  var stacks = [dup.videoTracks, dup.audioTracks];
  for (var s = 0; s < stacks.length; s++) {
    for (var t = 0; t < stacks[s].numTracks; t++) {
      var tr = stacks[s][t];
      if (tr.isLocked()) tr.setLocked(false);
      for (var c = tr.clips.numItems - 1; c >= 0; c--) tr.clips[c].remove(false, false);
    }
  }
  if (dup.sequenceID !== src.sequenceID) sce_clearMarkers(dup);
  sce_feAddTracks(dup, Math.max(3, Number(videoTracks) || 0), Math.max(4, Number(audioTracks) || 0));
  return sce_json({ id: dup.sequenceID, name: dup.name, from: src.name, footageSequenceId: src.sequenceID,
    videoTracks: dup.videoTracks.numTracks, audioTracks: dup.audioTracks.numTracks });
}

function sce_feSame(a, b) {
  try { return !!(a && b && a.nodeId === b.nodeId); } catch (e) { return false; }
}

// Puts part of a file (source seconds inSec..outSec; whole file when outSec <= inSec) on a track.
// videoOnly drops the linked audio Premiere lays down with a video clip (for B-roll).
function sce_placeClip(filePath, kind, number, seconds, inSec, outSec, videoOnly) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No sequence is open.");
  if (!new File(filePath).exists) return sce_error("File not found: " + filePath);
  var track = sce_trackOf(seq, kind, number);
  if (!track) return sce_error("There is no track " + sce_trackLabel(kind, number) + ".");
  if (track.isLocked()) return sce_error(sce_trackLabel(kind, number) + " is locked.");
  var item = sce_findItemByPath(app.project.rootItem, filePath);
  if (!item) {
    app.project.importFiles([filePath], true, app.project.rootItem, false);
    item = sce_findItemByPath(app.project.rootItem, filePath);
  }
  if (!item) return sce_error("Premiere could not import " + filePath);
  var at = Number(seconds);
  var a = Number(inSec);
  var b = Number(outSec);
  var ranged = a >= 0 && b > a;
  if (ranged) {
    item.setInPoint(a, 4);
    item.setOutPoint(b, 4);
  }
  try {
    track.overwriteClip(item, at);
  } finally {
    if (ranged) {
      try { item.clearInPoint(); item.clearOutPoint(); } catch (e) { /* older Premiere: leaves the marks */ }
    }
  }
  var droppedAudio = 0;
  if (videoOnly && kind === "video") {
    for (var i = 0; i < seq.audioTracks.numTracks; i++) {
      var at2 = seq.audioTracks[i];
      for (var c = at2.clips.numItems - 1; c >= 0; c--) {
        var clip = at2.clips[c];
        if (Math.abs(clip.start.seconds - at) < 0.05 && sce_feSame(clip.projectItem, item)) {
          clip.remove(false, false);
          droppedAudio++;
        }
      }
    }
  }
  var end = null;
  for (var k = 0; k < track.clips.numItems; k++) {
    var p = track.clips[k];
    if (Math.abs(p.start.seconds - at) < 0.05 && sce_feSame(p.projectItem, item)) { end = p.end.seconds; break; }
  }
  return sce_json({ placed: item.name, track: sce_trackLabel(kind, number), start: at, end: end, droppedAudio: droppedAudio });
}

// Removes the clip under a time on one track, leaving a gap (no ripple).
function sce_removeClipAt(kind, number, seconds) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No sequence is open.");
  var track = sce_trackOf(seq, kind, number);
  if (!track) return sce_error("There is no track " + sce_trackLabel(kind, number) + ".");
  var t = Number(seconds);
  for (var c = track.clips.numItems - 1; c >= 0; c--) {
    var clip = track.clips[c];
    if (clip.start.seconds <= t && t < clip.end.seconds) {
      var name = clip.name;
      var s = clip.start.seconds;
      var e = clip.end.seconds;
      clip.remove(false, false);
      return sce_json({ removed: name, track: sce_trackLabel(kind, number), start: s, end: e });
    }
  }
  return sce_error("No clip on " + sce_trackLabel(kind, number) + " at " + t + "s.");
}

// Every video and still in the whole project (all bins), for Full edit to watch as B-roll.
// Sequences, audio, graphics and offline items are left out. One entry per file.
function sce_projectMedia() {
  if (!app.project) return sce_error("No project is open.");
  var out = [], seen = {}, queue = [{ bin: app.project.rootItem, path: "" }];
  while (queue.length && out.length < 800) {
    var at = queue.shift();
    var kids = at.bin.children;
    for (var i = 0; i < kids.numItems && out.length < 800; i++) {
      var c = kids[i];
      if (c.type === ProjectItemType.BIN) { queue.push({ bin: c, path: at.path ? at.path + "/" + c.name : c.name }); continue; }
      try { if (c.isSequence()) continue; } catch (e) { /* older API */ }
      var p = "";
      try { p = String(c.getMediaPath() || ""); } catch (e2) { p = ""; }
      if (!p || seen[p.toLowerCase()]) continue;
      var kind = SCE_VIDEO_EXT.test(p) ? "video" : SCE_IMAGE_EXT.test(p) && !/\.(ai|svg|eps|psd)$/i.test(p) ? "still" : null;
      if (!kind) continue;
      var offline = false;
      try { offline = c.isOffline(); } catch (e3) { offline = false; }
      if (offline) continue;
      seen[p.toLowerCase()] = true;
      out.push({ path: p, name: c.name, bin: at.path, kind: kind, seconds: kind === "video" ? sce_orgSeconds(c) : 0 });
    }
  }
  return sce_json({ media: out, capped: out.length >= 800 });
}

// ---------- Finishing: what he adds on top of the cut, and tools to add the same ----------

var SCE_PLAIN_COMPS = { "Motion": 1, "Opacity": 1, "Time Remapping": 1, "Volume": 1, "Channel Volume": 1, "Panner": 1, "Vector Motion": 1 };

function sce_compByName(clip, name) {
  for (var c = 0; c < clip.components.numItems; c++) if (clip.components[c].displayName === name) return clip.components[c];
  return null;
}
function sce_propByName(comp, name) {
  if (!comp) return null;
  for (var p = 0; p < comp.properties.numItems; p++) if (comp.properties[p].displayName === name) return comp.properties[p];
  return null;
}
function sce_varying(prop) {
  try { return !!(prop && prop.isTimeVarying()); } catch (e) { return false; }
}

// For the style watcher: effects, keyframed zooms and moves, fades, text/graphics on every video clip,
// transitions per track, and the music clips with their volume. Reads only. id: a sequence id or "".
function sce_finishingInfo(id) {
  var seq = id ? sce_findSequence(id) : app.project.activeSequence;
  if (!seq) return sce_error("No sequence.");
  var clips = [], music = [], transitions = 0, i, c, t, clip;
  for (i = 0; i < seq.videoTracks.numTracks; i++) {
    t = seq.videoTracks[i];
    for (c = 0; c < t.clips.numItems; c++) {
      clip = t.clips[c];
      var fx = [], k, motion = null, graphic = false;
      try {
        for (k = 0; k < clip.components.numItems; k++) {
          var n = clip.components[k].displayName;
          if (n === "Text" || n === "Graphic Parameters" || n === "Shape") graphic = true;
          if (!SCE_PLAIN_COMPS[n] && n !== "Text" && n !== "Graphic Parameters" && n !== "Shape") fx.push(n);
        }
        motion = sce_compByName(clip, "Motion");
      } catch (e) { /* odd clip */ }
      var mp = "";
      try { mp = clip.projectItem ? String(clip.projectItem.getMediaPath() || "") : ""; } catch (e2) { mp = ""; }
      var nested = false;
      try { nested = !!(clip.projectItem && clip.projectItem.isSequence()); } catch (e3) { nested = false; }
      if (!mp && !nested && clip.projectItem) graphic = true;
      clips.push({ t: "V" + (i + 1), s: clip.start.seconds, fx: fx,
        zoom: sce_varying(sce_propByName(motion, "Scale")), move: sce_varying(sce_propByName(motion, "Position")),
        fade: sce_varying(sce_propByName(sce_compByName(clip, "Opacity"), "Opacity")), graphic: graphic });
    }
  }
  try {
    app.enableQE();
    var qs = qe.project.getActiveSequence();
    if (qs && (!id || seq.sequenceID === app.project.activeSequence.sequenceID)) {
      for (i = 0; i < qs.numVideoTracks; i++) {
        try { transitions += Number(qs.getVideoTrackAt(i).numTransitions) || 0; } catch (e4) { /* not on this version */ }
      }
    }
  } catch (e5) { /* QE missing */ }
  for (i = 0; i < seq.audioTracks.numTracks; i++) {
    t = seq.audioTracks[i];
    for (c = 0; c < t.clips.numItems; c++) {
      clip = t.clips[c];
      if (!sce_duckIsMusic(clip)) continue;
      var db = null;
      try { var lv = sce_duckLevelParam(clip); if (lv) db = sce_levelToDb(Number(lv.getValue())); } catch (e6) { db = null; }
      music.push({ t: "A" + (i + 1), s: clip.start.seconds, name: clip.name, db: db });
    }
  }
  return sce_json({ clips: clips, music: music, transitions: transitions });
}

function sce_videoClipAt(seq, number, seconds) {
  var track = seq.videoTracks[Number(number) - 1];
  if (!track) return null;
  var t = Number(seconds);
  for (var c = 0; c < track.clips.numItems; c++) {
    var clip = track.clips[c];
    if (clip.start.seconds - 0.02 <= t && t < clip.end.seconds) return clip;
  }
  return null;
}

// A slow push-in (or pull-out): Motion Scale keyframed from fromPct at the clip's start to toPct at its end.
function sce_addZoom(number, seconds, fromPct, toPct) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No sequence is open.");
  var clip = sce_videoClipAt(seq, number, seconds);
  if (!clip) return sce_error("No clip on V" + number + " at " + seconds + "s.");
  var scale = sce_propByName(sce_compByName(clip, "Motion"), "Scale");
  if (!scale) return sce_error("That clip has no Motion Scale (a graphic or adjustment layer?).");
  var a = clip.inPoint, b = clip.outPoint;
  scale.setTimeVarying(true);
  scale.addKey(a);
  scale.setValueAtKey(a, Number(fromPct), true);
  scale.addKey(b);
  scale.setValueAtKey(b, Number(toPct), true);
  try { scale.setInterpolationTypeAtKey(a, 5, true); scale.setInterpolationTypeAtKey(b, 5, true); } catch (e) { /* stays linear */ }
  return sce_json({ zoomed: clip.name, track: "V" + number, from: Number(fromPct), to: Number(toPct) });
}

function sce_qeVideoItemAt(number, seconds) {
  app.enableQE();
  var qs = qe.project.getActiveSequence();
  var qt = qs.getVideoTrackAt(Number(number) - 1);
  if (!qt) return null;
  for (var i = 0; i < qt.numItems; i++) {
    var it = qt.getItemAt(i);
    try {
      if (it && it.type === "Clip" && it.start.secs - 0.03 <= Number(seconds) && Number(seconds) < it.end.secs) return it;
    } catch (e) { /* empty slot */ }
  }
  return null;
}

// A video effect by its Premiere name ("Lumetri Color", "Gaussian Blur", "Warp Stabilizer"...).
function sce_addEffect(number, seconds, name) {
  if (!app.project.activeSequence) return sce_error("No sequence is open.");
  var it = sce_qeVideoItemAt(number, seconds);
  if (!it) return sce_error("No clip on V" + number + " at " + seconds + "s.");
  var fx = qe.project.getVideoEffectByName(String(name));
  if (!fx) return sce_error("Premiere has no video effect called " + name + ".");
  it.addVideoEffect(fx);
  return sce_json({ added: String(name), track: "V" + number, at: Number(seconds) });
}

// A video transition at the start or end of a clip ("Cross Dissolve", "Dip to Black", "Film Dissolve").
function sce_addTransition(number, seconds, name, atEnd, durationSec) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No sequence is open.");
  var it = sce_qeVideoItemAt(number, seconds);
  if (!it) return sce_error("No clip on V" + number + " at " + seconds + "s.");
  var tr = qe.project.getVideoTransitionByName(String(name || "Cross Dissolve"));
  if (!tr) return sce_error("Premiere has no transition called " + name + ".");
  var fps = SCE_TICKS_PER_SECOND / Number(seq.timebase);
  var frames = Math.max(2, Math.round((Number(durationSec) || 0.4) * fps));
  var tc = "00;00;" + (Math.floor(frames / fps) < 10 ? "0" : "") + Math.floor(frames / fps) + ";" + ((frames % Math.round(fps)) < 10 ? "0" : "") + (frames % Math.round(fps));
  it.addTransition(tr, !atEnd, tc);
  return sce_json({ added: String(name || "Cross Dissolve"), track: "V" + number, at: atEnd ? "end" : "start", frames: frames });
}

// ---------- Style watcher (learns how he edits; cheap, no changes to anything) ----------

// A tiny fingerprint of the open sequence: changes when clips are added, removed, moved or trimmed.
function sce_watchSig() {
  var seq = app.project.activeSequence;
  if (!seq) return sce_json({ id: null, sig: "" });
  var parts = [seq.sequenceID, seq.end];
  var stacks = [seq.videoTracks, seq.audioTracks];
  for (var s = 0; s < stacks.length; s++) {
    for (var t = 0; t < stacks[s].numTracks; t++) {
      var clips = stacks[s][t].clips;
      var n = clips.numItems;
      var sum = 0;
      for (var c = 0; c < n; c++) sum += clips[c].end.seconds - clips[c].inPoint.seconds;
      parts.push(n + ":" + Math.round(sum * 100));
    }
  }
  return sce_json({ id: seq.sequenceID, name: seq.name, sig: parts.join("|") });
}

// The same shape as sce_getSequenceInfo, for any sequence, without opening it.
function sce_sequenceInfoById(id) {
  var seq = sce_findSequence(id);
  if (!seq) return sce_error("No sequence with that id.");
  var tracks = [];
  var i;
  for (i = 0; i < seq.videoTracks.numTracks; i++) tracks.push(sce_readTrack(seq.videoTracks[i], i, "video"));
  for (i = 0; i < seq.audioTracks.numTracks; i++) tracks.push(sce_readTrack(seq.audioTracks[i], i, "audio"));
  var settings = seq.getSettings();
  return sce_json({
    name: seq.name,
    id: seq.sequenceID,
    fps: SCE_TICKS_PER_SECOND / Number(seq.timebase),
    duration: Number(seq.end) / SCE_TICKS_PER_SECOND,
    width: settings.videoFrameWidth,
    height: settings.videoFrameHeight,
    tracks: tracks
  });
}

// Saves the project (Full edit does this before it changes anything).
function sce_saveProject() {
  if (!app.project) return sce_error("No project is open.");
  app.project.save();
  return sce_json({ saved: app.project.path });
}

// Starts playback in the Program monitor, where Premiere allows it.
function sce_playSequence() {
  try {
    app.enableQE();
    qe.startPlayback();
    return sce_json({ playing: true });
  } catch (e) {
    return sce_error("Premiere would not start playback: press Space.");
  }
}

// ---------- Sync cameras ----------

function sce_camSamePath(a, b) {
  return !!(a && b && String(a).replace(/\\/g, "/").toLowerCase() === String(b).replace(/\\/g, "/").toLowerCase());
}

function sce_camItem(filePath) {
  var item = sce_findItemByPath(app.project.rootItem, filePath);
  if (!item) {
    app.project.importFiles([filePath], true, app.project.rootItem, false);
    item = sce_findItemByPath(app.project.rootItem, filePath);
  }
  return item;
}

// A picture-only subclip of a camera file (made once, kept in a "Synced cameras" bin). Putting
// it on a video track brings no sound at all, so camera 1's sound under it is never touched.
// Its source seconds are the file's own seconds. seconds: the file's length, when known.
function sce_camPictureOnly(filePath, seconds) {
  var item = sce_camItem(filePath);
  if (!item) return null;
  var name = item.name + " (picture only)";
  var root = app.project.rootItem, bin = null, i;
  for (i = 0; i < root.children.numItems; i++) {
    var ch = root.children[i];
    if (ch.type === ProjectItemType.BIN && ch.name === "Synced cameras") { bin = ch; break; }
  }
  if (!bin) bin = root.createBin("Synced cameras");
  for (i = 0; i < bin.children.numItems; i++) {
    var k = bin.children[i], p = "";
    try { p = k.getMediaPath(); } catch (e) { p = ""; }
    if (k.name === name && sce_camSamePath(p, filePath)) return k;
  }
  var endTicks = Number(seconds) > 0 ? String(Math.round(Number(seconds) * SCE_TICKS_PER_SECOND)) : item.getOutPoint().ticks;
  var sub = item.createSubClip(name, "0", endTicks, 0, 1, 0);
  if (!sub) return null;
  try { sub.moveBin(bin); } catch (e2) { /* stays at the root */ }
  return sub;
}

// Puts only the PICTURE of a camera file on a video track: source inSec..outSec at sequence seconds.
function sce_camPlaceVideo(seq, filePath, number, at, inSec, outSec, seconds) {
  var track = sce_trackOf(seq, "video", number);
  if (!track) return { error: "There is no track V" + number + "." };
  if (track.isLocked()) return { error: "V" + number + " is locked." };
  var sub = sce_camPictureOnly(filePath, seconds);
  if (!sub) return { error: "Premiere could not make a picture-only clip of " + filePath };
  var t0 = Number(at);
  sub.setInPoint(Number(inSec), 4);
  sub.setOutPoint(Number(outSec), 4);
  try {
    track.overwriteClip(sub, t0);
  } finally {
    try { sub.clearInPoint(); sub.clearOutPoint(); } catch (e) { /* older Premiere */ }
  }
  var end = null;
  for (var c = 0; c < track.clips.numItems; c++) {
    var q = track.clips[c];
    if (Math.abs(q.start.seconds - t0) < 0.05 && sce_feSame(q.projectItem, sub)) { end = q.end.seconds; break; }
  }
  if (end === null) return { error: "Premiere did not place " + sub.name + " at " + t0 + "s." };
  return { file: sub.name, track: "V" + number, start: t0, end: end };
}

// The lowest video track from `from` up that is empty between t0 and t1 (adds one if none is).
function sce_camFreeTrack(seq, from, t0, t1) {
  for (var n = from; n <= seq.videoTracks.numTracks; n++) {
    var tr = seq.videoTracks[n - 1], busy = false;
    for (var c = 0; c < tr.clips.numItems; c++) {
      var k = tr.clips[c];
      if (k.end.seconds > t0 + 0.02 && k.start.seconds < t1 - 0.02) { busy = true; break; }
    }
    if (!busy) return n;
  }
  sce_feAddTracks(seq, seq.videoTracks.numTracks + 1, seq.audioTracks.numTracks);
  return seq.videoTracks.numTracks;
}

// Makes "<footage> - cameras synced", a copy of the footage sequence where every other camera
// sits exactly in sync above camera 1, picture only (picture-only subclips in a "Synced cameras" bin). The footage sequence is never changed.
// jobJson: { sourceId, name, remove: [paths of the other cameras' files],
//            placements: [{ file, camera, track, start, in, out }] }
function sce_camSyncCopy(jobJson) {
  var job = sce_parse(jobJson);
  var src = sce_activate(job.sourceId);
  if (!src) return sce_error("The footage sequence is no longer in the project.");
  var dup = sce_cloneAndFind(src);
  if (!dup) return sce_error("Premiere did not create the synced copy.");
  dup.name = job.name || (src.name + " - cameras synced");
  dup = sce_activate(dup.sequenceID);
  if (!dup) return sce_error("Could not open the synced copy.");
  var stacks = [dup.videoTracks, dup.audioTracks], s, t, c, i;
  for (s = 0; s < stacks.length; s++) {
    for (t = 0; t < stacks[s].numTracks; t++) {
      var tr = stacks[s][t];
      if (tr.isLocked()) tr.setLocked(false);
      for (c = tr.clips.numItems - 1; c >= 0; c--) {
        var clip = tr.clips[c], p = "";
        try { p = clip.projectItem ? clip.projectItem.getMediaPath() : ""; } catch (e) { p = ""; }
        for (i = 0; i < job.remove.length; i++) {
          if (sce_camSamePath(p, job.remove[i])) { clip.remove(false, false); break; }
        }
      }
    }
  }
  var placed = [], problems = [], camTrack = {};
  for (i = 0; i < job.placements.length; i++) {
    var pl = job.placements[i];
    var t0 = Number(pl.start), t1 = t0 + Number(pl.out) - Number(pl.in);
    var want = camTrack[pl.camera] || Math.max(2, Number(pl.track) || 2);
    var n = sce_camFreeTrack(dup, want, t0, t1);
    if (!camTrack[pl.camera]) camTrack[pl.camera] = n;
    var r = sce_camPlaceVideo(dup, pl.file, n, t0, pl["in"], pl.out, pl.seconds);
    if (r.error) problems.push(r.error); else { r.camera = pl.camera; placed.push(r); }
  }
  return sce_json({ id: dup.sequenceID, name: dup.name, placed: placed, problems: problems });
}

// Swaps the picture on V1 of the open sequence for another camera's picture of the same moment.
// The sound stays as it is. piecesJson: [{ file, at, in, out }] from the panel's camera map.
function sce_camSwitch(piecesJson) {
  var seq = app.project.activeSequence;
  if (!seq) return sce_error("No sequence is open.");
  var pieces = sce_parse(piecesJson), done = [], problems = [];
  for (var i = 0; i < pieces.length; i++) {
    var p = pieces[i];
    var r = sce_camPlaceVideo(seq, p.file, Number(p.track) || 1, p.at, p["in"], p.out, p.seconds);
    if (r.error) problems.push(r.error); else done.push(r);
  }
  return sce_json({ switched: done, problems: problems });
}
