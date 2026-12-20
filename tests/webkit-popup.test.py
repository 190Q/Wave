#!/usr/bin/env python3
import json
import os
import pathlib
import re
import subprocess
import tempfile
import time

import gi

print("Starting GTK WebKit popup test", flush=True)
gi.require_version("Gtk", "3.0")
gi.require_version("WebKit2", "4.1")
from gi.repository import GLib, Gtk, WebKit2


window = Gtk.Window()
work = tempfile.TemporaryDirectory(prefix="wave-webkit-")
window.set_title("Wave popup test")
window.set_default_size(360, 720)
window.set_decorated(False)
print("Creating WebKitGTK view", flush=True)
view = WebKit2.WebView()
window.add(view)
window.show_all()
load = {"finished": False}


def load_failed(_view, _event, uri, error):
    print(f"WebKit load failed for {uri}: {error}", flush=True)
    load["error"] = str(error)
    return False


def load_changed(_view, event):
    if event == WebKit2.LoadEvent.FINISHED and view.get_uri() == os.environ["WAVE_TEST_URL"]:
        load["finished"] = True
        print(f"WebKit finished loading {view.get_uri()}", flush=True)


def process_terminated(_view, reason):
    load["error"] = f"WebKit process terminated: {reason.value_nick}"
    print(load["error"], flush=True)


view.connect("load-failed", load_failed)
view.connect("load-changed", load_changed)
view.connect("web-process-terminated", process_terminated)
print(f"Loading {os.environ['WAVE_TEST_URL']} in WebKitGTK", flush=True)
view.load_uri(os.environ["WAVE_TEST_URL"])


def wait(milliseconds):
    loop = GLib.MainLoop()
    GLib.timeout_add(milliseconds, lambda: (loop.quit(), False)[1])
    loop.run()


def javascript(expression):
    loop = GLib.MainLoop()
    result = {}

    def finished(webview, task, _):
        try:
            value = webview.evaluate_javascript_finish(task)
            result["value"] = json.loads(value.to_json(0))
        except Exception as error:
            result["error"] = error
        loop.quit()

    view.evaluate_javascript(expression, -1, None, None, None, finished, None)
    def timed_out():
        result["timeout"] = True
        loop.quit()
        return False

    timeout = GLib.timeout_add_seconds(30, timed_out)
    loop.run()
    if not result.get("timeout"):
        GLib.source_remove(timeout)
    if "error" in result:
        raise result["error"]
    if "value" not in result:
        raise RuntimeError(load.get("error", "WebKit did not finish evaluating JavaScript"))
    return result["value"]


def until(expression, expected=True, seconds=60):
    deadline = time.monotonic() + seconds
    actual = None
    while time.monotonic() < deadline:
        actual = javascript(expression)
        if actual == expected:
            return
        wait(200)
    raise AssertionError(f"{expression}: expected {expected!r}, got {actual!r}")


def click(x, y):
    subprocess.run(["xdotool", "mousemove", str(x), str(y), "click", "1"], check=True)


def open_search():
    rect = javascript("""(() => {
      const rect = document.getElementById("search-open").getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    })()""")
    click(rect["x"], rect["y"])
    until("!document.getElementById('search-modal').hidden")
    wait(300)


def closed():
    until("document.getElementById('search-modal').hidden")
    assert javascript("document.getElementById('search').value") == ""


try:
    deadline = time.monotonic() + 120
    while not load["finished"] and "error" not in load and time.monotonic() < deadline:
        wait(200)
    if "error" in load:
        raise RuntimeError(load["error"])
    if not load["finished"]:
        raise RuntimeError("WebKit did not finish loading the phone simulator")
    until("""Boolean(document.querySelector("#search-open") &&
      !document.documentElement.classList.contains("is-starting"))""")
    assert javascript("document.documentElement.dataset.device") == "linuxPhone"
    print("Linux phone simulator is ready", flush=True)
    javascript("""(() => {
      const tauri = window.__TAURI_INTERNALS__;
      const invoke = tauri.invoke;
      window.phoneImportTest = { picks: 0, imports: [], selected: false };
      tauri.invoke = (command, args, ...rest) => {
        if (command === "plugin:dialog|open") {
          window.phoneImportTest.picks += 1;
          return Promise.resolve(window.phoneImportTest.selected ? "/tmp/WaveGuiImport" : null);
        }
        if (command === "import_folder") window.phoneImportTest.imports.push(args);
        return invoke(command, args, ...rest);
      };
      return true;
    })()""")
    root = pathlib.Path(__file__).resolve().parent.parent
    window_id = subprocess.check_output(
        ["xdotool", "search", "--onlyvisible", "--name", "^Wave popup test$"], text=True
    ).splitlines()[0]
    for path in [root / "scripts" / "musl-gui-test.sh", root / "tests" / "phone-lab-picker.test.sh"]:
        source = path.read_text(encoding="utf-8")
        before_picker = source.split('\npicker=""', 1)[0]
        commands = re.findall(r"^xdotool key (.+)$", before_picker.split("xdotool key i\n", 1)[1], re.MULTILINE)
        assert len(commands) == 2, f"{path.name}: expected two folder navigation commands"
        selected = path.name == "musl-gui-test.sh"
        javascript(f"window.phoneImportTest = {{ picks: 0, imports: [], selected: {str(selected).lower()} }}; true")
        subprocess.run(["xdotool", "windowfocus", window_id, "key", "i"], check=True)
        until("document.getElementById('import-dialog').open")
        for index, keys in enumerate(commands):
            subprocess.run(["xdotool", "key", *keys.split()], check=True)
            if index == 0:
                until("document.getElementById('import-dialog').classList.contains('is-detail')")
                wait(1000)
                subprocess.run(["xwd", "-silent", "-id", window_id, "-out", f"{work.name}/local.xwd"], check=True)
            else:
                until("window.phoneImportTest.picks === 1")
        if selected:
            until("document.getElementById('confirm-dialog').open")
            check = subprocess.Popen(
                ["python3", str(root / "scripts" / "click-accessible.py"), pathlib.Path(__file__).name,
                 "Songs only", "--check"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            while check.poll() is None:
                wait(200)
            stdout, stderr = check.communicate()
            assert check.returncode == 0, stdout + stderr
            choice = re.search(r'xdotool windowfocus "\$window"\nxdotool key (\w+)\nfor attempt in \$\(seq 1 120\)', source)
            assert choice, "The smoke test does not confirm the folder import"
            subprocess.run(["xdotool", "windowfocus", window_id, "key", choice.group(1)], check=True)
            until("window.phoneImportTest.imports.length === 1")
            assert javascript("window.phoneImportTest.imports[0].createPlaylist") is False
            until("!document.getElementById('confirm-dialog').open")
            after_import = source.split(choice.group(0), 1)[1].split('xdotool mousemove --window "$window"', 1)[0]
            keys = re.findall(r"^xdotool key (\w+)$", after_import, re.MULTILINE)
        else:
            keys = ["Escape", "Escape"]
        for key in keys:
            subprocess.run(["xdotool", "key", key], check=True)
            wait(200)
        until("!document.getElementById('import-dialog').open")
        print(f"{path.name} navigated the phone import interface in WebKitGTK", flush=True)

    javascript("""(() => {
      window.popupEvents = [];
      for (const type of ["pointerdown", "mousedown", "touchstart", "click"]) {
        document.addEventListener(type, (event) => {
          window.popupEvents.push({ type, target: event.target.id });
        }, true);
      }
      return true;
    })()""")

    open_search()
    assert javascript("document.elementFromPoint(180, 620).id") == "search-modal"
    javascript("""(() => {
      const search = document.getElementById("search");
      search.value = "wave";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      search.dispatchEvent(new Event("touchstart", { bubbles: true }));
      return true;
    })()""")
    assert not javascript("document.getElementById('search-modal').classList.contains('is-closed')")
    javascript("window.popupEvents = []; true")
    click(180, 620)
    closed()
    events = javascript("window.popupEvents")
    assert any(event["type"] == "mousedown" and event["target"] == "search-modal" for event in events), events
    print(f"Native mouse backdrop click dismissed search: {events}", flush=True)

    open_search()
    javascript("document.getElementById('search-modal').click(); true")
    closed()
    print("Synthetic backdrop click dismissed search", flush=True)

    open_search()
    javascript("window.popupEvents = []; true")
    touch_type = javascript("""(() => {
      const target = document.elementFromPoint(180, 620);
      let event;
      try {
        const touch = new Touch({ identifier: 1, target, clientX: 180, clientY: 620 });
        event = new TouchEvent("touchstart", { bubbles: true, touches: [touch], changedTouches: [touch] });
      } catch {
        try {
          event = new TouchEvent("touchstart", { bubbles: true });
        } catch {
          event = new Event("touchstart", { bubbles: true });
        }
      }
      target.dispatchEvent(event);
      return event.constructor.name;
    })()""")
    closed()
    events = javascript("window.popupEvents")
    assert events == [{"type": "touchstart", "target": "search-modal"}], events
    print(f"Touch-only backdrop event dismissed search: {touch_type}", flush=True)

    javascript("""(() => {
      import("/src/ui/popup-menu.ts").then(({ openMenu }) => {
        openMenu(document.getElementById("search-open"), [{ label: "Test", action() {} }]);
      });
      return true;
    })()""")
    until("Boolean(document.querySelector('.menu'))")
    wait(100)
    javascript("""(() => {
      const menu = document.querySelector(".menu");
      menu.dispatchEvent(new Event("touchstart", { bubbles: true }));
      const cancelled = new MouseEvent("click", { bubbles: true, cancelable: true });
      cancelled.preventDefault();
      document.getElementById("stage").dispatchEvent(cancelled);
      return true;
    })()""")
    assert javascript("Boolean(document.querySelector('.menu'))")
    javascript("""(() => {
      const scrim = document.querySelector(".menu-scrim");
      scrim.dispatchEvent(new TouchEvent("touchstart", { bubbles: true }));
      return true;
    })()""")
    assert javascript("!document.querySelector('.menu').classList.contains('is-closed')")
    javascript("document.querySelector('.menu-scrim').click(); true")
    until("!document.querySelector('.menu')")
    print("Backdrop click dismissed the phone menu without breaking inside or suppressed clicks", flush=True)
finally:
    window.destroy()
    work.cleanup()
