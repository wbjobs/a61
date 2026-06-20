const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

let FFMPEG_PATH = 'ffmpeg';
let FFPROBE_PATH = 'ffprobe';
try {
  const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
  const ffprobeInstaller = require('@ffprobe-installer/ffprobe');
  if (ffmpegInstaller && ffmpegInstaller.path) {
    FFMPEG_PATH = ffmpegInstaller.path;
    console.log(`[Encoder] Using bundled ffmpeg: ${FFMPEG_PATH}`);
  }
  if (ffprobeInstaller && ffprobeInstaller.path) {
    FFPROBE_PATH = ffprobeInstaller.path;
    console.log(`[Encoder] Using bundled ffprobe: ${FFPROBE_PATH}`);
  }
} catch (e) {
  console.log('[Encoder] Using system ffmpeg/ffprobe from PATH');
}

const VIDEO_FPS = 24;
const AUDIO_SAMPLE_RATE = 44100;
const AUDIO_CHANNELS = 2;
const AUDIO_SAMPLES_PER_CHUNK = 4096;

class MediaEncoder {
  constructor(sourceType, sourcePath) {
    this.sourceType = sourceType;
    this.sourcePath = sourcePath;
    this.videoProcess = null;
    this.audioProcess = null;
    this.videoListeners = [];
    this.audioListeners = [];
    this.startTime = 0;
    this.videoBytesSent = 0;
    this.audioBytesSent = 0;
    this._videoWidth = 0;
    this._videoHeight = 0;
  }

  async probe() {
    if (this.sourceType === 'testsrc') {
      this._videoWidth = 960;
      this._videoHeight = 540;
      return { width: 960, height: 540, videoFps: VIDEO_FPS, audioSampleRate: AUDIO_SAMPLE_RATE, audioChannels: AUDIO_CHANNELS };
    }
    if (this.sourceType === 'camera') {
      this._videoWidth = 640;
      this._videoHeight = 480;
      return { width: 640, height: 480, videoFps: VIDEO_FPS, audioSampleRate: AUDIO_SAMPLE_RATE, audioChannels: AUDIO_CHANNELS };
    }

    return new Promise((resolve, reject) => {
      try {
        if (!fs.existsSync(this.sourcePath)) {
          this._videoWidth = 960; this._videoHeight = 540;
          return resolve({ width: 960, height: 540, videoFps: VIDEO_FPS, audioSampleRate: AUDIO_SAMPLE_RATE, audioChannels: AUDIO_CHANNELS });
        }
        const proc = spawn(FFPROBE_PATH, [
          '-v', 'error',
          '-select_streams', 'v:0',
          '-show_entries', 'stream=width,height,r_frame_rate,codec_name',
          '-select_streams', 'a:0',
          '-show_entries', 'stream=sample_rate,channels',
          '-of', 'json',
          this.sourcePath
        ]);
        let out = '';
        proc.stdout.on('data', (d) => out += d.toString());
        proc.on('error', () => {
          this._videoWidth = 960; this._videoHeight = 540;
          resolve({ width: 960, height: 540, videoFps: VIDEO_FPS, audioSampleRate: AUDIO_SAMPLE_RATE, audioChannels: AUDIO_CHANNELS });
        });
        proc.on('close', () => {
          try {
            const j = JSON.parse(out);
            let w = 960, h = 540, fps = VIDEO_FPS, sr = AUDIO_SAMPLE_RATE, ch = AUDIO_CHANNELS;
            if (j.streams) {
              for (const s of j.streams) {
                if (s.codec_name && s.width) { w = s.width || w; h = s.height || h; if (s.r_frame_rate) { const m = s.r_frame_rate.match(/^(\d+)\/(\d+)$/); if (m) fps = Math.round(parseInt(m[1]) / parseInt(m[2])); } }
                if (s.sample_rate) { sr = parseInt(s.sample_rate) || sr; ch = s.channels || ch; }
              }
            }
            this._videoWidth = w; this._videoHeight = h;
            resolve({ width: w, height: h, videoFps: fps, audioSampleRate: sr, audioChannels: ch });
          } catch (e) {
            this._videoWidth = 960; this._videoHeight = 540;
            resolve({ width: 960, height: 540, videoFps: VIDEO_FPS, audioSampleRate: AUDIO_SAMPLE_RATE, audioChannels: AUDIO_CHANNELS });
          }
        });
      } catch (e) {
        this._videoWidth = 960; this._videoHeight = 540;
        resolve({ width: 960, height: 540, videoFps: VIDEO_FPS, audioSampleRate: AUDIO_SAMPLE_RATE, audioChannels: AUDIO_CHANNELS });
      }
    });
  }

  getConfig() {
    return {
      videoWidth: this._videoWidth,
      videoHeight: this._videoHeight,
      videoFps: VIDEO_FPS,
      audioSampleRate: AUDIO_SAMPLE_RATE,
      audioChannels: AUDIO_CHANNELS
    };
  }

  buildVideoArgs() {
    if (this.sourceType === 'testsrc') {
      return [
        '-re',
        '-f', 'lavfi',
        '-i', `testsrc=size=960x540:rate=${VIDEO_FPS}:duration=3600`,
        '-an',
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-tune', 'zerolatency',
        '-r', String(VIDEO_FPS),
        '-b:v', '2000k',
        '-maxrate', '2500k',
        '-bufsize', '1000k',
        '-pix_fmt', 'yuv420p',
        '-g', String(VIDEO_FPS * 2),
        '-keyint_min', String(VIDEO_FPS),
        '-sc_threshold', '0',
        '-x264-params', 'slices=1:aud=1',
        '-bsf:v', 'h264_mp4toannexb',
        '-f', 'h264',
        '-'
      ];
    }

    const baseInput = this.sourceType === 'camera'
      ? ['-f', 'dshow', '-i', `video=${this.sourcePath}`]
      : ['-re', '-i', this.sourcePath];

    return [
      ...baseInput,
      '-an',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-tune', 'zerolatency',
      '-r', String(VIDEO_FPS),
      '-b:v', '2500k',
      '-maxrate', '3000k',
      '-bufsize', '1000k',
      '-pix_fmt', 'yuv420p',
      '-g', String(VIDEO_FPS * 2),
      '-keyint_min', String(VIDEO_FPS),
      '-sc_threshold', '0',
      '-x264-params', 'slices=1:aud=1',
      '-bsf:v', 'h264_mp4toannexb',
      '-f', 'h264',
      '-'
    ];
  }

  buildAudioArgs() {
    if (this.sourceType === 'testsrc') {
      return [
        '-re',
        '-f', 'lavfi',
        '-i', `sine=frequency=440:sample_rate=${AUDIO_SAMPLE_RATE}:duration=3600`,
        '-vn',
        '-c:a', 'pcm_s16le',
        '-ar', String(AUDIO_SAMPLE_RATE),
        '-ac', String(AUDIO_CHANNELS),
        '-f', 's16le',
        '-'
      ];
    }

    const baseInput = this.sourceType === 'camera'
      ? ['-f', 'dshow', '-i', `audio=${this.sourcePath}`]
      : ['-re', '-i', this.sourcePath];

    return [
      ...baseInput,
      '-vn',
      '-c:a', 'pcm_s16le',
      '-ar', String(AUDIO_SAMPLE_RATE),
      '-ac', String(AUDIO_CHANNELS),
      '-f', 's16le',
      '-'
    ];
  }

  start() {
    this.startTime = process.hrtime.bigint();
    this._startVideo();
    this._startAudio();
  }

  _startVideo() {
    const args = this.buildVideoArgs();
    console.log('[Encoder] Starting video FFmpeg:', 'ffmpeg', args.join(' '));

    this.videoProcess = spawn(FFMPEG_PATH, args, {
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let frameBuffer = Buffer.alloc(0);

    const findStartCodes = (buf, offset = 0) => {
      const positions = [];
      const len = buf.length;
      for (let i = offset; i < len - 3; i++) {
        if (buf[i] === 0 && buf[i + 1] === 0) {
          if (buf[i + 2] === 1) {
            positions.push({ start: i, length: 3 });
            i += 2;
          } else if (buf[i + 2] === 0 && i + 3 < len && buf[i + 3] === 1) {
            positions.push({ start: i, length: 4 });
            i += 3;
          }
        }
      }
      return positions;
    };

    const isVclNalu = (t) => (t === 1 || t === 5);
    const NALU_TYPE_AUD = 9;

    let frameCount = 0;
    let lastLogTime = Date.now();
    let debugPrinted = false;

    const tryEmitFrames = () => {
      const scs = findStartCodes(frameBuffer);
      if (scs.length < 2) return;

      const audIndices = [];
      const naluInfos = [];
      for (let i = 0; i < scs.length; i++) {
        const sc = scs[i];
        const headerPos = sc.start + sc.length;
        if (headerPos >= frameBuffer.length) break;
        const naluType = frameBuffer[headerPos] & 0x1F;
        const nalRefIdc = (frameBuffer[headerPos] >> 5) & 0x03;
        const naluEnd = (i < scs.length - 1) ? scs[i + 1].start : frameBuffer.length;
        const naluSize = naluEnd - sc.start;
        naluInfos.push({ type: naluType, ref: nalRefIdc, size: naluSize, start: sc.start });
        if (naluType === NALU_TYPE_AUD) audIndices.push(i);
      }

      if (audIndices.length < 2) return;

      if (!debugPrinted && naluInfos.length >= 10) {
        console.log('[Encoder Debug] First 15 NALUs:');
        for (let i = 0; i < Math.min(15, naluInfos.length); i++) {
          const ni = naluInfos[i];
          const typeNames = {
            1: 'SLICE', 5: 'IDR', 6: 'SEI', 7: 'SPS', 8: 'PPS', 9: 'AUD'
          };
          const name = typeNames[ni.type] || `TYPE${ni.type}`;
          console.log(`  [${i}] ${name} (ref=${ni.ref}) size=${ni.size} @ ${ni.start}`);
        }
        console.log(`  Total start codes: ${scs.length}, AUDs: ${audIndices.length}`);
        debugPrinted = true;
      }

      let frameStart = 0;
      let emittedCount = 0;

      for (let k = 0; k < audIndices.length - 1; k++) {
        const nextAudIdx = audIndices[k + 1];
        const frameEnd = scs[nextAudIdx].start;
        const frameData = frameBuffer.subarray(frameStart, frameEnd);
        this._emitVideoChunk(frameData);
        frameStart = frameEnd;
        emittedCount++;
        frameCount++;
      }

      const now = Date.now();
      if (now - lastLogTime >= 1000) {
        console.log(`[Encoder] Frames emitted: ${frameCount}, pending AUDs: ${audIndices.length - emittedCount}, Buffer: ${frameBuffer.length}`);
        lastLogTime = now;
      }

      if (emittedCount > 0) {
        frameBuffer = frameBuffer.subarray(frameStart);
      }
    };

    this.videoProcess.stdout.on('data', (data) => {
      frameBuffer = Buffer.concat([frameBuffer, data]);
      tryEmitFrames();
    });

    let byteCount = 0;
    let chunkCount = 0;
    const statsInterval = setInterval(() => {
      console.log(`[Encoder Stats] Chunks: ${chunkCount}, Bytes: ${byteCount}, Buffer: ${frameBuffer.length}`);
      byteCount = 0;
      chunkCount = 0;
    }, 1000);

    this.videoProcess.stdout.on('data', (data) => {
      byteCount += data.length;
      chunkCount++;
    });

    this.videoProcess.stdout.on('end', () => {
      if (frameBuffer.length > 0) {
        this._emitVideoChunk(frameBuffer);
      }
      console.log('[Encoder] Video stream ended');
    });

    this.videoProcess.stderr.on('data', (data) => {
      // FFmpeg logs to stderr by default
      const msg = data.toString();
      if (msg.includes('error') || msg.includes('Error')) {
        console.error('[Encoder][Video]', msg.trim());
      }
    });

    this.videoProcess.on('close', (code) => {
      console.log(`[Encoder] Video process exited with code ${code}`);
    });

    this.videoProcess.on('error', (err) => {
      console.error('[Encoder] Video process error:', err.message);
      console.error('[Encoder] Ensure ffmpeg is installed and in PATH. For camera source, use dshow device name.');
    });
  }

  _startAudio() {
    const args = this.buildAudioArgs();
    console.log('[Encoder] Starting audio FFmpeg:', 'ffmpeg', args.join(' '));

    this.audioProcess = spawn(FFMPEG_PATH, args, {
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const bytesPerChunk = AUDIO_SAMPLES_PER_CHUNK * AUDIO_CHANNELS * 2;
    let chunkBuffer = Buffer.alloc(0);

    this.audioProcess.stdout.on('data', (data) => {
      chunkBuffer = Buffer.concat([chunkBuffer, data]);

      while (chunkBuffer.length >= bytesPerChunk) {
        const chunk = chunkBuffer.subarray(0, bytesPerChunk);
        chunkBuffer = chunkBuffer.subarray(bytesPerChunk);
        this._emitAudioChunk(chunk, AUDIO_SAMPLES_PER_CHUNK);
      }
    });

    this.audioProcess.stdout.on('end', () => {
      if (chunkBuffer.length >= AUDIO_CHANNELS * 2) {
        const samples = Math.floor(chunkBuffer.length / (AUDIO_CHANNELS * 2));
        this._emitAudioChunk(chunkBuffer, samples);
      }
      console.log('[Encoder] Audio stream ended');
    });

    this.audioProcess.stderr.on('data', (data) => {
      const msg = data.toString();
      if (msg.includes('error') || msg.includes('Error')) {
        console.error('[Encoder][Audio]', msg.trim());
      }
    });

    this.audioProcess.on('close', (code) => {
      console.log(`[Encoder] Audio process exited with code ${code}`);
    });

    this.audioProcess.on('error', (err) => {
      console.error('[Encoder] Audio process error:', err.message);
    });
  }

  _emitVideoChunk(data) {
    const elapsed = Number(process.hrtime.bigint() - this.startTime) / 1e9;
    this.videoBytesSent += data.length;

    const header = Buffer.alloc(13);
    header.writeUInt8(0x01, 0);
    header.writeDoubleLE(elapsed, 1);
    header.writeUInt32LE(data.length, 9);

    const packet = Buffer.concat([header, data]);
    this.videoListeners.forEach(cb => cb(packet));
  }

  _emitAudioChunk(data, samples) {
    const elapsed = Number(process.hrtime.bigint() - this.startTime) / 1e9;
    this.audioBytesSent += data.length;

    const header = Buffer.alloc(17);
    header.writeUInt8(0x02, 0);
    header.writeDoubleLE(elapsed, 1);
    header.writeUInt32LE(data.length, 9);
    header.writeUInt32LE(samples, 13);

    const packet = Buffer.concat([header, data]);
    this.audioListeners.forEach(cb => cb(packet));
  }

  onVideo(cb) {
    this.videoListeners.push(cb);
  }

  onAudio(cb) {
    this.audioListeners.push(cb);
  }

  stop() {
    if (this.videoProcess) {
      this.videoProcess.kill('SIGINT');
      this.videoProcess = null;
    }
    if (this.audioProcess) {
      this.audioProcess.kill('SIGINT');
      this.audioProcess = null;
    }
    this.videoListeners = [];
    this.audioListeners = [];
  }

  getStats() {
    return {
      videoMB: (this.videoBytesSent / (1024 * 1024)).toFixed(2),
      audioMB: (this.audioBytesSent / (1024 * 1024)).toFixed(2)
    };
  }
}

module.exports = {
  MediaEncoder,
  VIDEO_FPS,
  AUDIO_SAMPLE_RATE,
  AUDIO_CHANNELS,
  AUDIO_SAMPLES_PER_CHUNK
};
