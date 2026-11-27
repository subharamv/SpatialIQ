// Reads the WebXR raw camera image (an opaque GL texture) into CPU memory.
// The texture is drawn into our own framebuffer (optionally downscaled), then read back.
// Output: RGBA, rows top-to-bottom (pixel (0,0) = top-left of the camera image).

const VS = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision mediump float;
in vec2 uv;
uniform sampler2D cam;
uniform bool flipY;
out vec4 color;
void main() {
  color = texture(cam, flipY ? vec2(uv.x, 1.0 - uv.y) : uv);
}`;

export class CameraReader {
  private program: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private fb: WebGLFramebuffer;
  private target: WebGLTexture;
  private size = { w: 0, h: 0 };
  private uFlip: WebGLUniformLocation | null;
  private uCam: WebGLUniformLocation | null;
  /** Framebuffer rows are bottom-up; flipping in the shader makes the read-back top-down. */
  flipY = true;

  constructor(private gl: WebGL2RenderingContext) {
    const compile = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader error');
      return s;
    };
    const p = gl.createProgram()!;
    gl.attachShader(p, compile(gl.VERTEX_SHADER, VS));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link error');
    this.program = p;
    this.uFlip = gl.getUniformLocation(p, 'flipY');
    this.uCam = gl.getUniformLocation(p, 'cam');
    this.vao = gl.createVertexArray()!;
    this.fb = gl.createFramebuffer()!;
    this.target = gl.createTexture()!;
  }

  /** Must be called inside the XR frame callback. Caller resets three.js GL state afterwards. */
  read(cameraTexture: WebGLTexture, outW: number, outH: number): Uint8Array {
    const gl = this.gl;
    if (this.size.w !== outW || this.size.h !== outH) {
      gl.bindTexture(gl.TEXTURE_2D, this.target);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, outW, outH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      this.size = { w: outW, h: outH };
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.target, 0);
    gl.viewport(0, 0, outW, outH);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.SCISSOR_TEST);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, cameraTexture);
    gl.uniform1i(this.uCam, 0);
    gl.uniform1i(this.uFlip, this.flipY ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const out = new Uint8Array(outW * outH * 4);
    gl.readPixels(0, 0, outW, outH, gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return out;
  }
}

export async function rgbaToJpeg(rgba: Uint8Array, w: number, h: number, quality = 0.85): Promise<Blob> {
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d')!;
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
  return canvas.convertToBlob({ type: 'image/jpeg', quality });
}
