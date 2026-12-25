import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const src = path.join(root, "extension")
const manifest: Record<string, unknown> = JSON.parse(
  await readFile(path.join(src, "manifest.json"), "utf8"),
)
const { key: _, ...store } = manifest
const out = path.join(
  root,
  "dist",
  `tabsmith-browser-bridge-${String(manifest.version_name ?? manifest.version)}.zip`,
)

const tmp = await mkdtemp(path.join(os.tmpdir(), "tabsmith-pack-"))
try {
  await cp(src, tmp, {
    recursive: true,
    filter: (p) => path.basename(p) !== ".DS_Store" && !p.endsWith(".pem") && !p.endsWith(".d.ts"),
  })
  await writeFile(path.join(tmp, "manifest.json"), `${JSON.stringify(store, null, 2)}\n`)
  await mkdir(path.dirname(out), { recursive: true })
  await rm(out, { force: true })
  const zip = Bun.spawnSync(["python3", "-m", "zipfile", "-c", out, "."], {
    cwd: tmp,
    stderr: "inherit",
  })
  if (zip.exitCode !== 0) {
    throw new Error(`python3 -m zipfile exited with ${zip.exitCode}`)
  }
} finally {
  await rm(tmp, { recursive: true, force: true })
}
console.log(out)
