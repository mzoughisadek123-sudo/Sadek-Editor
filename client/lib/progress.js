// Progress for long jobs: a percentage and time left that mean something.
// A job is a list of stages with estimated seconds. A stage with a real measure (bytes exported,
// cuts done) reports it; the rest move by time against an estimate, and how long each stage really
// took is remembered per minute of video, so estimates improve with use.
// stages: [{ id, label, base (seconds), perMinute (seconds per minute of video) }]
(function (root) {
  var KEY = "sce-stage-seconds";
  var TICK = 200;
  var LEARN = 0.4;       // weight of the newest run
  var TIMED_LIMIT = 0.9; // a stage moving by time slows here, in case it runs long

  function learned() {
    try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; }
  }

  function remember(id, perMinute) {
    try {
      var all = learned();
      all[id] = all[id] === undefined ? perMinute : all[id] * (1 - LEARN) + perMinute * LEARN;
      localStorage.setItem(KEY, JSON.stringify(all));
    } catch (e) { /* estimates stay at their defaults */ }
  }

  function roughSeconds(s) {
    if (s < 5) return "a few seconds left";
    if (s < 55) return "about " + Math.ceil(s / 5) * 5 + " s left";
    var m = Math.round(s / 60);
    return "about " + m + " min left";
  }

  function took(s) {
    return s < 60 ? Math.max(1, Math.round(s)) + " s" : Math.floor(s / 60) + " min " + Math.round(s % 60) + " s";
  }

  // render({ percent, step, left, state }): state is "run", "done" or "fail".
  function Job(stages, minutes, render) {
    var saved = learned();
    this.minutes = Math.max(minutes || 0, 0.1);
    this.render = render;
    this.stages = stages.map(function (s) {
      var rate = saved[s.id] !== undefined ? saved[s.id] : s.perMinute || 0;
      return { id: s.id, label: s.label, seconds: (s.base || 0) + rate * this.minutes, base: s.base || 0, done: false };
    }, this);
    this.at = 0;
    this.started = Date.now();
    this.stageStarted = this.started;
    this.real = null;
    this.floor = 0;
    this.percent = 0;
    this.step = this.stages[0].label;
    this.entered = false;
    this.timer = setInterval(this.tick.bind(this), TICK);
    this.tick();
  }

  Job.prototype.has = function (id) {
    return this.stages.some(function (s) { return s.id === id; });
  };

  // Moves to a stage. Stages it skips over (cached work) count as finished.
  Job.prototype.enter = function (id, label) {
    var next = -1;
    this.stages.forEach(function (s, i) { if (s.id === id) next = i; });
    if (next === -1) { if (label) this.step = label; return; }
    if (next === this.at && this.entered) { if (label) this.step = label; return; }
    if (this.entered) this.close();
    this.at = next;
    this.entered = true;
    this.stageStarted = Date.now();
    this.real = null;
    this.floor = 0;
    this.step = label || this.stages[next].label;
    this.tick();
  };

  Job.prototype.close = function () {
    var s = this.stages[this.at];
    var spent = (Date.now() - this.stageStarted) / 1000;
    if (spent > 0.3) remember(s.id, Math.max(0, spent - s.base) / this.minutes);
  };

  // A measured fraction of this stage. floor: true when it only marks a minimum, as with a few
  // parts finishing in a long wait, so time keeps it moving in between.
  Job.prototype.set = function (fraction, label, floor) {
    if (label) this.step = label;
    if (typeof fraction !== "number") return;
    if (floor) this.floor = Math.max(this.floor, fraction);
    else this.real = Math.max(this.real || 0, Math.min(fraction, 1));
  };

  Job.prototype.fraction = function () {
    if (this.real !== null) return this.real;
    var stage = this.stages[this.at];
    var t = (Date.now() - this.stageStarted) / 1000;
    var est = Math.max(stage.seconds, 0.5);
    var timed = t < est ? TIMED_LIMIT * t / est : TIMED_LIMIT + (1 - TIMED_LIMIT) * 0.9 * (1 - Math.exp(-(t - est) / est));
    return Math.max(timed, this.floor);
  };

  Job.prototype.tick = function () {
    var total = this.stages.reduce(function (sum, s) { return sum + s.seconds; }, 0) || 1;
    var before = this.stages.slice(0, this.at).reduce(function (sum, s) { return sum + s.seconds; }, 0);
    var stage = this.stages[this.at];
    var f = this.fraction();
    this.percent = Math.max(this.percent, Math.min(99, (before + f * stage.seconds) / total * 100));
    var after = this.stages.slice(this.at + 1).reduce(function (sum, s) { return sum + s.seconds; }, 0);
    var spent = (Date.now() - this.stageStarted) / 1000;
    // Measured work: what's left follows the real speed so far.
    var here = this.real > 0.02 ? spent / this.real - spent : stage.seconds * (1 - f);
    this.render({ percent: Math.floor(this.percent), step: this.step, left: roughSeconds(here + after), state: "run" });
  };

  Job.prototype.end = function (state, step) {
    clearInterval(this.timer);
    if (state === "done" && this.entered) this.close();
    var spent = (Date.now() - this.started) / 1000;
    this.render({ percent: state === "done" ? 100 : Math.floor(this.percent), step: step || "", left: state === "done" ? "took " + took(spent) : "", state: state });
  };

  var api = { Job: Job };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.SCEProgress = api;
})(typeof window !== "undefined" ? window : null);
