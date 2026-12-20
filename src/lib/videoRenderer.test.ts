import assert from 'node:assert/strict';
import test from 'node:test';
import { createVideoRenderer, type RenderCanvas } from './videoRenderer';

test('createVideoRenderer uses WebGL2 when available and uploads frames to texture', () => {
  const calls: string[] = [];
  let contextLost = false;
  const mockGl = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    TEXTURE0: 5,
    TEXTURE_2D: 6,
    TEXTURE_WRAP_S: 7,
    TEXTURE_WRAP_T: 8,
    TEXTURE_MIN_FILTER: 9,
    TEXTURE_MAG_FILTER: 10,
    CLAMP_TO_EDGE: 11,
    LINEAR: 12,
    RGBA: 13,
    UNSIGNED_BYTE: 14,
    TRIANGLES: 15,
    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    deleteShader: () => {},
    createProgram: () => ({}),
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    deleteProgram: () => { calls.push('deleteProgram'); },
    createTexture: () => ({}),
    deleteTexture: () => { calls.push('deleteTexture'); },
    useProgram: () => {},
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: () => {},
    getUniformLocation: () => ({}),
    uniform1i: () => {},
    viewport: (_x: number, _y: number, w: number, h: number) => { calls.push(`viewport:${w}x${h}`); },
    texImage2D: () => { calls.push('texImage2D'); },
    drawArrays: () => { calls.push('drawArrays'); },
    flush: () => { calls.push('flush'); },
    isContextLost: () => contextLost,
  };
  let webglOptions: Record<string, unknown> | undefined;
  const canvas = {
    width: 0,
    height: 0,
    getContext: (id: string, opts?: Record<string, unknown>) => {
      if (id === 'webgl2') {
        webglOptions = opts;
        return mockGl;
      }
      return null;
    },
  } as unknown as RenderCanvas;

  const renderer = createVideoRenderer(canvas, { preferWebGL: true });
  assert.ok(renderer);
  assert.equal(renderer.mode, 'webgl2');
  assert.equal(webglOptions?.desynchronized, false);
  assert.equal(renderer.redraw?.(), false);
  assert.equal(calls.length, 0);
  assert.equal(renderer.draw({} as VideoFrame, 1920, 1080), true);
  assert.equal(canvas.width, 1920);
  assert.equal(canvas.height, 1080);
  assert.deepEqual(calls, ['viewport:1920x1080', 'texImage2D', 'drawArrays', 'flush']);

  calls.splice(0);
  assert.equal(renderer.redraw?.(), true);
  assert.deepEqual(calls, ['viewport:1920x1080', 'drawArrays', 'flush']);

  contextLost = true;
  assert.equal(renderer.draw({} as VideoFrame, 1920, 1080), false);
  assert.equal(renderer.redraw?.(), false);
  renderer.dispose();
  assert.ok(calls.includes('deleteTexture') && calls.includes('deleteProgram'));
  contextLost = false;
  assert.equal(renderer.redraw?.(), false);
});

test('createVideoRenderer falls back cleanly to Canvas 2D when WebGL2 is unavailable', () => {
  const draws: Array<[number, number]> = [];
  const canvas = {
    width: 0,
    height: 0,
    getContext: (id: string) =>
      id === '2d'
        ? { drawImage: (_frame: unknown, _x: number, _y: number, w: number, h: number) => draws.push([w, h]) }
        : null,
  } as unknown as RenderCanvas;

  const renderer = createVideoRenderer(canvas, { preferWebGL: true });
  assert.ok(renderer);
  assert.equal(renderer.mode, '2d');
  assert.equal(renderer.draw({} as VideoFrame, 1280, 720), true);
  assert.deepEqual(draws, [[1280, 720]]);
  renderer.dispose();
});

test('WebGL2 renderer forwards context loss/restore events, cleans up listeners, and refuses already-lost contexts', () => {
  let contextLost = false;
  let lostEvents = 0;
  let restoredEvents = 0;
  const listeners = new Map<string, Set<EventListener>>();
  const mockGl = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
    TEXTURE0: 5, TEXTURE_2D: 6, TEXTURE_WRAP_S: 7, TEXTURE_WRAP_T: 8,
    TEXTURE_MIN_FILTER: 9, TEXTURE_MAG_FILTER: 10, CLAMP_TO_EDGE: 11, LINEAR: 12,
    RGBA: 13, UNSIGNED_BYTE: 14, TRIANGLES: 15,
    createShader: () => ({}), shaderSource: () => {}, compileShader: () => {},
    getShaderParameter: () => true, deleteShader: () => {},
    createProgram: () => ({}), attachShader: () => {}, linkProgram: () => {},
    getProgramParameter: () => true, deleteProgram: () => {},
    createTexture: () => ({}), deleteTexture: () => {},
    useProgram: () => {}, activeTexture: () => {}, bindTexture: () => {},
    texParameteri: () => {}, getUniformLocation: () => ({}), uniform1i: () => {},
    viewport: () => {}, texImage2D: () => {}, drawArrays: () => {}, flush: () => {},
    isContextLost: () => contextLost,
  };
  const canvas = {
    width: 0,
    height: 0,
    addEventListener: (type: string, listener: EventListener) => {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(listener);
    },
    removeEventListener: (type: string, listener: EventListener) => {
      listeners.get(type)?.delete(listener);
    },
    getContext: (id: string) => (id === 'webgl2' ? mockGl : null),
  } as unknown as RenderCanvas;

  const renderer = createVideoRenderer(canvas, {
    preferWebGL: true,
    onContextLost: () => { lostEvents++; },
    onContextRestored: () => { restoredEvents++; },
  });
  assert.ok(renderer);
  assert.equal(renderer.mode, 'webgl2');
  assert.equal(renderer.draw({} as VideoFrame, 640, 480), true);

  let prevented = false;
  for (const listener of listeners.get('webglcontextlost') ?? []) {
    listener({ preventDefault: () => { prevented = true; } } as Event);
  }
  assert.equal(prevented, true);
  assert.equal(lostEvents, 1);
  assert.equal(renderer.draw({} as VideoFrame, 640, 480), false);
  assert.equal(renderer.redraw?.(), false);

  for (const listener of listeners.get('webglcontextrestored') ?? []) {
    listener({} as Event);
  }
  assert.equal(restoredEvents, 1);

  renderer.dispose();
  assert.equal(listeners.get('webglcontextlost')?.size ?? 0, 0);
  assert.equal(listeners.get('webglcontextrestored')?.size ?? 0, 0);

  contextLost = true;
  assert.equal(createVideoRenderer(canvas, { preferWebGL: true }), null);
});
