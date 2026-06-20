const express = require('express');
const http = require('http');
const https = require('https');
const path = require('path');
const fs = require('fs');
const { WebSocketServer } = require('ws');
const {
  MediaEncoder,
  VIDEO_FPS,
  AUDIO_SAMPLE_RATE,
  AUDIO_CHANNELS
} = require('./encoder');

const PORT = process.env.PORT || 8080;
let SOURCE_TYPE = process.env.SOURCE_TYPE || 'file';
let SOURCE_PATH = process.env.SOURCE_PATH || path.join(__dirname, '..', 'test.mp4');

if (SOURCE_TYPE === 'file' && !fs.existsSync(SOURCE_PATH)) {
  console.log(`[Warn] test.mp4 not found at ${SOURCE_PATH}, falling back to FFmpeg testsrc`);
  SOURCE_TYPE = 'testsrc';
  SOURCE_PATH = 'lavfi-test';
}

const app = express();

app.use((req, res, next) => {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  next();
});

app.use(express.static(path.join(__dirname, '..', 'public')));

const unpkgCache = new Map();

app.get('/unpkg/*', (req, res) => {
  const pkgPath = req.params[0];
  const unpkgUrl = `https://unpkg.com/${pkgPath}`;
  const cacheKey = unpkgUrl;

  if (unpkgCache.has(cacheKey)) {
    const cached = unpkgCache.get(cacheKey);
    res.set(cached.headers);
    return res.send(cached.body);
  }

  console.log(`[Proxy] GET ${unpkgUrl}`);

  const upReq = https.get(unpkgUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (upRes) => {
    if (upRes.statusCode === 301 || upRes.statusCode === 302) {
      const redirect = upRes.headers.location;
      console.log(`[Proxy] Redirect to ${redirect}`);
      upRes.resume();
      const newUrl = new URL(redirect, 'https://unpkg.com').toString();
      https.get(newUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (r2) => finalize(r2)).on('error', (e) => {
        console.error('[Proxy] Redirect error:', e.message);
        res.status(502).send('Proxy error');
      });
      return;
    }
    finalize(upRes);

    function finalize(response) {
      const chunks = [];
      response.on('data', (c) => chunks.push(c));
      response.on('end', () => {
        const body = Buffer.concat(chunks);
        const headers = {
          'content-type': response.headers['content-type'] || 'application/octet-stream',
          'cache-control': 'public, max-age=86400'
        };
        const ct = response.headers['content-type'];
        if (ct) headers['content-type'] = ct;
        if (response.headers['cross-origin-embedder-policy']) {
          headers['cross-origin-embedder-policy'] = 'require-corp';
        }
        if (response.headers['cross-origin-opener-policy']) {
          headers['cross-origin-opener-policy'] = 'same-origin';
        }
        headers['cross-origin-resource-policy'] = 'cross-origin';

        if (body.length < 50 * 1024 * 1024) {
          unpkgCache.set(cacheKey, { headers, body });
        }
        res.set(headers);
        res.send(body);
      });
      response.on('error', (e) => {
        console.error('[Proxy] Response error:', e.message);
        if (!res.headersSent) res.status(502).send('Proxy error');
      });
    }
  });

  upReq.on('error', (e) => {
    console.error('[Proxy] Request error:', e.message);
    res.status(502).send('Proxy error');
  });
});

app.get('/config', (req, res) => {
  res.json({
    videoFps: VIDEO_FPS,
    audioSampleRate: AUDIO_SAMPLE_RATE,
    audioChannels: AUDIO_CHANNELS,
    sourceType: SOURCE_TYPE,
    sourcePath: SOURCE_PATH
  });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/stream' });

const clients = new Set();

const encoder = new MediaEncoder(SOURCE_TYPE, SOURCE_PATH);

encoder.onVideo((packet) => {
  clients.forEach((ws) => {
    if (ws.readyState === 1) {
      ws.send(packet, { binary: true });
    }
  });
});

encoder.onAudio((packet) => {
  clients.forEach((ws) => {
    if (ws.readyState === 1) {
      ws.send(packet, { binary: true });
    }
  });
});

wss.on('connection', (ws) => {
  console.log(`[WS] Client connected. Total: ${clients.size + 1}`);
  clients.add(ws);

  const cfg = encoder.getConfig();
  const initMsg = JSON.stringify({
    type: 'init',
    videoFps: cfg.videoFps,
    videoWidth: cfg.videoWidth,
    videoHeight: cfg.videoHeight,
    audioSampleRate: cfg.audioSampleRate,
    audioChannels: cfg.audioChannels
  });
  ws.send(initMsg);

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: msg.ts }));
      }
      if (msg.type === 'stats') {
        ws.send(JSON.stringify({ type: 'stats', ...encoder.getStats() }));
      }
    } catch (e) {
      // ignore non-JSON messages
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
    console.log(`[WS] Client disconnected. Total: ${clients.size}`);
  });

  ws.on('error', (err) => {
    console.error('[WS] Client error:', err.message);
    clients.delete(ws);
  });
});

encoder.probe().then((probeRes) => {
  console.log(`[Probe] Stream info: ${probeRes.width}x${probeRes.height} @ ${probeRes.videoFps}fps / ${probeRes.audioSampleRate}Hz ${probeRes.audioChannels}ch`);
  encoder.start();
}).catch((e) => {
  console.warn('[Probe] Failed, using defaults:', e.message);
  encoder.start();
});

server.listen(PORT, () => {
  console.log(`========================================`);
  console.log(` H.264 WASM Stream Server`);
  console.log(`========================================`);
  console.log(` HTTP:    http://localhost:${PORT}`);
  console.log(` WS:      ws://localhost:${PORT}/stream`);
  console.log(` Source:  ${SOURCE_TYPE} -> ${SOURCE_PATH}`);
  console.log(` Video:   H.264 Annex B @ ${VIDEO_FPS}fps`);
  console.log(` Audio:   PCM s16le ${AUDIO_SAMPLE_RATE}Hz ${AUDIO_CHANNELS}ch`);
  console.log(`========================================`);
  console.log(` Place an MP4 file at test.mp4 in the project root,`);
  console.log(` or set SOURCE_TYPE=camera and SOURCE_PATH="<dshow device>"`);
  console.log(`========================================`);
});

const statsInterval = setInterval(() => {
  const stats = encoder.getStats();
  console.log(`[Stats] Video: ${stats.videoMB} MB | Audio: ${stats.audioMB} MB | Clients: ${clients.size}`);
}, 10000);

function shutdown() {
  console.log('\n[Shutdown] Stopping encoder and server...');
  clearInterval(statsInterval);
  encoder.stop();
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
