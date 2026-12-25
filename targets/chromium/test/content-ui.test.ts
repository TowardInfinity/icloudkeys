// Runs the built content script in plain pages with a stubbed `chrome`, to check what the page
// can and can't make it do: the dropdown acts only on trusted input, saves are captured on
// submit, and fills from anything but our background are refused.

import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const CONTENT = fileURLToPath(new URL("../dist/content.js", import.meta.url));

const SHADOW_FIELD = `<script>customElements.define("x-field", class extends HTMLElement {
  connectedCallback() {
    const input = document.createElement("input");
    for (const a of this.getAttributeNames()) input.setAttribute(a, this.getAttribute(a));
    this.attachShadow({ mode: "open" }).append(input);
  }
});</script>`;

const PAGES: Record<string, string> = {
  "/two-logins": `<form onsubmit="event.preventDefault()">
      <input id="user1" name="username" autocomplete="username">
      <input id="pw1" type="password" name="password" autocomplete="current-password"></form>
    <form onsubmit="event.preventDefault()">
      <input id="user2" name="username" autocomplete="username">
      <input id="pw2" type="password" name="password" autocomplete="current-password"></form>`,
  "/login": `<form action="/done" onsubmit="event.preventDefault()">
      <input id="user" name="username" autocomplete="username">
      <input id="pw" type="password" name="password" autocomplete="current-password">
      <button id="go" type="submit">Sign in</button></form>`,
  "/signup": `<form onsubmit="event.preventDefault()">
      <input id="email" type="email" name="email" autocomplete="email">
      <input id="pw" type="password" name="new" autocomplete="new-password">
      <input id="pw2" type="password" name="confirm" autocomplete="new-password">
      <button id="go" type="submit">Create account</button></form>`,
  // each field in its own shadow root and no real form, as on reddit.com
  "/shadow-login": `${SHADOW_FIELD}
    <x-field name="username" autocomplete="username webauthn"></x-field>
    <x-field name="password" type="password" autocomplete="current-password"></x-field>
    <button id="go" type="button">Log In</button>`,
  "/shadow-signup": `${SHADOW_FIELD}
    <x-field name="pw1" type="password" autocomplete="new-password"></x-field>
    <x-field name="pw2" type="password" autocomplete="new-password"></x-field>`,
  "/shadow-beside-signup": `${SHADOW_FIELD}
    <form><x-field name="username" autocomplete="username"></x-field></form>
    <form><x-field name="newpw" type="password" autocomplete="new-password"></x-field></form>`,
  "/two-step-beside-signup": `<form id="a" onsubmit="event.preventDefault()">
      <input id="user" name="username" autocomplete="username"><button>Next</button></form>
    <form id="b" onsubmit="event.preventDefault()">
      <input id="email" type="email" name="email" autocomplete="email">
      <input id="newpw" type="password" name="new" autocomplete="new-password"></form>`,
  "/two-step-decoy-password": `<form onsubmit="event.preventDefault()">
      <input id="user" name="identifier" autocomplete="username">
      <input id="hint" type="password" name="hiddenPassword" tabindex="-1" aria-hidden="true" style="position:absolute;opacity:0;width:0;height:0">
      <button>Next</button></form>`,
  "/v3/signin/identifier": `<title>Sign in - Google Accounts</title><form onsubmit="event.preventDefault()">
      <input id="user" name="identifier" autocomplete="username webauthn" aria-label="Email or phone">
      <input type="password" name="hiddenPassword" tabindex="-1" aria-hidden="true" style="display:none">
      <button type="button">Create account</button><button type="button">Next</button></form>`,
  "/paste-boxes": `<div style="display:flex">${[0, 1, 2, 3].map((i) => `<input id="p${i}" type="number" autocomplete="${i ? "off" : "one-time-code"}" aria-label="Please enter OTP character ${i + 1}" style="width:62px">`).join("")}</div>
    <script>
      window.__pastes = 0;
      const boxes = [...document.querySelectorAll("input")];
      boxes.forEach((box, at) => box.addEventListener("paste", (e) => {
        e.preventDefault();
        window.__pastes++;
        const text = e.clipboardData.getData("text/plain").slice(0, boxes.length - at).split("");
        for (let i = at; i < boxes.length && text.length; i++) boxes[i].value = text.shift();
      }));
    </script>`,
  "/apple-login": `<form onsubmit="event.preventDefault()"><input id="user" name="username" autocomplete="username">
      <input id="pw" type="password" name="password" autocomplete="current-password"><button>Sign in</button></form>
    <button id="apple" onclick="window.__appleClicks = (window.__appleClicks ?? 0) + 1">Sign in with Apple</button>`,
  "/email-login": `<form onsubmit="event.preventDefault()"><input id="email" type="email" name="email" autocomplete="username">
      <input id="pw" type="password" name="password" autocomplete="current-password"><button>Sign in</button></form>`,
  "/plain-email": `<form onsubmit="event.preventDefault()"><input id="email" type="email" autocomplete="username"><button>Next</button></form>`,
  "/split-code": `<title>Enter verification code</title><form onsubmit="event.preventDefault()"><div style="display:flex;gap:8px"><input id="b0" name="code_0" type="text" autocomplete="one-time-code" aria-label="Enter verification code character 1 of 6" style="width:60px;box-sizing:border-box"><input id="b1" name="code_1" type="text" autocomplete="one-time-code" aria-label="Enter verification code character 2 of 6" style="width:60px;box-sizing:border-box"><input id="b2" name="code_2" type="text" autocomplete="one-time-code" aria-label="Enter verification code character 3 of 6" style="width:60px;box-sizing:border-box"><input id="b3" name="code_3" type="text" autocomplete="one-time-code" aria-label="Enter verification code character 4 of 6" style="width:60px;box-sizing:border-box"><input id="b4" name="code_4" type="text" autocomplete="one-time-code" aria-label="Enter verification code character 5 of 6" style="width:60px;box-sizing:border-box"><input id="b5" name="code_5" type="text" autocomplete="one-time-code" aria-label="Enter verification code character 6 of 6" style="width:60px;box-sizing:border-box"></div></form>`,
  "/code-field": `<title>Sign in</title><input id="c" type="tel" name="totpPin" autocomplete="off" aria-label="Enter code" pattern="[0-9 ]*">`,
  "/shown-account": `<div data-profile-identifier>bob@example.com</div><form onsubmit="event.preventDefault()"><input id="pw" type="password" autocomplete="current-password"></form>`,
  "/shown-unknown": `<div data-profile-identifier>nobody@example.com</div><form onsubmit="event.preventDefault()"><input id="pw" type="password" autocomplete="current-password"></form>`,
  "/id-step": `<title>Sign in</title><form onsubmit="event.preventDefault()"><input id="user" autocomplete="username"><button id="next">Next</button></form>`,
  "/closed-shadow": `<x-login id="host" style="display:block;width:300px"></x-login><script>
      const host = document.getElementById("host");
      host.__closed = host.attachShadow({ mode: "closed" });
      host.__closed.innerHTML = '<input id="user" name="username" autocomplete="username" style="width:280px"><input id="pw" type="password" style="width:280px"><button id="go" style="display:block;width:280px;height:30px">Sign in</button>';
      </script>`,
  "/signin/scenes": `<title>Sign in</title><div id="app"><input id="user" name="identifier" autocomplete="username webauthn"></div>
      <button type="button" id="next" onclick="next()">Next</button><script>
      const scenes = ['<input id="ca" name="ca" aria-label="Type the text you hear or see">',
        '<input id="pw" type="password" name="Passwd" autocomplete="current-password">',
        '<input id="totpPin" type="tel" name="totpPin" autocomplete="off" aria-label="Enter code" pattern="[0-9 ]*">'];
      function next() { document.getElementById("app").innerHTML = scenes.shift(); document.querySelector("#app input").focus(); }
      </script>`,
  "/button": `<form onsubmit="event.preventDefault()">
      <input id="user" name="username" autocomplete="username">
      <input id="pw" type="password" name="password" autocomplete="current-password"></form>
    <button id="other" style="position:absolute;top:300px;left:400px" onclick="window.__clicked=(window.__clicked||0)+1">Other</button>`,
  "/checkout": `<form onsubmit="event.preventDefault()">
      <input id="email" type="email" name="email" autocomplete="email">
      <input name="address" autocomplete="street-address"><input name="zip" autocomplete="postal-code">
      <button type="submit">Place order</button></form>`,
  "/formless": `<div><input id="user" autocomplete="username"><input id="pw" type="password" autocomplete="current-password">
      <button id="go" type="button">Continue</button></div>`,
  "/modal": `<dialog id="d"><form onsubmit="event.preventDefault()">
      <input id="user" autocomplete="username"><input id="pw" type="password" autocomplete="current-password">
      </form></dialog><script>d.showModal()</script>`,
  "/prefocused": `<form onsubmit="event.preventDefault()"><input id="user" autocomplete="username">
      <input id="pw" type="password" autocomplete="current-password"></form><script>user.focus()</script>`,
  "/framed": `<p>outer</p><iframe src="/inner" style="position:absolute;top:300px;left:50px;width:400px;height:120px;border:0"></iframe>`,
  "/inner": `<form onsubmit="event.preventDefault()"><input id="user" autocomplete="username">
      <input id="pw" type="password" autocomplete="current-password"></form>`,
  "/tall": `<form onsubmit="event.preventDefault()" style="margin-top:200px"><input id="user" autocomplete="username">
      <input id="pw" type="password" autocomplete="current-password"></form><div style="height:3000px"></div>`,
  "/fixed-bar": `<form onsubmit="event.preventDefault()" style="position:fixed;top:20px;left:20px"><input id="user" autocomplete="username">
      <input id="pw" type="password" autocomplete="current-password"></form><div style="height:3000px"></div>`,
  // the list's shadow root opened, so a test can read its scroll position
  "/many": `<script>const attach = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function (o) { return (this.__root = attach.call(this, { ...o, mode: "open" })); };
      window.__logins = Array.from({ length: 12 }, (_, i) => ({ username: "user" + i, sites: ["example.com"] }));</script>
      <form onsubmit="event.preventDefault()"><input id="user" autocomplete="username">
      <input id="pw" type="password" autocomplete="current-password"></form>`,
  "/otp": `<form onsubmit="event.preventDefault()"><input id="code" autocomplete="one-time-code" inputmode="numeric"></form>`,
};

// The stub answers the content script's requests and records them; `deliver` plays the
// background sending a fill down to the page.
const STUB = `(() => {
  const listeners = [];
  window.__sent = [];
  window.__reply = { status: { state: "unlocked", hasChallenge: false, canFillCodes: true, canOpenNewPassword: false, canHideEmail: true } };
  globalThis.chrome = { dom: { openOrClosedShadowRoot: (el) => el.shadowRoot ?? el.__closed ?? null }, runtime: {
    id: "ext",
    sendMessage: async (msg) => {
      window.__sent.push(msg);
      // logins ride along on every reply, so only the content script's own gating keeps them off a field
      const base = { ok: true, ...window.__reply, logins: window.__logins ?? [{ username: "alice", sites: ["example.com"] }, { username: "bob@example.com", sites: ["www.example.com"] }] };
      if (msg.type === "inlinePick") window.__picked = msg.username || undefined;
      if (msg.type === "inlineLogins" && window.__picked) return { ...base, picked: window.__picked };
      if (msg.type === "inlineCodes") return { ...base, picked: window.__picked, codes: window.__codes ?? (window.__noCodes ? [] : [{ id: 0, source: "sms", username: "", domain: location.hostname }]) };
      if (msg.type === "hmeAddresses" && window.__addressDelay) await new Promise((r) => setTimeout(r, window.__addressDelay));
      if (msg.type === "hmeAddresses") return { ...base, addresses: window.__addresses ?? [] };
      if (msg.type === "hmeGenerate" && window.__hmeDelay) await new Promise((r) => setTimeout(r, window.__hmeDelay));
      if (msg.type === "hmeGenerate" && window.__hmeFail) return { ...base, ok: false, error: "wait a moment" };
      // like the router, reserve hands out the address last shown, never a refused one
      if (msg.type === "hmeGenerate") return { ...base, address: (window.__shown = "x" + window.__sent.filter((m) => m.type === "hmeGenerate").length + "@icloud.com") };
      if (msg.type === "hmeReserve") return { ...base, address: window.__shown };
      return base;
    },
    onMessage: { addListener: (fn) => listeners.push(fn) },
  } };
  // stored settings come in the URL hash, so they're there before the content script asks
  const stored = location.hash ? JSON.parse(decodeURIComponent(location.hash.slice(1))) : {};
  const changed = [];
  chrome.storage = {
    local: { get: async () => ({ ...stored }), set: async () => {} },
    onChanged: { addListener: (fn) => changed.push(fn) },
  };
  window.__setSettings = (patch) => {
    Object.assign(stored, patch);
    const changes = Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, { newValue: v }]));
    for (const fn of changed) fn(changes, "local");
  };
  window.__deliver = (msg, sender) => new Promise((r) => { for (const fn of listeners) fn(msg, sender, r); });
})();`;

let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  const script = await readFile(CONTENT, "utf8");
  server = createServer((req, res) => {
    const body = PAGES[req.url ?? ""] ?? "";
    res
      .writeHead(200, { "content-type": "text/html" })
      .end(`<!doctype html><body>${body}<script>${STUB}</script><script>${script}</script>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  server?.close();
});

async function open(path: string): Promise<Page> {
  const page = await browser.newPage();
  await page.goto(base + path);
  return page;
}

const sent = (page: Page) =>
  page.evaluate(() => (window as any).__sent as { type: string; [k: string]: unknown }[]);
const dropdownShown = (page: Page) =>
  page.evaluate(() => !!document.querySelector("icloudkeys-suggestions"));
const fills = async (page: Page) => (await sent(page)).filter((m) => m.type === "inlineFill");
/** The middle of the first row under the header, in page coordinates. */
const firstRow = (page: Page) =>
  page.evaluate(() => {
    const r = document.querySelector("icloudkeys-suggestions")!.getBoundingClientRect();
    return { x: r.left + 60, y: r.top + 26 + 22 };
  });
const hostAt = (page: Page, p: { x: number; y: number }) =>
  page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.localName, p);

describe("dropdown", () => {
  it("offers logins on focus and fills the picked one by keyboard", async () => {
    const page = await open("/login");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect((await sent(page)).filter((m) => m.type === "inlineFill")).toEqual([
      { type: "inlineFill", username: "alice" },
    ]);
    expect(await dropdownShown(page)).toBe(false);
    await page.close();
  });

  it("ignores keys a page script synthesizes", async () => {
    const page = await open("/login");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.evaluate(() => {
      const pw = document.querySelector("#pw")!;
      for (const key of ["ArrowDown", "Enter"])
        pw.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
    expect((await sent(page)).some((m) => m.type === "inlineFill")).toBe(false);
    await page.close();
  });

  it("offers to unlock while locked, without listing anything", async () => {
    const page = await open("/login");
    await page.evaluate(() => ((window as any).__reply.status.state = "needs_pin"));
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect((await sent(page)).map((m) => m.type)).toContain("openPopup");
    expect((await sent(page)).some((m) => m.type === "inlineFill")).toBe(false);
    await page.close();
  });

  it("generates a password into both new-password fields and saves it on submit", async () => {
    const page = await open("/signup");
    await page.fill("#email", "me@example.com");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    const [a, b] = await page.evaluate(() =>
      ["#pw", "#pw2"].map((s) => (document.querySelector(s) as HTMLInputElement).value),
    );
    expect(a).toMatch(/^[a-zA-Z0-9]{6}-[a-zA-Z0-9]{6}-[a-zA-Z0-9]{6}$/);
    expect(b).toBe(a);
    await page.click("#go");
    const saves = (await sent(page)).filter((m) => m.type === "offerSave");
    expect(saves).toEqual([
      {
        type: "offerSave",
        username: "me@example.com",
        password: a,
        isNew: true,
        afterSignIn: false,
      },
    ]);
    await page.close();
  });

  describe("a Hide My Email address already made for this site", () => {
    const rowText = (page: any) =>
      page.evaluate(() =>
        [
          ...(document.querySelector("icloudkeys-suggestions") as any).__root.querySelectorAll(
            ".row",
          ),
        ].map((r: any) => r.textContent),
      );
    const has = (page: any, addresses: string[], delay = 0) =>
      page.evaluate(
        ([a, d]: [string[], number]) => {
          Object.assign(window as any, { __addresses: a, __addressDelay: d });
          // stays closed to the page; this only lets the test read the rows
          const attach = Element.prototype.attachShadow;
          Element.prototype.attachShadow = function (o) {
            return ((this as any).__root = attach.call(this, o));
          };
        },
        [addresses, delay],
      );

    it("comes first on a sign-up field, fills on a pick, and creates nothing", async () => {
      const page = await open("/signup");
      await has(page, ["made@icloud.com"]);
      await page.click("#email");
      await expect.poll(async () => (await rowText(page))[0]).toContain("made@icloud.com");
      expect((await rowText(page)).join()).toContain("Create a new iCloud address");
      expect(await page.inputValue("#email")).toBe("");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await expect.poll(() => page.inputValue("#email")).toBe("made@icloud.com");
      const types = (await sent(page)).map((m) => m.type);
      expect(types).not.toContain("hmeGenerate");
      expect(types).not.toContain("hmeReserve");
      await page.close();
    });

    it("needs a real pick, so the page never gets the address by focus alone", async () => {
      const page = await open("/signup");
      await has(page, ["made@icloud.com"]);
      await page.click("#email");
      await expect.poll(async () => (await rowText(page))[0]).toContain("made@icloud.com");
      const seen = await page.evaluate(
        () =>
          document.documentElement.outerHTML +
          (document.querySelector("#email") as HTMLInputElement).value,
      );
      expect(seen).not.toContain("made@icloud.com");
      await page.close();
    });

    it("is offered on a sign-in page's email field, below the saved logins", async () => {
      const page = await open("/email-login");
      await has(page, ["made@icloud.com"]);
      await page.click("#email");
      await expect.poll(async () => (await rowText(page)).join()).toContain("made@icloud.com");
      const rows = await rowText(page);
      expect(rows[0]).toContain("alice");
      expect(rows.findIndex((r: string) => r.includes("made@icloud.com"))).toBeGreaterThan(
        rows.findIndex((r: string) => r.includes("bob@example.com")),
      );
      await page.close();
    });

    it("isn't listed twice when a saved login already uses it", async () => {
      const page = await open("/email-login");
      await has(page, ["Bob@example.com"]);
      await page.click("#email");
      await expect.poll(() => dropdownShown(page)).toBe(true);
      await page.waitForTimeout(100);
      expect(
        (await rowText(page)).filter((r: string) => r.toLowerCase().includes("bob@example.com")),
      ).toHaveLength(1);
      await page.close();
    });

    it("is never asked for on a field that doesn't take an email", async () => {
      const page = await open("/login");
      await has(page, ["made@icloud.com"]);
      await page.click("#user");
      await expect.poll(() => dropdownShown(page)).toBe(true);
      await page.click("#pw");
      await expect.poll(() => dropdownShown(page)).toBe(true);
      expect((await sent(page)).map((m) => m.type)).not.toContain("hmeAddresses");
      await page.close();
    });

    it("doesn't hold up the list while iCloud answers, and joins it after", async () => {
      const page = await open("/signup");
      await has(page, ["made@icloud.com"], 500);
      await page.click("#email");
      await expect.poll(() => dropdownShown(page), { timeout: 400 }).toBe(true);
      expect((await rowText(page)).join()).not.toContain("made@icloud.com");
      await expect.poll(async () => (await rowText(page))[0]).toContain("made@icloud.com");
      await page.close();
    });

    it("doesn't reopen a list closed with Escape when the answer comes late", async () => {
      const page = await open("/signup");
      await has(page, ["made@icloud.com"], 300);
      await page.click("#email");
      await expect.poll(() => dropdownShown(page)).toBe(true);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(500);
      expect(await dropdownShown(page)).toBe(false);
      await page.close();
    });

    it("drops a late answer once focus has moved to another field", async () => {
      const page = await open("/signup");
      await has(page, ["made@icloud.com"], 300);
      await page.click("#email");
      await page.click("#pw");
      await page.waitForTimeout(500);
      const shown = await dropdownShown(page);
      if (shown) expect((await rowText(page)).join()).not.toContain("made@icloud.com");
      await page.close();
    });

    it("narrows with what's typed, staying past the saved logins until nothing matches", async () => {
      const page = await open("/email-login");
      await has(page, ["made@icloud.com"]);
      await page.click("#email");
      await expect.poll(async () => (await rowText(page)).join()).toContain("made@icloud.com");
      await page.keyboard.type("ma");
      await expect.poll(async () => (await rowText(page))[0]).toContain("made@icloud.com");
      await page.keyboard.type("x");
      await expect.poll(() => dropdownShown(page)).toBe(false);
      await page.close();
    });
  });

  it("offers a Hide My Email address on a sign-up email field", async () => {
    const page = await open("/signup");
    await page.click("#email");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    // the address is shown first and nothing is created until Use
    await expect.poll(() => dropdownShown(page)).toBe(true);
    expect((await sent(page)).map((m) => m.type)).not.toContain("hmeReserve");
    expect(await page.inputValue("#email")).toBe("");
    // Refresh, then Use the second address
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await sent(page)).filter((m) => m.type === "hmeGenerate").length)
      .toBe(2);
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.inputValue("#email")).toBe("x2@icloud.com");
    expect((await sent(page)).filter((m) => m.type === "hmeReserve")).toEqual([
      { type: "hmeReserve" },
    ]);
    await page.close();
  });

  it("marks a generated password yellow until the user edits it", async () => {
    const page = await open("/signup");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    const bg = (sel: string) => page.$eval(sel, (el) => getComputedStyle(el).backgroundColor);
    await expect.poll(() => bg("#pw")).toBe("rgb(255, 248, 196)");
    expect(await bg("#pw2")).toBe("rgb(255, 248, 196)");
    await page.keyboard.type("x");
    await expect.poll(() => bg("#pw")).not.toBe("rgb(255, 248, 196)");
    await page.close();
  });

  it("says to sign in to iCloud.com instead of hiding the alias row", async () => {
    const page = await open("/signup");
    await page.evaluate(() => {
      const w = window as any;
      Object.assign(w.__reply.status, { canHideEmail: false, hmeNeedsSignIn: true });
      w.__opened = [];
      w.open = (url: string) => void w.__opened.push(url);
    });
    await page.click("#email");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect(await page.evaluate(() => (window as any).__opened)).toEqual([
      "https://www.icloud.com/",
    ]);
    expect((await sent(page)).map((m) => m.type)).not.toContain("hmeCreate");
    expect(await page.inputValue("#email")).toBe("");
    await page.close();
  });

  it("lists codes on a one-time-code field and picks by id", async () => {
    const page = await open("/otp");
    await page.click("#code");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect((await sent(page)).filter((m) => m.type === "inlineFillCode")).toEqual([
      { type: "inlineFillCode", id: 0 },
    ]);
    await page.close();
  });
});

describe("like Safari's list", () => {
  it("filters logins as the user types and closes when none match", async () => {
    const page = await open("/login");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.type("bo");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect(await fills(page)).toEqual([{ type: "inlineFill", username: "bob@example.com" }]);
    await page.click("#user");
    await page.keyboard.type("zzz");
    await expect.poll(() => dropdownShown(page)).toBe(false);
    await page.close();
  });

  it("brings the list back on ArrowDown after Escape", async () => {
    const page = await open("/login");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("Escape");
    expect(await dropdownShown(page)).toBe(false);
    await page.keyboard.press("ArrowDown");
    expect(await dropdownShown(page)).toBe(true);
    await page.close();
  });

  it("ends a login list with Open Passwords App", async () => {
    const page = await open("/login");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect((await sent(page)).map((m) => m.type)).toContain("inlineLaunch");
    expect(await fills(page)).toEqual([]);
    await page.close();
  });

  it("fills on a real click on a row", async () => {
    const page = await open("/login");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    const p = await firstRow(page);
    await page.mouse.click(p.x, p.y);
    expect(await fills(page)).toEqual([{ type: "inlineFill", username: "alice" }]);
    await page.close();
  });

  it("refuses a click on a list the page has faded out", async () => {
    const page = await open("/login");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    const p = await firstRow(page);
    await page.evaluate(() =>
      document
        .querySelector<HTMLElement>("icloudkeys-suggestions")!
        .style.setProperty("opacity", "0.01", "important"),
    );
    await page.mouse.click(p.x, p.y);
    expect(await fills(page)).toEqual([]);
    await page.close();
  });

  it("shows and works over a modal login dialog", async () => {
    const page = await open("/modal");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    const p = await firstRow(page);
    expect(await hostAt(page, p)).toBe("icloudkeys-suggestions");
    await page.mouse.click(p.x, p.y);
    expect(await fills(page)).toEqual([{ type: "inlineFill", username: "alice" }]);
    await page.close();
  });

  it("stays above a popover the page opens later, and closes when a modal takes focus", async () => {
    const page = await open("/login");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    const p = await firstRow(page);
    await page.evaluate(() => {
      const cover = document.createElement("div");
      cover.popover = "manual";
      cover.style.cssText = "inset:0;width:100vw;height:100vh;margin:0;background:red";
      document.body.append(cover);
      cover.showPopover();
    });
    await expect.poll(() => hostAt(page, p)).toBe("icloudkeys-suggestions");
    await page.evaluate(() => {
      const d = document.createElement("dialog");
      document.body.append(d);
      d.showModal();
    });
    await expect.poll(() => dropdownShown(page)).toBe(false);
    await page.close();
  });

  it("puts a key button in a focused login field that toggles the list", async () => {
    const page = await open("/login");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    const key = await page.evaluate(() => {
      const r = document.querySelector("icloudkeys-key")?.getBoundingClientRect();
      return r && { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    expect(key).toBeTruthy();
    await page.mouse.click(key!.x, key!.y);
    expect(await dropdownShown(page)).toBe(false);
    await page.mouse.click(key!.x, key!.y);
    await expect.poll(() => dropdownShown(page)).toBe(true);
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("pw");
    await page.mouse.click(5, 400);
    expect(await page.evaluate(() => !!document.querySelector("icloudkeys-key"))).toBe(false);
    await page.close();
  });

  it("keeps the list and key button away when In-Page AutoFill is off, but still fills from the toolbar", async () => {
    const page = await open(
      "/two-logins#" + encodeURIComponent(JSON.stringify({ inPageAutoFill: false })),
    );
    await page.waitForTimeout(100);
    await page.click("#pw2");
    await page.waitForTimeout(300);
    expect(await dropdownShown(page)).toBe(false);
    expect(await page.evaluate(() => !!document.querySelector("icloudkeys-key"))).toBe(false);
    await page.keyboard.press("ArrowDown");
    expect(await dropdownShown(page)).toBe(false);
    expect((await sent(page)).some((m) => m.type === "inlineLogins")).toBe(false);
    const res = await page.evaluate(() =>
      (window as any).__deliver(
        { type: "fill", expectedHost: "127.0.0.1", username: "alice", password: "hunter2" },
        { id: "ext" },
      ),
    );
    expect(res).toEqual({ filled: true });
    // into the form the user focused, not the first one on the page
    expect([await page.inputValue("#pw1"), await page.inputValue("#pw2")]).toEqual(["", "hunter2"]);
    await page.close();
  });

  it("closes an open list when In-Page AutoFill is turned off", async () => {
    const page = await open("/login");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.evaluate(() => (window as any).__setSettings({ inPageAutoFill: false }));
    await expect.poll(() => dropdownShown(page)).toBe(false);
    expect(await page.evaluate(() => !!document.querySelector("icloudkeys-key"))).toBe(false);
    await page.close();
  });

  it("leaves the key button out when it is turned off", async () => {
    const page = await open("/login#" + encodeURIComponent(JSON.stringify({ keyButton: false })));
    await page.waitForTimeout(100);
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    expect(await page.evaluate(() => !!document.querySelector("icloudkeys-key"))).toBe(false);
    await page.close();
  });

  it("stays out of the way of a field we just filled, until asked", async () => {
    const page = await open("/login");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.evaluate(() =>
      (window as any).__deliver(
        { type: "fill", expectedHost: "127.0.0.1", username: "alice", password: "hunter2" },
        { id: "ext" },
      ),
    );
    // focus coming back to a filled field, as when the toolbar popup closes after a fill
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await page.focus("#pw");
    await page.waitForTimeout(300);
    expect(await dropdownShown(page)).toBe(false);
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("Escape");
    await page.click("#user");
    await page.waitForTimeout(300);
    expect(await dropdownShown(page)).toBe(false);
    // emptying it asks again
    await page.fill("#user", "");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.close();
  });

  it("offers on a field focused before the script loaded", async () => {
    const page = await open("/prefocused");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.close();
  });

  it("draws a same-origin iframe's list in the top page, under the field", async () => {
    const page = await open("/framed");
    await page.frameLocator("iframe").locator("#user").click();
    await expect.poll(() => dropdownShown(page)).toBe(true);
    const top = await page.evaluate(
      () => document.querySelector("icloudkeys-suggestions")!.getBoundingClientRect().top,
    );
    expect(top).toBeGreaterThan(300);
    await page.close();
  });
});

describe("not a login", () => {
  it("never offers a login on a checkout email field", async () => {
    const page = await open("/checkout");
    await page.click("#email");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await page.click("#email");
    }
    const types = (await sent(page)).map((m) => m.type);
    expect(types).not.toContain("inlineFill");
    expect(types).not.toContain("inlineLogins");
    expect(types).not.toContain("inlineLaunch");
    await page.close();
  });

  it("offers no alias without an iCloud+ session", async () => {
    const page = await open("/checkout");
    await page.evaluate(() => ((window as any).__reply.status.canHideEmail = false));
    await page.click("#email");
    await page.waitForTimeout(200);
    expect(await dropdownShown(page)).toBe(false);
    await page.close();
  });

  it("offers no generated password while locked, since it couldn't be saved", async () => {
    const page = await open("/signup");
    await page.evaluate(() => ((window as any).__reply.status.state = "needs_pin"));
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await page.click("#pw");
    }
    expect(await page.inputValue("#pw")).toBe("");
    await page.close();
  });
});

describe("saving", () => {
  it("offers a formless login submitted with Enter while the dropdown is open", async () => {
    const page = await open("/formless");
    await page.fill("#user", "carol");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.type("typed");
    await page.keyboard.press("Enter");
    expect((await sent(page)).filter((m) => m.type === "offerSave")).toEqual([
      { type: "offerSave", username: "carol", password: "typed", isNew: false, afterSignIn: true },
    ]);
    await page.close();
  });

  it("offers a typed login once per submit burst", async () => {
    const page = await open("/login");
    await page.fill("#user", "bob");
    await page.fill("#pw", "typed-pw");
    await page.keyboard.press("Escape");
    await page.click("#go");
    await page.press("#pw", "Enter");
    expect((await sent(page)).filter((m) => m.type === "offerSave")).toEqual([
      { type: "offerSave", username: "bob", password: "typed-pw", isNew: false, afterSignIn: true },
    ]);
    await page.close();
  });

  const outcomes = async (page: Page) =>
    (await sent(page)).filter((m) => m.type === "signInOutcome").map((m) => m.ok);
  const submitTyped = async (page: Page) => {
    await page.fill("#user", "bob");
    await page.fill("#pw", "typed-pw");
    await page.keyboard.press("Escape");
    await page.click("#go");
  };

  it("reports a typed sign-in as working once the login form goes away", async () => {
    const page = await open("/login");
    await submitTyped(page);
    await page.waitForTimeout(600);
    expect(await outcomes(page)).toEqual([]);
    await page.evaluate(() => document.querySelector("form")!.remove());
    await expect.poll(() => outcomes(page), { timeout: 4_000 }).toEqual([true]);
    await page.close();
  });

  it("doesn't take a form that drops out and comes back for a sign-in that worked", async () => {
    const page = await open("/login");
    await submitTyped(page);
    await page.evaluate(() => {
      const form = document.querySelector("form")!;
      const parent = form.parentNode!;
      form.remove();
      setTimeout(() => parent.prepend(form), 400);
    });
    await page.waitForTimeout(2_000);
    expect(await outcomes(page)).toEqual([]);
    await page.close();
  });

  it("offers a typed new password at once", async () => {
    const page = await open("/signup");
    await page.fill("#email", "me@example.com");
    await page.fill("#pw", "typed-new");
    await page.fill("#pw2", "typed-new");
    await page.keyboard.press("Escape");
    await page.click("#go");
    expect((await sent(page)).filter((m) => m.type === "offerSave")).toEqual([
      {
        type: "offerSave",
        username: "me@example.com",
        password: "typed-new",
        isNew: true,
        afterSignIn: false,
      },
    ]);
    await page.close();
  });

  it("offers again when a failed sign-in is retried with the same password", async () => {
    const page = await open("/login");
    await submitTyped(page);
    await page.fill("#pw", "");
    await page.type("#pw", "typed-pw");
    await expect.poll(() => outcomes(page)).toEqual([false]);
    await page.click("#go");
    expect((await sent(page)).filter((m) => m.type === "offerSave")).toHaveLength(2);
    await page.close();
  });

  it("reports a failed sign-in when the password is typed again", async () => {
    const page = await open("/login");
    await submitTyped(page);
    await page.fill("#pw", "");
    await page.type("#pw", "x");
    await expect.poll(() => outcomes(page)).toEqual([false]);
    await page.close();
  });

  it("reports a failed sign-in when the login form stays up", async () => {
    const page = await open("/login");
    await submitTyped(page);
    await expect.poll(() => outcomes(page), { timeout: 10_000 }).toEqual([false]);
    await page.close();
  }, 15_000);

  it("tells the background whether a newly loaded page still shows a login", async () => {
    const check = (page: Page) =>
      page.evaluate(() => (window as any).__deliver({ type: "signInCheck" }, { id: "ext" }));
    const login = await open("/login");
    expect(await check(login)).toMatchObject({ loginShown: true });
    await login.close();
    const otp = await open("/otp");
    expect(await check(otp)).toMatchObject({ loginShown: false });
    await otp.close();
  });

  it("doesn't offer a login it just filled", async () => {
    const page = await open("/login");
    await page.click("#pw");
    const res = await page.evaluate(() =>
      (window as any).__deliver(
        { type: "fill", expectedHost: "127.0.0.1", username: "alice", password: "hunter2" },
        { id: "ext" },
      ),
    );
    expect(res).toEqual({ filled: true });
    await page.click("#go");
    expect((await sent(page)).some((m) => m.type === "offerSave")).toBe(false);
    await page.close();
  });
});

describe("fills from outside", () => {
  it("refuses a fill from another extension or a tab", async () => {
    const page = await open("/login");
    const msg = { type: "fill", expectedHost: "127.0.0.1", username: "a", password: "b" };
    const results = await page.evaluate(
      (msg) =>
        Promise.all([
          (window as any).__deliver(msg, { id: "other" }),
          (window as any).__deliver(msg, { id: "ext", tab: { id: 1 } }),
        ]),
      msg,
    );
    expect(results).toEqual([
      { filled: false, error: "forbidden" },
      { filled: false, error: "forbidden" },
    ]);
    expect(await page.inputValue("#pw")).toBe("");
    await page.close();
  });

  it("fills a code into the focused field", async () => {
    const page = await open("/otp");
    await page.click("#code");
    const res = await page.evaluate(() =>
      (window as any).__deliver(
        { type: "fillCode", expectedHost: "127.0.0.1", code: "123456" },
        { id: "ext" },
      ),
    );
    expect(res).toEqual({ filled: true });
    expect(await page.inputValue("#code")).toBe("123456");
    await page.close();
  });
});

// Bugs found by review; each test failed before its fix.
describe("regressions", () => {
  const pickStrong = async (page: Page) => {
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
  };
  const bg = (page: Page, sel: string) =>
    page.$eval(sel, (el) => getComputedStyle(el).backgroundColor);

  it("puts the user name in at once, before the helper answers with the password", async () => {
    const page = await open("/login");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    // the stub never delivers the fill, as a helper still looking up the password wouldn't
    expect([await page.inputValue("#user"), await page.inputValue("#pw")]).toEqual(["alice", ""]);
    await page.close();
  });

  it("puts no user name into a password field ahead of the fill", async () => {
    const page = await open("/login");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect([await page.inputValue("#user"), await page.inputValue("#pw")]).toEqual(["", ""]);
    await page.close();
  });

  it("offers Use Complex Password second, and fills it", async () => {
    const page = await open("/signup");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    const pw = await page.inputValue("#pw");
    expect(pw).toMatch(
      /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!#$%&*+\-=?@^_])[a-zA-Z0-9!#$%&*+\-=?@^_]{20}$/,
    );
    expect(await page.inputValue("#pw2")).toBe(pw);
    await page.close();
  });

  it("Enter on Use Strong Password doesn't offer to save before any submit", async () => {
    const page = await open("/signup");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await pickStrong(page);
    await page.waitForTimeout(200);
    expect((await sent(page)).some((m) => m.type === "offerSave")).toBe(false);
    await page.close();
  });

  it("a second strong password still clears its highlight on edit", async () => {
    const page = await open("/signup");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await pickStrong(page);
    await expect.poll(() => bg(page, "#pw")).toBe("rgb(255, 248, 196)");
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await pickStrong(page);
    await page.keyboard.type("x");
    expect(await bg(page, "#pw")).not.toBe("rgb(255, 248, 196)");
    await page.close();
  });

  it("closes the list when the page removes the field long after focus", async () => {
    const page = await open("/login");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.waitForTimeout(5_500);
    await page.evaluate(() => document.querySelector("form")!.remove());
    await expect.poll(() => dropdownShown(page)).toBe(false);
    await page.close();
  }, 15_000);

  it("keeps the key button on a field that moves", async () => {
    const page = await open("/login");
    await page.click("#pw");
    await page.evaluate(
      () => ((document.querySelector("#pw") as HTMLElement).style.marginTop = "200px"),
    );
    await expect
      .poll(() =>
        page.evaluate(() => {
          const k = document.querySelector("icloudkeys-key")!.getBoundingClientRect();
          const f = document.querySelector("#pw")!.getBoundingClientRect();
          return Math.abs(k.top + k.height / 2 - (f.top + f.height / 2)) < 2;
        }),
      )
      .toBe(true);
    await page.close();
  });

  // read in the same task as the scroll, before any scroll event could let script move them
  const gapsAfterScroll = (page: Page) =>
    page.evaluate(() => {
      const gaps = () => {
        const f = document.querySelector("#pw")!.getBoundingClientRect();
        const l = document.querySelector("icloudkeys-suggestions")!.getBoundingClientRect();
        const k = document.querySelector("icloudkeys-key")!.getBoundingClientRect();
        return [Math.round(l.top - f.bottom), Math.round(k.top - f.top)];
      };
      const before = gaps();
      window.scrollBy(0, 150);
      return [before, gaps()];
    });

  it("keeps the list where the user scrolled it while it follows the field", async () => {
    const page = await open("/many");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    const rows = () =>
      page.evaluate(
        () =>
          (document.querySelector("icloudkeys-suggestions") as any).__root.querySelector(".rows")
            .scrollTop,
      );
    const r = await page.evaluate(() =>
      document.querySelector("icloudkeys-suggestions")!.getBoundingClientRect(),
    );
    await page.mouse.move(r.left + 60, r.top + 100);
    await page.mouse.wheel(0, 120);
    await expect.poll(rows).toBeGreaterThan(0);
    const scrolled = await rows();
    // a few rounds of the 100ms tracker
    await page.waitForTimeout(400);
    expect(await rows()).toBe(scrolled);
    await page.close();
  });

  it("scrolls the list and key button with the page, not a frame behind it", async () => {
    const page = await open("/tall");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    const [before, after] = await gapsAfterScroll(page);
    expect(after).toEqual(before);
    await page.close();
  });

  it("keeps the list on a field in a fixed bar while the page scrolls", async () => {
    const page = await open("/fixed-bar");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    const [before, after] = await gapsAfterScroll(page);
    expect(after).toEqual(before);
    await page.close();
  });

  describe("fields in separate shadow roots", () => {
    const fill = (page: Page) =>
      page.evaluate(() =>
        (window as any).__deliver(
          { type: "fill", expectedHost: "127.0.0.1", username: "alice", password: "hunter2" },
          { id: "ext" },
        ),
      );
    const values = (page: Page, ...names: string[]) =>
      Promise.all(names.map((n) => page.inputValue(`input[name="${n}"]`)));

    it("fills both when the user name is picked", async () => {
      const page = await open("/shadow-login");
      await page.click('input[name="username"]');
      expect(await fill(page)).toEqual({ filled: true });
      expect(await values(page, "username", "password")).toEqual(["alice", "hunter2"]);
      await page.close();
    });

    it("fills both when the password is picked", async () => {
      const page = await open("/shadow-login");
      await page.click('input[name="password"]');
      await fill(page);
      expect(await values(page, "username", "password")).toEqual(["alice", "hunter2"]);
      await page.close();
    });

    it("fills both from the popup, with no field picked", async () => {
      const page = await open("/shadow-login");
      await fill(page);
      expect(await values(page, "username", "password")).toEqual(["alice", "hunter2"]);
      await page.close();
    });

    it("offers to save a login typed into them", async () => {
      const page = await open("/shadow-login");
      await page.fill('input[name="username"]', "carol");
      await page.fill('input[name="password"]', "typed");
      await page.click("#go");
      expect((await sent(page)).filter((m) => m.type === "offerSave")).toEqual([
        {
          type: "offerSave",
          username: "carol",
          password: "typed",
          isNew: false,
          afterSignIn: true,
        },
      ]);
      await page.close();
    });

    it("doesn't count a sign-in as working while the password field is still up", async () => {
      const page = await open("/shadow-login");
      await page.fill('input[name="username"]', "carol");
      await page.fill('input[name="password"]', "typed");
      await page.click("#go");
      await page.waitForTimeout(2_200);
      expect((await sent(page)).filter((m) => m.type === "signInOutcome" && m.ok)).toEqual([]);
      await page.close();
    });

    it("puts a generated password into the confirm field too", async () => {
      const page = await open("/shadow-signup");
      await page.click('input[name="pw1"]');
      await expect.poll(() => dropdownShown(page)).toBe(true);
      await page.mouse.click(...(Object.values(await firstRow(page)) as [number, number]));
      const [a, b] = await values(page, "pw1", "pw2");
      expect(a).not.toBe("");
      expect(b).toBe(a);
      await page.close();
    });

    it("stays inside the form around the field's shadow host", async () => {
      const page = await open("/shadow-beside-signup");
      await page.click('input[name="username"]');
      await fill(page);
      expect(await values(page, "username", "newpw")).toEqual(["alice", ""]);
      await page.close();
    });
  });

  it("doesn't ask for the password on a two-step login's first page, so Touch ID comes once", async () => {
    const page = await open("/two-step-beside-signup");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.mouse.click(...(Object.values(await firstRow(page)) as [number, number]));
    expect(await page.inputValue("#user")).toBe("alice");
    expect(await fills(page)).toEqual([]);
    await page.close();
  });

  it("doesn't ask for the password when the only password field is a zero-size decoy", async () => {
    const page = await open("/two-step-decoy-password");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.mouse.click(...(Object.values(await firstRow(page)) as [number, number]));
    expect(await page.inputValue("#user")).toBe("alice");
    expect(await fills(page)).toEqual([]);
    await page.close();
  });

  it("offers saved logins and no new address on a sign-in page with a Create account button", async () => {
    const page = await open("/v3/signin/identifier");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect(await page.inputValue("#user")).toBe("alice");
    expect((await sent(page)).map((m) => m.type)).not.toContain("hmeGenerate");
    await page.close();
  });

  it("lists saved logins above Hide My Email when the page doesn't say what it is", async () => {
    const page = await open("/plain-email");
    await page.click("#email");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect(await page.inputValue("#email")).toBe("alice");
    await page.close();
  });

  it("still offers Hide My Email below the logins on such a page", async () => {
    const page = await open("/plain-email");
    await page.click("#email");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await sent(page)).map((m) => m.type)).toContain("hmeGenerate");
    await page.close();
  });

  it("puts Hide My Email first on such a page with no saved login", async () => {
    const page = await open("/plain-email");
    await page.evaluate(() => ((window as any).__logins = []));
    await page.click("#email");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await sent(page)).map((m) => m.type)).toContain("hmeGenerate");
    await page.close();
  });

  it("offers the right thing at each scene of an id-only login: id, captcha, password, code", async () => {
    const page = await open("/signin/scenes");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect(await page.inputValue("#user")).toBe("alice");
    expect(await fills(page)).toEqual([]);

    await page.click("#next");
    await expect.poll(() => page.evaluate(() => !!document.querySelector("#ca"))).toBe(true);
    await page.waitForTimeout(150);
    expect(await dropdownShown(page)).toBe(false);

    await page.click("#next");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect(await fills(page)).toEqual([{ type: "inlineFill", username: "alice" }]);

    await page.click("#next");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect((await sent(page)).filter((m) => m.type === "inlineFillCode")).toEqual([
      { type: "inlineFillCode", id: 0 },
    ]);
    await page.close();
  });

  const pickFirstThenNext = async (page: Page, user: string) => {
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect(await page.inputValue("#user")).toBe(user);
    await page.evaluate(() => (window as any).next());
    await page.evaluate(() => (window as any).next());
    await expect.poll(() => dropdownShown(page)).toBe(true);
  };

  it("offers only the account picked on the first page at the password step", async () => {
    const page = await open("/signin/scenes");
    await pickFirstThenNext(page, "alice");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect(await fills(page)).toEqual([{ type: "inlineFill", username: "alice" }]);
    await page.close();
  });

  it("never fills the password step without a pick", async () => {
    const page = await open("/signin/scenes");
    await pickFirstThenNext(page, "alice");
    await page.waitForTimeout(200);
    expect(await fills(page)).toEqual([]);
    await page.close();
  });

  it("reaches the other accounts from the password step", async () => {
    const page = await open("/signin/scenes");
    await pickFirstThenNext(page, "alice");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    expect(await fills(page)).toEqual([]);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect(await fills(page)).toEqual([{ type: "inlineFill", username: "bob@example.com" }]);
    await page.close();
  });

  it("forgets the pick when the user edits the id", async () => {
    const page = await open("/signin/scenes");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.click("#user");
    await page.keyboard.type("x");
    await expect
      .poll(async () => (await sent(page)).filter((m) => m.type === "inlinePick").at(-1))
      .toEqual({ type: "inlinePick", username: "" });
    await page.close();
  });

  const codeRows = [
    { id: 0, source: "sms", username: "", domain: "example.com" },
    { id: 1, source: "totp", username: "alice", domain: "example.com" },
    { id: 2, source: "totp", username: "bob@example.com", domain: "example.com" },
  ];
  const openCodes = async (codes: typeof codeRows, picked?: string) => {
    const page = await open("/code-field");
    await page.evaluate(([c, p]) => Object.assign(window as any, { __codes: c, __picked: p }), [
      codes,
      picked,
    ] as const);
    await page.click("#c");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    return page;
  };
  const choose = async (page: Page, downs: number) => {
    for (let i = 0; i < downs; i++) await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
  };
  const codeFills = async (page: Page) =>
    (await sent(page)).filter((m) => m.type === "inlineFillCode");

  it("offers the picked account's code and messages, not another account's", async () => {
    const page = await openCodes(codeRows, "alice");
    await choose(page, 2);
    expect(await codeFills(page)).toEqual([{ type: "inlineFillCode", id: 1 }]);
    await page.close();
  });

  it("reaches another account's code through Other Accounts", async () => {
    const page = await openCodes(codeRows, "alice");
    await choose(page, 3);
    await expect.poll(() => dropdownShown(page)).toBe(true);
    expect(await codeFills(page)).toEqual([]);
    await choose(page, 3);
    expect(await codeFills(page)).toEqual([{ type: "inlineFillCode", id: 2 }]);
    await page.close();
  });

  it("opens Other Accounts by mouse and keeps the field focused", async () => {
    const page = await openCodes(codeRows, "alice");
    const first = await firstRow(page);
    await page.mouse.click(first.x, first.y + 88);
    await expect.poll(() => dropdownShown(page)).toBe(true);
    expect(await codeFills(page)).toEqual([]);
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("c");
    await page.mouse.click(first.x, first.y + 88);
    expect(await codeFills(page)).toEqual([{ type: "inlineFillCode", id: 2 }]);
    await page.close();
  });

  it("matches the picked account to a code whatever the case", async () => {
    const page = await openCodes(codeRows, "ALICE");
    await choose(page, 3);
    await expect.poll(() => dropdownShown(page)).toBe(true);
    expect(await codeFills(page)).toEqual([]);
    await page.close();
  });

  it("shows every code when the picked account has none", async () => {
    const page = await openCodes(codeRows, "carol");
    await choose(page, 3);
    expect(await codeFills(page)).toEqual([{ type: "inlineFillCode", id: 2 }]);
    await page.close();
  });

  it("shows every code when no account was picked", async () => {
    const page = await openCodes(codeRows);
    await choose(page, 3);
    expect(await codeFills(page)).toEqual([{ type: "inlineFillCode", id: 2 }]);
    await page.close();
  });

  it("adds no Other Accounts row when nothing is hidden", async () => {
    const page = await openCodes(codeRows.slice(0, 2), "alice");
    await choose(page, 3);
    expect(await codeFills(page)).toEqual([{ type: "inlineFillCode", id: 0 }]);
    await page.close();
  });

  it("carries a pick from the id screen through to the code screen", async () => {
    const page = await open("/signin/scenes");
    await page.evaluate((c) => ((window as any).__codes = c), codeRows);
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await choose(page, 1);
    await page.evaluate(() => {
      const w = window as any;
      w.next();
      w.next();
      w.next();
    });
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await choose(page, 2);
    expect(await codeFills(page)).toEqual([{ type: "inlineFillCode", id: 1 }]);
    await page.close();
  });

  it("remembers an id typed in full, whatever the case", async () => {
    const page = await open("/signin/scenes");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.type("BOB@EXAMPLE.COM");
    await expect
      .poll(async () => (await sent(page)).filter((m) => m.type === "inlinePick").at(-1))
      .toEqual({ type: "inlinePick", username: "bob@example.com" });
    await page.close();
  });

  it("tells the background once, not on every key, while the typed id matches nothing", async () => {
    const page = await open("/signin/scenes");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.type("xyz");
    await page.waitForTimeout(100);
    expect((await sent(page)).filter((m) => m.type === "inlinePick")).toEqual([
      { type: "inlinePick", username: "" },
    ]);
    await page.close();
  });

  it("narrows a password step to the account the page names", async () => {
    const page = await open("/shown-account");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await choose(page, 1);
    expect((await fills(page)).at(-1)).toMatchObject({ username: "bob@example.com" });
    await page.close();
  });

  it("ignores an account the page names that isn't saved", async () => {
    const page = await open("/shown-unknown");
    await page.click("#pw");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await choose(page, 1);
    expect((await fills(page)).at(-1)).toMatchObject({ username: "alice" });
    await page.close();
  });

  it("remembers an id submitted on its own, for the save on the next page", async () => {
    const page = await open("/id-step");
    await page.fill("#user", "new@example.com");
    await page.click("#next");
    await expect
      .poll(
        async () => (await sent(page)).filter((m) => m.type === "inlineIdStep").at(-1)?.username,
      )
      .toBe("new@example.com");
    await page.close();
  });

  it("remembers an id picked from the list once it's submitted", async () => {
    const page = await open("/id-step");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await choose(page, 1);
    await expect.poll(() => page.inputValue("#user")).toBe("alice");
    await page.click("#next");
    await expect
      .poll(
        async () => (await sent(page)).filter((m) => m.type === "inlineIdStep").at(-1)?.username,
      )
      .toBe("alice");
    await page.close();
  });

  it("offers and fills inside a closed shadow root", async () => {
    const page = await open("/closed-shadow");
    const box = (await page.locator("#host").boundingBox())!;
    await page.mouse.click(box.x + 20, box.y + 8);
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await choose(page, 1);
    expect(
      await page.evaluate(
        () => (document.getElementById("host") as any).__closed.querySelector("#user").value,
      ),
    ).toBe("alice");
    await page.close();
  });

  it("offers to save after a click on a button inside a closed shadow root", async () => {
    const page = await open("/closed-shadow");
    await page.evaluate(() => {
      const root = (document.getElementById("host") as any).__closed;
      root.querySelector("#user").value = "alice";
      root.querySelector("#pw").value = "hunter2-Test!";
    });
    const box = (await page.locator("#host").boundingBox())!;
    await page.mouse.click(box.x + 20, box.y + box.height - 10);
    await expect
      .poll(async () => (await sent(page)).filter((m) => m.type === "offerSave").at(-1))
      .toMatchObject({ username: "alice", password: "hunter2-Test!" });
    await page.close();
  });

  it("clears a pick from an earlier page when the id is edited on a fresh load", async () => {
    const page = await open("/signin/scenes");
    await page.evaluate(() => ((window as any).__picked = "alice"));
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.type("x");
    await expect.poll(() => page.evaluate(() => (window as any).__picked)).toBeUndefined();
    await page.close();
  });

  it("keeps the whole list on the id field while a pick is remembered", async () => {
    const page = await open("/signin/scenes");
    await page.evaluate(() => ((window as any).__picked = "alice"));
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await choose(page, 2);
    expect(await page.inputValue("#user")).toBe("bob@example.com");
    await page.close();
  });

  it("keeps the pick when focus leaves the id field and comes back", async () => {
    const page = await open("/signin/scenes");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await choose(page, 1);
    await page.mouse.click(5, 400);
    await page.click("#user");
    await page.waitForTimeout(100);
    expect((await sent(page)).filter((m) => m.type === "inlinePick")).toEqual([
      { type: "inlinePick", username: "alice" },
    ]);
    await page.close();
  });

  it("puts the key button in a code field, and the key says so when no code is saved", async () => {
    const page = await open("/code-field");
    await page.evaluate(() => ((window as any).__noCodes = true));
    await page.click("#c");
    await expect
      .poll(() => page.evaluate(() => !!document.querySelector("icloudkeys-key")))
      .toBe(true);
    await page.waitForTimeout(150);
    expect(await dropdownShown(page)).toBe(false);
    const key = await page.evaluate(() => {
      const r = document.querySelector("icloudkeys-key")!.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await page.mouse.click(key.x, key.y);
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.close();
  });

  it("puts the key beside a row of code boxes too narrow to hold it", async () => {
    const page = await open("/split-code");
    await page.evaluate(() => ((window as any).__noCodes = true));
    await page.click("#b0");
    await expect
      .poll(() => page.evaluate(() => !!document.querySelector("icloudkeys-key")))
      .toBe(true);
    const clear = () =>
      page.evaluate(() => {
        const key = document.querySelector("icloudkeys-key")!.getBoundingClientRect();
        return key.left >= document.getElementById("b5")!.getBoundingClientRect().right;
      });
    await expect.poll(clear).toBe(true);
    await page.click("#b3");
    await expect.poll(clear).toBe(true);
    expect(await page.evaluate(() => document.querySelectorAll("icloudkeys-key").length)).toBe(1);
    await page.close();
  });

  describe("a code pasted into a row of boxes", () => {
    const paste = async (at: string, text: string) => {
      const page = await open("/paste-boxes");
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: new URL(page.url()).origin,
      });
      await page.evaluate((t) => navigator.clipboard.writeText(t), text);
      await page.click(at);
      await page.keyboard.press("ControlOrMeta+KeyV");
      const values = () =>
        page.$$eval("input", (els) => els.map((e) => (e as HTMLInputElement).value));
      return { page, values };
    };

    it.each(["#p1", "#p3"])(
      "fills the whole row from %s, where the page would cut it short",
      async (at) => {
        const { page, values } = await paste(at, "4821");
        await expect.poll(values).toEqual(["4", "8", "2", "1"]);
        await page.close();
      },
    );

    it("leaves a paste into the first box to the page", async () => {
      const { page, values } = await paste("#p0", "4821");
      await expect.poll(values).toEqual(["4", "8", "2", "1"]);
      expect(await page.evaluate(() => (window as any).__pastes)).toBe(1);
      await page.close();
    });

    it.each([
      ["shorter than the row", "48"],
      ["longer than the row", "482159"],
      ["not digits, in number boxes", "ABCD"],
    ])("leaves a paste %s to the page", async (_, text) => {
      const { page } = await paste("#p3", text);
      await expect.poll(() => page.evaluate(() => (window as any).__pastes)).toBe(1);
      await page.close();
    });

    it("ignores a paste the page made up", async () => {
      const page = await open("/paste-boxes");
      await page.click("#p3");
      await page.evaluate(() => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", "4821");
        document
          .querySelector("#p3")!
          .dispatchEvent(
            new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
          );
      });
      expect(await page.evaluate(() => (window as any).__pastes)).toBe(1);
      expect(await page.inputValue("#p0")).toBe("");
      await page.close();
    });
  });

  describe("Continue with Apple", () => {
    const clicks = (page: Page) => page.evaluate(() => (window as any).__appleClicks ?? 0);
    const openList = async (path: string, logins: unknown[] = []) => {
      const page = await open(path);
      await page.evaluate((l) => ((window as any).__logins = l), logins);
      await page.click("#user");
      await expect.poll(() => dropdownShown(page)).toBe(true);
      return page;
    };

    it("clicks the site's button when picked, once, and fills nothing", async () => {
      const page = await openList("/apple-login");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      expect(await clicks(page)).toBe(1);
      expect(await fills(page)).toEqual([]);
      expect(await page.inputValue("#user")).toBe("");
      await page.close();
    });

    it("clicks nothing until the user picks it", async () => {
      const page = await openList("/apple-login");
      await page.waitForTimeout(300);
      expect(await clicks(page)).toBe(0);
      await page.close();
    });

    it("sits below saved logins", async () => {
      const page = await openList("/apple-login", [{ username: "alice", sites: ["example.com"] }]);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      expect(await clicks(page)).toBe(0);
      expect((await sent(page)).map((m) => m.type)).toContain("inlinePick");
      await page.close();
    });

    it("is offered while the extension is locked", async () => {
      const page = await open("/apple-login");
      await page.evaluate(() => ((window as any).__reply.status.state = "needs_pin"));
      await page.click("#user");
      await expect.poll(() => dropdownShown(page)).toBe(true);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      expect(await clicks(page)).toBe(1);
      await page.close();
    });

    it("clicks nothing if the button left the page before the pick", async () => {
      const page = await openList("/apple-login");
      await page.evaluate(() => document.getElementById("apple")!.remove());
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      expect(await clicks(page)).toBe(0);
      await page.close();
    });

    it("goes away once the user types", async () => {
      const page = await openList("/apple-login");
      await page.keyboard.type("a");
      await expect.poll(() => dropdownShown(page)).toBe(false);
      await page.close();
    });

    it("isn't offered on a page with no such button", async () => {
      const page = await open("/login");
      await page.evaluate(() => ((window as any).__logins = []));
      await page.click("#user");
      await page.waitForTimeout(200);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      expect((await sent(page)).map((m) => m.type)).toContain("inlineLaunch");
      await page.close();
    });
  });

  it("fills a code across a row of boxes that set no length", async () => {
    const page = await open("/split-code");
    await page.click("#b0");
    await page.evaluate(() =>
      (window as any).__deliver(
        { type: "fillCode", expectedHost: "127.0.0.1", code: "123456" },
        { id: "ext" },
      ),
    );
    const values = await page.$$eval("input", (els) =>
      els.map((e) => (e as HTMLInputElement).value).join(""),
    );
    expect(values).toBe("123456");
    await page.close();
  });

  it("asks for the password once when the shadow fields can take it", async () => {
    const page = await open("/shadow-login");
    await page.click('input[name="username"]');
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.mouse.click(...(Object.values(await firstRow(page)) as [number, number]));
    expect(await fills(page)).toEqual([{ type: "inlineFill", username: "alice" }]);
    await page.close();
  });

  it("doesn't put a saved password into a sign-up form beside a two-step login", async () => {
    const page = await open("/two-step-beside-signup");
    await page.click("#user");
    const res = await page.evaluate(() =>
      (window as any).__deliver(
        { type: "fill", expectedHost: "127.0.0.1", username: "alice", password: "hunter2" },
        { id: "ext" },
      ),
    );
    expect(res).toEqual({ filled: true });
    expect([await page.inputValue("#user"), await page.inputValue("#newpw")]).toEqual([
      "alice",
      "",
    ]);
    await page.close();
  });

  it("lets the click right after picking a row through", async () => {
    const page = await open("/button");
    await page.click("#user");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.mouse.click(...(Object.values(await firstRow(page)) as [number, number]));
    expect(await fills(page)).toHaveLength(1);
    await page.click("#other");
    expect(await page.evaluate(() => (window as any).__clicked)).toBe(1);
    await page.close();
  });

  it("drops a Hide My Email address that arrives after in-page AutoFill was turned off", async () => {
    const page = await open("/signup");
    await page.evaluate(() => ((window as any).__hmeDelay = 400));
    await page.click("#email");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.evaluate(() => (window as any).__setSettings({ inPageAutoFill: false }));
    await page.waitForTimeout(700);
    expect(await dropdownShown(page)).toBe(false);
    await page.close();
  });

  it("keeps the shown address when a Refresh is refused", async () => {
    const page = await open("/signup");
    await page.click("#email");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.evaluate(() => ((window as any).__hmeFail = true));
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await sent(page)).filter((m) => m.type === "hmeGenerate").length)
      .toBe(2);
    await expect.poll(() => dropdownShown(page)).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.inputValue("#email")).toBe("x1@icloud.com");
    await page.close();
  });
});
