// Adobe Podcast transcript: uploads a WAV to a new Adobe Podcast Studio project, asks Studio to
// transcribe it (Speechmatics behind the scenes, word timings in ms), saves the words as JSON and
// deletes the temporary project again. Runs under the system Node, started by the panel:
//   node transcribe.js <input.wav> <output.json> [durationSeconds]
// Prints one JSON object per line: {stage, text?}, then {done, file, words, language} or {error, login?}.
// Output file: [{ start, end, text, speaker }] in seconds.
"use strict";
const fs = require("fs");
const path = require("path");
const { connect, closeBrowser, setLocalFiles } = require("./browser");
const { openSignedIn, sleep } = require("./signin");

const STUDIO_URL = "https://podcast.adobe.com/en/studio";
const API = "https://phonos-server-flex.adobe.io/api/v1/projects/";

const input = process.argv[2];
const output = process.argv[3];
const duration = Number(process.argv[4]) || 600;

function say(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }
class Stop extends Error { constructor(message, extra) { super(message); this.extra = extra || {}; } }
function fail(message, extra) { throw new Stop(message, extra); }
let session = null;
let projectId = null;
let headers = null;   // Adobe's own auth headers, copied from the page's requests

async function api(page, method, url) {
  if (!headers) fail("Adobe Podcast didn't sign the request. Try again.");
  const r = await page.request.fetch(url + (url.includes("?") ? "&" : "?") + "time=" + Date.now(), { method, headers });
  let body = null;
  try { body = await r.json(); } catch (e) { /* empty body */ }
  return { status: r.status(), body };
}

// Removes the temporary Studio project so his project list stays clean.
async function cleanup(page) {
  if (!projectId || !page) return;
  try { await api(page, "DELETE", API + projectId); } catch (e) { /* leave it */ }
  projectId = null;
}

(async () => {
  if (!input || !fs.existsSync(input)) fail("The exported audio file is missing.");
  if (!output) fail("No output path given.");
  const size = fs.statSync(input).size;
  if (size > 1000 * 1024 * 1024) fail("This audio is over 1 GB, Adobe Podcast's limit. Select a shorter part of the timeline and try again.");

  say({ stage: "connect", text: "Opening Adobe Podcast" });
  session = await connect({});
  const opened = await openSignedIn(session, say, "Adobe Podcast isn't signed in. Try again and sign in in the window that opens.");
  session = opened.session;
  const page = opened.page;

  page.on("request", (r) => {
    const h = r.headers();
    if (/phonos-server-flex\.adobe\.io/.test(r.url()) && h.authorization) headers = { authorization: h.authorization, "x-api-key": h["x-api-key"] || "phonos-server-prod" };
  });
  let trackId = null;
  page.on("response", async (r) => {
    if (r.request().method() === "POST" && /\/projects\/[^/]+\/tracks\?/.test(r.url()) && r.status() < 300) {
      try { trackId = (await r.json()).id; } catch (e) { /* read from the project later */ }
    }
  });

  try {
    // A new project: Studio creates it and opens /en/projects/<id>.
    say({ stage: "upload", text: "Making a temporary Adobe Podcast project" });
    await page.goto(STUDIO_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    const newBtn = page.getByText("New project", { exact: true }).first();
    await newBtn.waitFor({ timeout: 30000 });
    await newBtn.click();
    await page.waitForURL(/\/projects\/[0-9a-f-]{36}/, { timeout: 30000 });
    projectId = page.url().match(/\/projects\/([0-9a-f-]{36})/)[1];

    say({ stage: "upload", text: "Uploading to Adobe Podcast" });
    const upBtn = page.getByText("Upload audio or video", { exact: true }).first();
    await upBtn.waitFor({ timeout: 30000 });
    const chooser = page.waitForEvent("filechooser", { timeout: 15000 });
    await upBtn.click();
    // Not chooser.setFiles: over CDP Playwright caps files at 50 MB.
    await setLocalFiles(page, (await chooser).element(), input);
    const upDeadline = Date.now() + Math.max(120000, size / 50000);
    while (!trackId) {
      if (Date.now() > upDeadline) fail("Uploading to Adobe Podcast took too long. Check the internet connection and try again.");
      await sleep(700);
    }

    // Studio asks whether to tell speakers apart; "Don't detect" needs no extra permission.
    say({ stage: "transcribe", text: "Adobe Podcast is transcribing" });
    const tx = page.getByText("Transcribe", { exact: true }).first();
    await tx.waitFor({ timeout: 30000 });
    await tx.click();
    const dont = page.getByText("Don't detect", { exact: true }).first();
    await dont.waitFor({ timeout: 15000 });
    await dont.click();

    // Studio reports processing, then complete. If it drops back to pending after spotting the
    // language, Adobe doesn't transcribe that language.
    const deadline = Date.now() + 5 * 60000 + duration * 1000;
    let lang = null, track = null, sawProcessing = false, pendingSince = 0;
    for (;;) {
      await sleep(3000);
      const r = await api(page, "GET", API + projectId);
      track = r.body && (r.body.tracks || []).find((t) => t.id === trackId);
      const st = track && track.transcription_state;
      lang = (track && track.transcript_detected_language) || lang;
      if (st === "complete") break;
      if (/fail|error/.test(st || "")) fail("Adobe Podcast couldn't transcribe this audio (" + st + ").");
      if (st === "processing") { sawProcessing = true; pendingSince = 0; }
      if (st === "pending" && sawProcessing) {
        pendingSince = pendingSince || Date.now();
        if (Date.now() - pendingSince > 45000) {
          fail("Adobe Podcast doesn't transcribe " + (lang === "ar" ? "Arabic" : "this language" + (lang ? " (" + lang + ")" : "")) + ". Use ElevenLabs or whisper for this one.", { unsupported: true, language: lang });
        }
      }
      if (Date.now() > deadline) fail("Adobe Podcast took too long to transcribe. Try again later.");
    }

    const words = [];
    (track.transcript || []).forEach((para) => {
      const speaker = para.unidentified_speaker_number >= 0 ? "speaker_" + para.unidentified_speaker_number : null;
      (para.words || []).forEach((w) => {
        const text = String(w.text || "").trim();
        if (!text) return;
        words.push({ start: Math.max(0, w.start_time / 1000), end: Math.min(duration + 1, w.end_time / 1000), text, speaker });
      });
    });
    if (!words.length) fail("Adobe Podcast heard no speech in this audio.");
    fs.writeFileSync(output, JSON.stringify(words));
    await cleanup(page);
    await closeBrowser(session.browser);
    say({ done: true, file: output, words: words.length, language: lang });
    process.exit(0);
  } catch (e) {
    await cleanup(page);
    throw e;
  }
})().catch(async (e) => {
  say(Object.assign({ error: String(e && e.message || e).split("\n")[0] }, (e && e.extra) || {}));
  if (e && e.session) session = e.session;
  if (session) await closeBrowser(session.browser);
  process.exit(1);
});
