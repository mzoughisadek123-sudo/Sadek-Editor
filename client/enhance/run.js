// Improve Audio runner: uploads a WAV to Adobe Podcast Enhance Speech (v2), sets the sliders to
// Sadek's settings, downloads the result. Runs under the system Node (playwright-core needs 18+),
// started by the panel: node run.js <input.wav> <output.wav> [durationSeconds]
// The browser runs headless (no window). Only if Adobe needs a sign-in does a window open, once.
// node run.js --close shuts the Adobe Podcast browser down (used when the panel's job is stopped).
// Prints one JSON object per line: {stage, fraction?, text?}, then {done, file} or {error, login?}.
"use strict";
const fs = require("fs");
const path = require("path");
const { connect, launch, closeBrowser, setMinimized, normalUserAgent, setLocalFiles } = require("./browser");

// Sadek's Enhance Speech v2 settings (his screenshot, 2026-11-05).
const SETTINGS = { speech: 17, music: 0, background: 0 };
const ENHANCE_URL = "https://podcast.adobe.com/en/enhance";

const input = process.argv[2];
const output = process.argv[3];
const duration = Number(process.argv[4]) || 600;

function say(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }
// fail() throws; the main catch reports it once and closes the browser before exiting.
class Stop extends Error { constructor(message, extra) { super(message); this.extra = extra || {}; } }
function fail(message, extra) { throw new Stop(message, extra); }
let session = null;   // from connect(): { browser, context, headless, userAgent }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The card for one file in the list on the left (holds its name, length and delete button).
function cardState(page, name) {
  return page.evaluate((name) => {
    const leaf = [...document.querySelectorAll("*")].find((e) => e.children.length === 0 && e.textContent.trim() === name);
    if (!leaf) return null;
    let card = leaf;
    while (card && !card.querySelector('[data-testid="delete-track-button"]')) card = card.parentElement;
    const text = (card || leaf.parentElement).innerText || "";
    return { text: text.slice(0, 300), busy: /enhancing|uploading|processing|queued|in queue|preparing/i.test(text) };
  }, name);
}

// Visible upsell or limit dialogs mean Adobe refused the file.
function blocker(page) {
  return page.evaluate(() => {
    const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (!e.checkVisibility || e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })); };
    const hits = [...document.querySelectorAll("h1,h2,h3,h4,p,span,div")].filter((e) => e.children.length === 0 &&/daily limit|over 30 minutes|over 500MB|over 1 ?GB|over 2 hours|couldn.t (be )?(upload|enhance)|something went wrong|failed to (upload|enhance)/i.test(e.textContent) && visible(e));
    return hits.length ? hits[0].textContent.trim().slice(0, 240) : null;
  });
}

async function readPct(page, name) {
  return page.evaluate((name) => {
    const btn = document.querySelector('[data-testid="track-mute-button-' + name + '"]');
    let card = btn;
    for (let i = 0; i < 8 && card; i++) { card = card.parentElement; if (card && card.querySelector(".rc-slider-handle")) break; }
    if (!card) return null;
    const leaf = [...card.querySelectorAll("*")].find((e) => e.children.length === 0 && /^\d+%$/.test(e.textContent.trim()));
    return leaf ? parseInt(leaf.textContent, 10) : null;
  }, name);
}

// rc-slider handles move one step per arrow key. Music and Background run backwards inside
// (aria-valuenow 90 shows as 10%), so the direction is learned from the first key press.
async function setSlider(page, name, target) {
  const handle = (await page.evaluateHandle((name) => {
    const btn = document.querySelector('[data-testid="track-mute-button-' + name + '"]');
    let card = btn;
    for (let i = 0; i < 8 && card; i++) { card = card.parentElement; if (card && card.querySelector(".rc-slider-handle")) break; }
    return card ? card.querySelector(".rc-slider-handle") : null;
  }, name)).asElement();
  if (!handle) throw new Error("Couldn't find the " + name + " slider on the Enhance page.");
  await handle.focus();
  let value = await readPct(page, name);
  if (value === target) return value;
  await page.keyboard.press("ArrowRight");
  let after = await readPct(page, name);
  let up;
  if (after !== value) up = after > value ? "ArrowRight" : "ArrowLeft";
  else {   // at an end already: the other key tells the direction
    await page.keyboard.press("ArrowLeft");
    after = await readPct(page, name);
    up = after < value ? "ArrowRight" : "ArrowLeft";
  }
  const down = up === "ArrowRight" ? "ArrowLeft" : "ArrowRight";
  value = after;
  for (let i = 0; i < 230 && value !== target; i++) {
    await page.keyboard.press(value < target ? up : down);
    value = await readPct(page, name);
  }
  if (value !== target) throw new Error("The " + name + " slider stopped at " + value + "% instead of " + target + "%.");
  return value;
}

// Signed in = the Enhance page shows its upload input and a Sign out button.
function signInState(page) {
  return page.evaluate(() => {
    const labels = [...document.querySelectorAll("sp-button, button, a")].map((e) => (e.textContent || "").trim());
    return {
      upload: !!document.querySelector("#enhance-file-upload"),
      signedIn: labels.includes("Sign out"),
      signInButton: labels.includes("Sign in"),
      onAdobeLogin: /adobelogin|auth\.services\.adobe|adobeid/.test(location.host),
    };
  }).catch(() => ({}));
}

async function enhancePage(context, userAgent) {
  let page = context.pages().find((p) => /podcast\.adobe\.com|adobelogin|auth\.services\.adobe/.test(p.url()));
  if (!page) page = context.pages().find((p) => p.url() === "about:blank") || await context.newPage();
  await normalUserAgent(page, userAgent);
  await page.goto(ENHANCE_URL, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
  return page;
}

// Resolves true once signed in, false once clearly signed out (4 s) or after waitMs.
async function waitSignedIn(page, waitMs) {
  const until = Date.now() + waitMs;
  let outSince = 0;
  for (;;) {
    const st = await signInState(page);
    if (st.upload && st.signedIn && /podcast\.adobe\.com/.test(page.url())) return true;
    const out = st.onAdobeLogin || (st.upload && st.signInButton);
    if (out) { outSince = outSince || Date.now(); if (Date.now() - outSince > 4000) return false; } else outSince = 0;
    if (Date.now() > until) return false;
    await sleep(1000);
  }
}

// Waits for Sadek to finish signing in himself, up to waitMs (never types anything for him).
async function waitForHisSignIn(page, waitMs) {
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    const st = await signInState(page);
    if (st.upload && st.signedIn && /podcast\.adobe\.com/.test(page.url())) return true;
    await sleep(1500);
  }
  return false;
}

// Opens Enhance in the hidden browser. If Adobe has signed Sadek out, the hidden browser is
// swapped for a real window for a one-time sign-in, minimized again as soon as he is in.
async function openEnhance() {
  let page = await enhancePage(session.context, session.userAgent);
  // Signed in, the page is ready in 1-2 s; signed out (headless) it stays blank.
  if (await waitSignedIn(page, 20000)) return page;

  say({ stage: "login", text: "Sign in to Adobe Podcast in the window that just opened (only needed once)" });
  if (session.headless) {
    await closeBrowser(session.browser);
    await launch({ visible: true, url: ENHANCE_URL });
    session = await connect({});
    page = session.context.pages().find((p) => /adobe/.test(p.url())) || await enhancePage(session.context, session.userAgent);
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    await sleep(3000);
  }
  await setMinimized(session.browser, page, false);
  const st = await signInState(page);
  if (st.signInButton && !st.onAdobeLogin) {
    // Take him straight to Adobe's sign-in screen. He types his own details there.
    await page.locator("sp-button, button, a").filter({ hasText: /^Sign in$/ }).first().click().catch(() => {});
  }
  if (!(await waitForHisSignIn(page, 10 * 60000))) {
    // Adobe sometimes lands somewhere else after sign-in: reload Enhance once and check.
    await page.goto(ENHANCE_URL, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
    if (!(await waitForHisSignIn(page, 20000))) fail("Adobe Podcast isn't signed in. Press Improve Audio again and sign in in the window that opens.", { login: true });
  }
  say({ stage: "connect", text: "Signed in. Carrying on in the background" });
  await setMinimized(session.browser, page, true);
  return page;
}

(async () => {
  if (input === "--close") { await closeBrowser(); process.exit(0); }
  if (!input || !fs.existsSync(input)) fail("The exported audio file is missing.");
  if (!output) fail("No output path given.");
  const name = path.basename(input);
  const size = fs.statSync(input).size;
  if (size > 1000 * 1024 * 1024) fail("This audio is over 1 GB, Adobe Podcast's limit. Select a shorter part of the timeline and try again.");

  say({ stage: "connect", text: "Opening Adobe Podcast" });
  session = await connect({});
  const page = await openEnhance();

  // Watch Adobe's own API calls: the upload, the export with the slider values, and errors.
  let uploaded = false;
  let exportBody = null;
  page.on("response", (r) => {
    const u = r.url();
    if (r.request().method() === "PUT" && /amazonaws\.com/.test(u) && r.status() < 300) uploaded = true;
  });
  page.on("request", (r) => {
    if (r.method() === "POST" && /enhance_speech_tracks\/[^/]+\/exports/.test(r.url())) {
      try { exportBody = JSON.parse(r.postData() || "{}"); } catch (e) { exportBody = {}; }
    }
  });

  // Enhance Speech v2: the model picker at the top of the drop zone.
  const pickModel = () => page.evaluate(() => {
    const p = [...document.querySelectorAll("sp-picker")].find((x) => /^v\d$/.test(x.value || ""));
    if (!p) return null;
    if (p.value !== "v2") { p.value = "v2"; p.dispatchEvent(new Event("change", { bubbles: true })); }
    return p.value;
  });
  // Dec 2026: Adobe took the v1/v2 picker off the page (one "Enhance" box, the current model).
  // No picker = nothing to switch, carry on. A picker that won't take v2 is still an error.
  let model = await pickModel();
  if (model !== "v2") { await sleep(800); model = await pickModel(); }
  if (model !== null && model !== "v2") fail("Couldn't switch Adobe Podcast to Enhance Speech v2.");

  say({ stage: "upload", text: "Uploading to Adobe Podcast" });
  // Not page.setInputFiles: over CDP Playwright caps files at 50 MB (long recordings are bigger).
  const uploadBox = await page.waitForSelector("#enhance-file-upload", { state: "attached", timeout: 30000 });
  await setLocalFiles(page, uploadBox, input);
  const upStart = Date.now();
  const upDeadline = upStart + Math.max(120000, size / 50000);   // allow ~50 kB/s at worst
  while (!uploaded) {
    const why = await blocker(page);
    if (why) fail("Adobe Podcast refused the file: " + why);
    if (Date.now() > upDeadline) fail("Uploading to Adobe Podcast took too long. Check the internet connection and try again.");
    await sleep(700);
  }

  say({ stage: "enhance", text: "Adobe is enhancing the speech" });
  const enDeadline = Date.now() + 10 * 60000 + duration * 2000;
  let seenCard = false;
  for (;;) {
    const why = await blocker(page);
    if (why) fail("Adobe Podcast stopped: " + why);
    const card = await cardState(page, name);
    if (card) seenCard = true;
    if (card && !card.busy && /\d\d:\d\d/.test(card.text)) break;
    if (!card && seenCard) fail("The file disappeared from Adobe Podcast's list while enhancing.");
    if (Date.now() > enDeadline) fail("Adobe Podcast took too long to enhance this audio. Try again later.");
    await sleep(2000);
  }

  say({ stage: "settings", text: "Setting Speech 17%, Music 0%, Background 0%" });
  await page.getByText(name, { exact: true }).first().click();
  await sleep(1500);
  await setSlider(page, "speech", SETTINGS.speech);
  await setSlider(page, "music", SETTINGS.music);
  await setSlider(page, "background", SETTINGS.background);
  await sleep(600);

  say({ stage: "download", text: "Downloading the enhanced audio" });
  const downloadP = page.waitForEvent("download", { timeout: 5 * 60000 + duration * 1000 });
  await page.getByTestId("download-button").click();
  const download = await downloadP.catch(() => null);
  if (!download) fail("Adobe Podcast didn't hand over the enhanced file. Try again.");

  // The export request carries the gains Adobe renders with: check they are Sadek's settings.
  const want = { enhanced_speech_gain: SETTINGS.speech / 100, music_gain: SETTINGS.music / 100, background_gain: SETTINGS.background / 100 };
  if (exportBody) {
    for (const k of Object.keys(want)) {
      if (typeof exportBody[k] === "number" && Math.abs(exportBody[k] - want[k]) > 0.005) {
        fail("Adobe used " + k.replace(/_/g, " ") + " " + exportBody[k] + " instead of " + want[k] + ". Nothing was placed.");
      }
    }
  }
  // Adobe names the file after the model and levels, e.g. "x-esv2-17p-bg-m-music-m.wav".
  const adobeName = download.suggestedFilename();
  if (/-esv\d/.test(adobeName) && !/-esv2-/.test(adobeName)) fail("Adobe used a different Enhance Speech model (" + adobeName + "). Nothing was placed.");
  const tmp = output + ".part";
  await download.saveAs(tmp);
  const failure = await download.failure();
  if (failure) fail("The download failed: " + failure);
  fs.renameSync(tmp, output);
  await closeBrowser(session.browser);
  say({ done: true, file: output, adobeName: download.suggestedFilename(), gains: exportBody });
  process.exit(0);
})().catch(async (e) => {
  // Report first (the panel reads the last line), then shut the hidden browser down.
  say(Object.assign({ error: String(e && e.message || e).split("\n")[0] }, (e && e.extra) || {}));
  if (session) await closeBrowser(session.browser);
  process.exit(1);
});
