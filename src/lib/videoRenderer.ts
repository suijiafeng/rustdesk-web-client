export type RenderCanvas = (HTMLCanvasElement | OffscreenCanvas) & {
  addEventListener?: (type: string, listener: EventListener) => void;
  removeEventListener?: (type: string, listener: EventListener) => void;
};

export interface VideoRendererOptions {
  preferWebGL?: boolean;
  onContextLost?: () => void;
  onContextRestored?: () => void;
}

export interface VideoSurfaceRenderer {
  readonly mode: 'webgl2' | '2d';
  draw(frame: VideoFrame, width: number, height: number): boolean;
  redraw?(): boolean;
  dispose(): void;
}

const VERTEX_SHADER = `#version 300 es
out vec2 vUv;
void main() {
  vec2 pos = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  vUv = vec2((pos.x + 1.0) * 0.5, 1.0 - (pos.y + 1.0) * 0.5);
  gl_Position = vec4(pos, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `#version 300 es
precision mediump float;
uniform sampler2D uFrame;
in vec2 vUv;
out vec4 outColor;
void main() {
  outColor = texture(uFrame, vUv);
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createWebGL2Renderer(
  canvas: RenderCanvas,
  options?: Pick<VideoRendererOptions, 'onContextLost' | 'onContextRestored'>,
): VideoSurfaceRenderer | null {
  let gl: WebGL2RenderingContext | null = null;
  try {
    // Keep desynchronized disabled on WebGL2/OffscreenCanvas to prevent GPU swapchain
    // frame bounceback (flashing older frames between newly painted frames) on macOS/Windows.
    gl = (canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      desynchronized: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    }) ?? canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
    })) as WebGL2RenderingContext | null;
  } catch {
    return null;
  }
  if (!gl || gl.isContextLost()) return null;

  const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }

  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }

  const texture = gl.createTexture();
  if (!texture) {
    gl.deleteProgram(program);
    return null;
  }

  gl.useProgram(program);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  const loc = gl.getUniformLocation(program, 'uFrame');
  if (loc) gl.uniform1i(loc, 0);

  let lastW = 0;
  let lastH = 0;
  let hasFrame = false;
  let lost = false;
  let disposed = false;

  const handleContextLost: EventListener = (event) => {
    event.preventDefault?.();
    if (disposed) return;
    lost = true;
    hasFrame = false;
    options?.onContextLost?.();
  };
  const handleContextRestored: EventListener = () => {
    if (disposed) return;
    lost = false;
    hasFrame = false;
    options?.onContextRestored?.();
  };
  canvas.addEventListener?.('webglcontextlost', handleContextLost);
  canvas.addEventListener?.('webglcontextrestored', handleContextRestored);

  return {
    mode: 'webgl2',
    draw(frame, width, height) {
      if (disposed || lost || !gl || gl.isContextLost()) return false;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      if (lastW !== width || lastH !== height) {
        gl.viewport(0, 0, width, height);
        lastW = width;
        lastH = height;
      }
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.flush?.();
      hasFrame = true;
      return true;
    },
    redraw() {
      if (disposed || lost || !gl || gl.isContextLost() || !hasFrame || lastW <= 0 || lastH <= 0) {
        return false;
      }
      gl.viewport(0, 0, lastW, lastH);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.flush?.();
      return true;
    },
    dispose() {
      if (disposed || !gl) return;
      disposed = true;
      hasFrame = false;
      canvas.removeEventListener?.('webglcontextlost', handleContextLost);
      canvas.removeEventListener?.('webglcontextrestored', handleContextRestored);
      try {
        gl.deleteTexture(texture);
        gl.deleteProgram(program);
      } catch {
        // Ignore teardown errors on lost context
      }
    },
  };
}

function create2DRenderer(canvas: RenderCanvas): VideoSurfaceRenderer | null {
  let ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
  const isOffscreen = typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas;
  try {
    ctx = ((isOffscreen ? null : canvas.getContext('2d', { alpha: false, desynchronized: false })) ??
      canvas.getContext('2d', { alpha: false }) ??
      canvas.getContext('2d')) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  } catch {
    try {
      ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    } catch {
      return null;
    }
  }
  if (!ctx) return null;

  return {
    mode: '2d',
    draw(frame, width, height) {
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      ctx.drawImage(frame, 0, 0, width, height);
      return true;
    },
    dispose() {
      // Canvas 2D contexts require no explicit GPU resource cleanup
    },
  };
}

export function createVideoRenderer(
  canvas: RenderCanvas,
  options?: VideoRendererOptions,
): VideoSurfaceRenderer | null {
  if (options?.preferWebGL) {
    const webgl = createWebGL2Renderer(canvas, options);
    if (webgl) return webgl;
  }
  return create2DRenderer(canvas);
}
