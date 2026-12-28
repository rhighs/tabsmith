import { realpath, stat } from "node:fs/promises"
import path from "node:path"
import { uploadAllowlist } from "./config.ts"

const resolveRoots = async (roots: readonly string[]): Promise<string[]> => {
  const resolved: string[] = []
  for (const root of roots) {
    const abs = path.resolve(root)
    try {
      resolved.push(await realpath(abs))
    } catch {
      resolved.push(abs)
    }
  }
  return resolved
}

export const isInsideRoot = (
  candidate: string,
  root: string,
  options: { readonly sep?: string; readonly caseInsensitive?: boolean } = {},
): boolean => {
  const sep = options.sep ?? path.sep
  const caseInsensitive = options.caseInsensitive ?? process.platform === "win32"
  const normCandidate = caseInsensitive ? candidate.toLowerCase() : candidate
  const normRoot = caseInsensitive ? root.toLowerCase() : root
  if (normCandidate === normRoot) {
    return true
  }
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`
  return normCandidate.startsWith(prefix)
}

export async function validateUploadFiles(
  inputPaths: readonly string[],
  allowedDirs: readonly string[] = uploadAllowlist(),
): Promise<string[]> {
  if (inputPaths.length === 0) {
    throw new Error("upload needs at least one file path")
  }
  const roots = await resolveRoots(allowedDirs)
  if (roots.length === 0) {
    throw new Error("no upload directories are allow-listed; set TABSMITH_UPLOAD_DIRS")
  }
  const validated: string[] = []
  for (const raw of inputPaths) {
    const trimmed = raw.trim()
    if (!trimmed) {
      throw new Error("upload file path cannot be empty")
    }
    const abs = path.resolve(trimmed)
    const info = await stat(abs).catch(() => undefined)
    if (!info?.isFile()) {
      throw new Error(`upload file not found or not a regular file: ${abs}`)
    }
    const real = await realpath(abs)
    const allowed = roots.some((root) => isInsideRoot(real, root))
    if (!allowed) {
      throw new Error(
        `upload path "${real}" is outside allow-listed directories (${roots.join(", ")}); set TABSMITH_UPLOAD_DIRS to allow it`,
      )
    }
    validated.push(real)
  }
  return validated
}
