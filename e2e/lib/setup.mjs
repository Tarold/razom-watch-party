// Generates the test media into e2e/.cache (once). Run: npm run setup (bench.mjs also calls it).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CACHE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '.cache');
/** 120 s, 320x180, VP8 + Opus, a keyframe every second (precise seeks), a frame counter on screen. */
export const CLIP = join(CACHE_DIR, 'clip.webm');
export const CLIP_SECONDS = 120;

export function ensureMedia() {
  if (existsSync(CLIP)) return CLIP;
  mkdirSync(CACHE_DIR, { recursive: true });
  try {
    execFileSync(
      'ffmpeg',
      [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=25:duration=${CLIP_SECONDS}`,
        '-f', 'lavfi', '-i', `sine=frequency=440:duration=${CLIP_SECONDS}`,
        '-c:v', 'libvpx', '-b:v', '150k', '-g', '25', '-keyint_min', '25',
        '-c:a', 'libopus', '-b:a', '32k',
        CLIP,
      ],
      { stdio: 'inherit' },
    );
  } catch (err) {
    throw new Error(`Generating ${CLIP} needs ffmpeg on PATH: ${err.message}`);
  }
  return CLIP;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(`Test media: ${ensureMedia()}`);
}
