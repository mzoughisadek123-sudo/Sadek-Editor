// Shared by run.js (Improve Audio) and transcribe.js (Adobe Podcast transcripts): opens Adobe
// Podcast in the hidden browser and makes sure Sadek is signed in. If Adobe has signed him out, the
// hidden browser is swapped for a real window for a one-time sign-in (he types his own details),
// then minimized again.
"use strict";
const { connect, launch, closeBrowser, setMinimized, normalUserAgent } = require("./browser");

const ENHANCE_URL = "https://podcast.adobe.com/en/enhance";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

// session: from connect(). say: progress reporter. failMsg: the error text when sign-in never happens.
// Resolves { session, page } (the session changes if a visible window had to be opened).
async function openSignedIn(session, say, failMsg) {
  let page = await enhancePage(session.context, session.userAgent);
  // Signed in, the page is ready in 1-2 s; signed out (headless) it stays blank.
  if (await waitSignedIn(page, 20000)) return { session, page };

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
    if (!(await waitForHisSignIn(page, 20000))) {
      const e = new Error(failMsg);
      e.extra = { login: true };
      e.session = session;
      throw e;
    }
  }
  say({ stage: "connect", text: "Signed in. Carrying on in the background" });
  await setMinimized(session.browser, page, true);
  return { session, page };
}

module.exports = { openSignedIn, ENHANCE_URL, sleep };
