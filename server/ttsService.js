import { EdgeTTS } from '@andresaya/edge-tts';

export const NEURAL_VOICES = [
  { id: 'pt-BR-FranciscaNeural', label: 'Francisca (Feminina Neural — LivePix)' },
  { id: 'pt-BR-AntonioNeural', label: 'Antonio (Masculina Neural — LivePix)' },
  { id: 'pt-BR-ThalitaMultilingualNeural', label: 'Thalita (Feminina Expressiva)' },
  { id: 'pt-BR-FabioNeural', label: 'Fábio (Masculina Grave)' },
  { id: 'pt-BR-BrendaNeural', label: 'Brenda (Feminina Jovem)' },
  { id: 'pt-BR-DonatoNeural', label: 'Donato (Masculina Animada)' },
  { id: 'pt-BR-LeticiaNeural', label: 'Letícia (Feminina Suave)' }
];

const ALLOWED_VOICE_IDS = new Set(NEURAL_VOICES.map((v) => v.id));
const MAX_CACHE_ITEMS = 120;
const MAX_TEXT_LENGTH = 120;

export class TtsService {
  constructor() {
    this.cache = new Map(); // key -> Buffer
    this.inFlight = new Map(); // key -> Promise<Buffer>
  }

  sanitizeText(raw) {
    if (typeof raw !== 'string') return '';
    return raw.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, MAX_TEXT_LENGTH);
  }

  resolveVoice(rawVoice) {
    if (typeof rawVoice === 'string' && ALLOWED_VOICE_IDS.has(rawVoice.trim())) {
      return rawVoice.trim();
    }
    return NEURAL_VOICES[0].id;
  }

  async synthesize(rawText, rawVoice) {
    const text = this.sanitizeText(rawText);
    if (!text) return null;

    const voice = this.resolveVoice(rawVoice);
    const rate = '+8%';
    const pitch = '+0Hz';
    const key = `${voice}|${rate}|${pitch}|${text.toLowerCase()}`;

    if (this.cache.has(key)) {
      // Move para o final (LRU)
      const hit = this.cache.get(key);
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }

    if (this.inFlight.has(key)) {
      return this.inFlight.get(key);
    }

    const promise = (async () => {
      const tts = new EdgeTTS();
      let timeoutId = null;
      try {
        await Promise.race([
          tts.synthesize(text, voice, {
            rate,
            pitch,
            outputFormat: 'audio-24khz-48kbitrate-mono-mp3'
          }),
          new Promise((_, reject) => {
            timeoutId = setTimeout(() => reject(new Error('TTS_TIMEOUT')), 10000);
            timeoutId.unref?.();
          })
        ]);
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
      const buf = tts.toBuffer();
      if (buf && buf.length > 0) {
        this.cache.set(key, buf);
        if (this.cache.size > MAX_CACHE_ITEMS) {
          const oldestKey = this.cache.keys().next().value;
          this.cache.delete(oldestKey);
        }
      }
      return buf;
    })();

    this.inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      this.inFlight.delete(key);
    }
  }
}
