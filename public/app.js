(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  let renderer = null;
  let decoder = null;
  let audioPlayer = null;
  let sync = null;
  let client = null;
  let running = false;

  const videoFramesPts = [];
  let decodedFrameCounter = 0;
  let fps = 24;
  let sampleRate = 44100;
  let channels = 2;

  const els = {
    canvas: null,
    startBtn: null,
    stopBtn: null,
    scan: null,
    noise: null,
    sepia: null,
    filterToggle: null,
    clock: null,
    frame: null,
    status: null
  };

  function setStatus(text, type) {
    const badgeClass = type === 'ok' ? 'badge-ok' : type === 'err' ? 'badge-err' : type === 'warn' ? 'badge-warn' : '';
    const badge = badgeClass ? `<span class="badge ${badgeClass}">${type.toUpperCase()}</span>` : '';
    els.status.innerHTML = text + ' ' + badge;
  }

  function appendStatus(text) {
    const current = els.status.innerHTML.split('<span')[0] || els.status.innerHTML;
    els.status.innerHTML = current + '<br>' + text;
  }

  async function initRenderer() {
    try {
      els.canvas = $('glCanvas');
      renderer = new WebGLRenderer(els.canvas);
      setStatus('WebGL renderer initialized', 'ok');
      return true;
    } catch (e) {
      setStatus('WebGL init failed: ' + e.message, 'err');
      return false;
    }
  }

  async function initDecoder() {
    decoder = new H264Decoder({
      onReady: () => {
        appendStatus('FFmpeg WASM loaded &amp; ready');
        tryStartStreaming();
      },
      onFrame: (frame) => {
        decodedFrameCounter++;
        frame.pts = decodedFrameCounter / fps;
        frame.decodedPts = frame.pts;
        sync.feedVideo(frame);
      },
      onError: (e) => {
        appendStatus('Decoder error: ' + e.message);
      }
    });

    setStatus('Loading FFmpeg WASM core...', 'warn');
    decoder.init().catch(e => {
      setStatus('FFmpeg WASM load failed: ' + e.message, 'err');
    });
  }

  async function initAudio() {
    try {
      audioPlayer = new AudioPlayer({
        sampleRate: sampleRate,
        channels: channels,
        volume: 0.8,
        onClockUpdate: (t) => {
          if (sync && sync.isRunning()) {
            sync.updateAudioClock(t);
          }
        }
      });
      setStatus('Audio player initialized', 'ok');
      return true;
    } catch (e) {
      setStatus('Audio init failed: ' + e.message, 'err');
      return false;
    }
  }

  function initSync() {
    sync = new AVSynchronizer({
      fps: fps,
      audioLatency: 0.080,
      videoLead: 0.005
    });

    sync.setCallbacks({
      onVideoFrame: (frame) => {
        try {
          renderer.renderFrame(frame);
        } catch (e) {
          console.error('Render error:', e);
        }
      },
      onAudioChunk: (chunk, playAt) => {
        try {
          audioPlayer.scheduleChunk(chunk, playAt);
        } catch (e) {
          console.error('Audio schedule error:', e);
        }
      },
      onStats: (stats) => {
        els.clock.textContent = `CLK: ${stats.clock.toFixed(3)}s`;
        const dropped = decoder ? decoder.getStats().decodedFrames - decodedFrameCounter : 0;
        els.frame.textContent = `F:${stats.frames} VBuf:${stats.videoBuf} ABuf:${stats.audioBuf.toFixed(2)}s D:${stats.drops}`;

        if (stats.videoBuf > 30) {
          els.frame.style.color = '#f88';
        } else if (stats.videoBuf > 20) {
          els.frame.style.color = '#ff8';
        } else {
          els.frame.style.color = '#8f8';
        }
      }
    });

    setStatus('A/V Synchronizer ready', 'ok');
  }

  function initStreamClient() {
    client = new StreamClient({
      onConnect: () => {
        appendStatus('WebSocket connected');
        tryStartStreaming();
      },
      onDisconnect: () => {
        appendStatus('WebSocket disconnected');
      },
      onError: (e) => {
        appendStatus('WS error: ' + (e.message || String(e)));
      },
      onInit: (config) => {
        fps = config.videoFps || fps;
        sampleRate = config.audioSampleRate || sampleRate;
        channels = config.audioChannels || channels;
        if (sync) sync.fps = fps;
        if (audioPlayer) {
          audioPlayer._sampleRate = sampleRate;
          audioPlayer._channels = channels;
        }
        if (config.videoWidth && config.videoHeight && decoder) {
          decoder.setStreamConfig(config.videoWidth, config.videoHeight);
        }
        appendStatus(`Stream config: ${config.videoWidth || '?'}x${config.videoHeight || '?'} ${fps}fps / ${sampleRate}Hz ${channels}ch`);
      },
      onVideoPacket: (pkt) => {
        if (decoder && decoder._decoderReady) {
          decoder.feed(pkt.data);
          videoFramesPts.push({ pktPts: pkt.pts, fedAt: performance.now() });
          if (videoFramesPts.length > 1000) videoFramesPts.shift();
        }
      },
      onAudioPacket: (pkt) => {
        if (sync) {
          sync.feedAudio(pkt);
        }
      },
      onStats: (s) => {
        if (s.wsLatencyMs !== undefined) {
          appendStatus(`RTT: ${s.wsLatencyMs.toFixed(0)}ms`);
        }
      }
    });

    setStatus('Stream client ready', 'ok');
  }

  function tryStartStreaming() {
    if (!client || !client.connected) return;
    if (!decoder || !decoder._decoderReady) return;
    if (running) return;
    running = true;
    startPlayback();
  }

  async function startPlayback() {
    try {
      await audioPlayer.resume();
      setStatus('Streaming started. Buffering...', 'warn');
    } catch (e) {
      setStatus('Audio resume failed: ' + e.message, 'err');
    }
  }

  function stopAll() {
    running = false;
    if (sync) sync.stop();
    if (client) client.disconnect();
    if (decoder) decoder.flush();
    if (audioPlayer) audioPlayer.stop();
    decodedFrameCounter = 0;
    videoFramesPts.length = 0;
    els.startBtn.disabled = false;
    els.stopBtn.disabled = true;
    setStatus('Stopped');
  }

  function bindUI() {
    els.startBtn = $('startBtn');
    els.stopBtn = $('stopBtn');
    els.scan = $('scanIntensity');
    els.noise = $('noiseIntensity');
    els.sepia = $('sepiaIntensity');
    els.filterToggle = $('filterToggle');
    els.clock = $('clockInfo');
    els.frame = $('frameInfo');
    els.status = $('status');

    els.startBtn.addEventListener('click', async () => {
      els.startBtn.disabled = true;
      els.stopBtn.disabled = false;

      if (audioPlayer) {
        await audioPlayer.resume();
      }

      if (!client) {
        initStreamClient();
      }
      client.connect();
    });

    els.stopBtn.addEventListener('click', stopAll);

    els.scan.addEventListener('input', (e) => {
      if (renderer) renderer.setScanIntensity(parseInt(e.target.value));
    });
    els.noise.addEventListener('input', (e) => {
      if (renderer) renderer.setNoiseIntensity(parseInt(e.target.value));
    });
    els.sepia.addEventListener('input', (e) => {
      if (renderer) renderer.setSepiaIntensity(parseInt(e.target.value));
    });
    els.filterToggle.addEventListener('change', (e) => {
      if (renderer) renderer.setFilterEnabled(e.target.checked);
    });
  }

  async function bootstrap() {
    bindUI();
    els.status = $('status');

    const cfgResp = await fetch('/config').catch(() => null);
    if (cfgResp && cfgResp.ok) {
      const cfg = await cfgResp.json();
      fps = cfg.videoFps;
      sampleRate = cfg.audioSampleRate;
      channels = cfg.audioChannels;
    }

    const ok = await initRenderer();
    if (!ok) return;

    if (renderer && els.filterToggle) {
      renderer.setFilterEnabled(els.filterToggle.checked);
    }

    initSync();
    initAudio();
    initDecoder();

    setStatus('Ready. Click "Start Stream" to begin playback.');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }

})();
