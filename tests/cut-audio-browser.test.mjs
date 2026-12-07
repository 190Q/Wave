import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createTestServer } from "./helpers/vite.mjs";

const browserPath = [chromium.executablePath(), "C:/Program Files/Google/Chrome/Application/chrome.exe"]
  .find((path) => existsSync(path));

function sourceAudio() {
  const rate = 16000;
  const samples = rate * 16 / 10;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let index = 0; index < samples; index += 1) {
    const frequency = index < rate * 0.65 ? 300 : index < rate * 0.95 ? 600 : 900;
    wav.writeInt16LE(Math.round(Math.sin(index / rate * frequency * Math.PI * 2) * 24000), 44 + index * 2);
  }
  return wav;
}

test("cut audio remains scheduled while the renderer thread is blocked", {
  skip: !browserPath,
  timeout: 45000,
}, async () => {
  const wav = sourceAudio();
  const vite = await createTestServer({
    configFile: false,
    root: fileURLToPath(new URL("..", import.meta.url)),
    appType: "custom",
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, watch: null },
    plugins: [{
      name: "in-memory-test-audio",
      configureServer(server) {
        server.middlewares.use("/cut-test-page", (_request, response) => {
          response.writeHead(200, {
            "content-type": "text/html",
            "cross-origin-opener-policy": "same-origin",
            "cross-origin-embedder-policy": "require-corp",
          });
          response.end("<!doctype html><title>Audio test</title>");
        });
        server.middlewares.use("/cut-test.wav", (_request, response) => {
          response.writeHead(200, { "content-type": "audio/wav", "content-length": wav.length });
          response.end(wav);
        });
      },
    }],
  });
  await vite.listen();
  await vite.transformRequest("/src/lib/audio.ts");
  const browser = await chromium.launch({
    headless: true,
    executablePath: browserPath,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  try {
    const page = await browser.newPage();
    const browserErrors = [];
    page.on("console", (message) => { if (message.type() === "error") browserErrors.push(message.text()); });
    page.on("response", (response) => {
      if (response.status() >= 400) browserErrors.push(`${response.status()} ${response.url()}`);
    });
    const address = vite.httpServer.address();
    const origin = `http://127.0.0.1:${address.port}`;
    await page.goto(`${origin}/cut-test-page`);
    const moduleResponse = await page.request.get(`${origin}/src/lib/audio.ts`);
    assert.equal(moduleResponse.status(), 200, await moduleResponse.text());
    const result = await page.evaluate(async (origin) => {
      const { CutAudioPreview } = await import("/src/lib/audio.ts");
      const { EqChain } = await import("/src/lib/eq.ts");
      const element = new Audio();
      element.volume = 0.5;
      const eq = new EqChain();
      eq.apply({
        eqEnabled: true, eqBands: [{ id: "test", kind: "peaking", freq: 300, gain: -12, q: 1, enabled: true }],
        eqAutoPreamp: false, eqPreampDb: 0, eqLimiter: false,
      });
      eq.block("cors");
      const output = eq.acquireDirect();
      if (eq.blockedReason !== null) throw new Error("Direct audio did not recover the equaliser.");
      const context = output.context;
      const preview = new CutAudioPreview(element, {}, output);
      await preview.load(`${origin}/cut-test.wav`, [{ startMs: 650, endMs: 950 }]);
      const shared = new SharedArrayBuffer(4 + context.sampleRate * 4 * 4);
      const module = URL.createObjectURL(new Blob([`
        class Capture extends AudioWorkletProcessor {
          constructor(options) {
            super();
            this.count = new Int32Array(options.processorOptions.shared, 0, 1);
            this.samples = new Float32Array(options.processorOptions.shared, 4);
            this.position = 0;
          }
          process(inputs) {
            const input = inputs[0][0];
            if (input && this.position + input.length <= this.samples.length) {
              this.samples.set(input, this.position);
              this.position += input.length;
              Atomics.store(this.count, 0, this.position);
            }
            return true;
          }
        }
        registerProcessor("capture", Capture);
      `], { type: "text/javascript" }));
      await context.audioWorklet.addModule(module);
      URL.revokeObjectURL(module);
      const capture = new AudioWorkletNode(context, "capture", { processorOptions: { shared } });
      eq.analyserNode.connect(capture).connect(context.destination);
      await context.resume();
      const readyBy = performance.now() + 3000;
      while (Atomics.load(new Int32Array(shared, 0, 1), 0) < context.sampleRate / 10) {
        if (performance.now() >= readyBy) throw new Error("Audio capture did not start.");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await preview.play();
      const until = performance.now() + 1900;
      while (performance.now() < until) {}
      const length = Atomics.load(new Int32Array(shared, 0, 1), 0);
      const samples = new Float32Array(shared, 4, length);
      const size = Math.round(context.sampleRate * 0.04);
      const frequencies = [];
      const powers = [];
      let peak = 0;
      for (let start = 0; start + size < samples.length; start += size) {
        let crossings = 0;
        let power = 0;
        for (let index = start + 1; index < start + size; index += 1) {
          if (samples[index - 1] < 0 && samples[index] >= 0) crossings += 1;
          power += samples[index] ** 2;
          peak = Math.max(peak, Math.abs(samples[index]));
        }
        if (power / size > 0.001) {
          frequencies.push(crossings / 0.04);
          powers.push(power / size);
        }
      }
      const durationMs = preview.durationMs;
      preview.dispose();
      await context.close();
      return { frequencies, powers, peak, durationMs };
    }, origin).catch((error) => { throw new Error(`${error}\n${browserErrors.join("\n")}`); });
    assert.equal(result.durationMs, 1300);
    assert.ok(result.frequencies.some((value) => value >= 275 && value <= 325), JSON.stringify(result));
    assert.ok(result.frequencies.some((value) => value >= 875 && value <= 925), JSON.stringify(result));
    assert.ok(result.frequencies.filter((value) => value >= 550 && value <= 650).length <= 1, JSON.stringify(result));
    const low = result.powers.filter((_, index) => result.frequencies[index] >= 275 && result.frequencies[index] <= 325);
    const high = result.powers.filter((_, index) => result.frequencies[index] >= 875 && result.frequencies[index] <= 925);
    assert.ok(Math.max(...low) < Math.max(...high) * 0.35, JSON.stringify(result));
    assert.ok(result.peak > 0.2 && result.peak < 0.45, JSON.stringify(result));
  } finally {
    await browser.close();
    await vite.close();
  }
});
