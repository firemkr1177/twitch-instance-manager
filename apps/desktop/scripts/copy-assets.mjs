import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const from = join(here, "..", "src", "renderer");
const to = join(here, "..", "dist", "renderer");

await mkdir(to, { recursive: true });
for (const file of ["index.html", "styles.css"]) {
  await copyFile(join(from, file), join(to, file));
}
console.log("[assets] copied renderer html/css");
