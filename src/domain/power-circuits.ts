/**
 * Pixel Peeker — power circuits drawn by hand.
 *
 * `power-line.ts` answers "how many of this cabinet fit on one circuit" and counts the
 * circuits a wall needs, model by model. This is the other half: the circuits somebody
 * has actually drawn, each one an outlet on the distro and the cabinets linked off it
 * in cable order, and what each of them draws.
 *
 * NOT A SECOND POWER MODEL. A circuit is costed with the same supply, breaker and
 * derating as everything else (`resolvePowerPlan`), on PEAK watts, at the phase voltage.
 * The one thing it does that the per-model count cannot is add up a circuit of mixed
 * models, because it knows which cabinets are on it.
 *
 * Steady state only, like the rest: no inrush, no volt drop along the link cables, no
 * limit from the cabinet's own power connector or link cable (no `CabinetSpec` field
 * records one). A circuit this passes can still be one the panel's manual forbids.
 * Three-phase supplies are counted leg by leg: each circuit is one line-to-neutral leg,
 * and which leg it is on is not modelled.
 */

import type { PowerLineInput } from './power-line';
import type { CabinetInstance, CabinetSpec, PowerCircuit, Project } from './types';
import type { Issue, SpecLookup } from './wall';

export interface CircuitLoad {
  circuit: PowerCircuit;
  /** In link order, the ones that still exist and have a spec. */
  cabinets: { inst: CabinetInstance; spec: CabinetSpec }[];
  peakW: number;
  /** Peak current at the phase voltage. */
  amps: number;
  /** What the breaker allows after derating. */
  usableAmps: number;
  utilisation: number;
  /** Cabinets on the circuit with no power figure: the load is short by theirs. */
  unknownPower: number;
}

export function circuitLoads(
  project: Project,
  cabinetSpec: SpecLookup,
  input: PowerLineInput,
): CircuitLoad[] {
  const cabinetById = new Map(project.cabinets.map((c) => [c.id, c]));
  const usableAmps = input.breakerAmps * input.derate;
  return (project.circuits ?? []).map((circuit) => {
    const cabinets = circuit.cabinetIds
      .map((id) => {
        const inst = cabinetById.get(id);
        const spec = inst ? cabinetSpec(inst.specId) : undefined;
        return inst && spec ? { inst, spec } : undefined;
      })
      .filter((r): r is { inst: CabinetInstance; spec: CabinetSpec } => !!r);
    const peakW = cabinets.reduce((n, c) => n + Math.max(0, c.spec.powerMaxW), 0);
    const amps = peakW / input.supply.volts;
    return {
      circuit,
      cabinets,
      peakW,
      amps,
      usableAmps,
      utilisation: usableAmps > 0 ? amps / usableAmps : 0,
      unknownPower: cabinets.filter((c) => !(c.spec.powerMaxW > 0)).length,
    };
  });
}

export function validateCircuits(
  project: Project,
  loads: CircuitLoad[],
  input: PowerLineInput,
): Issue[] {
  // Nobody has drawn any power: say nothing, or every wall ever saved gains a warning.
  if (!loads.length) return [];
  const issues: Issue[] = [];
  const limit =
    `${input.breakerAmps} A breaker on ${input.supply.label}` +
    (input.derate < 1 ? ` allows at ${Math.round(input.derate * 100)}%` : ' is rated for');

  for (const load of loads) {
    if (load.amps > load.usableAmps + 1e-9) {
      issues.push({
        severity: 'error',
        code: 'circuit-over',
        message: `${load.circuit.name} draws ${load.amps.toFixed(1)} A at peak, more than the ${load.usableAmps.toFixed(1)} A a ${limit}.`,
        refs: load.cabinets.map((c) => c.inst.id),
      });
    }
    if (load.unknownPower) {
      issues.push({
        severity: 'warning',
        code: 'circuit-unknown-power',
        message: `${load.circuit.name} has ${load.unknownPower} cabinet(s) with no power figure, so its load is understated.`,
        refs: load.cabinets.filter((c) => !(c.spec.powerMaxW > 0)).map((c) => c.inst.id),
      });
    }
  }

  const seen = new Map<string, number>();
  for (const load of loads) {
    for (const id of load.circuit.cabinetIds) seen.set(id, (seen.get(id) ?? 0) + 1);
  }
  const doubled = [...seen.entries()].filter(([, n]) => n > 1).map(([id]) => id);
  if (doubled.length) {
    issues.push({
      severity: 'error',
      code: 'circuit-double',
      message: `${doubled.length} cabinet(s) are on more than one power circuit.`,
      refs: doubled,
    });
  }

  const unpowered = project.cabinets.filter((c) => !seen.has(c.id));
  if (unpowered.length) {
    issues.push({
      severity: 'warning',
      code: 'unpowered',
      message: `${unpowered.length} cabinet(s) are not on any power circuit.`,
      refs: unpowered.map((c) => c.id),
    });
  }
  return issues;
}
