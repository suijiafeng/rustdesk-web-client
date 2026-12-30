import { AUDIO_MAX_LATENCY_MS } from './audioBuffer';

export type AudioFailureStage = 'start' | 'module' | 'decode' | 'playback';

interface PcmBlock {
  planes: Float32Array[];
  sampleRate: number;
  receivedAt: number;
  duration: number;
}

// RustDesk sends raw Opus packets; keep playback alive across packet boundaries.
export class RemoteAudio {
  private context = new AudioContext({ latencyHint: 'interactive' });
  private decoder: AudioDecoder | null = null;
  private node: AudioWorkletNode | null = null;
  private loading: Promise<void> | null = null;
  private resuming: Promise<void> | null = null;
  private resumeAttempt = 0;
  private recoveredAttempt = 0;
  private generation = 0;
  private closed = false;
  private failed = false;
  private lastTimestamp = -1;
  private sequence = 0;
  private inFlight = 0;
  private pending: PcmBlock[] = [];
  private pendingDuration = 0;
  private format: { sampleRate: number; channels: number } | null = null;

  constructor(private onError: (stage: AudioFailureStage, error: unknown) => void) {}

  private async loadWorklet(): Promise<void> {
    // Vite bundles processor imports and returns a same-origin asset URL.
    const { default: url } = await import('./audioWorklet.ts?worker&url');
    await this.context.audioWorklet.addModule(url);
  }

  private ensureWorklet(): Promise<void> {
    return this.loading ??= (async () => {
      if (!this.context.audioWorklet || typeof AudioWorkletNode === 'undefined') throw new Error('AudioWorklet is unavailable');
      await this.loadWorklet();
      if (this.closed) return;
      const node = new AudioWorkletNode(this.context, 'rustdesk-pcm', {
        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
      });
      this.node = node;
      node.onprocessorerror = () => this.fail('playback', new Error('Audio processor failed'));
      node.port.onmessage = event => {
        if (this.closed || this.node !== node) return;
        const message = event.data;
        if (message.type === 'error') { this.fail('playback', new Error('Audio processor rejected PCM')); return; }
        if (message.type === 'consumed' && message.generation === this.generation && message.id === this.inFlight) {
          this.inFlight = 0;
          this.pump();
        }
      };
      node.port.postMessage({ type: 'reset', generation: this.generation });
      node.connect(this.context.destination);
      this.pump();
    })().catch(error => { this.fail('module', error); });
  }

  private get isRunning(): boolean {
    return this.context.state === 'running';
  }

  get suspended(): boolean {
    return !this.closed && !this.isRunning;
  }

  private resumeContext(retryPending = false): Promise<void> {
    if (this.isRunning) return Promise.resolve();
    if (this.resuming) {
      if (!retryPending) return this.resuming;
      return this.retryResume(this.resuming, this.resumeAttempt, this.node !== null);
    }
    const attempt = ++this.resumeAttempt;
    const interrupted = this.node !== null;
    const pending = this.recover(attempt, interrupted).finally(() => {
      if (this.resuming === pending) this.resuming = null;
    });
    this.resuming = pending;
    return pending;
  }

  private finishRecover(attempt: number, interrupted: boolean): void {
    if (this.closed || !this.isRunning || this.recoveredAttempt === attempt) return;
    this.recoveredAttempt = attempt;
    if (interrupted && this.format) this.configure(this.format.sampleRate, this.format.channels);
    this.pump();
  }

  private async recover(attempt: number, interrupted: boolean): Promise<void> {
    await this.context.resume();
    this.finishRecover(attempt, interrupted);
  }

  private async retryResume(existing: Promise<void>, attempt: number, interrupted: boolean): Promise<void> {
    // A resume() without user activation can remain pending until called again inside a user gesture.
    try {
      await this.context.resume();
    } catch (error) {
      if (!this.isRunning) throw error;
    }
    if (this.closed) return;
    if (!this.isRunning) return existing;
    if (this.resuming === existing) this.resuming = null;
    this.finishRecover(attempt, interrupted);
  }

  async tryResume(fromGesture = false): Promise<boolean> {
    if (this.closed) return false;
    try {
      const retryPending = fromGesture || Boolean(globalThis.navigator?.userActivation?.isActive);
      await this.resumeContext(retryPending);
      return !this.closed && this.isRunning;
    } catch {
      // Autoplay policy can block background recovery until the next user gesture.
      return false;
    }
  }

  async resume(): Promise<void> {
    if (this.closed) return;
    try {
      const retryPending = Boolean(globalThis.navigator?.userActivation?.isActive);
      await Promise.all([this.resumeContext(retryPending), this.ensureWorklet()]);
    } catch (error) {
      this.fail('start', error);
    }
  }

  configure(sampleRate: number, channels: number): void {
    if (this.closed) return;
    const generation = ++this.generation;
    this.pending = [];
    this.pendingDuration = this.inFlight = 0;
    this.lastTimestamp = -1;
    try {
      if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000 ||
          !Number.isInteger(channels) || channels < 1 || channels > 2) throw new Error('Invalid audio format');
      this.format = { sampleRate, channels };
      if (this.decoder?.state !== 'closed') this.decoder?.close();
      this.node?.port.postMessage({ type: 'reset', generation });
      this.decoder = new AudioDecoder({
        output: frame => {
          try {
            if (this.closed || generation !== this.generation || this.context.state !== 'running') return;
            if (frame.numberOfChannels !== channels || !Number.isInteger(frame.numberOfFrames) || frame.numberOfFrames < 1 ||
                !Number.isFinite(frame.sampleRate) || frame.sampleRate < 8000 || frame.sampleRate > 192000 ||
                frame.numberOfFrames > frame.sampleRate * 0.12) throw new Error('Invalid decoded audio');
            const ageMs = Math.max(0, performance.now() - frame.timestamp / 1000);
            if (!Number.isFinite(ageMs) || ageMs > AUDIO_MAX_LATENCY_MS) return;
            // The worklet expires PCM on the AudioContext clock.
            const receivedAt = this.context.currentTime - ageMs / 1000;
            const planes = Array.from({ length: channels }, (_, planeIndex) => {
              const plane = new Float32Array(frame.numberOfFrames);
              frame.copyTo(plane, { planeIndex, format: 'f32-planar' });
              return plane;
            });
            const duration = frame.numberOfFrames / frame.sampleRate;
            this.pending.push({ planes, sampleRate: frame.sampleRate, receivedAt, duration });
            this.pendingDuration += duration;
            // Preserve normal bursts; discard oldest blocks only over the budget.
            while (this.pendingDuration > AUDIO_MAX_LATENCY_MS / 1000 + 1e-9 || this.pending.length > 32) {
              this.pendingDuration -= this.pending.shift()!.duration;
            }
            this.pump();
          } catch (error) {
            if (generation === this.generation) this.fail('decode', error);
          } finally {
            frame.close();
          }
        },
        error: error => { if (generation === this.generation) this.fail('decode', error); },
      });
      this.decoder.configure({ codec: 'opus', sampleRate, numberOfChannels: channels });
    } catch (error) {
      this.fail('decode', error);
    }
  }

  private pump(): void {
    if (this.closed || !this.node || this.inFlight || this.context.state !== 'running') return;
    const blocks = this.pending.filter(block => this.context.currentTime - block.receivedAt <= AUDIO_MAX_LATENCY_MS / 1000);
    this.pending = [];
    this.pendingDuration = 0;
    if (!blocks.length) return;
    const id = ++this.sequence;
    this.inFlight = id;
    try {
      const buffers = blocks.flatMap(block => block.planes.map(plane => plane.buffer as ArrayBuffer));
      this.node.port.postMessage({ type: 'pcm', generation: this.generation, id, blocks }, buffers);
    } catch (error) {
      this.fail('playback', error);
    }
  }

  push(packet: string | Uint8Array): void {
    if (this.closed || this.context.state !== 'running' || this.decoder?.state !== 'configured') return;
    try {
      if (typeof packet === 'string' ? packet.length > 11000 : !(packet instanceof Uint8Array) || packet.byteLength > 8192) {
        throw new Error('Invalid Opus packet');
      }
      if (this.decoder.decodeQueueSize > 12 && this.format) {
        this.configure(this.format.sampleRate, this.format.channels);
        if (this.closed || this.decoder?.state !== 'configured') return;
      }
      let data: Uint8Array;
      if (typeof packet === 'string') {
        const binary = atob(packet);
        data = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          data[i] = binary.charCodeAt(i);
        }
      } else {
        data = packet;
      }
      if (!data.length || data.length > 8192) throw new Error('Invalid Opus packet');
      const timestamp = Math.max(this.lastTimestamp + 1, Math.round(performance.now() * 1000));
      this.lastTimestamp = timestamp;
      this.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp, data }));
    } catch (error) {
      this.fail('decode', error);
    }
  }

  private fail(stage: AudioFailureStage, error: unknown): void {
    if (this.closed || this.failed) return;
    this.failed = true;
    this.close();
    this.onError(stage, error);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.generation++;
    this.pending = [];
    this.pendingDuration = this.inFlight = 0;
    if (this.decoder?.state !== 'closed') {
      try { this.decoder?.close(); } catch { /* Decoder may already be closing. */ }
    }
    this.decoder = null;
    if (this.node) {
      this.node.onprocessorerror = null;
      this.node.port.onmessage = null;
      try { this.node.port.postMessage({ type: 'close' }); } catch { /* Detached port. */ }
      this.node.port.close();
      this.node.disconnect();
      this.node = null;
    }
    void this.context.close().catch(() => {});
  }
}
