const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const MAX_ACTIVE_DOWNLOADS = Number(process.env.MAX_ACTIVE_DOWNLOADS) || 2;
const MAX_REQUESTS_PER_10_MIN = Number(process.env.MAX_REQUESTS_PER_10_MIN) || 10;

// Render and similar hosts sit behind a reverse proxy.
app.set('trust proxy', 1);
app.use(express.json({ limit: '10kb' }));
app.use(express.static(__dirname, { index: false }));

const platforms = {
  YouTube: ['youtube.com', 'youtu.be'],
  Facebook: ['facebook.com', 'fb.watch'],
  TikTok: ['tiktok.com'],
  Instagram: ['instagram.com']
};

function validateMediaUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== '443') return null;
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    for (const [platform, domains] of Object.entries(platforms)) {
      if (domains.some(domain => host === domain || host.endsWith(`.${domain}`))) {
        return { url: parsed.href, platform };
      }
    }
  } catch (_) {}
  return null;
}

// Basic per-IP request limit to reduce accidental or automated abuse.
const requestLog = new Map();
function rateLimit(req, res, next) {
  const now = Date.now();
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const windowMs = 10 * 60 * 1000;
  const recent = (requestLog.get(ip) || []).filter(t => now - t < windowMs);
  if (recent.length >= MAX_REQUESTS_PER_10_MIN) {
    return res.status(429).json({ success: false, message: 'Too many requests. Please try again later.' });
  }
  recent.push(now);
  requestLog.set(ip, recent);
  next();
}

let activeDownloads = 0;
function cleanupTempDir(tempDir) {
  fs.rm(tempDir, { recursive: true, force: true }, err => {
    if (err) console.error('Temporary folder cleanup error:', err.message);
  });
}

app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/api/status', (_req, res) => {
  res.json({ success: true, message: 'MediaDownloader backend is running.' });
});

app.post('/api/download', rateLimit, (req, res) => {
  const { url, format } = req.body || {};
  const media = validateMediaUrl(url);
  if (!media) return res.status(400).json({ success: false, message: 'Enter a valid HTTPS link from a supported platform.' });
  if (!['mp4', 'mp3'].includes(format)) return res.status(400).json({ success: false, message: 'Choose MP4 or MP3.' });
  res.json({
    success: true,
    platform: media.platform,
    format: format.toUpperCase(),
    title: `${media.platform} Media`,
    downloadUrl: `/stream?url=${encodeURIComponent(media.url)}&format=${format}`
  });
});

app.get('/stream', rateLimit, (req, res) => {
  const media = validateMediaUrl(req.query.url);
  const format = req.query.format;
  if (!media || !['mp4', 'mp3'].includes(format)) return res.status(400).send('Invalid media request.');
  if (activeDownloads >= MAX_ACTIVE_DOWNLOADS) return res.status(503).send('The server is busy. Please try again shortly.');

  let tempDir;
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-downloader-'));
  } catch (err) {
    console.error('Temporary folder error:', err);
    return res.status(500).send('Could not create a temporary download folder.');
  }

  const isAudio = format === 'mp3';
  const outputTemplate = path.join(tempDir, 'media.%(ext)s');
  const args = ['--no-playlist', '--no-warnings', '--socket-timeout', '20', '--max-filesize', '500M', '-o', outputTemplate];
  if (isAudio) args.push('-x', '--audio-format', 'mp3');
  else args.push('-f', 'bestvideo[vcodec^=avc1]+bestaudio[ext=m4a]/best[ext=mp4]/best', '--merge-output-format', 'mp4');
  args.push(media.url);

  const ytDlpPath = process.env.YT_DLP_PATH || (process.platform === 'win32' ? path.join(__dirname, 'yt-dlp.exe') : 'yt-dlp');
  let child;
  let finished = false;
  let clientDisconnected = false;
  let errorOutput = '';
  activeDownloads += 1;

  function finishCleanup() {
    if (finished) return;
    finished = true;
    activeDownloads = Math.max(0, activeDownloads - 1);
    cleanupTempDir(tempDir);
  }

  try {
    child = spawn(ytDlpPath, args, { shell: false, windowsHide: true });
  } catch (err) {
    finishCleanup();
    console.error('Could not start yt-dlp:', err.message);
    return res.status(500).send('Downloader could not start. Check yt-dlp installation.');
  }

  child.stderr.on('data', data => {
    errorOutput = (errorOutput + data.toString()).slice(-5000);
  });
  child.on('error', err => {
    console.error('yt-dlp process error:', err.message);
    if (!res.headersSent && !res.destroyed) res.status(500).send('yt-dlp could not start. Check its installation.');
    finishCleanup();
  });
  child.on('close', code => {
    if (clientDisconnected || res.destroyed) return finishCleanup();
    if (code !== 0) {
      console.error('yt-dlp failed:', errorOutput);
      if (!res.headersSent) res.status(422).send('Could not process this link. Check that the media is public and that you have permission to download it.');
      return finishCleanup();
    }

    let outputFiles;
    try { outputFiles = fs.readdirSync(tempDir); }
    catch (err) {
      console.error('Output folder error:', err.message);
      if (!res.headersSent) res.status(500).send('Could not read the processed file.');
      return finishCleanup();
    }
    const outputFile = outputFiles.find(name => name.toLowerCase().endsWith(`.${format}`));
    if (!outputFile) {
      if (!res.headersSent) res.status(500).send('Output file was not created. Make sure FFmpeg is installed.');
      return finishCleanup();
    }
    res.download(path.join(tempDir, outputFile), `MediaDownloader.${format}`, err => {
      if (err) console.error('Download response error:', err.message);
      finishCleanup();
    });
  });

  res.on('close', () => {
    if (!res.writableEnded) {
      clientDisconnected = true;
      if (child && !child.killed) child.kill();
    }
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log('--------------------------------');
  console.log(' MediaDownloader Server Started');
  console.log(` http://localhost:${PORT}`);
  console.log('--------------------------------');
});
