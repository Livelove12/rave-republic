import { copyFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Nitro bundles the JS into _libs but does not discover PGLite's dynamic
// relative asset reads. Keep the WASM/data files next to that bundled module.
const root = fileURLToPath(new URL("../", import.meta.url));
const source = dirname(fileURLToPath(import.meta.resolve("@electric-sql/pglite")));
async function visit(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await visit(path);
    else if (entry.name === "electric-sql__pglite.mjs") {
      for (const asset of ["pglite.data", "pglite.wasm", "initdb.wasm", "initdb.js"]) {
        await copyFile(join(source, asset), join(directory, asset));
      }
      console.log("[package] Included PGLite runtime assets");
    }
  }
}
await visit(join(root, ".vercel/output/functions"));
