import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const recovery = readFileSync(new URL("../.github/workflows/release-phone.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const flatpakRecovery = readFileSync(new URL("../.github/workflows/release-flatpak.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const phoneTests = readFileSync(new URL("../.github/workflows/linux-phone.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const linuxBackend = readFileSync(new URL("../.github/workflows/linux-backend.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const musl = readFileSync(new URL("../scripts/musl-build.sh", import.meta.url), "utf8");
const runtime = readFileSync(new URL("../scripts/musl-runtime-test.sh", import.meta.url), "utf8");
const cargo = readFileSync(new URL("../src-tauri/Cargo.toml", import.meta.url), "utf8");
const gui = readFileSync(new URL("../scripts/musl-gui-test.sh", import.meta.url), "utf8");
const labPicker = readFileSync(new URL("./phone-lab-picker.test.sh", import.meta.url), "utf8");
const phoneConfig = JSON.parse(readFileSync(new URL("../src-tauri/tauri.phone.conf.json", import.meta.url), "utf8"));
const androidConfig = JSON.parse(readFileSync(new URL("../src-tauri/tauri.android.conf.json", import.meta.url), "utf8"));
const linuxConfig = JSON.parse(readFileSync(new URL("../src-tauri/tauri.linux.conf.json", import.meta.url), "utf8"));
const slimConfig = JSON.parse(readFileSync(new URL("../src-tauri/tauri.slim.conf.json", import.meta.url), "utf8"));
const packageScripts = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts;

test("Windows updates preserve the app data holding streaming sessions", () => {
  const installer = readFileSync(new URL("../src-tauri/nsis/installer.nsi", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const updater = readFileSync(new URL("../src-tauri/src/update.rs", import.meta.url), "utf8");
  const config = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  assert.equal(config.identifier, "com.wave.app");
  assert.match(updater, /\.args\(\["\/S", "\/UPDATE", "\/R"\]\)/);
  assert.match(installer, /\$\{If\} \$DeleteAppDataCheckboxState = 1\n  \$\{AndIf\} \$UpdateMode <> 1[\s\S]*?RmDir \/r "\$APPDATA\\\$\{BUNDLEID\}"[\s\S]*?RmDir \/r "\$LOCALAPPDATA\\\$\{BUNDLEID\}"/);
});

test("Linux backend compilation and playback tests run on changes and before release preparation", () => {
  for (const trigger of ["push", "pull_request", "workflow_dispatch", "workflow_call"]) {
    assert.match(linuxBackend, new RegExp(`^  ${trigger}:`, "m"));
  }
  assert.match(linuxBackend, /inputs\.check_only && '\["ubuntu-22\.04"\]' \|\| '\["ubuntu-22\.04","ubuntu-22\.04-arm"\]'/);
  assert.match(linuxBackend, /ref: \$\{\{ inputs\.source_ref \|\| github\.sha \}\}/);
  assert.match(linuxBackend, /name: Check the production backend\n        run: \|\n          TAURI_CONFIG="\$\(cat src-tauri\/tauri\.slim\.conf\.json\)" \\\n            cargo --config 'profile\.dev\.package\."\*"\.opt-level=0' check .*--locked --bin wave/);
  assert.match(linuxBackend, /if: \$\{\{ !inputs\.check_only \}\}\n        run: \|\n          TAURI_CONFIG="\$\(cat src-tauri\/tauri\.slim\.conf\.json\)" \\\n            cargo --config 'profile\.dev\.package\."\*"\.opt-level=0' test .*--locked --lib linux_playback::/);
  assert.match(workflow, /resolve-source:[\s\S]*ref: \$\{\{ inputs\.source_ref \|\| inputs\.tag \}\}[\s\S]*git rev-parse HEAD/);
  assert.match(workflow, /linux-backend:\n    name: Linux backend preflight\n    needs: resolve-source\n    uses: \.\/\.github\/workflows\/linux-backend\.yml\n    with:\n      source_ref: \$\{\{ needs\.resolve-source\.outputs\.sha \}\}\n      check_only: true/);
  assert.match(workflow, /prepare:\n    name: prepare release\n    needs: \[resolve-source, linux-backend\]/);
});

test("release builds run after signing checks and publish only after every platform succeeds", () => {
  const prepare = workflow.split("\n  prepare:\n")[1].split("\n  build:\n")[0];
  assert.match(prepare, /ref: \$\{\{ needs\.resolve-source\.outputs\.sha \}\}/);
  assert.match(prepare, /id: source[\s\S]*git rev-parse HEAD/);
  assert.match(prepare, /npm ci[\s\S]*playwright install --with-deps chromium[\s\S]*WAVE_RELEASE_PREFLIGHT: "1"[\s\S]*npm test[\s\S]*npm run build[\s\S]*Create the draft release/);
  assert.match(prepare, /Check out current release tooling[\s\S]*if: steps\.source\.outputs\.sha != github\.sha[\s\S]*ref: \$\{\{ github\.sha \}\}[\s\S]*Test current release tooling[\s\S]*working-directory: \.release-tools[\s\S]*npm test[\s\S]*Create the draft release/);
  assert.match(prepare, /if \[ -n "\$SOURCE_REF" \][\s\S]*gh release view "\$RELEASE_TAG" --json isDraft[\s\S]*existing draft release/);
  assert.match(prepare, /node scripts\/release\.mjs prepare "\$RELEASE_TAG"[\s\S]*The release must be a draft/);
  assert.match(workflow, /Check Android signing[\s\S]*Create the draft release/);
  for (const job of ["build", "flatpak", "musl", "musl-tests", "android"]) {
    assert.match(workflow, new RegExp(`^  ${job}:\\n(?:    [^\\n]*\\n)*?    needs: prepare$`, "m"));
  }
  for (const job of ["build", "flatpak", "musl", "musl-tests", "android", "publish"]) {
    const section = workflow.split(`\n  ${job}:\n`)[1].split(/\n  [\w-]+:\n/)[0];
    assert.match(section, /ref: \$\{\{ needs\.prepare\.outputs\.source_sha \}\}/);
  }
  assert.match(workflow, /needs: \[prepare, build, flatpak, musl, musl-tests, android\]/);
  assert.match(workflow, /node scripts\/release\.mjs finalize "\$RELEASE_TAG"/);
  assert.match(workflow, /node scripts\/release\.mjs slim --reuse-build/);
});

test("phone Flatpaks verify desktop integration after installation and reinstallation", () => {
  for (const source of [workflow, flatpakRecovery]) {
    assert.match(source, /apt-get install -y flatpak appstream appstream-compose/);
    assert.match(source, /flatpak install --user --noninteractive -y "\$bundle"[\s\S]*flatpak-desktop-test\.sh[\s\S]*flatpak uninstall --user --noninteractive -y com\.wave\.app[\s\S]*flatpak install --user --noninteractive -y "\$bundle"[\s\S]*flatpak-desktop-test\.sh/);
  }
});

test("musl builds and tests run independently using the same cache", () => {
  const build = workflow.split("\n  musl:\n")[1].split("\n  musl-tests:\n")[0];
  const tests = workflow.split("\n  musl-tests:\n")[1].split("\n  android:\n")[0];
  const publish = workflow.split("\n  publish:\n")[1];
  const cacheKey = /key: (musl-alpine322-arm64-thin16-[^\n]+)/;
  assert.equal(build.match(cacheKey)[1], tests.match(cacheKey)[1]);
  assert.match(build, /--env WAVE_MUSL_BUILD_ONLY=1/);
  assert.match(build, /artifact-name: phone-musl-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/);
  assert.doesNotMatch(build, /release\.mjs upload-musl/);
  assert.match(tests, /runs-on: ubuntu-22\.04-arm/);
  assert.match(tests, /--env WAVE_MUSL_TEST_ONLY=1/);
  assert.doesNotMatch(tests, /actions\/cache\/save@v5/);
  assert.match(publish, /actions\/download-artifact@v4[\s\S]*name: \$\{\{ needs\.musl\.outputs\.artifact-name \}\}[\s\S]*source-revision\.txt\)" = "\$\(git rev-parse HEAD\)"[\s\S]*release\.mjs upload-musl/);
});

test("Ubuntu release builds request the GStreamer unwind dependency explicitly", () => {
  for (const source of [workflow, flatpakRecovery]) {
    assert.match(source, /libgstreamer1\.0-dev libunwind-dev/);
  }
});

test("Ubuntu desktop builds cache downloaded packages by architecture", () => {
  const build = workflow.split("\n  build:\n")[1].split("\n  flatpak:\n")[0];
  assert.match(build, /name: Prepare Linux package cache\n        if: startsWith\(matrix\.platform, 'ubuntu'\)[\s\S]*date -u \+%G-%V/);
  assert.match(build, /name: Cache Linux packages\n        if: startsWith\(matrix\.platform, 'ubuntu'\)[\s\S]*actions\/cache@v5[\s\S]*path: \$\{\{ runner\.temp \}\}\/apt-archives\/\*\.deb/);
  assert.match(build, /key: apt-jammy-v1-\$\{\{ runner\.arch \}\}-\$\{\{ steps\.apt-cache\.outputs\.week \}\}/);
  assert.match(build, /restore-keys: apt-jammy-v1-\$\{\{ runner\.arch \}\}-/);
  assert.match(build, /sudo apt-get update\n          sudo apt-get -o "Dir::Cache::archives=\$RUNNER_TEMP\/apt-archives" install/);
});

test("the ARM release builds, tests and publishes the phone Flatpak", () => {
  const flatpak = workflow.split("\n  flatpak:\n")[1].split("\n  musl:\n")[0];
  assert.match(flatpak, /runs-on: ubuntu-22\.04-arm/);
  assert.match(flatpak, /shared-key: build\n          save-if: false/);
  assert.match(flatpak, /GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}\n        run: npm run tools/);
  assert.match(workflow, /apt-get install -y flatpak .*x11-utils/);
  assert.match(workflow, /flatpak install --user --noninteractive -y flathub org\.gnome\.Platform\/\/51/);
  assert.match(workflow, /npx tauri build --no-bundle --config src-tauri\/tauri\.phone\.conf\.json/);
  assert.match(workflow, /sh scripts\/flatpak-build\.sh/);
  assert.match(workflow, /name: Use current Flatpak test tooling[\s\S]*ref: \$\{\{ github\.sha \}\}[\s\S]*path: \.release-tools/);
  assert.match(workflow, /bundle="src-tauri\/target\/flatpak\/Wave_\$\{version\}_aarch64_phone\.flatpak"/);
  assert.match(workflow, /xvfb-run .*dbus-run-session -- sh \.release-tools\/scripts\/flatpak-runtime-test\.sh/);
  assert.match(workflow, /asset="Wave_\$\{version\}_aarch64_phone\.flatpak"/);
  assert.match(workflow, /node scripts\/release\.mjs upload "\$RELEASE_TAG" "src-tauri\/target\/flatpak\/\$asset"/);
  assert.match(workflow, /cmp "src-tauri\/target\/flatpak\/\$asset" "\$RUNNER_TEMP\/flatpak-download\/\$asset"/);
  assert.match(workflow, /name: Build the phone Flatpak[\s\S]*name: Save the phone Flatpak[\s\S]*name: Verify the phone Flatpak/);
});

test("Flatpak recovery builds or restores only the phone package", () => {
  assert.match(flatpakRecovery, /test-scripts:[\s\S]*npm ci[\s\S]*playwright install --with-deps chromium[\s\S]*npm test[\s\S]*npm run build[\s\S]*build:[\s\S]*needs: test-scripts/);
  assert.match(flatpakRecovery, /runs-on: ubuntu-22\.04-arm/);
  assert.match(flatpakRecovery, /ref: \$\{\{ inputs\.source_ref \|\| inputs\.tag \}\}[\s\S]*ref: \$\{\{ github\.sha \}\}/);
  assert.match(flatpakRecovery, /Wave_\$\{version\}_arm64\.deb/);
  assert.match(flatpakRecovery, /name: Build the phone Flatpak[\s\S]*name: Save the phone Flatpak[\s\S]*name: Verify the phone Flatpak[\s\S]*release\.mjs finalize/);
  assert.match(flatpakRecovery, /name: Restore a saved phone Flatpak[\s\S]*actions\/download-artifact@v4[\s\S]*run-id: \$\{\{ inputs\.source_run \}\}/);
  assert.match(flatpakRecovery, /source-revision\.txt\)" = "\$\(git rev-parse HEAD\)"/);
  assert.doesNotMatch(flatpakRecovery, /tauri-action|release\.mjs slim/);
});

test("Linux RPMs use fast compression and retain the full and slim package contents", () => {
  assert.deepEqual(linuxConfig.bundle.targets, ["deb", "rpm", "appimage"]);
  assert.deepEqual(linuxConfig.bundle.linux.rpm.compression, { type: "zstd", level: 3 });
  for (const tool of ["yt-dlp", "ffmpeg", "ffprobe", "deno"]) {
    assert.equal(linuxConfig.bundle.resources[`tools/${tool}`], `tools/${tool}`);
  }
  assert.deepEqual(slimConfig.bundle.resources, ["third-party-licenses/spotapi.txt"]);
  assert.deepEqual(phoneConfig.bundle.resources, ["third-party-licenses/spotapi.txt"]);
  assert.deepEqual(androidConfig.bundle.resources, ["third-party-licenses/spotapi.txt"]);
  assert.match(workflow, /name: Verify Linux RPM packages[\s\S]*rpm --checksig "\$full" "\$slim"/);
  assert.match(workflow, /%\{PAYLOADCOMPRESSOR\}/);
});

test("phone tests run only manually on ARM Alpine", () => {
  for (const source of [phoneTests, workflow, recovery]) {
    assert.match(source, /^  workflow_dispatch:/m);
    assert.doesNotMatch(source, /^  (?:push|pull_request):/m);
    assert.match(source, /actions\/cache(?:\/restore)?@v5/);
  }
  for (const script of ["build-scripts", "flatpak", "linux-phone", "phone-release-ui", "release-android", "release-assets", "release-publish", "release-workflow", "webkit-phone"]) {
    assert.ok(packageScripts["test:build-scripts"].includes(`tests/${script}.test.mjs`));
  }
  assert.match(phoneTests, /npm run test:build-scripts/);
  assert.match(phoneTests, /xvfb-run -a sh tests\/window-class-x11\.test\.sh/);
  assert.match(phoneTests, /tests\/phone-lab\.test\.mjs/);
  assert.match(phoneTests, /tests\/audio-stream-path\.test\.mjs/);
  assert.match(phoneTests, /tests\/startup-diagnostics\.test\.mjs/);
  assert.match(phoneTests, /run: npm ci[\s\S]*npm run test:build-scripts/);
  assert.match(phoneTests, /runs-on: ubuntu-22\.04-arm/);
  assert.match(phoneTests, /alpine:3\.22 sh scripts\/musl-build\.sh/);
  assert.match(phoneTests, /alpine:3\.22 sh scripts\/musl-runtime-test\.sh/);
  assert.match(phoneTests, /--env WAVE_TEST_WEBKIT_SANDBOX=0/);
  assert.doesNotMatch(phoneTests, /--security-opt seccomp=unconfined/);
  assert.match(phoneTests, /phone-lab-audio\.test\.sh/);
  assert.match(phoneTests, /apk add --no-cache xwd imagemagick/);
  assert.match(phoneTests, /phone-lab-picker\.test\.sh/);
});

test("phone recovery uses the selected application source and current build tooling", () => {
  assert.match(recovery, /test-scripts:[\s\S]*npm run test:build-scripts[\s\S]*xvfb-run -a sh tests\/window-class-x11\.test\.sh[\s\S]*resolve-source:[\s\S]*musl:[\s\S]*needs: resolve-source/);
  assert.match(recovery, /ref: \$\{\{ inputs\.source_ref \|\| inputs\.tag \}\}/);
  assert.match(recovery, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(recovery, /\.release-tools\/scripts\/musl-build\.sh/);
  assert.match(recovery, /This source lacks the phone UI fixes/);
  assert.doesNotMatch(recovery, /--env WAVE_TEST_MPRIS_(?:QUIT|PLAYBACK)=0/);
  assert.match(recovery, /\.release-tools\/scripts\/test-mpris\.py/);
  assert.match(recovery, /\.release-tools\/scripts\/check-window-class\.sh/);
  assert.match(recovery, /\.release-tools\/scripts\/click-accessible\.py/);
  assert.match(recovery, /name: Restore a saved musl package[\s\S]*actions\/download-artifact@v4[\s\S]*run-id: \$\{\{ inputs\.source_run \}\}/);
  assert.match(recovery, /source-revision\.txt\)" = "\$\(git rev-parse HEAD\)"/);
  assert.match(recovery, /node scripts\/release\.mjs upload-musl "\$RELEASE_TAG"/);
  assert.match(recovery, /node scripts\/release\.mjs organize "\$RELEASE_TAG"/);
  assert.match(musl, /CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_RUSTFLAGS="-C target-feature=-crt-static"/);
  assert.match(musl, /apk add --no-cache [\s\S]*\bdbus-dev\b/);
  assert.match(cargo, /keyring = \{ version = "3", features = \["crypto-rust"\] \}/);
  assert.match(workflow, /libdbus-1-dev/);
  assert.match(flatpakRecovery, /libdbus-1-dev/);
  assert.match(musl, /TAURI_CONFIG="\$\(cat src-tauri\/tauri\.phone\.conf\.json\)"/);
  assert.match(musl, /cargo test .*--target aarch64-unknown-linux-musl --lib/);
  assert.match(musl, /\n  ldd /);
});

test("phone recovery runs the build and backend tests in parallel before attaching the verified package", () => {
  const build = recovery.split("\n  musl:\n")[1].split("\n  musl-tests:\n")[0];
  const tests = recovery.split("\n  musl-tests:\n")[1].split("\n  publish:\n")[0];
  const publish = recovery.split("\n  publish:\n")[1];
  const cacheKey = /key: (musl-alpine322-arm64-thin16-[^\n]+)/;
  assert.match(recovery, /source_sha: \$\{\{ steps\.musl-source\.outputs\.revision \}\}/);
  for (const job of [build, tests]) {
    assert.match(job, /needs: resolve-source/);
    assert.match(job, /ref: \$\{\{ needs\.resolve-source\.outputs\.source_sha \}\}/);
    assert.match(job, /runs-on: ubuntu-22\.04-arm/);
  }
  assert.equal(build.match(cacheKey)[1], tests.match(cacheKey)[1]);
  assert.match(build, /--env WAVE_MUSL_BUILD_ONLY=1/);
  assert.match(tests, /--env WAVE_MUSL_TEST_ONLY=1/);
  assert.match(tests, /if: inputs\.source_run != ''[\s\S]*if: inputs\.source_run == ''/);
  assert.doesNotMatch(tests, /actions\/cache\/save@v5/);
  assert.match(build, /Verify the musl installer[\s\S]*Save the verified musl package/);
  assert.doesNotMatch(build, /release\.mjs upload-musl/);
  assert.match(publish, /needs: \[test-scripts, resolve-source, musl, musl-tests\]/);
  assert.match(build, /verified_artifact: verified-phone-musl-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/);
  assert.match(publish, /name: \$\{\{ needs\.musl\.outputs\.verified_artifact \}\}/);
  assert.match(publish, /source-revision\.txt\)" = "\$\(git rev-parse HEAD\)"[\s\S]*release\.mjs upload-musl/);
});

test("phone releases verify installation in a clean Alpine environment", () => {
  for (const source of [workflow, recovery]) {
    assert.match(source, /name: Verify the musl installer in a clean Alpine runtime/);
    assert.match(source, /alpine:3\.22 sh scripts\/musl-runtime-test\.sh/);
    assert.match(source, /--env WAVE_TEST_WEBKIT_SANDBOX=0/);
    assert.match(source, /--env WAVE_TEST_ARTIFACT_DIR=\/wave-diagnostics/);
    assert.match(source, /name: Save phone smoke-test diagnostics\n        if: failure\(\)/);
    assert.doesNotMatch(source, /--security-opt seccomp=unconfined/);
    assert.match(source, /gh release download "\$RELEASE_TAG" --pattern "\$asset"/);
    assert.match(source, /cmp "src-tauri\/target\/musl\/\$asset"/);
  }
  assert.match(runtime, /sh install\.sh --version/);
  assert.match(runtime, /ldd "\$HOME\/\.local\/bin\/wave-bin"/);
  assert.match(runtime, /nm -D --defined-only "\$HOME\/\.local\/bin\/wave-bin"/);
  assert.match(runtime, /Phone package exports bundled D-Bus symbols/);
  assert.match(runtime, /xvfb-run .*musl-gui-test\.sh/);
  assert.match(runtime, /apk add --no-cache .*xprop/);
  assert.match(runtime, /apk add --no-cache .*py3-atspi/);
  assert.match(workflow, /name: Use current phone test tooling[\s\S]*\.release-tools\/scripts\/musl-runtime-test\.sh[\s\S]*\.release-tools\/scripts\/check-window-class\.sh[\s\S]*Verify the musl installer/);
  assert.match(workflow, /\.release-tools\/scripts\/click-accessible\.py/);
  assert.match(runtime, /WEBKIT_FORCE_SANDBOX=1/);
  assert.match(runtime, /WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1/);
  assert.match(runtime, /export WAVE_TEST_KEEP_ARTIFACTS=1;.*xvfb-run .*musl-gui-test\.sh/);
  assert.match(runtime, /sh install\.sh --uninstall/);
  assert.equal(phoneConfig.app.windows[0].url, "index.html?device=linuxPhone");
  assert.match(gui, /frontend ready \(linuxPhone\)/);
  assert.match(gui, /check-window-class\.sh/);
  assert.doesNotMatch(gui, /getwindowclassname/);
  assert.match(gui, /xdotool .*click 1/);
  assert.match(gui, /Wave did not produce audible audio/);
  assert.match(gui, /phone import panel did not visibly open/);
  assert.match(gui, /click-accessible\.py.*wave-bin 'Songs only' --check/);
  assert.match(gui, /folder import confirmation did not appear/);
  assert.match(gui, /xwd -silent -id "\$window" -out "\$work\/final\.xwd"/);
  for (const script of [gui, labPicker]) {
    assert.match(script, /xdotool key Tab Return[\s\S]*xdotool key Tab Tab Tab Return/);
    assert.doesNotMatch(script, /mousemove --window "\$window" 65 178/);
  }
  assert.match(gui, /click-accessible\.py.*xdg-desktop-portal-phosh Select/);
  assert.match(gui, /xdotool windowfocus "\$window"\nxdotool key Return\nfor attempt in \$\(seq 1 120\)/);
  assert.match(gui, /WaveGuiImport.*gui\.mp3/);
  assert.match(gui, /WAVE_WEBKIT_HELPER_DIR=/);
  assert.match(gui, /WAVE_WEBKIT_BUNDLE_DIR=/);
  assert.match(gui, /WAVE_TEST_MPRIS_QUIT:-1/);
  assert.match(gui, /test-mpris\.py.*wave_test\.monitor/);
  assert.match(gui, /org\.mpris\.MediaPlayer2\.Quit/);
  assert.match(gui, /yt-dlp --ignore-config/);
  assert.match(gui, /"\$wave" import "\$work\/music"/);
  assert.match(gui, /for attempt in \$\(seq 1 20\); do\n  "\$wave" list --json/);
});

test("phone builds restore ownership of cached files after the container exits", () => {
  for (const source of [workflow, recovery]) {
    assert.match(source, /name: Build the musl package[\s\S]*name: Restore musl cache ownership\n        if: always\(\)(?: && inputs\.source_run == '')?/);
    assert.match(source, /for path in "\$RUNNER_TEMP\/musl-cargo" src-tauri\/target\/aarch64-unknown-linux-musl/);
    assert.match(source, /sudo chown -R "\$\(id -u\):\$\(id -g\)" "\$path"/);
    assert.match(source, /name: Save the musl package[\s\S]*actions\/upload-artifact@v4[\s\S]*name: Verify the musl installer/);
    assert.match(source, /actions\/cache\/restore@v5[\s\S]*name: Save the musl package[\s\S]*name: Save the musl build cache[\s\S]*actions\/cache\/save@v5[\s\S]*name: Verify the musl installer/);
  }
});
