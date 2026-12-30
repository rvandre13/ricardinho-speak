const FRAME_SIZE = 480; // 10ms @ 48kHz (tamanho nativo do RNNoise)
const PCM_SCALE = 32767.0;
const INV_PCM_SCALE = 1.0 / 32767.0;
const BUF_CAP = 4096;
const BUF_MASK = BUF_CAP - 1;

class OpenSpeakDenoiserProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();

    this.aiEnabled = true;
    this.keyboardGuard = true;
    this.vadProbThreshold = 0.54;
    this.speechHoldFrames = 34; // ~340ms de hold suave para não cortar sílabas ou final de palavras

    this.wasmReady = false;
    this.wasmExports = null;
    this.wasmMemory = null;
    this.rnnoiseState = 0;
    this.inPtr = 0;
    this.outPtr = 0;

    // Ring buffers (FIFO) para converter blocos de 128 amostras <-> frames de 480 amostras
    this.inBuf = new Float32Array(BUF_CAP);
    this.inRead = 0;
    this.inWrite = 0;
    this.inCount = 0;

    this.outBuf = new Float32Array(BUF_CAP);
    this.outRead = 0;
    this.outWrite = FRAME_SIZE; // Alinhado com as 480 amostras iniciais de latência (silêncio)
    this.outCount = FRAME_SIZE;

    this.frameScratch = new Float32Array(FRAME_SIZE);
    this.framesSinceSpeech = 999;
    this.gateGain = 0.0;
    this.smoothedVad = 0;
    this.telemetryCounter = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'config') {
        if (typeof msg.aiEnabled === 'boolean') {
          if (msg.aiEnabled && !this.aiEnabled) {
            this.resetBuffers();
          }
          this.aiEnabled = msg.aiEnabled;
        }
        if (typeof msg.keyboardGuard === 'boolean') this.keyboardGuard = msg.keyboardGuard;
        if (typeof msg.vadProbThreshold === 'number') {
          this.vadProbThreshold = Math.max(0.2, Math.min(0.95, msg.vadProbThreshold));
        }
      }
    };

    const wasmBinary = options?.processorOptions?.wasmBinary;
    if (wasmBinary) {
      this.initWasm(wasmBinary);
    }
  }

  async initWasm(wasmBinary) {
    try {
      let memoryRef = null;

      const imports = {
        a: {
          // _emscripten_resize_heap
          a: (requestedSize) => {
            if (!memoryRef) return 0;
            const currentBytes = memoryRef.buffer.byteLength;
            if (requestedSize <= currentBytes) return 1;
            const pages = Math.ceil((requestedSize - currentBytes) / 65536);
            try {
              memoryRef.grow(pages);
              return 1;
            } catch {
              return 0;
            }
          },
          // _emscripten_memcpy_big
          b: (dest, src, num) => {
            if (!memoryRef) return;
            const u8 = new Uint8Array(memoryRef.buffer);
            u8.copyWithin(dest, src, src + num);
          }
        }
      };

      const result = await WebAssembly.instantiate(wasmBinary, imports);
      const instance = result.instance || result;
      const exports = instance.exports;

      memoryRef = exports.c;
      this.wasmMemory = memoryRef;
      this.wasmExports = exports;

      if (typeof exports.d === 'function') {
        exports.d(); // ___wasm_call_ctors
      }

      this.rnnoiseState = exports.f(0); // _rnnoise_create(NULL)
      this.inPtr = exports.g(FRAME_SIZE * 4); // buffer de entrada separado
      this.outPtr = exports.g(FRAME_SIZE * 4); // buffer de saída separado

      this.wasmReady = Boolean(this.rnnoiseState && this.inPtr && this.outPtr);
      this.port.postMessage({ type: 'status', wasmReady: this.wasmReady });
    } catch (err) {
      this.wasmReady = false;
      this.port.postMessage({
        type: 'status',
        wasmReady: false,
        error: String(err?.message || err)
      });
    }
  }

  resetBuffers() {
    this.inBuf.fill(0);
    this.outBuf.fill(0);
    this.inRead = 0;
    this.inWrite = 0;
    this.inCount = 0;
    this.outRead = 0;
    this.outWrite = FRAME_SIZE;
    this.outCount = FRAME_SIZE;
  }

  pushIn(sample) {
    if (this.inCount >= BUF_CAP) {
      this.inRead = (this.inRead + 1) & BUF_MASK;
      this.inCount--;
    }
    this.inBuf[this.inWrite] = sample;
    this.inWrite = (this.inWrite + 1) & BUF_MASK;
    this.inCount++;
  }

  popIn() {
    const s = this.inBuf[this.inRead];
    this.inRead = (this.inRead + 1) & BUF_MASK;
    this.inCount--;
    return s;
  }

  pushOut(sample) {
    if (this.outCount >= BUF_CAP) {
      this.outRead = (this.outRead + 1) & BUF_MASK;
      this.outCount--;
    }
    this.outBuf[this.outWrite] = sample;
    this.outWrite = (this.outWrite + 1) & BUF_MASK;
    this.outCount++;
  }

  popOut() {
    if (this.outCount <= 0) return 0;
    const s = this.outBuf[this.outRead];
    this.outRead = (this.outRead + 1) & BUF_MASK;
    this.outCount--;
    return s;
  }

  processFrame() {
    const frame = this.frameScratch;
    let sumSq = 0;

    for (let i = 0; i < FRAME_SIZE; i++) {
      const s = this.popIn();
      frame[i] = s;
      sumSq += s * s;
    }

    const rms = Math.sqrt(sumSq / FRAME_SIZE);
    let vadProb = 1.0;

    // 1. RNNoise Neural Denoiser em sinal limpo (sem clipping prévio)
    if (this.aiEnabled && this.wasmReady) {
      if (!this.inView || this.inView.buffer !== this.wasmMemory.buffer) {
        this.inView = new Float32Array(this.wasmMemory.buffer, this.inPtr, FRAME_SIZE);
      }
      const inView = this.inView;
      for (let i = 0; i < FRAME_SIZE; i++) {
        // Clamping seguro para faixa PCM 16-bit esperada pelo RNNoise
        const clamped = frame[i] > 1 ? 1 : frame[i] < -1 ? -1 : frame[i];
        inView[i] = clamped * PCM_SCALE;
      }

      vadProb = this.wasmExports.j(this.rnnoiseState, this.outPtr, this.inPtr);

      // Reutiliza view e recria apenas se a memória WASM crescer
      if (!this.outView || this.outView.buffer !== this.wasmMemory.buffer) {
        this.outView = new Float32Array(this.wasmMemory.buffer, this.outPtr, FRAME_SIZE);
      }
      const outView = this.outView;
      for (let i = 0; i < FRAME_SIZE; i++) {
        const s = outView[i] * INV_PCM_SCALE;
        frame[i] = s > 1 ? 1 : s < -1 ? -1 : s;
      }
    } else {
      vadProb = rms > 0.015 ? 0.9 : 0.05;
    }

    this.smoothedVad = this.smoothedVad * 0.65 + vadProb * 0.35;

    // 2. Gate Neural Anti-Teclado e Batidas (baseado na probabilidade de fala do RNNoise)
    let targetGain = 1.0;
    if (this.aiEnabled && this.wasmReady && this.keyboardGuard) {
      if (vadProb >= this.vadProbThreshold) {
        this.framesSinceSpeech = 0;
      } else {
        this.framesSinceSpeech++;
      }
      targetGain = this.framesSinceSpeech <= this.speechHoldFrames ? 1.0 : 0.0;
    }

    // 3. Suavização exponencial amostra-a-amostra (zero cliques ou zipper noise)
    const coeff = targetGain > this.gateGain ? 0.018 : 0.0025;
    let outSumSq = 0;

    for (let i = 0; i < FRAME_SIZE; i++) {
      this.gateGain += (targetGain - this.gateGain) * coeff;
      const outSample = frame[i] * this.gateGain;
      outSumSq += outSample * outSample;
      this.pushOut(outSample);
    }

    this.telemetryCounter++;
    if (this.telemetryCounter >= 4) {
      this.telemetryCounter = 0;
      const outRms = Math.sqrt(outSumSq / FRAME_SIZE);
      this.port.postMessage({
        type: 'metrics',
        vadProb: this.smoothedVad,
        rawLevel: Math.min(100, Math.round(rms * 320)),
        cleanLevel: Math.min(100, Math.round(outRms * 320))
      });
    }
  }

  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    if (!output) return true;

    if (!input || input.length === 0) {
      output.fill(0);
      return true;
    }

    // Bypass direto (0ms extras) quando IA está desligada
    if (!this.aiEnabled) {
      output.set(input);
      return true;
    }

    for (let i = 0; i < input.length; i++) {
      this.pushIn(input[i]);
    }

    while (this.inCount >= FRAME_SIZE) {
      this.processFrame();
    }

    for (let i = 0; i < output.length; i++) {
      output[i] = this.popOut();
    }

    return true;
  }
}

registerProcessor('openspeak-denoiser', OpenSpeakDenoiserProcessor);
