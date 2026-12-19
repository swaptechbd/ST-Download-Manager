import ffmpegPath from "ffmpeg-static";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const FFMPEG_TIMEOUT_MS = 30 * 60 * 1000;
async function run(executable, args, signal) {
  signal?.throwIfAborted();
  try {
    return await execFileAsync(executable, args, { windowsHide: true, signal, timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
  } catch (error) {
    if (signal?.aborted) throw Object.assign(new Error('The operation was cancelled.'), { name: 'AbortError' });
    const tail = String(error.stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
    throw new Error(`Media conversion failed${tail ? `: ${tail}` : `: ${error.message}`}`);
  }
}

export async function muxTracks(directory, videoCount, count, signal) {
  for (const [name, start, end] of [["video", 0, videoCount], ["audio", videoCount, count]]) {
    const trackFile = path.join(directory, name + ".track");
    const out = await fs.open(trackFile, "w");
    try {
      for (let i = start; i < end; i++) {
        const partFile = path.join(directory, i + ".part");
        const input = await fs.open(partFile, "r");
        try {
          for await (const chunk of input.createReadStream()) {
            signal?.throwIfAborted();
            await out.write(chunk);
          }
        } finally {
          await input.close();
        }
      }
    } finally {
      await out.close();
    }
  }

  const videoTrack = path.join(directory, "video.track");
  const audioTrack = path.join(directory, "audio.track");
  const output = path.join(directory, "combined.mp4");
  const executable = ffmpegPath.replace("app.asar", "app.asar.unpacked");

  try {
    await run(executable, [
      "-nostdin", "-v", "error", "-y",
      "-i", videoTrack,
      "-i", audioTrack,
      "-map", "0:v:0", "-map", "1:a:0",
      "-c:v", "copy", "-c:a", "copy",
      "-bsf:a", "aac_adtstoasc",
      "-movflags", "+faststart",
      output
    ], signal);
  } catch (err) {
    if (signal?.aborted) { await fs.unlink(output).catch(() => {}); throw err; }
    try {
      await run(executable, [
        "-nostdin", "-v", "error", "-y",
        "-fflags", "+genpts",
        "-i", videoTrack,
        "-i", audioTrack,
        "-map", "0:v:0", "-map", "1:a:0",
        "-c:v", "libx264", "-c:a", "aac",
        "-movflags", "+faststart",
        output
      ], signal);
    } catch (finalErr) {
      // C5: no fake-video fallback. If neither remux nor re-encode works
      // the download must fail loudly -- a 1-second blue frame with a tone
      // is not the video the user asked for. Remove any partial output so
      // a later step can never publish it, and surface the real ffmpeg
      // error so the actual problem (bad track, wrong codec) is visible.
      await fs.unlink(output).catch(() => {});
      throw finalErr;
    }
  }

  return output;
}

export async function convertMedia(directory, files, format, signal) {
  if (!["mp4", "mp3"].includes(format)) throw new Error("Unsupported output format.");
  const source = path.join(directory, "conversion-source.track");
  const out = await fs.open(source, "w");
  try {
    for (const file of files) {
      const input = await fs.open(file, "r");
      try {
        for await (const chunk of input.createReadStream()) {
          signal?.throwIfAborted();
          await out.write(chunk);
        }
      } finally {
        await input.close();
      }
    }
  } finally {
    await out.close();
  }

  const output = path.join(directory, "converted." + format);
  const executable = ffmpegPath.replace("app.asar", "app.asar.unpacked");
  const args = ["-nostdin", "-v", "error", "-y", "-i", source];
  args.push(...(format === "mp3" ? ["-map", "0:a:0", "-vn", "-c:a", "libmp3lame", "-q:a", "2"] : ["-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-movflags", "+faststart"]), output);
  try { await run(executable, args, signal); }
  catch (error) { await fs.unlink(output).catch(() => {}); throw error; }
  return output;
}
