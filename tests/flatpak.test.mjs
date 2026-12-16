import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runLinuxScript } from "./helpers/linux-script.mjs";

test("phone Flatpak packaging", () => {
  const script = fileURLToPath(new URL("./flatpak.test.sh", import.meta.url));
  runLinuxScript(script);
});
