import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { prepareSimulator, waitForApp } from "./helpers/simulator.mjs";
import { createTestServer } from "./helpers/vite.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8")
  .replace('src="/src/main.ts"', 'src="/dev/phone/app.ts"');
let server;
let browser;
let baseUrl;

before(async () => {
  server = await createTestServer({
    configFile: false,
    root,
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
  });
  await server.listen();
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`;
  const executablePath = process.env.WAVE_TEST_BROWSER || chromium.executablePath();
  browser = await chromium.launch(existsSync(executablePath)
    ? { executablePath, headless: true }
    : { channel: "chrome", headless: true });
});

after(async () => {
  await browser?.close();
  await server?.close();
});

for (const device of ["desktop", "android", "linuxPhone"]) {
  test(`${device} artist suggestions support selection and manual entry`, async () => {
    const context = await browser.newContext({
      viewport: device === "desktop" ? { width: 1000, height: 800 } : { width: 390, height: 844 },
      hasTouch: device !== "desktop",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    try {
      await prepareSimulator(page);
      await page.route("**/artist-suggestions.html?*", (route) => route.fulfill({ contentType: "text/html", body: html }));
      await page.goto(`${baseUrl}/artist-suggestions.html?device=${device}`);
      await waitForApp(page);
      await page.evaluate(async () => {
        const state = await import("/src/lib/state.ts");
        window.artistTestState = state.getState();
        await state.updateSettings({ showAutomaticCollections: false });
      });
      await page.locator("#library-open").click();
      await page.locator("#sheet.is-open").waitFor();
      await page.locator("#sheet").evaluate((sheet) =>
        Promise.all(sheet.getAnimations().map((animation) => animation.finished)),
      );

      const openArtistPrompt = async () => {
        await page.locator("#new-playlist").click();
        if (device !== "desktop") {
          await page.getByRole("menuitem", { name: "Generate playlist", exact: true }).click();
        }
        await page.getByRole("menuitem", { name: "Generate by artist", exact: true }).click();
      };

      const slowOpening = await page.addStyleTag({ content: `
        #confirm-dialog, #confirm-dialog .confirm-panel { transition-duration: 0.8s !important; }
      ` });
      await page.evaluate(() => {
        window.suggestionFrames = [];
        const sample = () => {
          const dialog = document.querySelector("#confirm-dialog");
          const picker = dialog.querySelector("[role=listbox]");
          const input = document.querySelector("#confirm-input");
          if (!dialog.open) {
            requestAnimationFrame(sample);
            return;
          }
          const running = dialog.getAnimations({ subtree: true }).some((animation) =>
            animation.transitionProperty === "transform" && animation.playState === "running",
          );
          const pickerBox = picker?.getBoundingClientRect();
          const inputBox = input.getBoundingClientRect();
          window.suggestionFrames.push({
            running,
            visible: !!picker && getComputedStyle(picker).visibility === "visible",
            aligned: !!pickerBox && Math.abs(pickerBox.left - inputBox.left) < 2 &&
              (pickerBox.bottom <= inputBox.top || pickerBox.top >= inputBox.bottom) &&
              pickerBox.left >= 0 && pickerBox.right <= innerWidth &&
              pickerBox.top >= 0 && pickerBox.bottom <= innerHeight,
          });
          if (running || !picker) requestAnimationFrame(sample);
          else window.suggestionOpeningComplete = true;
        };
        requestAnimationFrame(sample);
      });
      await openArtistPrompt();
      await page.waitForFunction(() => window.suggestionOpeningComplete);
      const frames = await page.evaluate(() => window.suggestionFrames);
      assert.ok(frames.some((frame) => frame.running), "The opening animation was sampled");
      assert.ok(frames.every((frame) => !frame.visible || frame.aligned), JSON.stringify(frames));
      assert.ok(frames.at(-1).visible && frames.at(-1).aligned, "Suggestions appear beside the input");
      await slowOpening.evaluate((style) => style.remove());
      const input = page.locator("#confirm-input");
      const picker = page.locator("#confirm-dialog [role=listbox]");
      await picker.waitFor();
      const position = await page.waitForFunction(() => {
        const dialog = document.querySelector("#confirm-dialog");
        if (dialog.getAnimations({ subtree: true }).some((animation) => animation.playState === "running")) return false;
        const picker = document.querySelector("#confirm-dialog [role=listbox]").getBoundingClientRect();
        const input = document.querySelector("#confirm-input").getBoundingClientRect();
        const separate = picker.bottom <= input.top || picker.top >= input.bottom;
        const onScreen = picker.left >= 0 && picker.right <= innerWidth && picker.top >= 0 && picker.bottom <= innerHeight;
        return separate && onScreen ? { picker: picker.toJSON(), input: input.toJSON() } : false;
      }, null, { polling: 100 });
      const { picker: pickerBox, input: inputBox } = await position.jsonValue();
      assert.ok(pickerBox.bottom <= inputBox.top || pickerBox.top >= inputBox.bottom);
      assert.ok(pickerBox.left >= 0 && pickerBox.right <= page.viewportSize().width);
      assert.ok(pickerBox.top >= 0 && pickerBox.bottom <= page.viewportSize().height);

      await input.fill("vela");
      const suggestion = picker.getByRole("option", { name: /Vela Nova/ });
      await suggestion.waitFor();
      assert.equal(await picker.getByRole("option").count(), 1);
      if (device !== "desktop") await suggestion.tap();
      else await suggestion.click();
      assert.equal(await input.inputValue(), "Vela Nova");
      assert.equal(await input.getAttribute("aria-expanded"), "false");
      await input.press("Enter");
      await page.waitForFunction(() => window.artistTestState.playlists.some((playlist) => playlist.name === "Vela Nova Mix"));
      const mix = await page.evaluate(() => {
        const { playlists, tracks } = window.artistTestState;
        const playlist = playlists.find((entry) => entry.name === "Vela Nova Mix");
        const owned = tracks.filter((track) => track.artist === "Vela Nova").map((track) => track.title.toLowerCase());
        return { playlist, owned };
      });
      assert.equal(mix.playlist.trackIds.length, 0);
      assert.ok(mix.playlist.pending.length > 0);
      assert.ok(mix.playlist.pending.every((entry) => entry.artists[0] === "Vela Nova" && !mix.owned.includes(entry.title.toLowerCase())));

      await openArtistPrompt();
      await input.fill("Not In Library");
      await picker.waitFor();
      assert.match(await picker.innerText(), /No suggestions/);
      await input.press("Tab");
      assert.equal(await page.locator("#confirm-cancel").evaluate((button) => button === document.activeElement), true);
      await input.focus();
      assert.match(await picker.innerText(), /No suggestions/);
      await input.press("Enter");
      await page.waitForFunction(() => window.artistTestState.playlists.some((playlist) => playlist.name === "Not In Library Mix"));

      await openArtistPrompt();
      await picker.waitFor();
      await input.press("Escape");
      assert.equal(await picker.count(), 0);
      assert.equal(await page.locator("#confirm-dialog").evaluate((dialog) => dialog.open), true);
      await input.press("Escape");
      await page.locator("#confirm-dialog:not([open])").waitFor({ state: "attached" });

      await openArtistPrompt();
      await input.fill("vela");
      await picker.waitFor();
      await input.press("Enter");
      assert.equal(await input.inputValue(), "Vela Nova");
      assert.equal(await picker.count(), 0);
      await input.press("Escape");
      await page.locator("#confirm-dialog:not([open])").waitFor({ state: "attached" });

      await page.evaluate(async () => {
        const confirm = await import("/src/ui/popup-confirm.ts");
        void confirm.promptDialog("Plain prompt", "Name", "Save").then((value) => { window.plainPromptResult = value; });
      });
      assert.equal(await input.getAttribute("role"), null);
      assert.equal(await picker.count(), 0);
      await input.fill("A name");
      await input.press("Enter");
      await page.waitForFunction(() => window.plainPromptResult === "A name");

      const slowTyping = await page.addStyleTag({ content: `
        #confirm-dialog, #confirm-dialog .confirm-panel { transition-duration: 0.8s !important; }
      ` });
      const typing = await page.evaluate(async () => {
        const confirm = await import("/src/ui/popup-confirm.ts");
        void confirm.promptDialog("Artist", "Name", "Generate", {
          items: [{ name: "Vela Nova" }], algorithm: "substring",
        }).then((value) => { window.earlyPromptResult = value; });
        const input = document.querySelector("#confirm-input");
        input.value = "vela";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        const state = {
          focused: document.activeElement === input,
          expanded: input.getAttribute("aria-expanded"),
          suggestions: document.querySelectorAll("#confirm-dialog [role=listbox]").length,
        };
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        return state;
      });
      assert.deepEqual(typing, { focused: true, expanded: "false", suggestions: 0 });
      await page.waitForFunction(() => window.earlyPromptResult === "vela");
      await slowTyping.evaluate((style) => style.remove());

      await page.emulateMedia({ reducedMotion: "reduce" });
      const reducedMotion = await page.evaluate(async () => {
        const confirm = await import("/src/ui/popup-confirm.ts");
        void confirm.promptDialog("Artist", "Name", "Generate", {
          items: [{ name: "Vela Nova" }], algorithm: "substring",
        });
        return {
          expanded: document.querySelector("#confirm-input").getAttribute("aria-expanded"),
          suggestions: document.querySelectorAll("#confirm-dialog [role=listbox]").length,
        };
      });
      assert.deepEqual(reducedMotion, { expanded: "true", suggestions: 1 });
    } finally {
      await context.close();
    }
  });
}
