(function (global) {
  'use strict';

  const VIDEO_TARGET_FPS = 24;
  const FRAME_DURATION = 1 / VIDEO_TARGET_FPS;

  const BUFFER_VIDEO_MIN = 8;
  const BUFFER_VIDEO_MAX = 36;
  const BUFFER_AUDIO_MIN = 0.2;
  const BUFFER_AUDIO_MAX = 1.2;
  const SYNC_THRESHOLD = 0.040;
  const SYNC_MAX_DRIFT = 0.200;

  class MasterClock {
    constructor() {
      this._audioTime = 0;
      this._lastAudioUpdate = 0;
      this._started = false;
      this._pauseOffset = 0;
      this._paused = true;
    }

    start(initialAudioTime = 0) {
      this._audioTime = initialAudioTime;
      this._lastAudioUpdate = performance.now();
      this._started = true;
      this._paused = false;
    }

    pause() {
      if (!this._paused && this._started) {
        this._pauseOffset = this.getTime();
        this._paused = true;
      }
    }

    resume() {
      if (this._paused && this._started) {
        this._lastAudioUpdate = performance.now();
        this._audioTime = this._pauseOffset;
        this._paused = false;
      }
    }

    updateAudioClock(audioTime) {
      this._audioTime = audioTime;
      this._lastAudioUpdate = performance.now();
    }

    getTime() {
      if (!this._started) return 0;
      if (this._paused) return this._pauseOffset;
      const now = performance.now();
      const elapsed = (now - this._lastAudioUpdate) / 1000;
      return this._audioTime + elapsed;
    }

    isStarted() { return this._started; }
    isPaused() { return this._paused; }
  }

  class FrameBuffer {
    constructor(maxSize) {
      this.queue = [];
      this.maxSize = maxSize;
      this._dropped = 0;
    }

    push(frame) {
      if (this.queue.length >= this.maxSize) {
        this.queue.shift();
        this._dropped++;
      }
      this.queue.push(frame);
    }

    peek() {
      return this.queue[0] || null;
    }

    pop() {
      return this.queue.shift() || null;
    }

    size() {
      return this.queue.length;
    }

    clear() {
      this.queue = [];
    }

    getDropped() {
      const d = this._dropped;
      this._dropped = 0;
      return d;
    }

    getLastPts() {
      if (this.queue.length === 0) return -1;
      return this.queue[this.queue.length - 1].pts;
    }

    getFirstPts() {
      if (this.queue.length === 0) return -1;
      return this.queue[0].pts;
    }
  }

  class AudioBuffer {
    constructor() {
      this.queue = [];
      this.duration = 0;
    }

    push(chunk) {
      this.queue.push(chunk);
      this.duration += chunk.duration;
    }

    pop() {
      const c = this.queue.shift();
      if (c) this.duration -= c.duration;
      return c;
    }

    peek() {
      return this.queue[0] || null;
    }

    size() { return this.queue.length; }
    getDuration() { return this.duration; }

    clear() {
      this.queue = [];
      this.duration = 0;
    }

    trimTo(maxDuration) {
      while (this.duration > maxDuration && this.queue.length > 0) {
        const c = this.queue.shift();
        this.duration -= c.duration;
      }
    }
  }

  class AVSynchronizer {
    constructor(options = {}) {
      this.fps = options.fps || VIDEO_TARGET_FPS;
      this.frameDuration = 1 / this.fps;

      this.videoBuffer = new FrameBuffer(BUFFER_VIDEO_MAX);
      this.audioBuffer = new AudioBuffer();

      this.clock = new MasterClock();

      this._frameCount = 0;
      this._lastFrameTime = 0;
      this._dropCount = 0;
      this._dupeCount = 0;

      this._firstPts = -1;
      this._audioLatency = options.audioLatency || 0.050;
      this._videoLead = options.videoLead || 0.010;

      this._minVideoBuf = BUFFER_VIDEO_MIN;
      this._maxAudioBuf = BUFFER_AUDIO_MAX;

      this._onVideoFrame = null;
      this._onAudioChunk = null;
      this._onStats = null;

      this._running = false;
      this._rafId = null;
      this._audioTimerId = null;
      this._startPts = 0;
    }

    isRunning() { return this._running; }

    setCallbacks({ onVideoFrame, onAudioChunk, onStats }) {
      this._onVideoFrame = onVideoFrame;
      this._onAudioChunk = onAudioChunk;
      this._onStats = onStats;
    }

    setAudioLatency(latencySec) {
      this._audioLatency = latencySec;
    }

    feedVideo(frame) {
      if (this._firstPts < 0) this._firstPts = frame.pts;
      this.videoBuffer.push(frame);
      this._checkStartConditions();
    }

    feedAudio(chunk) {
      if (this._firstPts < 0) this._firstPts = chunk.pts;
      this.audioBuffer.push(chunk);
      this._checkStartConditions();
    }

    _checkStartConditions() {
      if (this._running) return;
      const v = this.videoBuffer.size();
      const a = this.audioBuffer.getDuration();

      if (v >= this._minVideoBuf && a >= BUFFER_AUDIO_MIN) {
        const firstVideoPts = this.videoBuffer.getFirstPts();
        const firstAudioPts = this.audioBuffer.peek()?.pts ?? firstVideoPts;
        const startPts = Math.min(firstVideoPts, firstAudioPts);
        console.log(`[AVSync] Buffers primed. Start PTS=${startPts.toFixed(3)}s V=${v} A=${a.toFixed(2)}s`);
        this._startPlayback(startPts);
      }
    }

    _startPlayback(startPts) {
      this._running = true;
      this.clock.start(0);
      this._startPts = startPts;
      this._lastFrameTime = performance.now();
      this._scheduleAudio();
      this._tick();
    }

    _tick() {
      if (!this._running) return;
      this._rafId = requestAnimationFrame(() => this._tick());

      const clockNow = this.clock.getTime();
      this._processAudioDrain();
      this._processVideo(clockNow);

      if (this._onStats) {
        this._onStats({
          clock: clockNow,
          videoBuf: this.videoBuffer.size(),
          audioBuf: this.audioBuffer.getDuration(),
          frames: this._frameCount,
          drops: this._dropCount,
          dupes: this._dupeCount,
          videoDropped: this.videoBuffer.getDropped()
        });
      }
    }

    _processAudioDrain() {
      while (this.audioBuffer.size() > 0) {
        const chunk = this.audioBuffer.peek();
        const ptsRelative = chunk.pts - this._startPts;
        const playAt = ptsRelative - this._audioLatency + this._startPts;
        const clockNow = this.clock.getTime();
        const shouldPlayAt = (chunk.pts - this._startPts) - this._audioLatency;

        if (shouldPlayAt <= clockNow + 0.050) {
          this.audioBuffer.pop();
          if (this._onAudioChunk) {
            this._onAudioChunk(chunk, shouldPlayAt);
          }
        } else {
          break;
        }
      }
    }

    _scheduleAudio() {
      if (!this._running) return;
      this._processAudioDrain();
      this._audioTimerId = setTimeout(() => this._scheduleAudio(), 10);
    }

    _processVideo(clockNow) {
      const targetPts = clockNow + this._videoLead + this._startPts;
      let frame = this.videoBuffer.peek();

      if (!frame) return;

      let diff = frame.pts - targetPts;

      while (diff < -SYNC_MAX_DRIFT) {
        this.videoBuffer.pop();
        this._dropCount++;
        frame = this.videoBuffer.peek();
        if (!frame) return;
        diff = frame.pts - targetPts;
      }

      if (diff > this.frameDuration * 1.5) {
        return;
      }

      if (diff <= SYNC_THRESHOLD) {
        this.videoBuffer.pop();
        this._emitFrame(frame);
      } else if (Math.abs(diff) <= this.frameDuration * 0.75) {
        const wait = (frame.pts - targetPts) * 1000;
        const now = performance.now();
        if ((now - this._lastFrameTime) >= (this.frameDuration * 1000 - 1)) {
          this.videoBuffer.pop();
          this._emitFrame(frame);
        }
      }
    }

    _emitFrame(frame) {
      this._frameCount++;
      this._lastFrameTime = performance.now();
      if (this._onVideoFrame) {
        this._onVideoFrame(frame);
      }
    }

    stop() {
      this._running = false;
      if (this._rafId) cancelAnimationFrame(this._rafId);
      if (this._audioTimerId) clearTimeout(this._audioTimerId);
      this._rafId = null;
      this._audioTimerId = null;
      this.videoBuffer.clear();
      this.audioBuffer.clear();
      this._firstPts = -1;
      this.clock.pause();
    }

    getClockTime() {
      return this.clock.getTime();
    }

    updateAudioClock(audioTime) {
      this.clock.updateAudioClock(audioTime - this._startPts);
    }

    getStats() {
      return {
        videoBuf: this.videoBuffer.size(),
        audioBufSec: this.audioBuffer.getDuration(),
        frames: this._frameCount,
        drops: this._dropCount,
        dupes: this._dupeCount
      };
    }
  }

  global.AVSynchronizer = AVSynchronizer;
  global.MasterClock = MasterClock;
  global.FrameBuffer = FrameBuffer;
  global.AudioBuffer = AudioBuffer;
  global.VIDEO_TARGET_FPS_CONST = VIDEO_TARGET_FPS;

})(window);
