import { createHash } from "node:crypto"
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { releaseTarget } from "../src/update.ts"
import { checkTag, isSemver, manifestVersions, packageVersion } from "./release-prepare.ts"

const root = path.resolve(import.meta.dir, "..")

const TARGETS = [
  ["darwin-arm64", "bun-darwin-arm64"],
  ["darwin-x64", "bun-darwin-x64"],
  ["linux-x86_64", "bun-linux-x64"],
  ["linux-aarch64", "bun-linux-arm64"],
  ["windows-x64", "bun-windows-x64"],
  ["windows-arm64", "bun-windows-arm64"],
] as const

const run = (cmd: string[], cwd: string): string => {
  const res = Bun.spawnSync(cmd, { cwd, stderr: "pipe" })
  if (res.exitCode !== 0) {
    throw new Error(`${cmd.join(" ")}: ${res.stderr.toString().trim()}`)
  }
  return res.stdout.toString().trim()
}

const loud = (cmd: string[], cwd: string) => {
  const res = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" })
  if (res.exitCode !== 0) {
    throw new Error(`${cmd.join(" ")} exited with ${res.exitCode}`)
  }
}

const notesFor = (changelog: string, version: string): string => {
  const head = `## [${version}]`
  const start = changelog.indexOf(head)
  if (start < 0) {
    throw new Error(`CHANGELOG.md has no ${head} section`)
  }
  const body = changelog.slice(start + head.length)
  const end = body.indexOf("\n## [")
  return body.slice(body.indexOf("\n") + 1, end < 0 ? undefined : end).trim()
}

const sha256File = async (file: string): Promise<string> =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex")

const SIGN =
  process.platform === "darwin"
    ? ["codesign", "--force", "--sign", "-"]
    : ["rcodesign", "sign", "--binary-identifier", "tabsmith"]

const smoke = (bin: string, version: string) => {
  const reported = run([bin, "--version"], path.dirname(bin))
  if (reported !== version) {
    throw new Error(`${bin} reports ${reported}, not ${version}`)
  }
}

const build = async (
  src: string,
  out: string,
  tag: string,
): Promise<{
  readonly files: string[]
  readonly targetFiles: Record<string, string>
}> => {
  const files: string[] = []
  const targetFiles: Record<string, string> = {}
  for (const [target, bunTarget] of TARGETS) {
    const isWindows = target.startsWith("windows-")
    const binName = isWindows ? "tabsmith.exe" : "tabsmith"
    const stage = path.join(out, `stage-${target}`)
    await mkdir(stage, { recursive: true })
    const bin = path.join(stage, binName)
    loud(["bun", "run", "build", `--target=${bunTarget}`, "--outfile", bin], src)
    if (target.startsWith("darwin-")) {
      run([...SIGN, bin], src)
    }
    if (target === releaseTarget(process.platform, process.arch, false)) {
      smoke(bin, tag.replace(/^v/, ""))
    }
    for (const item of ["extension", "README.md", "LICENSE"]) {
      await cp(path.join(src, item), path.join(stage, item), { recursive: true })
    }
    const archive = isWindows ? `tabsmith-${target}.zip` : `tabsmith-${target}.tar.gz`
    if (isWindows) {
      run(
        [
          "python3",
          "-m",
          "zipfile",
          "-c",
          path.join(out, archive),
          binName,
          "extension",
          "README.md",
          "LICENSE",
        ],
        stage,
      )
    } else {
      run(
        [
          "tar",
          "-czf",
          path.join(out, archive),
          "-C",
          stage,
          binName,
          "extension",
          "README.md",
          "LICENSE",
        ],
        out,
      )
    }
    files.push(archive)
    targetFiles[target] = archive
  }
  loud(["bun", "run", "pack:extension"], src)
  const zip = (await readdir(path.join(src, "dist"))).find((file) => file.endsWith(".zip"))
  if (!zip) {
    throw new Error("pack:extension wrote no zip")
  }
  const store = `tabsmith-browser-bridge-${tag}.zip`
  await cp(path.join(src, "dist", zip), path.join(out, store))
  files.push(store)
  return { files, targetFiles }
}

const main = async () => {
  const tag = process.argv[2] ?? ""
  const version = tag.replace(/^v/, "")
  if (!tag.startsWith("v") || !isSemver(version)) {
    throw new Error("usage: bun run publish vX.Y.Z")
  }
  run(["git", "rev-parse", "--verify", `refs/tags/${tag}`], root)
  if (
    run(["gh", "release", "list", "--json", "tagName", "--jq", ".[].tagName"], root)
      .split("\n")
      .includes(tag)
  ) {
    throw new Error(`release ${tag} already exists`)
  }

  const tmp = await mkdtemp(path.join(os.tmpdir(), "tabsmith-publish-"))
  const src = path.join(tmp, "src")
  const out = path.join(tmp, "out")
  run(["git", "worktree", "add", "--detach", src, tag], root)
  try {
    const pkgVer = packageVersion(await readFile(path.join(src, "package.json"), "utf8"))
    const manifest = manifestVersions(
      await readFile(path.join(src, "extension/manifest.json"), "utf8"),
    )
    const errors = checkTag(tag, pkgVer, manifest)
    if (errors.length > 0) {
      throw new Error(errors.join("; "))
    }
    loud(["bun", "install", "--frozen-lockfile"], src)
    loud(["bun", "run", "check"], src)
    await mkdir(out)
    const { files, targetFiles } = await build(src, out, tag)
    const checksumLines: string[] = []
    const assets: Record<string, { readonly file: string; readonly sha256: string }> = {}
    for (const file of files) {
      const digest = await sha256File(path.join(out, file))
      checksumLines.push(`${digest}  ${file}`)
      const targetEntry = Object.entries(targetFiles).find(([, name]) => name === file)
      if (targetEntry) {
        assets[targetEntry[0]] = { file, sha256: digest }
      }
    }
    await writeFile(path.join(out, "checksums.txt"), `${checksumLines.join("\n")}\n`)
    const manifestJson = {
      version,
      tag,
      pub_date: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      assets,
    }
    await writeFile(path.join(out, "latest.json"), `${JSON.stringify(manifestJson, null, 2)}\n`)
    const notes = path.join(tmp, "notes.md")
    await writeFile(
      notes,
      notesFor(await readFile(path.join(src, "CHANGELOG.md"), "utf8"), version),
    )

    loud(["git", "push", "origin", tag], root)
    loud(
      [
        "gh",
        "release",
        "create",
        tag,
        "--verify-tag",
        "--title",
        tag,
        "--notes-file",
        notes,
        ...(version.includes("-") ? ["--prerelease"] : []),
        ...files.map((file) => path.join(out, file)),
        path.join(out, "checksums.txt"),
        path.join(out, "latest.json"),
      ],
      root,
    )
  } finally {
    run(["git", "worktree", "remove", "--force", src], root)
    await rm(tmp, { recursive: true, force: true })
  }
}

await main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
