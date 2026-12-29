// Design preview only: stand-ins for Node and Premiere so the real panel UI runs in a browser.
(function () {
  window.SCE_DEV = true;
  window.process = { env: { APPDATA: "C:\\Users\\you\\AppData\\Roaming" }, execPath: "", version: "v17.7.1" };

  function emitter() {
    var handlers = {};
    return {
      on: function (evt, fn) { (handlers[evt] = handlers[evt] || []).push(fn); return this; },
      emit: function (evt, arg) { (handlers[evt] || []).forEach(function (fn) { fn(arg); }); },
      setEncoding: function () {}
    };
  }

  var REPLY = "I cut the dead air and marked the hook.\n\n" +
    "- **Removed** 4 silences between 0:12 and 1:05 (6.2s total)\n" +
    "- Added a red **Hook** marker at 0:03\n" +
    "- Muted A2 (room tone)\n\n" +
    "The intro now starts on the strongest line. Want me to tighten the outro too?";

  function fakeClaude() {
    var proc = emitter();
    proc.stdout = emitter();
    proc.stderr = emitter();
    // A translation request gets a fake translation of every line, so French captions can be tried here.
    proc.stdin = { end: function (prompt) {
      if (!/Translate the on-screen captions/.test(String(prompt || ""))) return;
      var to = /to French/.test(prompt) ? "FR" : "EN";
      var rows = String(prompt).split("\n").filter(function (l) { return /^\d+: /.test(l); }).map(function (l) {
        var m = /^(\d+): (.*)$/.exec(l);
        return { id: Number(m[1]), text: "[" + to + "] " + m[2] };
      });
      reply = "```json\n" + JSON.stringify(rows) + "\n```";
    } };
    proc.kill = function () { proc.cancelled = true; proc.emit("close", null); };
    var line = function (o) { proc.stdout.emit("data", JSON.stringify(o) + "\n"); };
    setTimeout(function () { line({ type: "system", subtype: "init", session_id: "demo" }); }, 300);
    var reply = REPLY;
    var i = 0;
    var timer;
    setTimeout(function () { timer = setInterval(tick, 30); }, 900);
    function tick() {
      if (proc.cancelled) return clearInterval(timer);
      if (i >= reply.length) {
        clearInterval(timer);
        line({ type: "result", result: reply, session_id: "demo", total_cost_usd: 0.01 });
        proc.emit("close", 0);
        return;
      }
      var chunk = reply.slice(i, i + 60);
      i += 60;
      line({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: chunk } } });
    }
    return proc;
  }

  var memFiles = {};
  var modules = {
    // Settings are kept in memory, so Settings and the Claude | ChatGPT switch can be tried here.
    fs: { existsSync: function (p) { return /settings\.json$/.test(p) && !!memFiles[p]; },
      readFileSync: function (p) { if (memFiles[p] !== undefined) return memFiles[p]; throw new Error("no fs"); },
      writeFileSync: function (p, data) { if (/settings\.json$/.test(p)) memFiles[p] = String(data); }, mkdirSync: function () {}, rmSync: function () {}, readdirSync: function () { return []; } },
    path: {
      join: function () { return Array.prototype.join.call(arguments, "\\"); },
      dirname: function (p) { return String(p).replace(/[\\/][^\\/]*$/, ""); },
      basename: function (p, ext) { var b = String(p).split(/[\\/]/).pop(); return ext ? b.replace(ext, "") : b; },
      extname: function (p) { var m = String(p).match(/\.[^.\\/]*$/); return m ? m[0] : ""; }
    },
    os: { tmpdir: function () { return "C:\\Temp"; }, homedir: function () { return "C:\\Users\\you"; }, cpus: function () { return new Array(20); } },
    child_process: {
      execFileSync: function (cmd, args) {
        if (cmd === "where" && args[0] === "claude") return "C:\\Users\\you\\.local\\bin\\claude.exe\r\n";
        if (args && args[0] === "auth") return JSON.stringify({ loggedIn: true, email: "demo@example.invalid", subscriptionType: "pro", authMethod: "claude.ai" });
        throw new Error("not available in preview");
      },
      execFile: function (cmd, args, opts, cb) { cb(null, ""); },
      spawn: function () { return fakeClaude(); }
    },
    http: { createServer: function () { throw new Error("no server in preview"); } },
    https: {},
    crypto: { randomBytes: function () { return { toString: function () { return "demo"; } }; } }
  };
  window.require = function (name) { return modules[name] || {}; };

  window.__adobe_cep__ = {
    evalScript: function (script, cb) {
      setTimeout(function () {
        if (/^sce_endingPlan/.test(script)) {
          return cb(JSON.stringify({ sequenceId: "S1", sequence: "Interview Ep 12", fps: 29.97, videoEnd: 42.4, seqEnd: 42.4, playhead: 30.2, bySelection: false,
            music: [{ track: 3, start: 0, end: 41.8, inPoint: 12, outPoint: 53.8, name: "Sample audio.mp3", mediaPath: "C:\\Music\\Sample audio.mp3", speed: 1, selected: true }] }));
        }
        if (/^sce_captionFiles/.test(script)) {
          return cb(JSON.stringify({ files: [{ path: "C:\\proj\\Sadek Editor\\Demo message captions.srt", name: "Demo message captions.srt" }],
            sequence: "Demo message", projectPath: "C:\\proj\\Demo.prproj" }));
        }
        if (/^sce_getSequenceInfo/.test(script)) {
          return cb(JSON.stringify({ id: "S1", name: "Sample project", duration: 84.2, width: 1080, height: 1920, fps: 29.97, projectPath: "",
            tracks: [
              { kind: "video", index: 0, clips: [{ mediaPath: "C:\\clips\\sample_wide.mp4", start: 0, end: 12, inPoint: 0, outPoint: 12 },
                { mediaPath: "C:\\clips\\sample_close.mp4", start: 12, end: 30, inPoint: 0, outPoint: 18 }] },
              { kind: "audio", index: 0, clips: [{ mediaPath: "C:\\clips\\VO_demo.wav", start: 0, end: 36, inPoint: 0, outPoint: 36 }] }] }));
        }
        if (/^sce_projectMedia/.test(script)) {
          var m = [["B-roll", 14], ["B-roll/Food", 9], ["B-roll/Shop", 6], ["Interviews", 3], ["Logos", 2]];
          var media = [];
          m.forEach(function (b) { for (var i = 0; i < b[1]; i++) media.push({ path: "C:\\clips\\" + b[0].replace("/", "_") + i + ".mp4", name: "c" + i + ".mp4", bin: b[0], kind: "video", seconds: 6 }); });
          return cb(JSON.stringify({ media: media, capped: false }));
        }
        cb(JSON.stringify({ version: "26.5.2", build: "1", activeSequence: "Interview Ep 12", activeSequenceId: "S1", projectPath: "", duration: 612.4, track: "A3" }));
      }, 50);
    },
    getHostEnvironment: function () { return "{}"; },
    getSystemPath: function () { return ""; }
  };
})();
