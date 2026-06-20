(function (global) {
  'use strict';

  class AudioPlayer {
    constructor(options = {}) {
      this.sampleRate = options.sampleRate || 44100;
      this.channels = options.channels || 2;
      this.audioCtx = null;
      this.gainNode = null;
      this._initialized = false;
      this._lastScheduledEnd = 0;
      this._onClockUpdate = options.onClockUpdate || null;
      this._startedAt = 0;
      this._playbackStarted = false;
      this._volume = options.volume !== undefined ? options.volume : 0.8;
      this._stats = { chunksScheduled: 0, samplesScheduled: 0 };
    }

    async init() {
      if (this._initialized) return;

      const AudioCtx = global.AudioContext || global.webkitAudioContext;
      if (!AudioCtx) throw new Error('Web Audio API not supported');

      this.audioCtx = new AudioCtx({ sampleRate: this.sampleRate });
      this.gainNode = this.audioCtx.createGain();
      this.gainNode.gain.value = this._volume;
      this.gainNode.connect(this.audioCtx.destination);

      this._initialized = true;
      this._clockInterval = setInterval(() => this._reportClock(), 100);
    }

    async resume() {
      if (!this._initialized) await this.init();
      if (this.audioCtx.state === 'suspended') {
        await this.audioCtx.resume();
      }
    }

    _reportClock() {
      if (!this._playbackStarted || !this._onClockUpdate) return;
      const currentTime = this.getCurrentPlaybackTime();
      this._onClockUpdate(currentTime);
    }

    setVolume(v) {
      this._volume = v;
      if (this.gainNode) this.gainNode.gain.value = v;
    }

    getCurrentPlaybackTime() {
      if (!this.audioCtx || !this._playbackStarted) return 0;
      return this.audioCtx.currentTime - this._startedAt;
    }

    getContextTime() {
      return this.audioCtx ? this.audioCtx.currentTime : 0;
    }

    scheduleChunk(chunk, playAtRelative) {
      if (!this._initialized) return false;

      const samples = chunk.samples;
      const sampleRate = this.sampleRate;
      const channels = this.channels;
      const pcmData = chunk.data;

      const frameCount = samples;
      const audioBuffer = this.audioCtx.createBuffer(channels, frameCount, sampleRate);

      for (let ch = 0; ch < channels; ch++) {
        const channelData = audioBuffer.getChannelData(ch);
        for (let i = 0; i < frameCount; i++) {
          const idx = (i * channels + ch) * 2;
          if (idx + 1 < pcmData.byteLength) {
            const sampleInt = pcmData.getInt16(idx, true);
            channelData[i] = sampleInt / 32768.0;
          } else {
            channelData[i] = 0;
          }
        }
      }

      const source = this.audioCtx.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(this.gainNode);

      let when;
      if (!this._playbackStarted) {
        when = this.audioCtx.currentTime + 0.080;
        this._startedAt = when;
        this._lastScheduledEnd = when;
        this._playbackStarted = true;
      } else {
        const earliest = this.audioCtx.currentTime + 0.010;
        when = Math.max(this._lastScheduledEnd, earliest);
      }

      const duration = frameCount / sampleRate;
      source.start(when);
      this._lastScheduledEnd = when + duration;

      this._stats.chunksScheduled++;
      this._stats.samplesScheduled += frameCount;

      return true;
    }

    playChunkImmediately(chunk) {
      return this.scheduleChunk(chunk, 0);
    }

    stop() {
      this._playbackStarted = false;
      this._lastScheduledEnd = 0;
      if (this._clockInterval) clearInterval(this._clockInterval);
    }

    getLatency() {
      if (!this.audioCtx) return 0.050;
      return (this._lastScheduledEnd - this.audioCtx.currentTime);
    }

    getStats() {
      return { ...this._stats, latency: this.getLatency() };
    }
  }

  global.AudioPlayer = AudioPlayer;

})(window);
