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
