(function (global) {
  'use strict';

  const VERTEX_SHADER_SRC = `
    attribute vec2 a_position;
    attribute vec2 a_texCoord;
    varying vec2 v_texCoord;
    void main() {
      gl_Position = vec4(a_position, 0.0, 1.0);
      v_texCoord = a_texCoord;
    }
  `;

  const FRAGMENT_SHADER_SRC = `
    precision mediump float;

    varying vec2 v_texCoord;

    uniform sampler2D u_yTex;
    uniform sampler2D u_uTex;
    uniform sampler2D u_vTex;
    uniform float u_width;
    uniform float u_height;
    uniform float u_time;
    uniform float u_scanIntensity;
    uniform float u_noiseIntensity;
    uniform float u_sepiaIntensity;
    uniform int   u_enableFilter;

    const mat3 YUV_TO_RGB_BT601 = mat3(
      1.16438, 1.16438, 1.16438,
      0.00000, -0.39176, 2.01723,
      1.59603, -0.81297, 0.00000
    );

    float random(vec2 st) {
      return fract(sin(dot(st.xy, vec2(12.9898, 78.233))) * 43758.5453123);
    }

    float grain(vec2 st, float t) {
      float r1 = random(st + vec2(t * 0.0013, t * 0.0017));
      float r2 = random(st * 1.7 + vec2(t * 0.0029, -t * 0.0031));
      return (r1 + r2) * 0.5 - 0.5;
    }

    void main() {
      vec2 uv = v_texCoord;
      vec2 uvChroma = v_texCoord;

      float y = texture2D(u_yTex, uv).r;
      float u = texture2D(u_uTex, uvChroma).r;
      float v = texture2D(u_vTex, uvChroma).r;

      // Limited range: Y in [16/255, 235/255], Cb/Cr centered at 128/255
      float yShift = y - 16.0 / 255.0;
      float uShift = u - 128.0 / 255.0;
      float vShift = v - 128.0 / 255.0;

      vec3 yuv = vec3(yShift, uShift, vShift);
      vec3 rgb = YUV_TO_RGB_BT601 * yuv;
      rgb = clamp(rgb, 0.0, 1.0);

      if (u_enableFilter == 0) {
        gl_FragColor = vec4(rgb, 1.0);
        return;
      }

      float scanAmount = u_scanIntensity * 0.01;
      float noiseAmount = u_noiseIntensity * 0.01;
      float sepiaAmount = u_sepiaIntensity * 0.01;

      float scanline = sin(uv.y * u_height * 3.14159265) * 0.5 + 0.5;
      scanline = 1.0 - scanAmount * (1.0 - scanline);
      rgb *= scanline;

      float evenOdd = mod(floor(uv.y * u_height), 2.0);
      rgb *= (1.0 - scanAmount * 0.2 * evenOdd);

      float n = grain(uv * 800.0, u_time);
      rgb += n * noiseAmount * 0.3;

      float flicker = 1.0 + sin(u_time * 17.3) * 0.004 * noiseAmount
                         + sin(u_time * 43.1) * 0.002 * noiseAmount;
      rgb *= flicker;

      float dust = step(0.997, random(floor(uv * 300.0) + floor(u_time * 24.0)));
      rgb += dust * noiseAmount * 0.3;

      vec2 jitter = vec2(
        sin(u_time * 1.3) * 0.0005 * noiseAmount,
        sin(u_time * 2.7) * 0.0003 * noiseAmount
      );
      vec3 rgbJitter = rgb;
      if (noiseAmount > 0.01) {
        float y2 = texture2D(u_yTex, uv + jitter).r;
        float u2 = texture2D(u_uTex, uvChroma + jitter).r;
        float v2 = texture2D(u_vTex, uvChroma + jitter).r;
        float y2Shift = y2 - 16.0 / 255.0;
        float u2Shift = u2 - 128.0 / 255.0;
        float v2Shift = v2 - 128.0 / 255.0;
        rgbJitter = clamp(YUV_TO_RGB_BT601 * vec3(y2Shift, u2Shift, v2Shift), 0.0, 1.0);
      }

      vec2 vignetteUV = uv - 0.5;
      float vignette = smoothstep(0.8, 0.15, length(vignetteUV));
      vignette = 0.5 + 0.5 * vignette;
      rgbJitter *= vignette;

      vec3 sepia = vec3(
        dot(rgbJitter, vec3(0.393, 0.769, 0.189)),
        dot(rgbJitter, vec3(0.349, 0.686, 0.168)),
        dot(rgbJitter, vec3(0.272, 0.534, 0.131))
      );
      vec3 finalColor = mix(rgbJitter, sepia, sepiaAmount);

      finalColor = clamp(finalColor, 0.0, 1.0);
      gl_FragColor = vec4(finalColor, 1.0);
    }
  `;

  function createShader(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error('Shader compile error: ' + log);
    }
    return shader;
  }

  function createProgram(gl, vs, fs) {
    const v = createShader(gl, gl.VERTEX_SHADER, vs);
    const f = createShader(gl, gl.FRAGMENT_SHADER, fs);
    const prog = gl.createProgram();
    gl.attachShader(prog, v);
    gl.attachShader(prog, f);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error('Program link error: ' + gl.getProgramInfoLog(prog));
    }
    return prog;
  }

  function createTexture(gl, width, height) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, width, height, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  class WebGLRenderer {
    constructor(canvas) {
      this.canvas = canvas;
      this.gl = canvas.getContext('webgl', {
        antialias: false,
        preserveDrawingBuffer: false,
        premultipliedAlpha: false
      });
      if (!this.gl) throw new Error('WebGL not supported');

      const gl = this.gl;
      this.program = createProgram(gl, VERTEX_SHADER_SRC, FRAGMENT_SHADER_SRC);

      this.a_position = gl.getAttribLocation(this.program, 'a_position');
      this.a_texCoord = gl.getAttribLocation(this.program, 'a_texCoord');

      this.u_yTex = gl.getUniformLocation(this.program, 'u_yTex');
      this.u_uTex = gl.getUniformLocation(this.program, 'u_uTex');
      this.u_vTex = gl.getUniformLocation(this.program, 'u_vTex');
      this.u_width = gl.getUniformLocation(this.program, 'u_width');
      this.u_height = gl.getUniformLocation(this.program, 'u_height');
      this.u_time = gl.getUniformLocation(this.program, 'u_time');
      this.u_scanIntensity = gl.getUniformLocation(this.program, 'u_scanIntensity');
      this.u_noiseIntensity = gl.getUniformLocation(this.program, 'u_noiseIntensity');
      this.u_sepiaIntensity = gl.getUniformLocation(this.program, 'u_sepiaIntensity');
      this.u_enableFilter = gl.getUniformLocation(this.program, 'u_enableFilter');

      const quadBuffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
      const quad = new Float32Array([
        -1, -1, 0, 1,
         1, -1, 1, 1,
        -1,  1, 0, 0,
         1,  1, 1, 0,
      ]);
      gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);

      gl.enableVertexAttribArray(this.a_position);
      gl.vertexAttribPointer(this.a_position, 2, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(this.a_texCoord);
      gl.vertexAttribPointer(this.a_texCoord, 2, gl.FLOAT, false, 16, 8);

      this.yTex = null;
      this.uTex = null;
      this.vTex = null;
      this.frameWidth = 0;
      this.frameHeight = 0;

      this.scanIntensity = 70;
      this.noiseIntensity = 50;
      this.sepiaIntensity = 40;
      this.enableFilter = false;

      this._startTime = performance.now();

      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }

    setFilterEnabled(enabled) { this.enableFilter = enabled; }
    setScanIntensity(v) { this.scanIntensity = v; }
    setNoiseIntensity(v) { this.noiseIntensity = v; }
    setSepiaIntensity(v) { this.sepiaIntensity = v; }

    _initTextures(w, h) {
      const gl = this.gl;
      this.frameWidth = w;
      this.frameHeight = h;

      this.yTex = createTexture(gl, w, h);
      this.uTex = createTexture(gl, Math.ceil(w / 2), Math.ceil(h / 2));
      this.vTex = createTexture(gl, Math.ceil(w / 2), Math.ceil(h / 2));

      this.canvas.width = w;
      this.canvas.height = h;
      gl.viewport(0, 0, w, h);
    }

    renderFrame(yuvFrame) {
      const gl = this.gl;
      const { width, height, y, u, v } = yuvFrame;

      if (width !== this.frameWidth || height !== this.frameHeight) {
        this._initTextures(width, height);
      }

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.yTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, width, height, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, y);

      const chw = Math.ceil(width / 2);
      const chh = Math.ceil(height / 2);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.uTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, chw, chh, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, u);

      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.vTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, chw, chh, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, v);

      gl.useProgram(this.program);

      gl.uniform1i(this.u_yTex, 0);
      gl.uniform1i(this.u_uTex, 1);
      gl.uniform1i(this.u_vTex, 2);
      gl.uniform1f(this.u_width, width);
      gl.uniform1f(this.u_height, height);
      gl.uniform1f(this.u_time, (performance.now() - this._startTime) / 1000);
      gl.uniform1f(this.u_scanIntensity, this.scanIntensity);
      gl.uniform1f(this.u_noiseIntensity, this.noiseIntensity);
      gl.uniform1f(this.u_sepiaIntensity, this.sepiaIntensity);
      gl.uniform1i(this.u_enableFilter, this.enableFilter ? 1 : 0);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    destroy() {
      const gl = this.gl;
      if (this.yTex) gl.deleteTexture(this.yTex);
      if (this.uTex) gl.deleteTexture(this.uTex);
      if (this.vTex) gl.deleteTexture(this.vTex);
      gl.deleteProgram(this.program);
    }
  }

  global.WebGLRenderer = WebGLRenderer;

})(window);
