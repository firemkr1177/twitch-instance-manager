import { copyFile, mkdir, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const from = join(here, "..", "src", "renderer");
const to = join(here, "..", "dist", "renderer");

await mkdir(to, { recursive: true });
for (const file of ["index.html", "styles.css"]) {
  await copyFile(join(from, file), join(to, file));
}

// Bundled typefaces, plus their licence, which has to travel with them.
await mkdir(join(to, "fonts"), { recursive: true });
for (const file of await readdir(join(from, "fonts"))) {
  await copyFile(join(from, "fonts", file), join(to, "fonts", file));
}
console.log("[assets] copied renderer html/css/fonts");
