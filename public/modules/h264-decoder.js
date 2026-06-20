(function (global) {
  'use strict';

  const NALU_TYPE_SPS = 7;
  const NALU_TYPE_PPS = 8;
  const NALU_TYPE_IDR = 5;
  const NALU_TYPE_NON_IDR = 1;

  function findStartCodes(data, offset = 0) {
    const positions = [];
    const len = data.length;
    for (let i = offset; i < len - 3; i++) {
      if (data[i] === 0 && data[i + 1] === 0) {
        if (data[i + 2] === 1) {
          positions.push({ start: i, length: 3 });
          i += 2;
        } else if (data[i + 2] === 0 && i + 3 < len && data[i + 3] === 1) {
          positions.push({ start: i, length: 4 });
          i += 3;
        }
      }
    }
    return positions;
  }

  function getNaluType(data, scPos, scLen) {
    const headerPos = scPos + scLen;
    if (headerPos >= data.length) return -1;
    return data[headerPos] & 0x1F;
  }

  class WebCodecsDecoder {
    constructor(options = {}) {
      this.onFrame = options.onFrame || null;
      this.onReady = options.onReady || null;
      this.onError = options.onError || null;
      this.decoder = null;
      this.sps = null;
      this.pps = null;
      this.initialized = false;
      this.frameCount = 0;
      this.width = 0;
      this.height = 0;
      this._extWidth = 0;
      this._extHeight = 0;
      this.configured = false;
      this._pendingChunks = [];
      this._probing = true;
      this._configRetried = false;
      this._needKeyFrame = true;
      this._debugFrames = 0;
    }

    static isSupported() {
      return typeof global.VideoDecoder !== 'undefined';
    }

    setStreamConfig(w, h) {
      this._extWidth = w;
      this._extHeight = h;
      console.log(`[WebCodecs] External stream config set: ${w}x${h}`);
      if (this.sps && this.pps && !this.configured) {
        setTimeout(() => this._tryConfigure(), 50);
      }
    }

    init() {
      if (this.initialized) return;
      if (!WebCodecsDecoder.isSupported()) {
        throw new Error('WebCodecs VideoDecoder not supported in this browser');
      }

      try {
        this.decoder = new VideoDecoder({
          output: (videoFrame) => {
            this._handleFrame(videoFrame);
          },
          error: (e) => {
            console.warn('[WebCodecs] Decode error:', e.message);
            if (!this._probing && this.onError) this.onError(e);
          }
        });
        this.initialized = true;
        if (this.onReady) this.onReady();
      } catch (e) {
        console.error('[WebCodecs] Init failed:', e);
        if (this.onError) this.onError(e);
      }
    }

    feed(data) {
      if (!this.initialized) this.init();
      if (!this.initialized) return;
      this._decodeFrame(data);
    }

    _decodeFrame(data) {
      const NALU_TYPE_SPS = 7;
      const NALU_TYPE_PPS = 8;
      const NALU_TYPE_IDR = 5;
      const NALU_TYPE_AUD = 9;
      const NALU_TYPE_SEI = 6;

      const buf = new Uint8Array(data);
      const scs = findStartCodes(buf);
      if (scs.length < 1) return;

      let spsChanged = false;
      let ppsChanged = false;
      let isKey = false;
      const frameNalus = [];

      for (let i = 0; i < scs.length; i++) {
        const scStart = scs[i].start;
        const scLen = scs[i].length;
        const naluEnd = (i < scs.length - 1) ? scs[i + 1].start : buf.length;
        if (naluEnd <= scStart + scLen) continue;

        const naluHeader = buf[scStart + scLen];
        const naluType = naluHeader & 0x1F;

        if (naluType === NALU_TYPE_AUD) continue;

        if (naluType === NALU_TYPE_SPS) {
          const fullNalu = new Uint8Array(buf.subarray(scStart, naluEnd));
          if (!this.sps || this.sps.length !== fullNalu.length ||
              this._buffersDiffer(this.sps, fullNalu)) {
            this.sps = fullNalu;
            spsChanged = true;
          }
        }
        if (naluType === NALU_TYPE_PPS) {
          const fullNalu = new Uint8Array(buf.subarray(scStart, naluEnd));
          if (!this.pps || this.pps.length !== fullNalu.length ||
              this._buffersDiffer(this.pps, fullNalu)) {
            this.pps = fullNalu;
            ppsChanged = true;
          }
        }

        if (naluType === NALU_TYPE_IDR) isKey = true;

        const naluBody = buf.subarray(scStart + scLen, naluEnd);
        const avccBuf = new Uint8Array(4 + naluBody.length);
        const dv = new DataView(avccBuf.buffer);
        dv.setUint32(0, naluBody.length, false);
        avccBuf.set(naluBody, 4);
        frameNalus.push(avccBuf);
      }

      if (frameNalus.length === 0) return;

      if ((spsChanged || ppsChanged) && this.sps && this.pps) {
        if (this._probing || isKey) {
          try { this._tryConfigure(); } catch (e) {}
        }
      }

      if (!this.configured && this.sps && this.pps &&
          (isKey || this._pendingChunks.length === 0)) {
        try { this._tryConfigure(); } catch (e) {}
      }

      if (this.decoder && this.decoder.state === 'closed') {
        try {
          this.decoder = new VideoDecoder({
            output: (vf) => this._handleFrame(vf),
            error: (e) => console.warn('[WebCodecs][Recreated]', e.message)
          });
          this.configured = false;
          this._needKeyFrame = true;
          if (this.sps && this.pps) {
            try { this._tryConfigure(); } catch (e) {}
          }
        } catch (e) {
          return;
        }
      }

      let totalLen = 0;
      frameNalus.forEach(n => totalLen += n.length);
      const frameBuf = new Uint8Array(totalLen);
      let off = 0;
      frameNalus.forEach(n => { frameBuf.set(n, off); off += n.length; });

      const chunk = new EncodedVideoChunk({
        type: isKey ? 'key' : 'delta',
        timestamp: Math.round((this.frameCount * 1000000) / 24),
        duration: Math.round(1000000 / 24),
        data: frameBuf
      });

      this.frameCount++;
      this._decodeChunk(chunk);
    }

    async _tryConfigure() {
      if (!this.sps || !this.pps) return false;

      const avcBox = this._buildAvccBox();
      const codecCandidates = [
        'avc1.42001F',
        'avc1.42E01F',
        'avc1.4D001F',
        'avc1.4D401F',
        'avc1.4D4028',
        'avc1.640028',
        'avc1.420028'
      ];

      let cw = 1920, ch = 1080;
      if (this._extWidth > 0 && this._extHeight > 0) {
        cw = this._extWidth;
        ch = this._extHeight;
      } else {
        const parsed = this._parseSps(this.sps);
        if (parsed && parsed.width > 0 && parsed.height > 0) {
          cw = parsed.width;
          ch = parsed.height;
        }
      }
      cw = ((cw + 15) >> 4) << 4;
      ch = ((ch + 15) >> 4) << 4;

      console.log(`[WebCodecs] Trying configure ${cw}x${ch} with ${codecCandidates.length} codec candidates...`);

      for (const codec of codecCandidates) {
        try {
          const cfg = {
            codec: codec,
            description: avcBox,
            codedWidth: cw,
            codedHeight: ch
          };
          if (VideoDecoder.isConfigSupported) {
            const res = await VideoDecoder.isConfigSupported(cfg);
            if (!res.supported) continue;
          }
          this.decoder.configure(cfg);
          this.configured = true;
          this._probing = false;
          console.log(`[WebCodecs] Configure SUCCESS: ${codec} @ ${cw}x${ch}`);

          const drain = this._pendingChunks.slice();
          this._pendingChunks = [];
          let foundKey = false;
          for (const chunk of drain) {
            if (!foundKey) {
              if (chunk.type !== 'key') continue;
              foundKey = true;
            }
            try { this.decoder.decode(chunk); } catch (e) {}
          }
          if (!foundKey) {
            console.log('[WebCodecs] Waiting for first IDR frame after configure...');
            this._needKeyFrame = true;
          } else if (drain.length > 0) {
            this._needKeyFrame = false;
            try { await this.decoder.flush(); } catch (e) {}
          }
          return true;
        } catch (e) {
          console.log(`[WebCodecs]   ${codec}: ${e.message}`);
        }
      }

      console.warn('[WebCodecs] All codec+description failed, trying without description');
      try {
        const cfg = { codec: 'avc1.42001F', codedWidth: cw, codedHeight: ch };
        this.decoder.configure(cfg);
        this.configured = true;
        this._probing = false;
        const drain = this._pendingChunks.slice();
        this._pendingChunks = [];
        let foundKey2 = false;
        for (const chunk of drain) {
          if (!foundKey2) {
            if (chunk.type !== 'key') continue;
            foundKey2 = true;
          }
          try { this.decoder.decode(chunk); } catch (e) {}
        }
        this._needKeyFrame = !foundKey2;
        return true;
      } catch (e2) {
        console.error('[WebCodecs] All configurations failed:', e2.message);
        return false;
      }
    }

    _buffersDiffer(a, b) {
      if (a.length !== b.length) return true;
      for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return true;
      }
      return false;
    }

    _decodeChunk(chunk) {
      if (!this.configured || !this.decoder || this.decoder.state !== 'configured') {
        this._pendingChunks.push(chunk);
        if (this._pendingChunks.length > 600) this._pendingChunks.shift();
        return;
      }

      if (this._needKeyFrame) {
        if (chunk.type !== 'key') {
          this._pendingChunks.push(chunk);
          return;
        }
        this._needKeyFrame = false;
        console.log('[WebCodecs] Got keyframe, starting decode');
      }

      if (this.decoder.decodeQueueSize > 128) {
        try { this.decoder.flush().catch(() => {}); } catch (e) {}
      }

      try {
        this.decoder.decode(chunk);
      } catch (e) {
        if (e.message.includes('key frame')) {
          this._needKeyFrame = true;
          if (chunk.type === 'key') {
            this._pendingChunks.length = 0;
            this._pendingChunks.push(chunk);
          } else {
            this._pendingChunks.push(chunk);
          }
        } else {
          console.warn('[WebCodecs] decode() threw:', e.message);
          this._pendingChunks.push(chunk);
        }
      }
    }

    _buildAvccBox() {
      if (!this.sps || !this.pps) return null;

      const spsBody = this._stripStartCode(this.sps);
      const ppsBody = this._stripStartCode(this.pps);

      const spsLen = spsBody.length;
      const ppsLen = ppsBody.length;

      const buffer = new ArrayBuffer(8 + 3 + 5 + 1 + 2 + spsLen + 1 + 2 + ppsLen);
      const dv = new DataView(buffer);
      let p = 0;

      dv.setUint8(p++, 0x01);
      dv.setUint8(p++, spsBody[1]);
      dv.setUint8(p++, spsBody[2]);
      dv.setUint8(p++, spsBody[3]);
      dv.setUint8(p++, 0xFF);

      dv.setUint8(p++, 0xE1);
      dv.setUint16(p, spsLen, false);
      p += 2;
      for (let i = 0; i < spsLen; i++) dv.setUint8(p++, spsBody[i]);

      dv.setUint8(p++, 0x01);
      dv.setUint16(p, ppsLen, false);
      p += 2;
      for (let i = 0; i < ppsLen; i++) dv.setUint8(p++, ppsBody[i]);

      return new Uint8Array(buffer, 0, p);
    }

    _stripStartCode(nalu) {
      if (nalu[0] === 0 && nalu[1] === 0 && nalu[2] === 0 && nalu[3] === 1) {
        return nalu.subarray(4);
      }
      if (nalu[0] === 0 && nalu[1] === 0 && nalu[2] === 1) {
        return nalu.subarray(3);
      }
      return nalu;
    }

    _parseSps(spsNalu) {
      const body = this._stripStartCode(spsNalu);
      const bitStream = new ExpGolomb(body);

      const profile_idc = bitStream.readByte();
      bitStream.skip(8);
      const level_idc = bitStream.readByte();
      bitStream.readUEG();
      const chroma_format_idc = (profile_idc === 183) ? bitStream.readUEG() : 1;
      if (chroma_format_idc === 3) bitStream.skip(1);
      bitStream.readUEG();
      bitStream.readUEG();
      bitStream.skip(1);
      const pic_width_in_mbs_minus1 = bitStream.readUEG();
      const pic_height_in_map_units_minus1 = bitStream.readUEG();
      const frame_mbs_only_flag = bitStream.readBit();
      if (!frame_mbs_only_flag) bitStream.skip(1);
      bitStream.skip(1);
      const frame_crop_left = bitStream.readBit() ? bitStream.readUEG() : 0;
      const frame_crop_right = bitStream.readBit() ? bitStream.readUEG() : 0;
      const frame_crop_top = bitStream.readBit() ? bitStream.readUEG() : 0;
      const frame_crop_bottom = bitStream.readBit() ? bitStream.readUEG() : 0;

      const width = ((pic_width_in_mbs_minus1 + 1) * 16) - frame_crop_left * 2 - frame_crop_right * 2;
      const height = ((2 - frame_mbs_only_flag) * (pic_height_in_map_units_minus1 + 1) * 16) -
                     (frame_mbs_only_flag ? 1 : 2) * (frame_crop_top * 2 + frame_crop_bottom * 2);

      return { width: Math.max(16, width), height: Math.max(16, height), profile_idc, level_idc };
    }

    _handleFrame(videoFrame) {
      const w = videoFrame.codedWidth;
      const h = videoFrame.codedHeight;
      this.width = w;
      this.height = h;

      const ySize = w * h;
      const uvW = Math.ceil(w / 2);
      const uvH = Math.ceil(h / 2);
      const uvSize = uvW * uvH;
      const totalSize = ySize + uvSize * 2;
      const buf = new ArrayBuffer(totalSize);
      const rect = { x: 0, y: 0, width: w, height: h };
      const self = this;

      const onSuccess = () => {
        const y = new Uint8Array(buf, 0, ySize);
        const u = new Uint8Array(buf, ySize, uvSize);
        const v = new Uint8Array(buf, ySize + uvSize, uvSize);
        videoFrame.close();
        self._emitFrame(y, u, v, w, h);
      };

      const onFail = (err) => {
        console.warn('[WebCodecs] I420 copyTo failed:', err?.message);
        self._extractViaCanvas(videoFrame, w, h);
      };

      try {
        const result = videoFrame.copyTo(buf, rect, {
          format: 'I420',
          layout: [
            { offset: 0, stride: w },
            { offset: ySize, stride: uvW },
            { offset: ySize + uvSize, stride: uvW }
          ]
        });
        if (result && typeof result.then === 'function') {
          result.then(onSuccess).catch(onFail);
        } else {
          onSuccess();
        }
      } catch (e) {
        onFail(e);
      }
    }

    _extractViaCanvas(videoFrame, w, h) {
      const off = new OffscreenCanvas(w, h);
      const ctx = off.getContext('2d');
      ctx.drawImage(videoFrame, 0, 0, w, h);
      videoFrame.close();
      const img = ctx.getImageData(0, 0, w, h);
      const { y, u, v } = this._rgbaToYuv420p(img.data, w, h);
      this._emitFrame(y, u, v, w, h);
    }

    _rgbaToYuv420p(rgba, w, h) {
      const ySize = w * h;
      const uvW = Math.ceil(w / 2);
      const uvH = Math.ceil(h / 2);
      const uvSize = uvW * uvH;
      const y = new Uint8Array(ySize);
      const u = new Uint8Array(uvSize);
      const v = new Uint8Array(uvSize);

      for (let j = 0; j < h; j++) {
        for (let i = 0; i < w; i++) {
          const idx = (j * w + i) * 4;
          const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
          const yy = Math.round(0.257 * r + 0.504 * g + 0.098 * b + 16);
          y[j * w + i] = Math.max(0, Math.min(255, yy));
        }
      }

      for (let j = 0; j < h; j += 2) {
        for (let i = 0; i < w; i += 2) {
          const idx = (j * w + i) * 4;
          const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
          const uu = Math.round(-0.148 * r - 0.291 * g + 0.439 * b + 128);
          const vv = Math.round(0.439 * r - 0.368 * g - 0.071 * b + 128);
          const uvIdx = (j >> 1) * uvW + (i >> 1);
          u[uvIdx] = Math.max(0, Math.min(255, uu));
          v[uvIdx] = Math.max(0, Math.min(255, vv));
        }
      }

      return { y, u, v };
    }

    _emitFrame(y, u, v, w, h) {
      if (this.onFrame) {
        this.onFrame({
          width: w,
          height: h,
          y, u, v,
          pts: 0,
          decodedAt: performance.now()
        });
      }
    }

    getStats() {
      return {
        decodedFrames: this.frameCount,
        pendingFrames: this.decoder ? this.decoder.decodeQueueSize : 0,
        width: this.width,
        height: this.height,
        type: 'webcodecs'
      };
    }

    flush() {
      this.sps = null;
      this.pps = null;
      this.configured = false;
      if (this.decoder) {
        try { this.decoder.flush(); } catch (e) {}
      }
    }

    destroy() {
      if (this.decoder) {
        try { this.decoder.close(); } catch (e) {}
      }
      this.decoder = null;
      this.initialized = false;
    }
  }

  class ExpGolomb {
    constructor(data) {
      this.data = data;
      this.byteIdx = 0;
      this.bitIdx = 0;
    }
    readBit() {
      if (this.byteIdx >= this.data.length) return 0;
      const b = (this.data[this.byteIdx] >> (7 - this.bitIdx)) & 1;
      this.bitIdx++;
      if (this.bitIdx === 8) { this.bitIdx = 0; this.byteIdx++; }
      return b;
    }
    skip(n) { for (let i = 0; i < n; i++) this.readBit(); }
    readByte() {
      let v = 0;
      for (let i = 0; i < 8; i++) v = (v << 1) | this.readBit();
      return v;
    }
    readUEG() {
      let count = 0;
      while (this.readBit() === 0 && count < 32) count++;
      let value = 0;
      for (let i = 0; i < count; i++) value = (value << 1) | this.readBit();
      return (1 << count) - 1 + value;
    }
  }

  class H264Decoder {
    constructor(options = {}) {
      this.options = options;
      this._decoder = null;
      this._decoderType = null;
      this._decoderReady = false;
      this._decodedFrames = 0;
      this._pendingBytes = 0;
      this._streamWidth = 0;
      this._streamHeight = 0;
    }

    setStreamConfig(w, h) {
      this._streamWidth = w;
      this._streamHeight = h;
      if (this._decoder && this._decoder.setStreamConfig) {
        this._decoder.setStreamConfig(w, h);
      }
    }

    async init() {
      if (this._decoder) return;

      if (WebCodecsDecoder.isSupported()) {
        console.log('[H264Decoder] Using WebCodecs VideoDecoder (hardware-accelerated)');
        const self = this;
        this._decoder = new WebCodecsDecoder({
          onFrame: (frame) => {
            self._decodedFrames++;
            frame.pts = self._decodedFrames / 24;
            if (self.options.onFrame) self.options.onFrame(frame);
          },
          onReady: () => {
            self._decoderReady = true;
            if (self.options.onReady) self.options.onReady();
          },
          onError: (e) => {
            if (self.options.onError) self.options.onError(e);
          }
        });
        this._decoderType = 'webcodecs';
        this._decoder.init();
      } else {
        console.log('[H264Decoder] WebCodecs not available, FFmpeg WASM fallback not implemented in this build');
        throw new Error('WebCodecs not supported in this browser. Use latest Chrome/Edge.');
      }
    }

    feed(data) {
      if (!this._decoder) return;
      this._pendingBytes += data.length;
      this._decoder.feed(data);
    }

    getStats() {
      const base = this._decoder ? this._decoder.getStats() : {};
      return { ...base, pendingBytes: this._pendingBytes, decodedFrames: this._decodedFrames };
    }

    flush() {
      if (this._decoder) this._decoder.flush();
    }

    destroy() {
      if (this._decoder) this._decoder.destroy();
      this._decoder = null;
    }
  }

  global.H264Decoder = H264Decoder;
  global.WebCodecsDecoder = WebCodecsDecoder;

})(window);
