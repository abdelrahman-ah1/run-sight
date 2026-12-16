import { describe, expect, it } from 'vitest';
import { stepFromHash, stepHash, stepIndexFromHash, stepLinkUrl, stepUrl } from '../src/steplink';

// Feature B (deep links): the rules that turn the address bar's hash into a step and back. The wiring that reads and
// writes it lives in useStepLink; the browser test opens a real share page.
const COUNT = 30;   // events in the recording these cases are read against

describe('stepFromHash', () => {
  it('reads a step from #step=<number>', () => {
    expect(stepFromHash('#step=12')).toBe(12);
    expect(stepFromHash('#step=1')).toBe(1);
    expect(stepFromHash('#step=0')).toBe(0);
  });
  it('reads nothing from a missing, empty or unrelated hash', () => {
    expect(stepFromHash('')).toBeNull();
    expect(stepFromHash('#')).toBeNull();
    expect(stepFromHash('#step=')).toBeNull();
    expect(stepFromHash('#heap-o3')).toBeNull();
    expect(stepFromHash('#step')).toBeNull();
  });
  it('reads nothing from junk or a negative number', () => {
    expect(stepFromHash('#step=twelve')).toBeNull();
    expect(stepFromHash('#step=1.5')).toBeNull();
    expect(stepFromHash('#step=12abc')).toBeNull();
    expect(stepFromHash('#step=-3')).toBeNull();
    expect(stepFromHash('#Step=12')).toBeNull();
    expect(stepFromHash('#step=1e3')).toBeNull();
  });
});

describe('stepIndexFromHash', () => {
  it('opens the first step with no hash', () => {
    expect(stepIndexFromHash('', COUNT)).toBe(0);
  });
  it('opens the step a valid hash names', () => {
    expect(stepIndexFromHash('#step=12', COUNT)).toBe(11);
    expect(stepIndexFromHash('#step=1', COUNT)).toBe(0);
  });
  it('opens the first step for zero, a negative number and junk', () => {
    expect(stepIndexFromHash('#step=0', COUNT)).toBe(0);
    expect(stepIndexFromHash('#step=-4', COUNT)).toBe(0);
    expect(stepIndexFromHash('#step=twelve', COUNT)).toBe(0);
    expect(stepIndexFromHash('#elsewhere', COUNT)).toBe(0);
  });
  it('opens the last step for a number past the end, never a blank player', () => {
    expect(stepIndexFromHash('#step=31', COUNT)).toBe(COUNT - 1);
    expect(stepIndexFromHash('#step=99999', COUNT)).toBe(COUNT - 1);
    expect(stepIndexFromHash('#step=12', 0)).toBe(0);
  });
});

describe('stepHash and the addresses built from it', () => {
  it('writes the one form the page uses, 1-based', () => {
    expect(stepHash(1)).toBe('#step=1');
    expect(stepHash(12)).toBe('#step=12');
    expect(stepHash(0)).toBe('#step=1');
    expect(stepHash(-2)).toBe('#step=1');
    expect(stepHash(7.8)).toBe('#step=7');
  });
  it('replaces an earlier hash instead of stacking a second one', () => {
    expect(stepUrl('/s/AbC123', 12)).toBe('/s/AbC123#step=12');
    expect(stepUrl('/s/AbC123#step=3', 12)).toBe('/s/AbC123#step=12');
    expect(stepUrl('/?example=05_alias', 4)).toBe('/?example=05_alias#step=4');
    expect(stepUrl('/', 1)).toBe('/#step=1');
  });
  it('builds the link a reader copies, from the page they are on', () => {
    expect(stepLinkUrl('https://runsight.tech/s/AbC123', 12)).toBe('https://runsight.tech/s/AbC123#step=12');
    expect(stepLinkUrl('https://runsight.tech/s/AbC123#step=3', 12)).toBe('https://runsight.tech/s/AbC123#step=12');
    expect(stepLinkUrl('https://runsight.tech/embed/AbC123', 2)).toBe('https://runsight.tech/embed/AbC123#step=2');
  });
  it('round-trips: what the page writes, it reads back', () => {
    for (const step of [1, 2, 12, COUNT]) expect(stepIndexFromHash(stepHash(step), COUNT)).toBe(step - 1);
  });
});
