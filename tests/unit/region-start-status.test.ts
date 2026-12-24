// Beta blank map: a slow region start must be reported to the waiting player.
import { describe, expect, it } from 'vitest';
import { describeStart } from '../../apps/service/src/mmo/gateway';

describe('region start status', () => {
  it('describes the phase and progress of a starting region', () => {
    expect(describeStart(undefined)).toBe('The world is starting up');
    expect(describeStart({ phase: 'restoring checkpoint', sinceMs: 0 })).toBe('The world is starting up: restoring checkpoint');
    expect(describeStart({ phase: 'replaying history', tick: 250, targetTick: 1000, sinceMs: 0 }))
      .toBe('The world is starting up: replaying history (25%)');
    expect(describeStart({ phase: 'replaying history', tick: 1000, targetTick: 1000, sinceMs: 0 }))
      .toBe('The world is starting up: replaying history (99%)');
  });
});
