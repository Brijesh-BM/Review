// Central configuration. Every value can be overridden with an environment variable.
const path = require('path');
const { siteOrigin } = require('./site');

const ROOT = path.resolve(__dirname, '..');
const DATA = process.env.REVIVE_DATA ? path.resolve(process.env.REVIVE_DATA) : path.join(ROOT, 'data');
const EXE = process.platform === 'win32' ? '.exe' : '';

module.exports = {
  ROOT,
  HOST: process.env.HOST || '127.0.0.1',
  TRUST_PROXY: process.env.TRUST_PROXY === '1', // behind a reverse proxy (Caddy/nginx): trust X-Forwarded-Proto/Host
  PORT: Number(process.env.PORT) || 4000,

  DATA,
  UPLOADS: path.join(DATA, 'uploads'),
  WORK: path.join(DATA, 'work'),
  OUTPUT: path.join(DATA, 'output'),
  PREVIEWS: path.join(DATA, 'previews'),
  IMAGES: path.join(DATA, 'images'), // Revive Images: uploaded stills and their results
  JOBS_DIR: path.join(DATA, 'jobs'), // Per-job atomic JSON files (avoids rewriting one huge jobs.json)
  JOBS_FILE: path.join(DATA, 'jobs.json'), // Legacy file (auto-migrated on startup)

  IMAGE_MAX_MB: Number(process.env.IMAGE_MAX_MB) || 200,
  MAX_UPLOAD_GB: Number(process.env.MAX_UPLOAD_GB) || 100, // Hard cap per video upload
  QUOTA_GB_PER_USER: Number(process.env.QUOTA_GB_PER_USER) || 0, // 0 = unlimited
  RETENTION_DAYS: Number(process.env.RETENTION_DAYS) || 0, // 0 = keep until deleted
  INCOMPLETE_UPLOAD_HOURS: Number(process.env.INCOMPLETE_UPLOAD_HOURS) || 48,
  ALLOW_SIGNUP: process.env.ALLOW_SIGNUP === '1', // 1 = open self-registration (off by default for private servers)
  STRICT_PRIVACY: process.env.STRICT_PRIVACY === '1', // 1 = admins cannot browse other users' private media
  BLOCK_PRIVATE_WORKERS: process.env.BLOCK_PRIVATE_WORKERS === '1', // 1 = block loopback/RFC1918/metadata worker URLs
  CONTACT_EMAIL: process.env.CONTACT_EMAIL || '', // shown in the site footer, Terms, Privacy and FAQ; hidden when empty

  // Public address, e.g. https://video.example.com: used for sharing tags, robots.txt and the sitemap.
  // Empty = not public: search engines are asked not to list the site.
  SITE_URL: siteOrigin(process.env.SITE_URL),

  // Uploads are sent in chunks so multi-GB movies survive interruptions.
  CHUNK_SIZE: 16 * 1024 * 1024,

  // Long videos are cut into segments that are processed (and resumed) independently.
  SEGMENT_SECONDS: Number(process.env.SEGMENT_SECONDS) || 60, // classic engine
  AI_SEGMENT_SECONDS: Number(process.env.AI_SEGMENT_SECONDS) || 10, // AI engine (bounded temp disk use)
  REMOTE_SEGMENT_SECONDS: Number(process.env.REMOTE_SEGMENT_SECONDS) || 20, // GPU worker engine
  // How restored footage travels to GPU workers: auto = lossless on your own network, visually lossless
  // H.264 (about 12x smaller) when a worker is reached over the internet; or force 'lossless' / 'compact'.
  // How long a job waits for a GPU worker to come back (Kaggle restarts, a new tunnel address) before a segment fails.
  REMOTE_OUTAGE_SECONDS: Number(process.env.REMOTE_OUTAGE_SECONDS) || 900,
  REMOTE_TRANSPORT: (process.env.REMOTE_TRANSPORT || 'auto').toLowerCase(),
  PREROLL_SECONDS: 5, // decoded before each segment: temporal filters get history, seek losses are absorbed

  // Parallel segments. AI default 2 = one segment on the GPU while the next is extracted/encoded.
  WORKERS: Number(process.env.WORKERS) || 0, // 0 = automatic (per job: Classic 1, AI 2)
  LOCAL_SLOTS: Number(process.env.LOCAL_SLOTS) || 2, // segments running at once on THIS computer, across all jobs
  MAX_ACTIVE_JOBS: Number(process.env.MAX_ACTIVE_JOBS) || 4, // jobs that share the machine at the same time
  AI_GPU: process.env.AI_GPU || 'auto',

  FFMPEG: process.env.FFMPEG || 'ffmpeg',
  FFPROBE: process.env.FFPROBE || 'ffprobe',
  AI_DIR: process.env.REALESRGAN_DIR || path.join(ROOT, 'tools', 'realesrgan'),
  AI_BIN_NAME: 'realesrgan-ncnn-vulkan' + EXE,
  RIFE_DIR: process.env.RIFE_DIR || path.join(ROOT, 'tools', 'rife'),
  RIFE_BIN_NAME: 'rife-ncnn-vulkan' + EXE,
  RIFE_MODEL: 'rife-v4.6', // v4 models support exact target frame counts (needed for seamless segment joins)
};
