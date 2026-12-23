import type { DecodedVideoFrame } from '../decoders/types';

const VERTEX_SHADER = `#version 300 es
in vec2 a_position;
in vec2 a_texCoord;
out vec2 v_texCoord;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
  v_texCoord = a_texCoord;
}
`;

const FRAGMENT_SHADER_RGBA = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
in vec2 v_texCoord;
out vec4 outColor;
void main() {
  outColor = texture(u_tex, v_texCoord);
}
`;

// BT.709 limited range (Y: 16..235, UV: 16..240)
const FRAGMENT_SHADER_YUV8 = `#version 300 es
precision highp float;
uniform sampler2D u_y;
uniform sampler2D u_u;
uniform sampler2D u_v;
in vec2 v_texCoord;
out vec4 outColor;
void main() {
  float y = (texture(u_y, v_texCoord).r * 255.0 - 16.0) / 219.0;
  float u = (texture(u_u, v_texCoord).r * 255.0 - 128.0) / 224.0;
  float v = (texture(u_v, v_texCoord).r * 255.0 - 128.0) / 224.0;
  float r = y + 1.5748 * v;
  float g = y - 0.1873 * u - 0.4681 * v;
  float b = y + 1.8556 * u;
  outColor = vec4(clamp(vec3(r, g, b), 0.0, 1.0), 1.0);
}
`;

const FRAGMENT_SHADER_YUV10 = `#version 300 es
precision highp float;
precision highp usampler2D;
uniform usampler2D u_y;
uniform usampler2D u_u;
uniform usampler2D u_v;
uniform vec2 u_lumaSize;
uniform vec2 u_chromaSize;
in vec2 v_texCoord;
out vec4 outColor;
void main() {
  ivec2 yCoord = clamp(ivec2(v_texCoord * u_lumaSize), ivec2(0), ivec2(u_lumaSize) - 1);
  ivec2 cCoord = clamp(ivec2(v_texCoord * u_chromaSize), ivec2(0), ivec2(u_chromaSize) - 1);
  float yVal = float(texelFetch(u_y, yCoord, 0).r);
  float uVal = float(texelFetch(u_u, cCoord, 0).r);
  float vVal = float(texelFetch(u_v, cCoord, 0).r);
  float y = (yVal - 64.0) / 876.0;
  float u = (uVal - 512.0) / 896.0;
  float v = (vVal - 512.0) / 896.0;
  float r = y + 1.5748 * v;
  float g = y - 0.1873 * u - 0.4681 * v;
  float b = y + 1.8556 * u;
  outColor = vec4(clamp(vec3(r, g, b), 0.0, 1.0), 1.0);
}
`;

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Failed to create shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Shader compile error: ${info}`);
  }
  return shader;
}

function createProgram(
  gl: WebGL2RenderingContext,
  vsSrc: string,
  fsSrc: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const program = gl.createProgram();
  if (!program) throw new Error('Failed to create WebGL program');
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`Program link error: ${info}`);
  }
  return program;
}

function createTexture(gl: WebGL2RenderingContext, linear: boolean): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error('Failed to create texture');
  gl.bindTexture(gl.TEXTURE_2D, tex);
  const filter = linear ? gl.LINEAR : gl.NEAREST;
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

export class VideoFrameRenderer {
  private readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;

  private progRgba: WebGLProgram | null = null;
  private progYuv8: WebGLProgram | null = null;
  private progYuv10: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private vbo: WebGLBuffer | null = null;

  private texRgba: WebGLTexture | null = null;
  private texY8: WebGLTexture | null = null;
  private texU8: WebGLTexture | null = null;
  private texV8: WebGLTexture | null = null;
  private texY10: WebGLTexture | null = null;
  private texU10: WebGLTexture | null = null;
  private texV10: WebGLTexture | null = null;

  private fallbackImageData: ImageData | null = null;
  private rotation: 0 | 90 | 180 | 270 = 0;

  private static readonly QUADS: Record<0 | 90 | 180 | 270, Float32Array> = {
    0: new Float32Array([-1, -1, 0, 1, 1, -1, 1, 1, -1, 1, 0, 0, 1, 1, 1, 0]),
    90: new Float32Array([-1, -1, 1, 1, 1, -1, 1, 0, -1, 1, 0, 1, 1, 1, 0, 0]),
    180: new Float32Array([-1, -1, 1, 0, 1, -1, 0, 0, -1, 1, 1, 1, 1, 1, 0, 1]),
    270: new Float32Array([-1, -1, 0, 0, 1, -1, 0, 1, -1, 1, 1, 0, 1, 1, 1, 1]),
  };

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
    });

    if (gl) {
      this.gl = gl;
      this.initWebGL(gl);
    } else {
      this.ctx2d = canvas.getContext('2d');
    }
  }

  private initWebGL(gl: WebGL2RenderingContext): void {
    this.progRgba = createProgram(gl, VERTEX_SHADER, FRAGMENT_SHADER_RGBA);
    this.progYuv8 = createProgram(gl, VERTEX_SHADER, FRAGMENT_SHADER_YUV8);
    this.progYuv10 = createProgram(gl, VERTEX_SHADER, FRAGMENT_SHADER_YUV10);

    const quad = VideoFrameRenderer.QUADS[this.rotation];

    this.vao = gl.createVertexArray();
    this.vbo = gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);

    for (const prog of [this.progRgba, this.progYuv8, this.progYuv10]) {
      const posLoc = gl.getAttribLocation(prog, 'a_position');
      const texLoc = gl.getAttribLocation(prog, 'a_texCoord');
      if (posLoc >= 0) {
        gl.enableVertexAttribArray(posLoc);
        gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 16, 0);
      }
      if (texLoc >= 0) {
        gl.enableVertexAttribArray(texLoc);
        gl.vertexAttribPointer(texLoc, 2, gl.FLOAT, false, 16, 8);
      }
    }

    this.texRgba = createTexture(gl, true);
    this.texY8 = createTexture(gl, true);
    this.texU8 = createTexture(gl, true);
    this.texV8 = createTexture(gl, true);
    this.texY10 = createTexture(gl, false);
    this.texU10 = createTexture(gl, false);
    this.texV10 = createTexture(gl, false);
  }

  setRotation(deg: 0 | 90 | 180 | 270): void {
    if (this.rotation === deg) return;
    this.rotation = deg;
    if (this.gl && this.vbo) {
      this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.vbo);
      this.gl.bufferData(this.gl.ARRAY_BUFFER, VideoFrameRenderer.QUADS[deg], this.gl.STATIC_DRAW);
    }
  }

  private syncViewport(videoWidth: number, videoHeight: number): {
    vx: number;
    vy: number;
    vw: number;
    vh: number;
  } {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const displayW = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const displayH = Math.max(1, Math.round(this.canvas.clientHeight * dpr));

    if (this.canvas.width !== displayW || this.canvas.height !== displayH) {
      this.canvas.width = displayW;
      this.canvas.height = displayH;
    }

    const effW = this.rotation === 90 || this.rotation === 270 ? videoHeight : videoWidth;
    const effH = this.rotation === 90 || this.rotation === 270 ? videoWidth : videoHeight;
    const canvasAspect = displayW / displayH;
    const videoAspect = effW / Math.max(1, effH);

    let vw = displayW;
    let vh = displayH;
    if (canvasAspect > videoAspect) {
      vw = Math.round(displayH * videoAspect);
    } else {
      vh = Math.round(displayW / videoAspect);
    }
    const vx = Math.floor((displayW - vw) / 2);
    const vy = Math.floor((displayH - vh) / 2);
    return { vx, vy, vw, vh };
  }

  private drawRotated2D(
    ctx: CanvasRenderingContext2D,
    source: CanvasImageSource,
    vp: { vx: number; vy: number; vw: number; vh: number },
  ): void {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    if (this.rotation === 0) {
      ctx.drawImage(source, vp.vx, vp.vy, vp.vw, vp.vh);
      return;
    }
    const drawW = this.rotation === 90 || this.rotation === 270 ? vp.vh : vp.vw;
    const drawH = this.rotation === 90 || this.rotation === 270 ? vp.vw : vp.vh;
    ctx.save();
    ctx.translate(vp.vx + vp.vw / 2, vp.vy + vp.vh / 2);
    ctx.rotate((this.rotation * Math.PI) / 180);
    ctx.drawImage(source, -drawW / 2, -drawH / 2, drawW, drawH);
    ctx.restore();
  }

  render(frame: DecodedVideoFrame): void {
    try {
      if (frame.kind === 'webcodecs') {
        const vw = frame.frame.displayWidth || frame.frame.codedWidth;
        const vh = frame.frame.displayHeight || frame.frame.codedHeight;
        if (this.gl) {
          this.renderWebCodecsGL(this.gl, frame.frame, vw, vh);
        } else if (this.ctx2d) {
          const vp = this.syncViewport(vw, vh);
          this.drawRotated2D(this.ctx2d, frame.frame, vp);
        }
      } else {
        if (this.gl) {
          if (frame.bitDepth === 10) {
            this.renderYuv10GL(this.gl, frame);
          } else {
            this.renderYuv8GL(this.gl, frame);
          }
        } else if (this.ctx2d) {
          this.renderYuv2D(this.ctx2d, frame);
        }
      }
    } finally {
      frame.close();
    }
  }

  private renderWebCodecsGL(
    gl: WebGL2RenderingContext,
    videoFrame: VideoFrame,
    videoW: number,
    videoH: number,
  ): void {
    const vp = this.syncViewport(videoW, videoH);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.viewport(vp.vx, vp.vy, vp.vw, vp.vh);

    gl.useProgram(this.progRgba);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texRgba);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, videoFrame);
    gl.uniform1i(gl.getUniformLocation(this.progRgba!, 'u_tex'), 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private renderYuv8GL(
    gl: WebGL2RenderingContext,
    frame: Extract<DecodedVideoFrame, { kind: 'yuv' }>,
  ): void {
    const vp = this.syncViewport(frame.width, frame.height);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.viewport(vp.vx, vp.vy, vp.vw, vp.vh);

    gl.useProgram(this.progYuv8);
    gl.bindVertexArray(this.vao);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    const yData = frame.y as Uint8Array;
    const uData = frame.cb as Uint8Array;
    const vData = frame.cr as Uint8Array;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texY8);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, frame.width, frame.height, 0, gl.RED, gl.UNSIGNED_BYTE, yData);
    gl.uniform1i(gl.getUniformLocation(this.progYuv8!, 'u_y'), 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.texU8);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R8,
      frame.chromaWidth,
      frame.chromaHeight,
      0,
      gl.RED,
      gl.UNSIGNED_BYTE,
      uData,
    );
    gl.uniform1i(gl.getUniformLocation(this.progYuv8!, 'u_u'), 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.texV8);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R8,
      frame.chromaWidth,
      frame.chromaHeight,
      0,
      gl.RED,
      gl.UNSIGNED_BYTE,
      vData,
    );
    gl.uniform1i(gl.getUniformLocation(this.progYuv8!, 'u_v'), 2);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private renderYuv10GL(
    gl: WebGL2RenderingContext,
    frame: Extract<DecodedVideoFrame, { kind: 'yuv' }>,
  ): void {
    const vp = this.syncViewport(frame.width, frame.height);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.viewport(vp.vx, vp.vy, vp.vw, vp.vh);

    gl.useProgram(this.progYuv10);
    gl.bindVertexArray(this.vao);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);

    const yData = frame.y as Uint16Array;
    const uData = frame.cb as Uint16Array;
    const vData = frame.cr as Uint16Array;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texY10);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R16UI,
      frame.width,
      frame.height,
      0,
      gl.RED_INTEGER,
      gl.UNSIGNED_SHORT,
      yData,
    );
    gl.uniform1i(gl.getUniformLocation(this.progYuv10!, 'u_y'), 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.texU10);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R16UI,
      frame.chromaWidth,
      frame.chromaHeight,
      0,
      gl.RED_INTEGER,
      gl.UNSIGNED_SHORT,
      uData,
    );
    gl.uniform1i(gl.getUniformLocation(this.progYuv10!, 'u_u'), 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.texV10);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R16UI,
      frame.chromaWidth,
      frame.chromaHeight,
      0,
      gl.RED_INTEGER,
      gl.UNSIGNED_SHORT,
      vData,
    );
    gl.uniform1i(gl.getUniformLocation(this.progYuv10!, 'u_v'), 2);

    gl.uniform2f(gl.getUniformLocation(this.progYuv10!, 'u_lumaSize'), frame.width, frame.height);
    gl.uniform2f(
      gl.getUniformLocation(this.progYuv10!, 'u_chromaSize'),
      frame.chromaWidth,
      frame.chromaHeight,
    );

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private renderYuv2D(
    ctx: CanvasRenderingContext2D,
    frame: Extract<DecodedVideoFrame, { kind: 'yuv' }>,
  ): void {
    const vp = this.syncViewport(frame.width, frame.height);
    if (
      !this.fallbackImageData ||
      this.fallbackImageData.width !== frame.width ||
      this.fallbackImageData.height !== frame.height
    ) {
      this.fallbackImageData = ctx.createImageData(frame.width, frame.height);
    }

    const rgba = this.fallbackImageData.data;
    const shift = frame.bitDepth === 10 ? 2 : 0;
    const scaleX = frame.chromaWidth / frame.width;
    const scaleY = frame.chromaHeight / frame.height;

    for (let j = 0; j < frame.height; j++) {
      const cy = Math.min(frame.chromaHeight - 1, Math.floor(j * scaleY));
      for (let i = 0; i < frame.width; i++) {
        const cx = Math.min(frame.chromaWidth - 1, Math.floor(i * scaleX));
        const y = ((frame.y[j * frame.width + i] >> shift) - 16) / 219;
        const u = ((frame.cb[cy * frame.chromaWidth + cx] >> shift) - 128) / 224;
        const v = ((frame.cr[cy * frame.chromaWidth + cx] >> shift) - 128) / 224;
        const idx = (j * frame.width + i) * 4;
        rgba[idx] = Math.max(0, Math.min(255, Math.round((y + 1.5748 * v) * 255)));
        rgba[idx + 1] = Math.max(
          0,
          Math.min(255, Math.round((y - 0.1873 * u - 0.4681 * v) * 255)),
        );
        rgba[idx + 2] = Math.max(0, Math.min(255, Math.round((y + 1.8556 * u) * 255)));
        rgba[idx + 3] = 255;
      }
    }

    const off = new OffscreenCanvas(frame.width, frame.height);
    const octx = off.getContext('2d');
    if (octx) {
      octx.putImageData(this.fallbackImageData, 0, 0);
      this.drawRotated2D(ctx, off, vp);
    }
  }

  clear(): void {
    if (this.gl) {
      this.gl.clearColor(0, 0, 0, 1);
      this.gl.clear(this.gl.COLOR_BUFFER_BIT);
    } else if (this.ctx2d) {
      this.ctx2d.fillStyle = '#000';
      this.ctx2d.fillRect(0, 0, this.canvas.width, this.canvas.height);
    }
  }

  destroy(): void {
    const gl = this.gl;
    if (!gl) return;
    for (const tex of [
      this.texRgba,
      this.texY8,
      this.texU8,
      this.texV8,
      this.texY10,
      this.texU10,
      this.texV10,
    ]) {
      if (tex) gl.deleteTexture(tex);
    }
    for (const prog of [this.progRgba, this.progYuv8, this.progYuv10]) {
      if (prog) gl.deleteProgram(prog);
    }
    if (this.vbo) gl.deleteBuffer(this.vbo);
    if (this.vao) gl.deleteVertexArray(this.vao);
    this.gl = null;
  }
}
