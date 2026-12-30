import assert from 'node:assert/strict';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { CursorShapes as BrowserCursorShapes } from '../shared/cursor.ts';
import { CursorShapes as GatewayCursorShapes } from './cursor.ts';
import { HostPermission, PrivacyState, isRustDeskVersionAtLeast, parseRustDeskVersion, privacyResult, supportsModernDisplayControls } from '../shared/peer.ts';
import { protoRoot } from '../shared/protoSchema.ts';

test('both transports decode and bound cursor shapes using the same frame validation', () => {
  const pixels = Buffer.from([255, 0, 0, 255, 0, 255, 0, 255]);
  const compressed = zstdCompressSync(pixels);
  for (const CursorShapes of [BrowserCursorShapes, GatewayCursorShapes]) {
    const shapes = new CursorShapes();
    const cursor = { id: 'cursor', width: 2, height: 1, hotx: 99, hoty: -2, colors: compressed };
    assert.deepEqual(shapes.decode(cursor), {
      width: 2, height: 1, hotX: 1, hotY: 0, rgba: pixels.toString('base64'),
    });
    assert.notEqual(shapes.get('cursor'), null);
    assert.equal(shapes.decode({ ...cursor, colors: Buffer.concat([compressed, compressed]) }), null);
    assert.equal(shapes.get('cursor'), null, 'invalid replacements must invalidate the old shape');
    assert.equal(shapes.decode({ ...cursor, colors: compressed.subarray(0, compressed.length - 1) }), null);
    assert.equal(shapes.decode({ ...cursor, width: 1 }), null);
    assert.equal(shapes.decode({ ...cursor, width: 0.5 }), null);
    assert.equal(shapes.decode({ ...cursor, width: 513 }), null);
    for (let id = 0; id < 17; id++) shapes.decode({ ...cursor, id: String(id) });
    assert.equal(shapes.get('0'), null);
    assert.notEqual(shapes.get('16'), null);
  }
});

test('browser cursor rejects oversized and unknown zstd sizes before calling its decoder', () => {
  let decoded = 0;
  const shapes = new BrowserCursorShapes(() => { decoded++; return new Uint8Array(4); });
  const cursor = { width: 1, height: 1 };
  assert.equal(shapes.decode({ ...cursor, colors: zstdCompressSync(Buffer.alloc(1024 * 1024)) }), null);
  // Non-single-segment frame without a frame content size must not reach fzstd.
  assert.equal(shapes.decode({ ...cursor, colors: Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, 0, 0, 1, 0, 0]) }), null);
  assert.equal(decoded, 0);
});

test('shared permission numbers match the protobuf contract including zero', () => {
  const values = protoRoot.lookupEnum('rustdesk.PermissionInfo.Permission').values;
  assert.deepEqual(HostPermission, { ...values });
  assert.deepEqual(privacyResult(PrivacyState.Enabled), { enabled: true, failed: false });
  assert.deepEqual(privacyResult(PrivacyState.Disabled), { enabled: false, failed: false });
  assert.deepEqual(privacyResult(PrivacyState.Unsupported), { enabled: false, failed: true });
});

test('both transports select modern display controls starting with RustDesk 1.2.4', () => {
  for (const version of [undefined, '', 'broken', '1.2.3', '1.2.3-0', '1.1.99', '1.2.4invalid']) {
    assert.equal(supportsModernDisplayControls(version), false);
  }
  for (const version of ['1.2.4', '1.2.4-0', '1.2.6-1', '1.2.7-nightly', 'v1.2.4', '1.3', '1.3.0', '1.5.3', '2.0.0', '2.0-beta', '1.4.2+build.1']) {
    assert.equal(supportsModernDisplayControls(version), true);
  }
  assert.deepEqual(parseRustDeskVersion('v1.4'), { major: 1, minor: 4, patch: 0 });
  assert.deepEqual(parseRustDeskVersion('v1.4.2-beta+1'), { major: 1, minor: 4, patch: 2 });
  assert.equal(isRustDeskVersionAtLeast('v1.4.2', 1, 4, 2), true);
  assert.equal(isRustDeskVersionAtLeast('v1.4', 1, 4, 2), false);
  assert.equal(isRustDeskVersionAtLeast('v1.1.10-1', 1, 1, 10), true);
});

test('zstd decompression rejects mismatched FCS lengths, oversized windows, and oversized raw/RLE/compressed blocks', async () => {
  const { decompressZstdExact, zstdFrameSize } = await import('../shared/compression.ts');
  const valid = zstdCompressSync(Buffer.from('hello zstd'));
  assert.deepEqual(Buffer.from(decompressZstdExact(valid, 64)!), Buffer.from('hello zstd'));
  assert.deepEqual(Buffer.from(decompressZstdExact(zstdCompressSync(Buffer.alloc(0)), 64)!), Buffer.alloc(0));

  // Craft single-segment frame with FCS=100 but RLE block producing only 1 byte.
  const shortFrame = Uint8Array.from([
    0x28, 0xb5, 0x2f, 0xfd, // magic
    0x20,                   // single-segment, 1-byte FCS
    100,                    // declared size = 100
    0x0b, 0x00, 0x00,       // last=1, type=1 (RLE), size=1
    0x41,                   // 'A'
  ]);
  assert.equal(zstdFrameSize(shortFrame, 256), 100);
  assert.equal(decompressZstdExact(shortFrame, 256), null);

  // Craft frame with FCS=4 but RLE block declaring 1000 bytes.
  const rleOverflow = Uint8Array.from([
    0x28, 0xb5, 0x2f, 0xfd,
    0x20,
    4,
    0x43, 0x1f, 0x00,       // last=1, type=1 (RLE), size=1000 ((1000 << 3) | 3 = 0x1f43)
    0x41,
  ]);
  assert.equal(zstdFrameSize(rleOverflow, 2048), null);
  assert.equal(decompressZstdExact(rleOverflow, 2048), null);

  // Craft frame with RLE block declaring 128 KiB + 1 bytes (> RFC 8878 block max).
  const hugeBlockSize = ((128 * 1024 + 1) << 3) | 3;
  const blockTooLarge = Uint8Array.from([
    0x28, 0xb5, 0x2f, 0xfd,
    0xa0,                   // single-segment, 4-byte FCS (sizeFlag=2)
    0x00, 0x00, 0x04, 0x00, // FCS = 262144
    hugeBlockSize & 0xff, (hugeBlockSize >> 8) & 0xff, (hugeBlockSize >> 16) & 0xff,
    0x41,
  ]);
  assert.equal(zstdFrameSize(blockTooLarge, 1024 * 1024), null);

  // Non-single-segment frames with oversized Window_Descriptor must be rejected before decoding.
  for (const descriptor of [0x88, 0xa7]) {
    const windowBomb = Uint8Array.from([
      0x28, 0xb5, 0x2f, 0xfd,
      0x40,       // single=0, 2-byte FCS
      descriptor, // 128 MiB (0x88) or ~1.875 GiB (0xa7)
      0x00, 0x00, // FCS = 256
      0x0b, 0x00, 0x00,
      0x41,
    ]);
    assert.equal(zstdFrameSize(windowBomb, 512), null);
    assert.equal(decompressZstdExact(windowBomb, 512), null);
  }

  // Tampering a compressed single-segment frame's FCS below its decoded size must return null.
  const compressed = zstdCompressSync(Buffer.from('a'.repeat(100) + 'b'));
  const tamperedFcs = Uint8Array.from(compressed);
  tamperedFcs[5] = 10;
  assert.equal(zstdFrameSize(tamperedFcs, 256), 10);
  assert.equal(decompressZstdExact(tamperedFcs, 256), null);
});


test('widening a small zstd window preserves the original Buffer', async () => {
  const { decompressZstdExact } = await import('../shared/compression.ts');
  // 1 KiB window, 256-byte content size, one RLE block.
  const frame = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x40, 0, 0, 0, 3, 8, 0, 65]);
  const original = Buffer.from(frame);
  assert.deepEqual(decompressZstdExact(frame, 1024), new Uint8Array(256).fill(65));
  assert.deepEqual(frame, original);
});

test('HEVC fallback recognizes random access slices and never treats parameter sets as keyframes', async () => {
  const { encodedFrameIsKey, CODEC_H265, CODEC_AV1 } = await import('../shared/video.ts');
  for (const type of [16, 17, 18, 19, 20, 21]) {
    for (const prefix of [[0, 0, 1], [0, 0, 0, 1]]) {
      assert.equal(encodedFrameIsKey(CODEC_H265, Uint8Array.from([...prefix, type << 1, 1, 128])), true);
    }
  }
  for (const type of [0, 1, 22, 23, 32, 33, 34, 39]) {
    assert.equal(encodedFrameIsKey(CODEC_H265, Uint8Array.from([0, 0, 1, type << 1, 1, 128])), false);
  }
  assert.equal(encodedFrameIsKey(CODEC_H265, Uint8Array.from([0, 0, 1, 19 << 1, 0, 128])), false);
  assert.equal(encodedFrameIsKey(CODEC_H265, Uint8Array.from([0, 0, 1, 19 << 1, 1])), false);
  assert.equal(encodedFrameIsKey(CODEC_AV1, Uint8Array.from([0x0a, 0]), false), false);
  assert.equal(encodedFrameIsKey(CODEC_AV1, Uint8Array.from([0x0a, 0]), true), true);
  // AV1 temporal delimiter + sequence header + OBU_FRAME (KEY_FRAME)
  assert.equal(encodedFrameIsKey(CODEC_AV1, Uint8Array.from([0x12, 0x00, 0x0a, 0x02, 0x00, 0x00, 0x32, 0x02, 0x00, 0x00]), false), true);
  // AV1 sequence header with reduced_still_picture_header=1 + OBU_FRAME_HEADER
  assert.equal(encodedFrameIsKey(CODEC_AV1, Uint8Array.from([0x0a, 0x01, 0x08, 0x1a, 0x01, 0xff]), false), true);
  // AV1 sequence header + INTER_FRAME
  assert.equal(encodedFrameIsKey(CODEC_AV1, Uint8Array.from([0x0a, 0x01, 0x00, 0x32, 0x01, 0x20]), false), false);
  // AV1 sequence header + show_existing_frame=1
  assert.equal(encodedFrameIsKey(CODEC_AV1, Uint8Array.from([0x0a, 0x01, 0x00, 0x32, 0x01, 0x80]), false), false);
  // AV1 KEY_FRAME without preceding sequence header
  assert.equal(encodedFrameIsKey(CODEC_AV1, Uint8Array.from([0x32, 0x01, 0x00]), false), false);
});

test('VP8 fallback detects uncompressed keyframe headers and H.264 requires an IDR slice', async () => {
  const { encodedFrameIsKey, CODEC_VP8, CODEC_H264 } = await import('../shared/video.ts');
  const vp8Key = Uint8Array.from([0x10, 0x00, 0x00, 0x9d, 0x01, 0x2a, 0x00, 0x05, 0xd0, 0x02]);
  const vp8Inter = Uint8Array.from([0x11, 0x00, 0x00, 0x9d, 0x01, 0x2a, 0x00, 0x05, 0xd0, 0x02]);
  assert.equal(encodedFrameIsKey(CODEC_VP8, vp8Key, false), true);
  assert.equal(encodedFrameIsKey(CODEC_VP8, vp8Inter, false), false);

  const h264SpsOnly = Uint8Array.from([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f]);
  const h264PpsOnly = Uint8Array.from([0, 0, 0, 1, 0x68, 0xee, 0x3c, 0x80]);
  const h264Idr = Uint8Array.from([0, 0, 0, 1, 0x67, 0x64, 0, 0, 1, 0x65, 0x88, 0x84]);
  assert.equal(encodedFrameIsKey(CODEC_H264, h264SpsOnly, false), false);
  assert.equal(encodedFrameIsKey(CODEC_H264, h264PpsOnly, false), false);
  assert.equal(encodedFrameIsKey(CODEC_H264, h264Idr, false), true);
});
