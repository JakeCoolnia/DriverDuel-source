'use strict';

// How long the rest of a test will take, for the "whole test" progress bar.
//
// A test is a list of steps: each benchmark's warm-up and counted runs, then
// each stress leg. A step's time is a fixed part (the run length the app asks
// for; 0 for a benchmark that times itself) plus everything else (rest before
// it, loading, the bookkeeping after it). The "everything else" part starts
// from a guess measured on a real PC and is replaced by what the step really
// took as soon as one step of the same kind has finished, so the estimate
// corrects itself during the test.
//
// Steps can be added (a noisy benchmark gets another run, a failed run is
// tried again) or dropped (a benchmark is skipped).

class Eta {
  constructor(now = Date.now()) {
    this.startedAt = now;
    this.pending = []; // { group, kind, fixedS, extraS }
    this.templates = new Map(); // group → the step a counted run adds
    this.learned = new Map(); // kind → measured extra seconds
    this.current = null;
  }

  /** Plan a step. `template` marks the step extra runs of its group copy. */
  add(step, { template = false } = {}) {
    const s = { group: step.group, kind: step.kind, fixedS: step.fixedS || 0, extraS: step.extraS || 0 };
    this.pending.push(s);
    if (template) this.templates.set(s.group, s);
  }

  estimateS(step) {
    const extra = this.learned.has(step.kind) ? this.learned.get(step.kind) : step.extraS;
    return Math.max(0, step.fixedS + extra);
  }

  /** A step of `group` starts (planned, or another run of it). */
  begin(group, now = Date.now()) {
    if (this.current) this.end(now);
    let i = this.pending.findIndex((p) => p.group === group);
    if (i < 0) {
      const t = this.templates.get(group);
      if (!t) return;
      this.pending.push({ ...t });
      i = this.pending.length - 1;
    }
    const [step] = this.pending.splice(i, 1);
    this.current = { ...step, startedAt: now };
  }

  /** The current step finished: learn how long its kind takes. */
  end(now = Date.now()) {
    const c = this.current;
    if (!c) return;
    this.current = null;
    const tookS = (now - c.startedAt) / 1000;
    this.learned.set(c.kind, Math.max(0, tookS - c.fixedS));
  }

  /** A benchmark (or the stress test) won't run any more steps. */
  drop(group) {
    this.pending = this.pending.filter((p) => p.group !== group);
  }

  leftS(now = Date.now()) {
    let left = 0;
    for (const p of this.pending) left += this.estimateS(p);
    if (this.current) left += Math.max(0, this.estimateS(this.current) - (now - this.current.startedAt) / 1000);
    return left;
  }

  /** What the window needs: when the test started and when it should end. */
  snapshot(now = Date.now()) {
    return { startedAt: this.startedAt, endAt: Math.round(now + this.leftS(now) * 1000) };
  }
}

module.exports = { Eta };
