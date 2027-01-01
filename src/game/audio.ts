/**
 * Procedural Web Audio synthesizer for boat motor, rushing water,
 * countdown tones, speed gate chimes, hull bumps, and finish fanfare.
 */
export class BoatAudio {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private engineOsc: OscillatorNode | null = null;
  private engineSubOsc: OscillatorNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private engineGain: GainNode | null = null;
  private waterGain: GainNode | null = null;
  private waterFilter: BiquadFilterNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private muted = false;
  private unlocked = false;

  constructor(initialMuted = false) {
    this.muted = initialMuted;
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.masterGain && this.ctx) {
      const now = this.ctx.currentTime;
      this.masterGain.gain.cancelScheduledValues(now);
      this.masterGain.gain.setTargetAtTime(muted ? 0 : 0.36, now, 0.04);
    }
  }

  public toggleMute(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  public unlock(): void {
    if (this.unlocked) {
      if (this.ctx && this.ctx.state === 'suspended') {
        void this.ctx.resume();
      }
      return;
    }

    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;

      const ctx = new AudioCtx();
      this.ctx = ctx;

      const master = ctx.createGain();
      master.gain.value = this.muted ? 0 : 0.36;
      master.connect(ctx.destination);
      this.masterGain = master;

      // White noise buffer reused for rushing water & splash hits
      const length = ctx.sampleRate * 2;
      const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < length; i++) {
        data[i] = Math.random() * 2 - 1;
      }
      this.noiseBuffer = buffer;

      // Outboard motor oscillator pair -> warm lowpass
      const engineFilter = ctx.createBiquadFilter();
      engineFilter.type = 'lowpass';
      engineFilter.frequency.value = 180;
      engineFilter.Q.value = 2.0;

      const engineGain = ctx.createGain();
      engineGain.gain.value = 0;
      engineFilter.connect(engineGain);
      engineGain.connect(master);

      const engineOsc = ctx.createOscillator();
      engineOsc.type = 'sawtooth';
      engineOsc.frequency.value = 62;
      engineOsc.connect(engineFilter);
      engineOsc.start();

      const engineSub = ctx.createOscillator();
      engineSub.type = 'triangle';
      engineSub.frequency.value = 31;
      engineSub.connect(engineFilter);
      engineSub.start();

      this.engineOsc = engineOsc;
      this.engineSubOsc = engineSub;
      this.engineFilter = engineFilter;
      this.engineGain = engineGain;

      // Continuous rushing water bed
      const waterSource = ctx.createBufferSource();
      waterSource.buffer = buffer;
      waterSource.loop = true;

      const waterFilter = ctx.createBiquadFilter();
      waterFilter.type = 'bandpass';
      waterFilter.frequency.value = 420;
      waterFilter.Q.value = 0.7;

      const waterGain = ctx.createGain();
      waterGain.gain.value = 0;

      waterSource.connect(waterFilter);
      waterFilter.connect(waterGain);
      waterGain.connect(master);
      waterSource.start();

      this.waterFilter = waterFilter;
      this.waterGain = waterGain;

      this.unlocked = true;
    } catch {
      // Gracefully ignore audio errors on restricted devices
    }
  }

  public updateEngine(speedRatio: number, active: boolean, boosting: boolean): void {
    if (!this.ctx || !this.engineOsc || !this.engineSubOsc || !this.engineFilter || !this.engineGain || !this.waterGain || !this.waterFilter) {
      return;
    }
    const now = this.ctx.currentTime;
    if (!active) {
      this.engineGain.gain.setTargetAtTime(0, now, 0.12);
      this.waterGain.gain.setTargetAtTime(0.02, now, 0.18);
      this.waterFilter.frequency.setTargetAtTime(280, now, 0.18);
      return;
    }

    const clamped = Math.max(0, Math.min(1.4, speedRatio));
    const freq = 54 + clamped * 92 + (boosting ? 26 : 0);
    this.engineOsc.frequency.setTargetAtTime(freq, now, 0.08);
    this.engineSubOsc.frequency.setTargetAtTime(freq * 0.5, now, 0.08);
    this.engineFilter.frequency.setTargetAtTime(190 + clamped * 440 + (boosting ? 280 : 0), now, 0.08);
    this.engineGain.gain.setTargetAtTime(0.08 + clamped * 0.11 + (boosting ? 0.05 : 0), now, 0.09);

    this.waterFilter.frequency.setTargetAtTime(340 + clamped * 760 + (boosting ? 320 : 0), now, 0.08);
    this.waterGain.gain.setTargetAtTime(0.03 + clamped * 0.17 + (boosting ? 0.06 : 0), now, 0.1);
  }

  public playCountdown(go: boolean): void {
    if (!this.ctx || !this.masterGain || this.muted) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = go ? 'triangle' : 'sine';
    osc.frequency.setValueAtTime(go ? 880 : 440, now);
    if (go) {
      osc.frequency.exponentialRampToValueAtTime(1046.5, now + 0.18);
    }
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(go ? 0.42 : 0.28, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.001, now + (go ? 0.42 : 0.22));
    osc.connect(gain);
    gain.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + (go ? 0.45 : 0.25));
  }

  public playGateBoost(): void {
    if (!this.ctx || !this.masterGain || this.muted) return;
    const now = this.ctx.currentTime;
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((freq, idx) => {
      if (!this.ctx || !this.masterGain) return;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      const start = now + idx * 0.045;
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.linearRampToValueAtTime(0.24, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.28);
      osc.connect(gain);
      gain.connect(this.masterGain);
      osc.start(start);
      osc.stop(start + 0.3);
    });
  }

  public playBump(intensity = 0.7): void {
    if (!this.ctx || !this.masterGain || this.muted) return;
    const now = this.ctx.currentTime;
    const power = Math.max(0.2, Math.min(1, intensity));

    // Hollow wooden knock
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(145 * (0.9 + power * 0.2), now);
    osc.frequency.exponentialRampToValueAtTime(52, now + 0.14);
    gain.gain.setValueAtTime(0.38 * power, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
    osc.connect(gain);
    gain.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.18);

    // Quick splash burst
    if (this.noiseBuffer) {
      const noise = this.ctx.createBufferSource();
      noise.buffer = this.noiseBuffer;
      const filter = this.ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(900, now);
      filter.frequency.exponentialRampToValueAtTime(320, now + 0.24);
      const nGain = this.ctx.createGain();
      nGain.gain.setValueAtTime(0.22 * power, now);
      nGain.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
      noise.connect(filter);
      filter.connect(nGain);
      nGain.connect(this.masterGain);
      noise.start(now);
      noise.stop(now + 0.26);
    }
  }

  public playFinish(won: boolean): void {
    if (!this.ctx || !this.masterGain || this.muted) return;
    const now = this.ctx.currentTime;
    const chord = won ? [523.25, 659.25, 783.99, 1046.5] : [392.0, 493.88, 587.33];
    chord.forEach((freq, i) => {
      if (!this.ctx || !this.masterGain) return;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      const t = now + i * 0.08;
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(0.26, t + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.72);
      osc.connect(gain);
      gain.connect(this.masterGain);
      osc.start(t);
      osc.stop(t + 0.76);
    });
  }

  public dispose(): void {
    try {
      this.engineOsc?.stop();
      this.engineSubOsc?.stop();
      if (this.ctx) {
        void this.ctx.close();
      }
    } catch {
      // ignore
    }
    this.ctx = null;
    this.unlocked = false;
  }
}
