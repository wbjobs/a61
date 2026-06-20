(function (global) {
  'use strict';

  const PKT_VIDEO = 0x01;
  const PKT_AUDIO = 0x02;

  class StreamClient {
    constructor(options = {}) {
      this.wsUrl = options.wsUrl || null;
      this.httpUrl = options.httpUrl || null;
      this.ws = null;
      this.connected = false;
      this.reconnecting = false;

      this.onVideoPacket = options.onVideoPacket || null;
      this.onAudioPacket = options.onAudioPacket || null;
      this.onInit = options.onInit || null;
      this.onConnect = options.onConnect || null;
      this.onDisconnect = options.onDisconnect || null;
      this.onError = options.onError || null;
      this.onStats = options.onStats || null;

      this._videoBytes = 0;
      this._audioBytes = 0;
      this._videoPackets = 0;
      this._audioPackets = 0;
      this._lastStatsAt = performance.now();

      this._pendingVideo = [];
      this._pendingAudio = [];
      this._basePts = -1;
      this._frameCount = 0;
      this._fps = 24;

      this._statsTimer = null;
    }

    async fetchConfig() {
      try {
        const r = await fetch(this.httpUrl + '/config');
        return await r.json();
      } catch (e) {
        return null;
      }
    }

    connect() {
      if (this.connected) return;
      if (!this.wsUrl) {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        this.wsUrl = `${proto}//${location.host}/stream`;
      }

      try {
        this.ws = new WebSocket(this.wsUrl);
      } catch (e) {
        if (this.onError) this.onError(e);
        return;
      }

      this.ws.binaryType = 'arraybuffer';

      this.ws.onopen = () => {
        this.connected = true;
        this.reconnecting = false;
        if (this.onConnect) this.onConnect();
        this._startStatsReport();
      };

      this.ws.onmessage = (evt) => {
        if (typeof evt.data === 'string') {
          this._handleTextMessage(evt.data);
        } else {
          this._handleBinaryMessage(evt.data);
        }
      };

      this.ws.onerror = (err) => {
        console.error('[StreamClient] WS error:', err);
        if (this.onError) this.onError(err);
      };

      this.ws.onclose = () => {
        this.connected = false;
        this._stopStatsReport();
        if (this.onDisconnect) this.onDisconnect();
        if (!this.reconnecting) {
          this.reconnecting = true;
          setTimeout(() => { this.reconnecting = false; this.connect(); }, 2000);
        }
      };
    }

    disconnect() {
      this.reconnecting = false;
      if (this.ws) {
        try { this.ws.close(); } catch (e) {}
      }
      this.ws = null;
      this.connected = false;
    }

    send(type, payload = {}) {
      if (!this.connected || !this.ws) return;
      try {
        this.ws.send(JSON.stringify({ type, ...payload }));
      } catch (e) {}
    }

    _handleTextMessage(data) {
      try {
        const msg = JSON.parse(data);
        if (msg.type === 'init') {
          this._fps = msg.videoFps || 24;
          if (this.onInit) this.onInit(msg);
        } else if (msg.type === 'pong') {
          const latency = performance.now() - msg.ts;
          if (this.onStats) this.onStats({ wsLatencyMs: latency });
        } else if (msg.type === 'stats') {
          if (this.onStats) this.onStats({ server: msg });
        }
      } catch (e) {
        console.error('[StreamClient] JSON parse error:', e);
      }
    }

    _handleBinaryMessage(buffer) {
      const view = new DataView(buffer);
      if (view.byteLength < 13) return;

      const type = view.getUint8(0);
      const timestamp = view.getFloat64(1, true);
      const size = view.getUint32(9, true);

      if (type === PKT_VIDEO) {
        if (view.byteLength < 13 + size) return;
        const payload = new Uint8Array(buffer, 13, size);
        this._videoBytes += size;
        this._videoPackets++;
        this._processVideo(payload, timestamp);
      } else if (type === PKT_AUDIO) {
        if (view.byteLength < 17) return;
        const samples = view.getUint32(13, true);
        if (view.byteLength < 17 + size) return;
        const payload = new DataView(buffer, 17, size);
        this._audioBytes += size;
        this._audioPackets++;
        this._processAudio(payload, samples, timestamp);
      }
    }

    _processVideo(data, serverTs) {
      let pts;
      if (this._basePts < 0) {
        this._basePts = serverTs;
        pts = 0;
      } else {
        pts = serverTs - this._basePts;
      }

      if (pts < 0) pts = 0;

      if (this.onVideoPacket) {
        this.onVideoPacket({
          data: data,
          pts: pts,
          serverTs: serverTs,
          receivedAt: performance.now()
        });
      }
    }

    _processAudio(data, samples, serverTs) {
      let pts;
      if (this._basePts < 0) {
        this._basePts = serverTs;
        pts = 0;
      } else {
        pts = serverTs - this._basePts;
      }

      if (pts < 0) pts = 0;

      if (this.onAudioPacket) {
        this.onAudioPacket({
          data: data,
          samples: samples,
          pts: pts,
          duration: samples / 44100,
          serverTs: serverTs,
          receivedAt: performance.now()
        });
      }
    }

    _startStatsReport() {
      this._lastStatsAt = performance.now();
      this._videoBytes = 0;
      this._audioBytes = 0;
      this._videoPackets = 0;
      this._audioPackets = 0;

      this._statsTimer = setInterval(() => {
        const now = performance.now();
        const dt = (now - this._lastStatsAt) / 1000;
        this._lastStatsAt = now;

        const vRate = (this._videoBytes / dt) / 1024;
        const aRate = (this._audioBytes / dt) / 1024;

        if (this.onStats) {
          this.onStats({
            videoKBps: vRate.toFixed(1),
            audioKBps: aRate.toFixed(1),
            videoPackets: this._videoPackets,
            audioPackets: this._audioPackets
          });
        }

        this._videoBytes = 0;
        this._audioBytes = 0;
        this._videoPackets = 0;
        this._audioPackets = 0;

        if (this.connected && this.ws && Math.random() < 0.3) {
          this.send('ping', { ts: performance.now() });
        }
      }, 1000);
    }

    _stopStatsReport() {
      if (this._statsTimer) {
        clearInterval(this._statsTimer);
        this._statsTimer = null;
      }
    }

    ping() {
      this.send('ping', { ts: performance.now() });
    }

    getStats() {
      return {
        videoBytes: this._videoBytes,
        audioBytes: this._audioBytes,
        videoPackets: this._videoPackets,
        audioPackets: this._audioPackets
      };
    }
  }

  global.StreamClient = StreamClient;

})(window);
