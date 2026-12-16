import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runLinuxScript } from "./helpers/linux-script.mjs";

test("Linux phone installer and launcher", () => {
  const script = fileURLToPath(new URL("./linux-phone.test.sh", import.meta.url));
  runLinuxScript(script);
});
