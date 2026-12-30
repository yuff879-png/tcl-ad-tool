'use strict';

// Only a backend which has already reached the desktop may be restarted.
// A failed first launch, an installer or an intentional stop never arms it.
class BackendRestart {
  constructor(now = () => performance.now()) {
    this.now = now;
    this.attempts = [];
    this.key = null;
    this.mode = null;
    this.opened = false;
  }
  observe(key, mode) {
    this.key = typeof key === 'string' && /^[a-f0-9]{64}$/.test(key) ? key : null;
    this.mode = ['simulate', 'live'].includes(mode) ? mode : this.key ? 'live' : null;
  }
  next() {
    if (!this.opened) return null;
    const now = this.now();
    this.attempts = this.attempts.filter(at => now - at < 600000);
    const delayMs = [1500, 5000, 12000][this.attempts.length];
    if (!delayMs) { this.observe(null); return null; }
    this.attempts.push(now);
    // Keep the previous mode through the handoff, never the consumed key.
    // A second interruption during preflight must report a fault, not replay.
    return { attempt: this.attempts.length, delayMs, restore: Boolean(this.mode) };
  }
  take() { const key = this.key; this.key = null; return key; }
}
module.exports = { BackendRestart };
