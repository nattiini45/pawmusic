const FADE = 1024 / 48000;

export class ABSwitch {
  constructor(ctx, output, side) {
    this.ctx = ctx;
    this.before = ctx.createGain();
    this.after = ctx.createGain();
    this.from = this.to = Number(side === 'after');
    this.start = ctx.currentTime;
    this.before.gain.value = 1 - this.to;
    this.after.gain.value = this.to;
    this.before.connect(output);
    this.after.connect(output);
  }

  select(side) {
    const to = Number(side === 'after');
    if (to === this.to) return;
    const now = this.ctx.currentTime;
    this.from += (this.to - this.from) * Math.min(1, (now - this.start) / FADE);
    this.to = to;
    this.start = now;
    const fade = (gain, from, end) => {
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(from, now);
      gain.linearRampToValueAtTime(end, now + FADE);
    };
    fade(this.before.gain, 1 - this.from, 1 - to);
    fade(this.after.gain, this.from, to);
  }

  disconnect() {
    this.before.disconnect();
    this.after.disconnect();
  }
}
