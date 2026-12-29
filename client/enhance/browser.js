// Starts (or reuses) Brave/Chrome/Edge with a dedicated profile that keeps the Adobe Podcast
// sign-in, and connects to it over CDP with playwright-core.
// Normal runs are headless: no window at all. Only when Adobe needs a sign-in is a real window
// opened (once), and it is minimized again as soon as the sign-in is done.
// The browser is started as a normal program (no automation flags), so Adobe's sign-in works.
"use strict";
const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const { spawn, execFileSync } = require("child_process");

const PORT = Number(process.env.SCE_PODCAST_PORT) || 9337;   // env overrides are for testing only
const PROFILE = process.env.SCE_PODCAST_PROFILE || path.join(os.homedir(), "SadekEditor-AdobePodcast");

function findBrowser() {
  const pf = process.env["ProgramFiles"] || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const list = [
    path.join(pf, "Google\\Chrome\\Application\\chrome.exe"),
    path.join(pf86, "Google\\Chrome\\Application\\chrome.exe"),
    path.join(local, "Google\\Chrome\\Application\\chrome.exe"),
    path.join(pf, "BraveSoftware\\Brave-Browser\\Application\\brave.exe"),
    path.join(pf86, "BraveSoftware\\Brave-Browser\\Application\\brave.exe"),
    path.join(local, "BraveSoftware\\Brave-Browser\\Application\\brave.exe"),
    path.join(pf86, "Microsoft\\Edge\\Application\\msedge.exe"),
    path.join(pf, "Microsoft\\Edge\\Application\\msedge.exe"),
  ];
  return list.find((p) => { try { return fs.statSync(p).isFile(); } catch (e) { return false; } }) || null;
}

// The browser's /json/version, or null when nothing listens on PORT.
function cdpVersion() {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port: PORT, path: "/json/version", timeout: 1500 }, (res) => {
      let body = ""; res.on("data", (d) => (body += d));
      res.on("end", () => { try { resolve(res.statusCode === 200 ? JSON.parse(body) : null); } catch (e) { resolve(null); } });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isHeadless = (v) => !!(v && /HeadlessChrome/.test(v["User-Agent"] || ""));

// Kills browser processes left on OUR profile without a debugging port (a launch that lost the
// port to a closing instance). Matches on the profile folder, so his normal browser is never touched.
function killOrphans() {
  if (process.platform !== "win32") return;
  const needle = PROFILE.replace(/'/g, "''");
  const ps = "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('--user-data-dir=" + needle + "') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
  try { execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, stdio: "ignore", timeout: 20000 }); } catch (e) { /* best effort */ }
}

// visible: open a real window (for signing in). Otherwise headless.
async function launch({ visible, url } = {}) {
  try { return await launchOnce({ visible, url }); } catch (e) {
    killOrphans();
    await sleep(1500);
    return launchOnce({ visible, url });
  }
}

async function launchOnce({ visible, url } = {}) {
  const exe = findBrowser();
  if (!exe) throw new Error("No Chrome, Brave or Edge found. Install one of them to use Improve Audio.");
  fs.mkdirSync(PROFILE, { recursive: true });
  const args = [
    "--remote-debugging-port=" + PORT,
    "--user-data-dir=" + PROFILE,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
  ];
  if (!visible) args.push("--headless=new", "--window-size=1400,900", "--mute-audio");
  args.push(url || "about:blank");
  const child = spawn(exe, args, { detached: true, stdio: "ignore", windowsHide: !visible });
  child.unref();
  for (let i = 0; i < 24; i++) { await sleep(500); const v = await cdpVersion(); if (v) return v; }
  throw new Error("The browser for Adobe Podcast didn't start. Close any Adobe Podcast window it left open and try again.");
}

// Connects to the Adobe Podcast browser, starting a headless one if none is running.
// Returns { browser, context, started, headless, userAgent }.
async function connect({ visible, url } = {}) {
  let v = await cdpVersion();
  let started = false;
  if (!v) { v = await launch({ visible, url }); started = true; }
  const { chromium } = require("playwright-core");
  const browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT);
  const context = browser.contexts()[0];
  return { browser, context, started, headless: isHeadless(v), userAgent: v["User-Agent"] || "" };
}

// Headless Chrome says "HeadlessChrome" in its user agent; present the normal one instead.
async function normalUserAgent(page, userAgent) {
  if (!/HeadlessChrome/.test(userAgent || "")) return;
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setUserAgentOverride", { userAgent: userAgent.replace("HeadlessChrome", "Chrome") });
  } catch (e) { /* not fatal */ }
}

// Puts local files into a file input. Playwright treats a browser reached with connectOverCDP as
// "not co-located" and refuses files over 50 MB ("Cannot transfer files larger than 50Mb..."),
// but Brave runs on this PC, so it is given the paths directly with DOM.setFileInputFiles (what
// Playwright itself does for a local Chromium): no size limit, and the page gets the usual
// input/change events. handle: a Playwright ElementHandle for the <input type=file>.
async function setLocalFiles(page, handle, files) {
  const paths = (Array.isArray(files) ? files : [files]).map((f) => require("path").resolve(f));
  const token = "sce" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  await handle.evaluate((el, t) => el.setAttribute("data-sce-upload", t), token);
  const cdp = await page.context().newCDPSession(page);
  try {
    // Finds the marked input anywhere, shadow roots included (the drop zone is a web component).
    const expression = "(function find(root){var hit=root.querySelector('[data-sce-upload=\"" + token + "\"]');if(hit)return hit;" +
      "var all=root.querySelectorAll('*');for(var i=0;i<all.length;i++){if(all[i].shadowRoot){var h=find(all[i].shadowRoot);if(h)return h;}}return null;})(document)";
    const { result } = await cdp.send("Runtime.evaluate", { expression });
    if (!result || !result.objectId) throw new Error("couldn't find the upload box");
    await cdp.send("DOM.setFileInputFiles", { files: paths, objectId: result.objectId });
  } finally {
    await handle.evaluate((el) => el.removeAttribute("data-sce-upload")).catch(() => {});
    await cdp.detach().catch(() => {});
  }
}

// Closes the whole Adobe Podcast browser (headless or not). Safe when none is running.
async function closeBrowser(browser) {
  try {
    if (!browser) {
      if (!(await cdpVersion())) return;
      const { chromium } = require("playwright-core");
      browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT, { timeout: 5000 });
    }
    const cdp = await browser.newBrowserCDPSession();
    await cdp.send("Browser.close").catch(() => {});
  } catch (e) { /* already gone */ }
  for (let i = 0; i < 20; i++) { if (!(await cdpVersion())) break; await sleep(250); }
  killOrphans();   // child processes can linger a moment after Browser.close
}

// Minimizes (or restores) every window of a visible browser.
async function setMinimized(browser, page, minimized) {
  try {
    const cdp = await browser.newBrowserCDPSession();
    const targets = (await cdp.send("Target.getTargets")).targetInfos.filter((t) => t.type === "page");
    for (const t of targets) {
      const { windowId } = await cdp.send("Browser.getWindowForTarget", { targetId: t.targetId });
      await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: minimized ? "minimized" : "normal" } });
    }
    if (!minimized && page) await page.bringToFront();
  } catch (e) { /* not fatal */ }
}

module.exports = { connect, launch, closeBrowser, setMinimized, normalUserAgent, setLocalFiles, cdpVersion, PROFILE, PORT, findBrowser };
