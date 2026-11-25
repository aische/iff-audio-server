import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { mkdir, readdir, rename, stat, unlink } from "node:fs/promises";

/**
 * Browsers seek VBR MP3s by estimating a byte offset (from the Xing table of
 * contents or the average bitrate) and then report the requested time, not the
 * time they landed on. On this library that puts the audio seconds away from
 * the playhead after every seek. The same MP3 frames in an MP4 container come
 * with a per-frame index, so seeking is exact. Remuxing copies the audio
 * unchanged and takes a fraction of a second, so it is done on first play and
 * cached.
 */

const monorepoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

export function playbackCachePath(): string {
  const raw = process.env.PLAYBACK_CACHE_PATH?.trim();
  if (!raw) return path.join(os.tmpdir(), "iff-playback");
  return path.isAbsolute(raw) ? raw : path.resolve(monorepoRoot, raw);
}

const inflight = new Map<string, Promise<string>>();

/**
 * Path of an MP4 remux of `srcPath` in `cacheDir`, creating it if needed.
 * Keyed by track id plus the source's size and mtime, so a replaced file gets
 * a fresh copy (older copies of the same track are removed).
 */
export async function playbackFile(
  trackId: string,
  srcPath: string,
  cacheDir: string,
): Promise<string> {
  const info = await stat(srcPath);
  const name = `${trackId}-${info.size}-${Math.floor(info.mtimeMs)}.m4a`;
  const dest = path.join(cacheDir, name);

  try {
    await stat(dest);
    return dest;
  } catch {
    // Not cached yet.
  }

  const pending = inflight.get(dest);
  if (pending) return pending;

  const task = (async () => {
    await mkdir(cacheDir, { recursive: true });
    const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
    try {
      await remux(srcPath, tmp);
      await rename(tmp, dest);
    } catch (e) {
      await unlink(tmp).catch(() => undefined);
      throw e;
    }
    await removeStaleCopies(cacheDir, trackId, name);
    return dest;
  })();

  inflight.set(dest, task);
  try {
    return await task;
  } finally {
    inflight.delete(dest);
  }
}

function remux(srcPath: string, destPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      "ffmpeg",
      [
        "-v", "error",
        "-nostdin",
        "-i", srcPath,
        "-map", "0:a:0",
        "-c:a", "copy",
        "-movflags", "+faststart",
        "-f", "mp4",
        "-y", destPath,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    proc.stderr.on("data", (data: Buffer) => {
      if (stderr.length < 4000) stderr += data.toString();
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(`ffmpeg exited with ${code}: ${stderr.trim() || "no output"}`),
        );
    });
  });
}

async function removeStaleCopies(dir: string, trackId: string, keep: string) {
  const entries = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(
    entries
      .filter((f) => f.startsWith(`${trackId}-`) && f.endsWith(".m4a") && f !== keep)
      .map((f) => unlink(path.join(dir, f)).catch(() => undefined)),
  );
}
