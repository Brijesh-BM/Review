// Makes the before/after clip on the home page from an original and its restored version.
//   node scripts/make-demo-clip.js original.mp4 restored.mkv [--start 12] [--seconds 6] [--out public/media/demo]
// Writes demo.mp4 (silent; the original on top, the restored picture below, so they can never drift apart) and
// demo.jpg (its first frame). Titles, dates and location stored in the originals are left out. Only use footage
// you have the right to publish. Then set data-clip="/media/demo" on #demoStage in public/index.html.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? def : args.splice(i, 2)[1];
};
const start = Number(opt('start', 0));
const seconds = Number(opt('seconds', 6));
const out = path.resolve(opt('out', path.join(__dirname, '..', 'public', 'media', 'demo')));
const [before, after] = args;
if (!before || !after || !(start >= 0) || !(seconds > 0 && seconds <= 15)) {
  console.error('Usage: node scripts/make-demo-clip.js original restored [--start seconds] [--seconds 1-15] [--out folder/name]');
  process.exit(1);
}

const [W, H] = [800, 500]; // the frame on the home page
const MAX_BYTES = 1.5 * 1024 * 1024;
const ffmpeg = (...a) => {
  const r = spawnSync(process.env.FFMPEG || 'ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...a], { encoding: 'utf8' });
  if (r.status !== 0) { console.error(r.error ? r.error.message : r.stderr); process.exit(1); }
};
const fit = `fps=24,scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H},setsar=1,format=yuv420p,setpts=PTS-STARTPTS`;
const cut = (file) => ['-ss', String(start), '-t', String(seconds), '-i', file];

fs.mkdirSync(path.dirname(out), { recursive: true });
let bytes = 0;
for (const crf of [25, 28, 31, 34]) { // smaller until it loads quickly on a phone
  ffmpeg(...cut(before), ...cut(after), '-filter_complex', `[0:v:0]${fit}[a];[1:v:0]${fit}[b];[a][b]vstack=shortest=1[v]`,
    '-map', '[v]', '-an', '-map_metadata', '-1', '-map_chapters', '-1', '-c:v', 'libx264', '-preset', 'slow', '-crf', String(crf),
    '-profile:v', 'high', '-g', '48', '-movflags', '+faststart', `${out}.mp4`);
  bytes = fs.statSync(`${out}.mp4`).size;
  if (bytes <= MAX_BYTES) break;
}
ffmpeg('-i', `${out}.mp4`, '-frames:v', '1', '-q:v', '5', '-map_metadata', '-1', `${out}.jpg`);
console.log(`${out}.mp4  ${(bytes / 1024).toFixed(0)} KB\n${out}.jpg  ${(fs.statSync(`${out}.jpg`).size / 1024).toFixed(0)} KB`);
if (bytes > MAX_BYTES) console.log('Still over 1.5 MB: use a shorter piece (--seconds) or one with less movement.');
