export class AudioEngine {
  constructor(options = {}) {
    this.onSpeakingChange = options.onSpeakingChange || (() => {});
    this.onLevelChange = options.onLevelChange || (() => {});
    this.onAiStatusChange = options.onAiStatusChange || (() => {});
    this.onAudioInterrupted = options.onAudioInterrupted || (() => {});
    this.onMicNeedsRecovery = options.onMicNeedsRecovery || (() => {});
    this.onAudioRebuilt = options.onAudioRebuilt || (() => {});

    this.ctx = null;
    this.rawMicStream = null;
    this.micSource = null;
    this.hpFilter1 = null;
    this.hpFilter2 = null;
    this.lpFilter = null;
    this.denoiserNode = null;
    this.limiter = null;
    this.analyser = null;
    this.txGate = null;
    this.outboundDestination = null;
    this.loopbackGain = null;
    this.masterOutputGain = null;

    this.wasmBinary = null;
    this.workletLoaded = false;
    this.aiReady = false;
    this.latestVadProb = 0;

    this.remotePeers = new Map(); // peerId -> { audioEl, source, gainNode }
    this.peerVolumes = new Map(); // peerId -> 0..2

    this.muted = false;
    this.serverMuted = false;
    this.channelMuted = false;
    this.channelAfk = false;
    this.channelDeafened = false;
    this.deafened = false;
    this.masterVolume = 1.0; // 0..2
    this.mode = 'vad'; // 'vad' | 'ptt'
    this.vadThreshold = 14; // 1..60
    this.pttPressed = false;
    this.speaking = false;
    this.lastVoiceDetectedAt = 0;
    this.vadHoldMs = 340;

    // Perfis de supressão: 'off' | 'standard' | 'ai-gamer'
    this.noiseProfile = 'ai-gamer';
    this.keyboardGuard = true;
    this.aiSensitivity = 0.54; // 0.35..0.85

    this.inputDeviceId = 'default';
    this.outputDeviceId = 'default';
    this.noiseSuppression = true;
    this.echoCancellation = false;
    this.autoGainControl = true;
    this.cuesEnabled = true;
    this.notificationMode = 'voice'; // 'off' | 'beeps' | 'voice'
    this.announceNicknames = true;
    this.ttsVoiceURI = 'neural:pt-BR-FranciscaNeural';
    this.ttsServerOrigin = '';
    this.ttsVolume = 0.75;
    this.cueVolume = 0.75;
    this.ttsBlobCache = new Map(); // key -> objectUrl
    this.currentTtsAudio = null;
    this.micTesting = false;
    this.micAvailable = false;

    this.meterRafId = null;
    this.bgGateTimer = null;
    this.resumeRetryTimer = null;
    this.stallWatchdogTimer = null;
    this.lastCtxTime = -1;
    this.stallHits = 0;
    this.rebuilding = false;
    this.needsRebuildOnWake = false;
    this.keepaliveOsc = null;
    this.keepaliveGain = null;
    this.latestLevelPercent = 0;
    this.micWanted = false;
    this.analyserData = null;
    this._ctxInitPromise = null;
  }

  async ensureContext() {
    if (this._ctxInitPromise) {
      await this._ctxInitPromise;
    } else if (!this.ctx) {
      this._ctxInitPromise = (async () => {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        try {
          this.ctx = new AudioCtx({ sampleRate: 48000, latencyHint: 'interactive' });
        } catch {
          this.ctx = new AudioCtx({ latencyHint: 'interactive' });
        }

        // Cadeia anti-batida: 2x High-Pass 95Hz (24dB/oitava) elimina batidas na mesa e vibração do braço do mic
        this.hpFilter1 = this.ctx.createBiquadFilter();
        this.hpFilter1.type = 'highpass';
        this.hpFilter1.frequency.value = 95;
        this.hpFilter1.Q.value = 0.707;

        this.hpFilter2 = this.ctx.createBiquadFilter();
        this.hpFilter2.type = 'highpass';
        this.hpFilter2.frequency.value = 95;
        this.hpFilter2.Q.value = 0.707;

        // Low-pass suave para cortar chiado ultrassônico de placas de áudio baratas
        this.lpFilter = this.ctx.createBiquadFilter();
        this.lpFilter.type = 'lowpass';
        this.lpFilter.frequency.value = 14500;
        this.lpFilter.Q.value = 0.707;

        // Limitador / Compressor suave apenas para evitar estouro em batidas muito fortes ou gritos
        this.limiter = this.ctx.createDynamicsCompressor();
        this.limiter.threshold.value = -6;
        this.limiter.knee.value = 18;
        this.limiter.ratio.value = 6;
        this.limiter.attack.value = 0.004;
        this.limiter.release.value = 0.16;

        this.analyser = this.ctx.createAnalyser();
        this.analyser.fftSize = 512;
        this.analyser.smoothingTimeConstant = 0.45;
        this.analyserData = new Uint8Array(this.analyser.fftSize);

        this.txGate = this.ctx.createGain();
        this.txGate.gain.value = 0;

        this.outboundDestination = this.ctx.createMediaStreamDestination();
        this.txGate.connect(this.outboundDestination);

        this.loopbackGain = this.ctx.createGain();
        this.loopbackGain.gain.value = this.micTesting ? 0.9 : 0;
        this.txGate.connect(this.loopbackGain);
        this.loopbackGain.connect(this.ctx.destination);

        this.masterOutputGain = this.ctx.createGain();
        this.masterOutputGain.gain.value = this.deafened || this.channelDeafened ? 0 : this.masterVolume;
        this.masterOutputGain.connect(this.ctx.destination);

        this.remoteVoiceAnalyser = this.ctx.createAnalyser();
        this.remoteVoiceAnalyser.fftSize = 256;
        this.remoteVoiceAnalyser.smoothingTimeConstant = 0.2;
        this.remoteVoiceData = new Float32Array(this.remoteVoiceAnalyser.fftSize);
        this.masterOutputGain.connect(this.remoteVoiceAnalyser);

        // Keepalive inaudível (-120 dB) para impedir o navegador de suspender/congelar a aba em segundo plano
        this.keepaliveOsc = this.ctx.createOscillator();
        this.keepaliveOsc.frequency.value = 20;
        this.keepaliveGain = this.ctx.createGain();
        this.keepaliveGain.gain.value = 0.000001;
        this.keepaliveOsc.connect(this.keepaliveGain);
        this.keepaliveGain.connect(this.ctx.destination);
        this.keepaliveOsc.start();

        // Recupera automaticamente caso WhatsApp/chamada/Bluetooth interrompa o foco de áudio
        this.ctx.onstatechange = () => {
          if (!this.ctx) return;
          if (this.ctx.state === 'running') {
            this.stopResumeRetry();
            this.onAudioInterrupted(false);
            this.resumeRemoteElements();
            if (this.needsRebuildOnWake) {
              this.needsRebuildOnWake = false;
              this.rebuildAudioContext();
            } else {
              this.checkMicHealth();
            }
          } else if (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted') {
            this.needsRebuildOnWake = true;
            this.onAudioInterrupted(true);
            this.scheduleResumeRetry();
          }
        };

        this.startStallWatchdog();
        await this.initDenoiserWorklet();
        this.wireProcessingChain();

        if (this.outputDeviceId && this.outputDeviceId !== 'default') {
          await this.applyOutputDevice(this.outputDeviceId);
        }

        this.startMeterLoop();
      })();
      try {
        await this._ctxInitPromise;
      } finally {
        this._ctxInitPromise = null;
      }
    }

    if (this.ctx && this.ctx.state === 'suspended') {
      await Promise.race([
        this.ctx.resume().catch(() => {}),
        new Promise((r) => setTimeout(r, 250))
      ]);
    }
  }

  async initDenoiserWorklet() {
    if (!this.ctx?.audioWorklet) {
      this.aiReady = false;
      this.onAiStatusChange(false, 'AudioWorklet indisponível neste navegador');
      return;
    }

    try {
      if (!this.wasmBinary) {
        const res = await fetch('/vendor/rnnoise.wasm');
        if (!res.ok) throw new Error(`HTTP ${res.status} ao carregar rnnoise.wasm`);
        this.wasmBinary = await res.arrayBuffer();
      }

      if (!this.workletLoaded) {
        await this.ctx.audioWorklet.addModule('/js/noiseWorklet.js?v=3');
        this.workletLoaded = true;
      }

      this.denoiserNode = new AudioWorkletNode(this.ctx, 'openspeak-denoiser', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: {
          wasmBinary: this.wasmBinary.slice(0)
        }
      });

      this.denoiserNode.port.onmessage = (event) => {
        const msg = event.data;
        if (!msg) return;
        if (msg.type === 'status') {
          this.aiReady = Boolean(msg.wasmReady);
          this.onAiStatusChange(this.aiReady, msg.error || '');
          this.syncDenoiserConfig();
        } else if (msg.type === 'metrics') {
          this.latestVadProb = msg.vadProb || 0;
          if (typeof msg.cleanLevel === 'number') {
            this.latestLevelPercent = msg.cleanLevel;
            // Atualiza o gate direto pela thread de áudio (funciona mesmo em abas em segundo plano!)
            this.updateGate(msg.cleanLevel);
          }
        }
      };

      this.syncDenoiserConfig();
    } catch (err) {
      console.warn('Fallback sem RNNoise WASM:', err);
      this.denoiserNode = null;
      this.aiReady = false;
      this.onAiStatusChange(false, String(err?.message || err));
    }
  }

  wireProcessingChain() {
    if (!this.hpFilter1) return;
    try {
      this.hpFilter1.disconnect();
      this.hpFilter2.disconnect();
      this.lpFilter.disconnect();
      this.denoiserNode?.disconnect();
      this.limiter.disconnect();
    } catch {}

    this.hpFilter1.connect(this.hpFilter2);
    this.hpFilter2.connect(this.lpFilter);

    if (this.denoiserNode) {
      this.lpFilter.connect(this.denoiserNode);
      this.denoiserNode.connect(this.limiter);
    } else {
      this.lpFilter.connect(this.limiter);
    }

    this.limiter.connect(this.analyser);
    this.limiter.connect(this.txGate);
  }

  syncDenoiserConfig() {
    const aiEnabled = this.noiseProfile === 'ai-gamer';
    const kbGuard = this.noiseProfile === 'ai-gamer' && this.keyboardGuard;

    if (this.hpFilter1 && this.hpFilter2 && this.ctx) {
      const hpFreq = kbGuard ? 105 : this.noiseProfile === 'off' ? 20 : 80;
      this.hpFilter1.frequency.setTargetAtTime(hpFreq, this.ctx.currentTime, 0.02);
      this.hpFilter2.frequency.setTargetAtTime(hpFreq, this.ctx.currentTime, 0.02);
    }

    if (this.denoiserNode) {
      this.denoiserNode.port.postMessage({
        type: 'config',
        aiEnabled,
        keyboardGuard: kbGuard,
        vadProbThreshold: this.aiSensitivity
      });
    }
  }

  setNoiseProfile(profile) {
    this.noiseProfile = ['off', 'standard', 'ai-gamer'].includes(profile) ? profile : 'ai-gamer';
    this.noiseSuppression = this.noiseProfile === 'standard';
    this.syncDenoiserConfig();
  }

  setKeyboardGuard(enabled) {
    this.keyboardGuard = Boolean(enabled);
    this.syncDenoiserConfig();
  }

  setAiSensitivity(prob) {
    this.aiSensitivity = Math.max(0.35, Math.min(0.85, Number(prob) || 0.62));
    this.syncDenoiserConfig();
  }

  getOutboundStream() {
    return this.outboundDestination ? this.outboundDestination.stream : null;
  }

  // Mede em tempo real o nível RMS (0..1) das vozes remotas da call sendo reproduzidas agora
  getRemoteVoiceRms() {
    if (!this.remoteVoiceAnalyser || !this.remoteVoiceData || this.remotePeers.size === 0) {
      return 0;
    }
    this.remoteVoiceAnalyser.getFloatTimeDomainData(this.remoteVoiceData);
    let sumSq = 0;
    for (let i = 0; i < this.remoteVoiceData.length; i++) {
      const s = this.remoteVoiceData[i];
      sumSq += s * s;
    }
    return Math.sqrt(sumSq / this.remoteVoiceData.length);
  }

  async initMicrophone() {
    await this.ensureContext();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.micAvailable = false;
      throw new Error(
        window.isSecureContext
          ? 'Seu navegador não suporta captura de microfone.'
          : 'Microfone bloqueado: abra via HTTPS ou localhost.'
      );
    }

    // No modo IA Gamer, desativamos o filtro genérico do navegador para o RNNoise trabalhar com sinal puro
    const useBrowserNs = this.noiseProfile === 'standard';
    const useEchoCancel = this.echoCancellation && !this.micTesting;

    const audioConstraints = {
      channelCount: 1,
      echoCancellation: useEchoCancel,
      noiseSuppression: useBrowserNs,
      autoGainControl: this.autoGainControl
    };

    if (this.inputDeviceId && this.inputDeviceId !== 'default') {
      audioConstraints.deviceId = { exact: this.inputDeviceId };
    }

    let newStream;
    try {
      newStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
    } catch (err) {
      if (audioConstraints.deviceId) {
        delete audioConstraints.deviceId;
        newStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
      } else {
        this.micAvailable = false;
        throw err;
      }
    }

    this.stopRawMic();
    this.rawMicStream = newStream;
    this.micWanted = true;

    const audioTrack = newStream.getAudioTracks()[0];
    if (audioTrack) {
      audioTrack.onmute = () => {
        if (this.rawMicStream !== newStream || !this.micWanted) return;
        // Sistema operacional (ex: WhatsApp/chamada) tomou o foco do microfone
        this.needsRebuildOnWake = true;
      };
      audioTrack.onended = () => {
        if (this.rawMicStream !== newStream || !this.micWanted) return;
        this.micAvailable = false;
        this.needsRebuildOnWake = true;
        this.onMicNeedsRecovery('Microfone interrompido pelo sistema');
      };
      audioTrack.onunmute = () => {
        if (this.rawMicStream !== newStream) return;
        if (this.needsRebuildOnWake) {
          this.needsRebuildOnWake = false;
          this.rebuildAudioContext();
        } else {
          this.recoverAudio();
        }
      };
    }

    this.micSource = this.ctx.createMediaStreamSource(newStream);
    this.micSource.connect(this.hpFilter1);
    this.micAvailable = true;
    this.syncDenoiserConfig();
    this.updateGate(0);
    return this.getOutboundStream();
  }

  scheduleResumeRetry() {
    if (this.resumeRetryTimer) return;
    let attempts = 0;
    this.resumeRetryTimer = setInterval(async () => {
      attempts++;
      if (!this.ctx || this.ctx.state === 'running' || attempts > 30) {
        this.stopResumeRetry();
        return;
      }
      try {
        await this.ctx.resume();
      } catch {}
    }, 1000);
  }

  stopResumeRetry() {
    if (this.resumeRetryTimer) {
      clearInterval(this.resumeRetryTimer);
      this.resumeRetryTimer = null;
    }
  }

  resumeRemoteElements() {
    for (const entry of this.remotePeers.values()) {
      if (entry.audioEl && entry.audioEl.paused) {
        entry.audioEl.play().catch(() => {});
      }
    }
  }

  checkMicHealth() {
    if (!this.micWanted) return;
    const track = this.rawMicStream?.getAudioTracks?.()[0];
    if (!track || track.readyState === 'ended') {
      this.micAvailable = false;
      this.onMicNeedsRecovery('Reconectando microfone após interrupção de áudio');
    }
  }

  startStallWatchdog() {
    this.stopStallWatchdog();
    this.lastCtxTime = this.ctx ? this.ctx.currentTime : -1;
    this.stallHits = 0;

    this.stallWatchdogTimer = setInterval(() => {
      if (!this.ctx || this.rebuilding) return;
      if (this.ctx.state === 'running') {
        const nowTime = this.ctx.currentTime;
        if (this.lastCtxTime >= 0 && Math.abs(nowTime - this.lastCtxTime) < 0.001) {
          this.stallHits++;
          if (this.stallHits >= 2) {
            // O relógio do AudioContext congelou (driver/WhatsApp/Bluetooth) — reconstrói tudo
            this.stallHits = 0;
            this.needsRebuildOnWake = false;
            this.rebuildAudioContext();
          }
        } else {
          this.stallHits = 0;
        }
        this.lastCtxTime = nowTime;
      } else {
        this.lastCtxTime = -1;
      }
    }, 1200);
  }

  stopStallWatchdog() {
    if (this.stallWatchdogTimer) {
      clearInterval(this.stallWatchdogTimer);
      this.stallWatchdogTimer = null;
    }
  }

  async rebuildAudioContext() {
    if (this.rebuilding) return false;
    this.rebuilding = true;
    this.needsRebuildOnWake = false;

    const savedStreams = Array.from(this.remotePeers.entries()).map(([id, entry]) => [id, entry.stream]);
    const shouldRestoreMic = this.micWanted;

    try {
      this.stopStallWatchdog();
      this.stopResumeRetry();

      for (const peerId of Array.from(this.remotePeers.keys())) {
        this.detachRemoteStream(peerId);
      }

      this.stopRawMic({ keepWanted: true });
      try {
        this.keepaliveOsc?.stop();
      } catch {}

      const oldCtx = this.ctx;
      this.ctx = null;
      this._ctxInitPromise = null;
      this.workletLoaded = false;
      if (this.denoiserNode?.port) {
        this.denoiserNode.port.onmessage = null;
      }
      this.denoiserNode = null;
      this.hpFilter1 = null;
      this.hpFilter2 = null;
      this.lpFilter = null;
      this.limiter = null;
      this.analyser = null;
      this.txGate = null;
      this.outboundDestination = null;
      this.loopbackGain = null;
      this.masterOutputGain = null;

      if (oldCtx) {
        oldCtx.onstatechange = null;
        await oldCtx.close().catch(() => {});
      }

      await this.ensureContext();

      if (shouldRestoreMic) {
        try {
          await this.initMicrophone();
        } catch (err) {
          console.warn('Falha ao reativar mic durante reconstrução:', err);
        }
      }

      for (const [peerId, stream] of savedStreams) {
        if (stream) {
          this.attachRemoteStream(peerId, stream);
        }
      }

      this.onAudioInterrupted(false);
      await this.onAudioRebuilt();
      return true;
    } finally {
      this.rebuilding = false;
    }
  }

  async recoverAudio({ forceRebuild = false } = {}) {
    if (forceRebuild || this.needsRebuildOnWake) {
      return this.rebuildAudioContext();
    }

    if (this.ctx && this.ctx.state !== 'running') {
      try {
        await this.ctx.resume();
      } catch {}
    }

    // Verifica rapidamente se o relógio do AudioContext está andando de verdade
    if (this.ctx && this.ctx.state === 'running') {
      const t0 = this.ctx.currentTime;
      await new Promise((r) => setTimeout(r, 140));
      if (this.ctx && this.ctx.state === 'running' && Math.abs(this.ctx.currentTime - t0) < 0.001) {
        return this.rebuildAudioContext();
      }
    }

    this.resumeRemoteElements();
    this.checkMicHealth();
    if (this.ctx && this.ctx.state === 'running') {
      this.onAudioInterrupted(false);
    }
    return true;
  }

  stopRawMic({ keepWanted = false } = {}) {
    if (this.micSource) {
      try {
        this.micSource.disconnect();
      } catch {}
      this.micSource = null;
    }
    if (this.rawMicStream) {
      for (const track of this.rawMicStream.getTracks()) {
        track.stop();
      }
      this.rawMicStream = null;
    }
    this.micAvailable = false;
    if (!keepWanted) {
      this.micWanted = false;
    }
    if (this.speaking) {
      this.speaking = false;
      this.onSpeakingChange(false);
    }
    if (this.txGate && this.ctx) {
      this.txGate.gain.setTargetAtTime(0, this.ctx.currentTime, 0.015);
    }
  }

  async listDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      return { inputs: [], outputs: [], supportsOutputSelection: false };
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    const inputs = devices.filter((d) => d.kind === 'audioinput');
    const outputs = devices.filter((d) => d.kind === 'audiooutput');
    const supportsOutputSelection =
      Boolean(this.ctx && typeof this.ctx.setSinkId === 'function') ||
      typeof HTMLMediaElement.prototype.setSinkId === 'function';
    return { inputs, outputs, supportsOutputSelection };
  }

  async applyOutputDevice(deviceId) {
    this.outputDeviceId = deviceId || 'default';
    if (this.ctx && typeof this.ctx.setSinkId === 'function') {
      try {
        await this.ctx.setSinkId(this.outputDeviceId === 'default' ? '' : this.outputDeviceId);
      } catch {}
    }
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this.updateGate(0);
  }

  setServerMuted(serverMuted) {
    this.serverMuted = Boolean(serverMuted);
    this.updateGate(0);
  }

  setChannelMuted(channelMuted) {
    this.channelMuted = Boolean(channelMuted || this.channelAfk);
    this.updateGate(0);
  }

  setChannelAfk(isAfk) {
    this.channelAfk = Boolean(isAfk);
    this.channelDeafened = this.channelAfk;
    if (this.channelAfk) {
      this.channelMuted = true;
    }
    this._syncMasterOutputGain();
    this.updateGate(0);
  }

  _syncMasterOutputGain() {
    const effectiveDeaf = Boolean(this.deafened || this.channelDeafened);
    if (this.masterOutputGain && this.ctx) {
      this.masterOutputGain.gain.setTargetAtTime(
        effectiveDeaf ? 0 : this.masterVolume,
        this.ctx.currentTime,
        0.015
      );
    }
    for (const entry of this.remotePeers.values()) {
      if (!entry.gainNode && entry.audioEl) {
        entry.audioEl.muted = effectiveDeaf;
      }
    }
  }

  setDeafened(deafened) {
    this.deafened = Boolean(deafened);
    this._syncMasterOutputGain();
    this.updateGate(0);
  }

  setMasterVolume(gainValue) {
    this.masterVolume = Math.max(0, Math.min(2, Number(gainValue)));
    this._syncMasterOutputGain();
  }

  setMode(mode) {
    this.mode = mode === 'ptt' ? 'ptt' : 'vad';
    if (this.mode !== 'ptt') {
      this.pttPressed = false;
    }
    this.updateGate(0);
  }

  setVadThreshold(value) {
    this.vadThreshold = Math.max(1, Math.min(60, Number(value) || 14));
  }

  setPttPressed(pressed) {
    const next = Boolean(pressed);
    if (this.pttPressed === next) return;
    this.pttPressed = next;
    if (this.mode === 'ptt' && !this.muted && !this.serverMuted && !this.channelMuted && !this.deafened && !this.channelDeafened) {
      this.playCue(next ? 'ptt-on' : 'ptt-off');
    }
    this.updateGate(0);
  }

  setMicTesting(enabled) {
    this.micTesting = Boolean(enabled);
    if (this.loopbackGain && this.ctx) {
      this.loopbackGain.gain.setTargetAtTime(this.micTesting ? 0.9 : 0, this.ctx.currentTime, 0.02);
    }
    // Pausa o cancelamento de eco durante o teste local para o AEC não picotar o retorno da própria voz
    const track = this.rawMicStream?.getAudioTracks?.()[0];
    if (track && typeof track.applyConstraints === 'function' && this.echoCancellation) {
      track.applyConstraints({ echoCancellation: !this.micTesting }).catch(() => {});
    }
  }

  measureAnalyserLevel() {
    if (!this.analyser || !this.rawMicStream || !this.micAvailable) return 0;
    this.analyser.getByteTimeDomainData(this.analyserData);
    let sumSquares = 0;
    for (let i = 0; i < this.analyserData.length; i++) {
      const normalized = (this.analyserData[i] - 128) / 128;
      sumSquares += normalized * normalized;
    }
    const rms = Math.sqrt(sumSquares / this.analyserData.length);
    return Math.min(100, Math.round(rms * 320));
  }

  startMeterLoop() {
    if (!this.bgGateTimer) {
      // Fallback para manter VAD ativo em segundo plano mesmo com IA desligada
      this.bgGateTimer = setInterval(() => {
        if (!this.micAvailable) return;
        const level =
          this.noiseProfile === 'ai-gamer' && this.aiReady
            ? this.latestLevelPercent
            : this.measureAnalyserLevel();
        this.updateGate(level);
      }, 60);
    }

    if (this.meterRafId) return;

    const tick = () => {
      const levelPercent = this.measureAnalyserLevel();
      this.latestLevelPercent = levelPercent;
      this.onLevelChange(levelPercent, Math.round(this.latestVadProb * 100));
      this.updateGate(levelPercent);
      this.meterRafId = requestAnimationFrame(tick);
    };

    this.meterRafId = requestAnimationFrame(tick);
  }

  updateGate(levelPercent) {
    const now = performance.now();
    let shouldTransmit = false;

    if (this.micAvailable && !this.muted && !this.serverMuted && !this.channelMuted && !this.deafened && !this.channelDeafened) {
      if (this.mode === 'ptt') {
        shouldTransmit = this.pttPressed;
      } else {
        const useNeuralVad = this.noiseProfile === 'ai-gamer' && this.aiReady && this.keyboardGuard;
        const aiDetectedVoice = !useNeuralVad || this.latestVadProb >= this.aiSensitivity * 0.78;
        if (levelPercent >= this.vadThreshold && aiDetectedVoice) {
          this.lastVoiceDetectedAt = now;
        }
        shouldTransmit = now - this.lastVoiceDetectedAt <= this.vadHoldMs;
      }
    }

    if (this.txGate && this.ctx) {
      this.txGate.gain.setTargetAtTime(shouldTransmit ? 1 : 0, this.ctx.currentTime, 0.015);
    }

    if (this.speaking !== shouldTransmit) {
      this.speaking = shouldTransmit;
      this.onSpeakingChange(shouldTransmit);
    }
  }

  attachRemoteStream(peerId, stream) {
    this.detachRemoteStream(peerId);
    if (!stream) return;

    const audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.playsInline = true;
    audioEl.srcObject = stream;
    audioEl.onpause = () => {
      if (this.remotePeers.has(peerId)) {
        setTimeout(() => {
          if (this.remotePeers.has(peerId) && audioEl.paused) {
            audioEl.play().catch(() => {});
          }
        }, 400);
      }
    };

    if (this.ctx && this.masterOutputGain) {
      audioEl.muted = true;
      audioEl.play().catch(() => {});

      const source = this.ctx.createMediaStreamSource(stream);
      const gainNode = this.ctx.createGain();
      const volume = this.peerVolumes.has(peerId) ? this.peerVolumes.get(peerId) : 1;
      gainNode.gain.value = volume;

      source.connect(gainNode);
      gainNode.connect(this.masterOutputGain);

      this.remotePeers.set(peerId, { stream, audioEl, source, gainNode });
    } else {
      audioEl.muted = Boolean(this.deafened || this.channelDeafened);
      audioEl.volume = Math.min(1, this.peerVolumes.get(peerId) ?? 1);
      audioEl.play().catch(() => {});
      this.remotePeers.set(peerId, { stream, audioEl, source: null, gainNode: null });
    }
  }

  detachRemoteStream(peerId) {
    const entry = this.remotePeers.get(peerId);
    if (!entry) return;
    try {
      entry.source?.disconnect();
      entry.gainNode?.disconnect();
    } catch {}
    entry.audioEl.onpause = null;
    try {
      entry.audioEl.pause();
    } catch {}
    entry.audioEl.srcObject = null;
    this.remotePeers.delete(peerId);
  }

  setPeerVolume(peerId, gainValue) {
    const clamped = Math.max(0, Math.min(2, Number(gainValue)));
    this.peerVolumes.set(peerId, clamped);

    const entry = this.remotePeers.get(peerId);
    if (entry) {
      if (entry.gainNode && this.ctx) {
        entry.gainNode.gain.setTargetAtTime(clamped, this.ctx.currentTime, 0.015);
      } else {
        entry.audioEl.volume = Math.min(1, clamped);
      }
    }
  }

  getPeerVolume(peerId) {
    return this.peerVolumes.has(peerId) ? this.peerVolumes.get(peerId) : 1;
  }

  setNotificationConfig({ mode, announceNicknames, voiceURI, volume, cueVolume, serverOrigin } = {}) {
    if (mode && ['off', 'beeps', 'voice'].includes(mode)) {
      this.notificationMode = mode;
      this.cuesEnabled = mode !== 'off';
    }
    if (typeof announceNicknames === 'boolean') {
      this.announceNicknames = announceNicknames;
    }
    if (typeof voiceURI === 'string') {
      this.ttsVoiceURI = voiceURI;
    }
    if (typeof serverOrigin === 'string') {
      this.ttsServerOrigin = serverOrigin;
    }
    if (typeof volume === 'number') {
      this.ttsVolume = Math.max(0.1, Math.min(1, volume));
    }
    if (typeof cueVolume === 'number' && Number.isFinite(cueVolume)) {
      this.cueVolume = Math.max(0, Math.min(2, cueVolume));
    }
  }

  getAvailableTtsVoices() {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return [];
    const voices = window.speechSynthesis.getVoices() || [];
    return [...voices].sort((a, b) => {
      const aPtBr = /^pt[-_]BR$/i.test(a.lang) ? 0 : /^pt/i.test(a.lang) ? 1 : 2;
      const bPtBr = /^pt[-_]BR$/i.test(b.lang) ? 0 : /^pt/i.test(b.lang) ? 1 : 2;
      if (aPtBr !== bPtBr) return aPtBr - bPtBr;
      return a.name.localeCompare(b.name);
    });
  }

  formatNickForSpeech(raw) {
    if (!raw) return 'usuário';
    return String(raw).replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  buildAnnouncementText(eventType, info = {}) {
    const nick = this.announceNicknames && info.nickname
      ? this.formatNickForSpeech(info.nickname)
      : 'usuário';

    // Ao entrar em uma sala, o próprio usuário ouve apenas "Conectado";
    // quem já está na sala ouve "[nick] entrou na sala" / "[nick] saiu da sala".
    // Mutar mic e silenciar áudio usam somente efeito sonoro local.
    switch (eventType) {
      case 'self-join':
        return 'Conectado';
      case 'moved':
        return info.channelName ? `Movido para a sala ${info.channelName}` : 'Movido de sala';
      case 'afk-moved':
        return 'Você foi movido para a sala AFK';
      case 'peer-join':
        return `${nick} entrou na sala`;
      case 'peer-leave':
        return `${nick} saiu da sala`;
      default:
        return '';
    }
  }

  async speakNeural(text, { force = false } = {}) {
    if (!text) return false;
    if (!force && this.deafened) return false;

    const origin =
      this.ttsServerOrigin ||
      (/^https?:$/i.test(window.location.protocol) ? window.location.origin : '');
    if (!origin) return false;

    const voiceId = this.ttsVoiceURI.startsWith('neural:')
      ? this.ttsVoiceURI.slice('neural:'.length)
      : 'pt-BR-FranciscaNeural';

    const cacheKey = `${origin}|${voiceId}|${text.toLowerCase()}`;

    try {
      let blobUrl = this.ttsBlobCache.get(cacheKey);
      if (!blobUrl) {
        const params = new URLSearchParams({
          text,
          voice: voiceId
        });
        const res = await fetch(`${origin}/api/tts?${params.toString()}`);
        if (!res.ok) return false;
        const blob = await res.blob();
        blobUrl = URL.createObjectURL(blob);
        this.ttsBlobCache.set(cacheKey, blobUrl);
        if (this.ttsBlobCache.size > 80) {
          const oldestKey = this.ttsBlobCache.keys().next().value;
          const oldestUrl = this.ttsBlobCache.get(oldestKey);
          if (oldestUrl) URL.revokeObjectURL(oldestUrl);
          this.ttsBlobCache.delete(oldestKey);
        }
      }

      if (!force && this.deafened) return false;

      if (this.currentTtsAudio) {
        try {
          this.currentTtsAudio.pause();
          this.currentTtsAudio.currentTime = 0;
        } catch {}
      }

      const audioEl = new Audio(blobUrl);
      audioEl.volume = this.ttsVolume;
      if (this.outputDeviceId && this.outputDeviceId !== 'default' && typeof audioEl.setSinkId === 'function') {
        audioEl.setSinkId(this.outputDeviceId).catch(() => {});
      }
      this.currentTtsAudio = audioEl;
      await audioEl.play();
      return true;
    } catch {
      return false;
    }
  }

  speakText(text, { force = false } = {}) {
    if (!text) return;
    if (!force && this.deafened) return;

    const wantsNeural = !this.ttsVoiceURI || this.ttsVoiceURI.startsWith('neural:');
    if (wantsNeural) {
      this.speakNeural(text, { force }).then((ok) => {
        if (!ok) this.speakLocalFallback(text, { force });
      });
      return;
    }

    this.speakLocalFallback(text, { force });
  }

  speakLocalFallback(text, { force = false } = {}) {
    if (!text || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    if (!force && this.deafened) return;

    try {
      const synth = window.speechSynthesis;
      synth.cancel();

      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = 'pt-BR';
      utter.volume = this.ttsVolume;
      utter.rate = 1.08;
      utter.pitch = 1.0;

      const voices = this.getAvailableTtsVoices();
      const chosen =
        (this.ttsVoiceURI && !this.ttsVoiceURI.startsWith('neural:') && voices.find((v) => v.voiceURI === this.ttsVoiceURI)) ||
        voices.find((v) => /^pt[-_]BR$/i.test(v.lang)) ||
        voices.find((v) => /^pt/i.test(v.lang)) ||
        voices[0];
      if (chosen) {
        utter.voice = chosen;
        utter.lang = chosen.lang;
      }

      synth.speak(utter);
    } catch {}
  }

  notify(eventType, info = {}) {
    if (this.notificationMode === 'off') return;
    const forceEvent =
      eventType === 'deafen' || eventType === 'undeafen' || eventType === 'afk-moved';
    if ((this.deafened || this.channelDeafened) && !forceEvent) return;

    if (this.notificationMode === 'voice') {
      const text = this.buildAnnouncementText(eventType, info);
      if (text) {
        this.speakText(text, { force: forceEvent });
        return;
      }
    }

    const cueMap = {
      'peer-join': 'join',
      'peer-leave': 'leave',
      'self-join': 'join',
      moved: 'join',
      'afk-moved': 'alert',
      mute: 'mute',
      unmute: 'unmute',
      deafen: 'deafen',
      undeafen: 'undeafen',
      disconnect: 'leave',
      alert: 'alert'
    };
    this.playCue(cueMap[eventType] || eventType, false, forceEvent);
  }

  playCue(type, retried = false, force = false) {
    if (this.notificationMode === 'off' || !this.cuesEnabled || !this.ctx) return;
    if (this.cueVolume <= 0.001) return;
    if ((this.deafened || this.channelDeafened) && !force && type !== 'deafen' && type !== 'undeafen') return;
    if (this.ctx.state === 'suspended' && !retried) {
      this.ctx.resume().then(() => this.playCue(type, true, force)).catch(() => {});
      return;
    }
    if (this.ctx.state !== 'running') return;

    const now = this.ctx.currentTime;
    const patterns = {
      join: [[520, 0, 0.06], [700, 0.065, 0.08]],
      leave: [[620, 0, 0.06], [420, 0.065, 0.09]],
      mute: [[520, 0, 0.045], [360, 0.045, 0.065]],
      unmute: [[420, 0, 0.045], [640, 0.045, 0.065]],
      deafen: [[380, 0, 0.055], [240, 0.055, 0.085]],
      undeafen: [[440, 0, 0.055], [700, 0.055, 0.085]],
      'ptt-on': [[760, 0, 0.035]],
      'ptt-off': [[500, 0, 0.035]],
      alert: [[320, 0, 0.09], [240, 0.1, 0.12]]
    };

    const notes = patterns[type];
    if (!notes) return;

    const peakGain = Math.max(0.001, 0.1 * this.cueVolume);
    for (const [freq, offset, duration] of notes) {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + offset);

      gain.gain.setValueAtTime(0.0001, now + offset);
      gain.gain.linearRampToValueAtTime(peakGain, now + offset + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + duration);

      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + duration + 0.01);
    }
  }

  destroy() {
    if (this.meterRafId) {
      cancelAnimationFrame(this.meterRafId);
      this.meterRafId = null;
    }
    if (this.bgGateTimer) {
      clearInterval(this.bgGateTimer);
      this.bgGateTimer = null;
    }
    this.stopStallWatchdog();
    this.stopResumeRetry();
    this.micWanted = false;
    try {
      this.keepaliveOsc?.stop();
    } catch {}
    this.stopRawMic();
    if (this.currentTtsAudio) {
      try {
        this.currentTtsAudio.pause();
      } catch {}
      this.currentTtsAudio = null;
    }
    for (const url of this.ttsBlobCache.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch {}
    }
    this.ttsBlobCache.clear();
    if (this.denoiserNode?.port) {
      this.denoiserNode.port.onmessage = null;
    }
    for (const peerId of Array.from(this.remotePeers.keys())) {
      this.detachRemoteStream(peerId);
    }
    if (this.ctx) {
      const oldCtx = this.ctx;
      this.ctx = null;
      this._ctxInitPromise = null;
      oldCtx.onstatechange = null;
      oldCtx.close().catch(() => {});
    }
  }
}
