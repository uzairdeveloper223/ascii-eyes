import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(ROOT, "dist");

// Python files copied next to the built page so the browser can bundle them into
// the downloadable local kit (zip). Listed in site-manifest.json by closeBundle.
const KIT_PY = ["launch.py", "termrender.py"];

// Files inside dist/ that belong in the kit. Anything else (e.g. a local
// eyes.mp4 sitting in public/) is deliberately never listed or bundled.
const KIT_SITE_FILES = (distDir) => {
  const files = ["index.html"];
  const walk = (folder, prefix) => {
    const dir = path.join(distDir, folder);
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = `${prefix}${entry.name}`;
      if (entry.isDirectory()) walk(`${folder}/${entry.name}`, `${rel}/`);
      else files.push(rel);
    }
  };
  walk("assets", "assets/");
  walk("py", "py/");
  return files.sort();
};

function localKitPlugin() {
  return {
    name: "ascii-eyes-local-kit",
    // Dev server: expose the py sources and the last built manifest so the kit
    // button also works against `vite dev` (after a `npm run build`).
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url || "").split("?")[0];
        if (url === "/site-manifest.json") {
          const manifest = path.join(DIST, "site-manifest.json");
          if (!fs.existsSync(manifest)) {
            res.statusCode = 404;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: "No dist build yet. Run `npm run build` first." }));
            return;
          }
          res.setHeader("Content-Type", "application/json");
          res.end(fs.readFileSync(manifest));
          return;
        }
        const match = url.match(/^\/py\/(launch|termrender)\.py$/);
        if (match) {
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.end(fs.readFileSync(path.join(ROOT, `${match[1]}.py`)));
          return;
        }
        next();
      });
    },
    generateBundle() {
      for (const file of KIT_PY) {
        this.emitFile({
          type: "asset",
          fileName: `py/${file}`,
          source: fs.readFileSync(path.join(ROOT, file)),
        });
      }
    },
    closeBundle() {
      if (!fs.existsSync(path.join(DIST, "index.html"))) return;
      const files = KIT_SITE_FILES(DIST);
      fs.writeFileSync(
        path.join(DIST, "site-manifest.json"),
        JSON.stringify({ files }, null, 2) + "\n"
      );
    },
  };
}

// Relative base so `dist/` works from a sub-path (GitHub Pages project site,
// the local launcher's server, or the unzipped local kit).
export default defineConfig({
  base: "./",
  plugins: [localKitPlugin()],
  server: {
    host: "0.0.0.0",
    port: 5173,
  },
});
