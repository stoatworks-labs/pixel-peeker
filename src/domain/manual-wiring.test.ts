/*
 * Runs drawn by hand: which cabinets a stroke crosses, backup ports, and drawn power
 * circuits. No calibration figure is pinned here; port capacities come from
 * `portCapacity` and the pins on them stay in capacity.test.ts.
 */

import { describe, expect, it } from 'vitest';
import { portCapacity } from './capacity';
import { circuitLoads, validateCircuits } from './power-circuits';
import { resolvePowerPlan } from './power-line';
import type { Chain, Project } from './types';
import { buildGrid, cabinetRect, rectAtPoint, rectsAlongSegment, type NamedRect } from './wall';
import { autoWire, backupCandidates, computeLoads, validateWiring } from './wiring';
import { cabinetById } from '../data/cabinets';
import { processorById } from '../data/processors';

/* A 500 mm, 200x200 px tile: 40,000 px. */
const SPEC_ID = 'absen-pl25-pro-v2-novastar';
const spec = cabinetById(SPEC_ID)!;
const lookup = (id: string) => cabinetById(id);
const procLookup = (id: string) => processorById(id);

function project(cols: number, rows: number, processors = ['novastar-mx40-pro']): Project {
  let n = 0;
  return {
    schema: 'pixel-peeker/1',
    name: 'Hand wired',
    canvas: { name: 'Main', widthMm: 50_000, heightMm: 10_000, snapMm: 1 },
    signal: { bitDepth: 8, frameRateHz: 60, ledRefreshHz: 3840 },
    cabinets: buildGrid(spec, cols, rows, 0, 0, () => `cab-${n++}`),
    processors: processors.map((specId, i) => ({ id: `p${i + 1}`, specId, name: `P${i + 1}` })),
    chains: [],
    customCabinets: [],
    customProcessors: [],
    customReceivers: [],
  };
}

const mx40 = processorById('novastar-mx40-pro')!;
const [PORT_A, PORT_B, PORT_C] = mx40.ports.map((p) => p.id);
const chain = (id: string, portId: string, cabinetIds: string[], extra: Partial<Chain> = {}): Chain => ({
  id,
  processorId: 'p1',
  portId,
  cabinetIds,
  ...extra,
});
const check = (p: Project) => {
  const loads = computeLoads(p, lookup, procLookup);
  return { loads, issues: validateWiring(p, loads, lookup) };
};
const codes = (p: Project) => check(p).issues.map((i) => i.code);

describe('a stroke across the wall', () => {
  const p = project(6, 2);
  const rects: NamedRect[] = p.cabinets.map((c) => ({ id: c.id, ...cabinetRect(c, spec) }));
  const centre = (id: string) => {
    const r = rects.find((x) => x.id === id)!;
    return { xMm: r.xMm + r.widthMm / 2, yMm: r.yMm + r.heightMm / 2 };
  };
  // buildGrid numbers along a row, then the next row.
  const topRow = rects.filter((r) => r.yMm === 0).sort((a, b) => a.xMm - b.xMm).map((r) => r.id);

  it('finds the cabinet under a point, and nothing off the wall', () => {
    expect(rectAtPoint(rects, 250, 250)).toBe(topRow[0]);
    expect(rectAtPoint(rects, -10, 250)).toBeUndefined();
  });

  it('collects every cabinet between two samples, in the order crossed', () => {
    // One pointer sample at each end of the row: a fast drag.
    expect(rectsAlongSegment(rects, centre(topRow[0]), centre(topRow[5]))).toEqual(topRow);
    expect(rectsAlongSegment(rects, centre(topRow[5]), centre(topRow[0]))).toEqual([...topRow].reverse());
  });

  it('lists a cabinet once however long the pointer stays on it', () => {
    const c = centre(topRow[2]);
    expect(rectsAlongSegment(rects, c, { xMm: c.xMm + 40, yMm: c.yMm + 40 })).toEqual([topRow[2]]);
  });
});

describe('backup ports', () => {
  const ids = (p: Project, from: number, to: number) => p.cabinets.slice(from, to).map((c) => c.id);

  it('costs the backup output at the whole chain and leaves the device alone', () => {
    const p = project(4, 2);
    p.chains = [chain('c1', PORT_A, ids(p, 0, 8), { backup: { processorId: 'p1', portId: PORT_B } })];
    const { loads, issues } = check(p);
    const b = loads[0].ports.find((x) => x.port.id === PORT_B)!;
    expect(b.usedPx).toBe(0);
    expect(b.backupPx).toBe(8 * 40_000);
    expect(b.backupFor?.id).toBe('c1');
    // The same pixels sent twice from one box: no extra device load.
    expect(loads[0].usedPx).toBe(8 * 40_000);
    expect(loads[0].backupPx).toBe(0);
    expect(issues.filter((i) => i.code.startsWith('backup'))).toEqual([]);
  });

  it('charges a second processor for the chains it stands by for', () => {
    const p = project(4, 2, ['novastar-mx40-pro', 'novastar-mx40-pro']);
    p.chains = [chain('c1', PORT_A, ids(p, 0, 8), { backup: { processorId: 'p2', portId: PORT_A } })];
    const { loads } = check(p);
    expect(loads[1].usedPx).toBe(0);
    expect(loads[1].backupPx).toBe(8 * 40_000);
  });

  it('refuses a backup port that carries a chain of its own', () => {
    const p = project(4, 2);
    p.chains = [
      chain('c1', PORT_A, ids(p, 0, 4), { backup: { processorId: 'p1', portId: PORT_B } }),
      chain('c2', PORT_B, ids(p, 4, 8)),
    ];
    expect(codes(p)).toContain('backup-port-in-use');
  });

  it('refuses one port closing two loops', () => {
    const p = project(4, 2);
    p.chains = [
      chain('c1', PORT_A, ids(p, 0, 4), { backup: { processorId: 'p1', portId: PORT_C } }),
      chain('c2', PORT_B, ids(p, 4, 8), { backup: { processorId: 'p1', portId: PORT_C } }),
    ];
    expect(codes(p)).toContain('backup-port-shared');
  });

  it('flags a chain backed up by itself, and by an output that is not there', () => {
    const p = project(4, 2);
    p.chains = [chain('c1', PORT_A, ids(p, 0, 4), { backup: { processorId: 'p1', portId: PORT_A } })];
    expect(codes(p)).toContain('backup-same-port');
    p.chains = [chain('c1', PORT_A, ids(p, 0, 4), { backup: { processorId: 'gone', portId: PORT_A } })];
    expect(codes(p)).toContain('backup-no-such-output');
  });

  it('says so when the box is recorded as having no backup mode', () => {
    const none = processorById('novastar-cx40-pro')!;
    expect(none.redundancy).toBe('none');
    const p = project(2, 1, [none.id]);
    const outs = computeLoads(p, lookup, procLookup)[0].ports.map((x) => x.port.id);
    p.chains = [chain('c1', outs[0], ids(p, 0, 2), { backup: { processorId: 'p1', portId: outs[1] } })];
    expect(codes(p)).toContain('backup-not-listed');
  });

  it('offers only free outputs as a backup', () => {
    const p = project(4, 2);
    p.chains = [
      chain('c1', PORT_A, ids(p, 0, 4), { backup: { processorId: 'p1', portId: PORT_C } }),
      chain('c2', PORT_B, ids(p, 4, 8)),
    ];
    const { loads } = check(p);
    const forC2 = backupCandidates(loads, p.chains[1]).map((x) => x.port.id);
    expect(forC2).not.toContain(PORT_A); // carries c1
    expect(forC2).not.toContain(PORT_B); // its own port
    expect(forC2).not.toContain(PORT_C); // c1's backup
    expect(forC2.length).toBe(mx40.ports.length - 3);
    // c1 keeps its own backup in its list, so the menu can show what is chosen.
    expect(backupCandidates(loads, p.chains[0]).map((x) => x.port.id)).toContain(PORT_C);
  });

  it('auto-wire with the kept runs leaves their ports and their backups alone', () => {
    const p = project(40, 2);
    const kept = chain('kept', PORT_A, ids(p, 0, 4), { backup: { processorId: 'p1', portId: PORT_B } });
    p.chains = [kept];
    let n = 0;
    const r = autoWire(p, lookup, procLookup, { pattern: 'serpentine-v', fillTo: 1, skipPatched: true }, () => `a-${n++}`);
    expect(r.chains.length).toBeGreaterThan(0);
    expect(r.chains.map((c) => c.portId)).not.toContain(PORT_A);
    expect(r.chains.map((c) => c.portId)).not.toContain(PORT_B);
    expect(r.chains.flatMap((c) => c.cabinetIds)).not.toContain(kept.cabinetIds[0]);
  });

  it('does not over-fill a backup output a chain fits its primary on', () => {
    // Same link both ends on this box, so a chain that fits one fits the other.
    const p = project(4, 2);
    const cap = portCapacity(mx40.ports[0], p.signal).capacityPx;
    expect(8 * 40_000).toBeLessThan(cap);
    p.chains = [chain('c1', PORT_A, ids(p, 0, 8), { backup: { processorId: 'p1', portId: PORT_B } })];
    expect(codes(p)).not.toContain('backup-over-capacity');
  });
});

describe('drawn power circuits', () => {
  const plan = resolvePowerPlan({ supplyId: 'uk-230-1p', breakerAmps: 16, derated: true });
  const run = (p: Project) => {
    const loads = circuitLoads(p, lookup, plan);
    return { loads, issues: validateCircuits(p, loads, plan) };
  };

  it('adds up a circuit at peak, at the phase voltage, against the derated breaker', () => {
    const p = project(4, 1);
    p.circuits = [{ id: 'k1', name: 'Circuit 1', cabinetIds: p.cabinets.map((c) => c.id) }];
    const { loads, issues } = run(p);
    expect(loads[0].peakW).toBe(4 * spec.powerMaxW);
    expect(loads[0].amps).toBeCloseTo((4 * spec.powerMaxW) / 230, 9);
    expect(loads[0].usableAmps).toBeCloseTo(12.8, 9);
    expect(issues).toEqual([]);
  });

  it('flags a circuit over its limit, and only then', () => {
    // One more cabinet than the derated breaker carries.
    const fits = Math.floor(12.8 / (spec.powerMaxW / 230));
    const p = project(fits + 1, 1);
    const all = p.cabinets.map((c) => c.id);
    p.circuits = [{ id: 'k1', name: 'Circuit 1', cabinetIds: all.slice(0, fits) }, { id: 'k2', name: 'Circuit 2', cabinetIds: all.slice(fits) }];
    expect(run(p).issues).toEqual([]);
    p.circuits = [{ id: 'k1', name: 'Circuit 1', cabinetIds: all }];
    expect(run(p).issues.map((i) => i.code)).toEqual(['circuit-over']);
  });

  it('says which cabinets have no power, once somebody has drawn a circuit', () => {
    const p = project(4, 1);
    expect(run(p).issues).toEqual([]); // nothing drawn: nothing said
    p.circuits = [{ id: 'k1', name: 'Circuit 1', cabinetIds: [p.cabinets[0].id] }];
    const unpowered = run(p).issues.find((i) => i.code === 'unpowered')!;
    expect(unpowered.refs).toEqual(p.cabinets.slice(1).map((c) => c.id));
  });

  it('flags a cabinet on two circuits', () => {
    const p = project(2, 1);
    const all = p.cabinets.map((c) => c.id);
    p.circuits = [{ id: 'k1', name: 'Circuit 1', cabinetIds: all }, { id: 'k2', name: 'Circuit 2', cabinetIds: [all[0]] }];
    expect(run(p).issues.map((i) => i.code)).toContain('circuit-double');
  });
});
