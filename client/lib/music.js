// Music: Claude searches Artlist and Epidemic Sound through the user's own connectors and picks by id.
// Titles, links and previews are read straight from the raw search results, never retyped by the
// model, so a pick that isn't in the results shows as a search term, never as a real track.
// Previews are decoded with ffmpeg first because Premiere's browser engine can't play every format.
// A download runs in a turn of its own that can use only that one tool, and only on a click: each
// one counts against the editor's plan.
(function (root) {
  var childProcess = require("child_process");
  var crypto = require("crypto");
  var fs = require("fs");
  var https = require("https");
  var http = require("http");
  var os = require("os");
  var path = require("path");

  var ARTLIST_TOOLS = ["search_music", "get_track"];
  var EPIDEMIC_TOOLS = ["SearchRecordings", "SearchSimilarToRecording", "SearchExternalReferences"];
  // Known non-search tools on those servers (downloads, generation that spends credits, uploads).
  var ARTLIST_BLOCK = ["add_style_kit_item", "clone_voice", "confirm_upload", "create_style_kit", "delete_style_kit_item",
    "download_generation", "download_track", "generate_3d_model", "generate_batch", "generate_image", "generate_music",
    "generate_video", "generate_voiceover", "get_balance", "get_generation_cost", "get_generation_status", "get_model_config",
    "get_recent_uploads", "get_style_kit", "list_generations", "list_models", "list_references", "list_style_kits",
    "list_voices", "render_draft", "search_sfx", "update_style_kit_item", "upload_audio", "upload_image", "upload_video",
    "upload_widget"];
  var EPIDEMIC_BLOCK = ["DownloadRecording", "DownloadRecordingEdit", "DownloadSoundEffect", "EditRecording",
    "PollEditRecordingJob", "SearchSimilarToSoundEffect", "SearchSoundEffects"];
  var EPIDEMIC_SEARCH_URL = "https://www.epidemicsound.com/music/?term=";
  var ARTLIST_SEARCH_URL = "https://artlist.io/royalty-free-music/search?terms=";
  var MAX_TRIES = 3;

  var toolConfig = null;  // cached per panel session

  // Which music connectors exist, plus the allow/deny lists that restrict a turn to their search tools.
  function getToolConfig(claude) {
    if (toolConfig) return Promise.resolve(toolConfig);
    return claude.listMcpServers().then(function (servers) {
      var artlist = servers.filter(function (s) { return s.connected && /artlist/i.test(s.name); })[0];
      var epidemic = servers.filter(function (s) { return s.connected && /epidemic/i.test(s.name); })[0];
      var allow = [];
      var deny = [];
      servers.forEach(function (s) {
        if (s === artlist) {
          ARTLIST_TOOLS.forEach(function (t) { allow.push(s.prefix + "__" + t); });
          ARTLIST_BLOCK.forEach(function (t) { deny.push(s.prefix + "__" + t); });
        } else if (s === epidemic) {
          EPIDEMIC_TOOLS.forEach(function (t) { allow.push(s.prefix + "__" + t); });
          EPIDEMIC_BLOCK.forEach(function (t) { deny.push(s.prefix + "__" + t); });
        } else {
          deny.push(s.prefix);
        }
      });
      var config = { artlist: !!artlist, epidemic: !!epidemic, mcp: allow.length ? { allow: allow, deny: deny } : null,
        artlistPrefix: artlist && artlist.prefix, epidemicPrefix: epidemic && epidemic.prefix };
      if (config.mcp) toolConfig = config;   // a failed check is retried next time instead of sticking
      return config;
    });
  }

  function clock(seconds) {
    var m = Math.floor(seconds / 60);
    var s = Math.floor(seconds % 60);
    return m + ":" + (s < 10 ? "0" : "") + s;
  }

  function transcriptExcerpt(analysis, maxWords) {
    var words = analysis.words;
    var lines = [];
    var count = 0;
    for (var i = 0; i < analysis.segments.length && count < maxWords; i++) {
      var s = analysis.segments[i];
      lines.push("[" + clock(s.start) + "] " + s.text);
      count += s.text.split(" ").length;
    }
    if (count < words.length) lines.push("… (" + (words.length - count) + " more words)");
    return lines.join("\n");
  }

  // similarTo: a track the editor liked, for "More like this".
  function buildPrompt(analysis, brief, config, similarTo) {
    var seq = analysis.sequence;
    var minutes = Math.max(seq.duration / 60, 0.1);
    var wpm = Math.round(analysis.words.length / minutes);
    var lines = [];
    lines.push("Find music for \"" + seq.name + "\" (" + clock(seq.duration) + ", " + seq.width + "x" + seq.height +
      ", speech pace about " + wpm + " words per minute).");
    lines.push("Editor's brief: " + (brief || "none, choose what fits the content."));
    if (similarTo) {
      lines.push("The editor likes \"" + similarTo.title + "\" by " + similarTo.artist + " (" + similarTo.platform + ", id " + similarTo.id +
        "). Find tracks like it: " + (similarTo.platform === "Artlist" ? "get_track with includeSimilar true" : "SearchSimilarToRecording") +
        ", then search for the same mood if needed.");
    }
    lines.push("");
    if (config.mcp) {
      var sources = [];
      if (config.artlist) sources.push("Artlist search_music with perPage 20 (set vocals to INSTRUMENTAL for music under speech)");
      if (config.epidemic) sources.push("Epidemic Sound SearchRecordings with first 20 (filter vocals false), plus SearchExternalReferences then SearchSimilarToRecording when the brief names an artist or song");
      lines.push("Search with: " + sources.join("; ") + ". Run at most 6 searches in total, with different words each time.");
      lines.push("Prefer instrumentals that sit under dialogue; match energy to the pace and topic. Mix platforms when both have good fits.");
    } else {
      lines.push("No music search tools are connected, so give search directions instead of specific tracks.");
    }
    lines.push("");
    lines.push("TRANSCRIPT:");
    lines.push(transcriptExcerpt(analysis, 700));
    lines.push("");
    if (config.mcp) {
      lines.push("Reply with exactly one ```json block holding your 8 best picks, best first, and no other text:");
      lines.push("[{\"id\": \"songId or recording id exactly as returned\", \"why\": \"under 12 words, why it fits this video\", \"energy\": \"low|medium|high\", \"startAt\": 0}]");
      lines.push("startAt is the video second it should come in. Only use ids the tools returned. Never invent a track.");
    } else {
      lines.push("Reply with exactly one ```json block holding an array of 5 items:");
      lines.push("[{\"platform\": \"Artlist\" or \"Epidemic Sound\", \"search\": \"exact search terms\", \"bpm\": \"range like 100-120\", " +
        "\"energy\": \"low|medium|high\", \"why\": \"one sentence\", \"startAt\": 0}]");
    }
    return lines.join("\n");
  }

  function extractJsonArray(text) {
    var blocks = text.match(/```(?:json)?\s*([\s\S]*?)```/g) || [];
    var candidates = blocks.map(function (b) { return b.replace(/```(?:json)?/g, ""); }).reverse();
    var bare = text.match(/\[[\s\S]*\]/);
    if (bare) candidates.push(bare[0]);
    for (var i = 0; i < candidates.length; i++) {
      try {
        var list = JSON.parse(candidates[i].trim());
        if (list instanceof Array) return list;
      } catch (e) { /* try the next candidate */ }
    }
    return null;
  }

  function searchUrl(platform, terms) {
    return (/epidemic/i.test(platform) ? EPIDEMIC_SEARCH_URL : ARTLIST_SEARCH_URL) + encodeURIComponent(terms);
  }

  function seconds(text) {
    var p = String(text || "").split(":").map(Number);
    return p.length === 2 ? p[0] * 60 + p[1] : 0;
  }

  // Tool results are JSON, often as text inside JSON: visits every object inside.
  function walk(value, visit) {
    if (typeof value === "string") {
      if (!/^\s*[[{]/.test(value)) return;
      try { value = JSON.parse(value); } catch (e) { return; }
    }
    if (!value || typeof value !== "object") return;
    visit(value);
    Object.keys(value).forEach(function (k) { walk(value[k], visit); });
  }

  function artlistTrack(o) {
    return { id: String(o.songId), platform: "Artlist", title: o.title, artist: o.artist || "", bpm: o.bpm || "", duration: seconds(o.duration),
      previewUrl: o.playableUrl || "", pageUrl: o.trackUrl || "", artworkUrl: o.artworkUrl || "", hook: o.hookStartSeconds || 0 };
  }

  function epidemicTrack(r) {
    var main = (r.credits || []).filter(function (c) { return c.role === "MAIN_ARTIST"; })[0] || (r.credits || [])[0];
    var file = r.audioFile || {};
    return { id: String(r.id), platform: "Epidemic Sound", title: r.title, artist: main && main.artist ? main.artist.name : "", bpm: r.bpm || "",
      duration: (file.durationInMilliseconds || 0) / 1000, previewUrl: file.lqmp3Url || "", pageUrl: "",
      artworkUrl: String(r.coverArtUrl || "").replace("3000x3000", "128x128"), hook: 0 };
  }

  // Every track the searches returned, by id, in the order they came.
  function parseCatalog(toolText) {
    var catalog = {};
    function add(t) { if (t.title && !catalog[t.id]) catalog[t.id] = t; }
    String(toolText || "").split("\n").forEach(function (line) {
      walk(line, function (o) {
        if (o.songId && o.kind !== "sfx" && o.title) add(artlistTrack(o));
        if (o.recording && o.recording.id) add(epidemicTrack(o.recording));
      });
    });
    return catalog;
  }

  // Returns { picks, others }: the model's picks, then everything else the searches found.
  function parseSuggestions(text, toolText, duration) {
    var list = extractJsonArray(text);
    var catalog = parseCatalog(toolText);
    if (!list && !Object.keys(catalog).length) return null;
    var used = {};
    function full(t, extra) {
      return Object.assign({}, t, { verified: true, why: "", energy: "", startAt: 0, searchUrl: searchUrl(t.platform, t.title + " " + t.artist) }, extra);
    }
    var picks = (list || []).filter(function (t) { return t && typeof t === "object"; }).slice(0, 8).map(function (t) {
      var startAt = typeof t.startAt === "number" ? Math.max(0, Math.min(t.startAt, duration)) : 0;
      var known = catalog[String(t.id)];
      if (known) {
        used[known.id] = true;
        return full(known, { why: t.why || "", energy: t.energy || "", startAt: startAt });
      }
      // Not backed by a search result: keep only the idea, as search terms.
      var platform = /epidemic/i.test(t.platform || "") ? "Epidemic Sound" : "Artlist";
      var search = t.search || t.title || "";
      return { verified: false, platform: platform, search: search, searchUrl: searchUrl(platform, search), why: t.why || "",
        bpm: t.bpm || "", energy: t.energy || "", startAt: startAt };
    }).filter(function (t) { return t.verified || t.search; });
    var others = Object.keys(catalog).filter(function (id) { return !used[id]; }).map(function (id) { return full(catalog[id]); });
    return { picks: picks, others: others };
  }

  // ---------- preview ----------
  function ffmpegPath() {
    return root && root.SCEAnalyze ? root.SCEAnalyze.whereExe("ffmpeg") : "ffmpeg";
  }

  // Resolves the path of a decoded WAV of the preview, kept for the session.
  // One decode per preview at a time: clicking play twice (or a second track while the first is
  // still loading) used to run two ffmpegs on the same .part file, and the rename crashed the panel.
  var decoding = {};

  function previewFile(url, tempDir) {
    var clean = String(url).split("#")[0];
    var dir = path.join(tempDir, "previews");
    fs.mkdirSync(dir, { recursive: true });
    var out = path.join(dir, crypto.createHash("sha1").update(clean).digest("hex").slice(0, 16) + ".wav");
    if (fs.existsSync(out)) return Promise.resolve(out);
    if (decoding[out]) return decoding[out];
    var job = decodePreview(clean, out);
    decoding[out] = job;
    var done = function () { delete decoding[out]; };
    job.then(done, done);
    return job;
  }

  function decodePreview(clean, out) {
    var ffmpeg = ffmpegPath();
    if (!ffmpeg) return Promise.reject(new Error("ffmpeg was not found on PATH."));
    var tag = "." + process.pid + "-" + Date.now().toString(36);
    var part = out + tag + ".part.wav";
    return fetchFile(clean, out + tag + ".src", function () {}).then(function (source) {
      return new Promise(function (resolve, reject) {
        var p = childProcess.spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", source, "-vn", "-ac", "2", "-ar", "44100", "-c:a", "pcm_s16le", part],
          { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
        var err = "";
        p.stderr.on("data", function (c) { err += c; });
        p.on("error", reject);
        p.on("close", function (code) {
          try { fs.unlinkSync(source); } catch (e) { /* the folder is cleared on close anyway */ }
          if (code !== 0) return reject(new Error(err.trim().split("\n").pop() || "ffmpeg couldn't read that preview"));
          // Never throw in here: an error inside this callback is uncaught and crashes the panel.
          try {
            fs.renameSync(part, out);
          } catch (e) {
            // The WAV is already there (being played, or another decode finished first): use it.
            try { fs.unlinkSync(part); } catch (e2) { /* temp folder is cleared on close */ }
            if (!fs.existsSync(out)) return reject(new Error("Couldn't save the preview: " + e.message));
          }
          resolve(out);
        });
      });
    });
  }

  // Waveform of a decoded preview: loudest sample per bar, 0..1.
  function readPeaks(file, bars) {
    var wav = fs.readFileSync(file);
    var start = wav.indexOf("data", 12, "latin1") + 8;
    var frames = Math.floor((wav.length - start) / 4);
    var step = Math.max(1, Math.floor(frames / bars));
    var hop = Math.max(1, Math.floor(step / 200));
    var peaks = [];
    for (var b = 0; b < bars; b++) {
      var top = 0;
      for (var f = b * step; f < (b + 1) * step && f < frames; f += hop) {
        top = Math.max(top, Math.abs(wav.readInt16LE(start + f * 4)));
      }
      peaks.push(top / 32768);
    }
    return peaks;
  }

  // ---------- download ----------
  function downloadTool(track, config) {
    if (track.platform === "Artlist") {
      return { name: config.artlistPrefix + "__download_track", input: { songId: track.id, kind: "music", format: "wav" } };
    }
    return { name: config.epidemicPrefix + "__DownloadRecording", input: { id: track.id, options: { fileType: "WAV", stemType: "FULL" } } };
  }

  // The link in a tool result, wherever it sits. Also notes a watermarked file.
  function findLink(toolText) {
    var found = { url: null, watermarked: false };
    String(toolText || "").split("\n").forEach(function (line) {
      walk(line, function (o) {
        if (o.watermarked === true) found.watermarked = true;
        ["assetUrl", "downloadUrl", "url", "link", "href"].forEach(function (k) {
          if (!found.url && /^https?:\/\//.test(o[k] || "")) found.url = o[k];
        });
      });
    });
    if (!found.url) {
      var bare = String(toolText || "").match(/https?:\/\/[^\s"'\\<>)]+/);
      if (bare) found.url = bare[0];
    }
    return found;
  }

  // Allow only the one download tool; everything else on every server stays off.
  function downloadTurn(track, config) {
    var tool = downloadTool(track, config);
    var artlist = track.platform === "Artlist";
    var prefix = artlist ? config.artlistPrefix : config.epidemicPrefix;
    var deny = (artlist ? ARTLIST_BLOCK.concat(ARTLIST_TOOLS) : EPIDEMIC_BLOCK.concat(EPIDEMIC_TOOLS))
      .map(function (t) { return prefix + "__" + t; })
      .filter(function (t) { return t !== tool.name; })
      .concat(config.mcp.deny.filter(function (d) { return d.indexOf(prefix) !== 0; }));
    return { tool: tool, mcp: { allow: [tool.name], deny: deny } };
  }

  function askForLink(track, config) {
    var turn = downloadTurn(track, config);
    var bridge = new root.SCEClaude.ClaudeBridge();
    var prompt = "Call the tool " + turn.tool.name + " exactly once with these arguments: " + JSON.stringify(turn.tool.input) +
      "\nDo not call anything else. Then reply with the word done.";
    return new Promise(function (resolve, reject) {
      bridge.send(prompt, {
        onText: function () {},
        onError: reject,
        onDone: function (r) {
          var link = findLink(r.toolText);
          if (link.url) return resolve(link);
          reject(new Error(String(r.toolText || r.text || "").replace(/\s+/g, " ").slice(0, 200) || "No download link came back."));
        }
      }, { mcp: turn.mcp, model: "haiku" });
    });
  }

  function extensionOf(url, type, disposition) {
    var named = String(disposition || "").match(/\.(wav|mp3|aac|aiff?|flac)\b/i);
    if (named) return "." + named[1].toLowerCase();
    var inUrl = String(url).split("?")[0].match(/\.(wav|mp3|aac|aiff?|flac)$/i);
    if (inUrl) return "." + inUrl[1].toLowerCase();
    if (/wav/i.test(type || "")) return ".wav";
    if (/mpeg|mp3/i.test(type || "")) return ".mp3";
    if (/aac/i.test(type || "")) return ".aac";
    return ".wav";
  }

  // Saves url to dest (no extension yet). onBytes(fraction or null, megabytes). Resolves the final path.
  function fetchFile(url, dest, onBytes, hops, tries) {
    hops = hops || 0;
    tries = tries || 0;
    return new Promise(function (resolve, reject) {
      var lib = /^https:/.test(url) ? https : http;
      var req = lib.get(url, function (res) {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 6) {
          res.resume();
          return resolve(fetchFile(new URL(res.headers.location, url).toString(), dest, onBytes, hops + 1));
        }
        // Artlist's preview server turns away quick bursts for a few seconds.
        if ((res.statusCode === 429 || res.statusCode === 503) && tries < MAX_TRIES) {
          res.resume();
          var wait = Math.min(Number(res.headers["retry-after"]) || 3 * (tries + 1), 10);
          return setTimeout(function () { resolve(fetchFile(url, dest, onBytes, hops, tries + 1)); }, wait * 1000);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(res.statusCode === 429 ? "The server is busy, try again in a moment." : "The download server answered " + res.statusCode + "."));
        }
        var total = Number(res.headers["content-length"]) || 0;
        var got = 0;
        var file = dest + extensionOf(url, res.headers["content-type"], res.headers["content-disposition"]);
        var part = file + ".part";
        var out = fs.createWriteStream(part);
        res.on("data", function (c) {
          got += c.length;
          onBytes(total ? got / total : null, got / 1048576);
        });
        res.on("error", reject);
        out.on("error", reject);
        out.on("finish", function () {
          if (total && got < total) return reject(new Error("The download stopped early."));
          // A throw in this callback would be uncaught and crash the panel.
          try { fs.renameSync(part, file); } catch (e) {
            if (!fs.existsSync(file)) return reject(new Error("Couldn't save the file: " + e.message));
          }
          resolve(file);
        });
        res.pipe(out);
      });
      req.setTimeout(120000, function () { req.destroy(new Error("The download stalled.")); });
      req.on("error", reject);
    });
  }

  // A Music folder next to the project, or the Windows Music folder when the project isn't saved.
  function musicFolder(projectPath) {
    var dir = projectPath ? path.join(path.dirname(projectPath), "Music") : path.join(os.homedir(), "Music", "Sadek Editor");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function safeName(text) {
    return String(text).replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);
  }

  // onStep(stageId, fraction, text). Resolves { file, watermarked }.
  function download(track, claude, projectPath, onStep) {
    var link;
    onStep("link");
    return getToolConfig(claude).then(function (config) {
      if (!config.mcp) throw new Error("The Artlist and Epidemic Sound connectors aren't available right now.");
      return askForLink(track, config);
    }).then(function (l) {
      link = l;
      onStep("file", 0);
      var dest = path.join(musicFolder(projectPath), safeName(track.title + " - " + track.artist));
      return fetchFile(l.url, dest, function (f, mb) { onStep("file", f, mb.toFixed(1) + " MB"); });
    }).then(function (file) {
      return { file: file, watermarked: link.watermarked };
    });
  }

  var api = {
    getToolConfig: getToolConfig,
    buildPrompt: buildPrompt,
    parseCatalog: parseCatalog,
    parseSuggestions: parseSuggestions,
    previewFile: previewFile,
    readPeaks: readPeaks,
    download: download,
    resetToolConfig: function () { toolConfig = null; },
    _internal: { extractJsonArray: extractJsonArray, findLink: findLink, fetchFile: fetchFile, downloadTurn: downloadTurn, seconds: seconds }
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEMusic = api;
})(typeof window !== "undefined" ? window : null);
