/**
 * Pixel Peeker — port loading and auto-wiring.
 *
 * A chain is the physical cable run out of one output port. Order is the sending
 * order, and it is what LCT/VMP will ask you to draw by hand. Getting it right
 * here is the point of the whole app.
 *
 * A chain runs from an OUTPUT LINK, not necessarily a processor port: on a trunk port
 * with a breakout box (CVT8-5G, CVT10, Tessera XD) it runs from one of the box's
 * outputs, and the trunk is checked separately as the sum of them. See
 * `domain/breakout.ts`.
 *
 * BACKUP PORTS. A chain may name a second output that the far end of the run returns
 * to (`Chain.backup`). In normal running it carries nothing; when the primary port, or
 * a cable part way down the run, fails, it feeds the cabinets beyond the break from the
 * other end, and in the worst case that is the whole chain. So:
 *
 *   - a backup output is costed at the whole chain's pixels, like the primary;
 *   - it can carry no chain of its own, and back up one chain only;
 *   - on the same processor it costs the device nothing extra (the same pixels, sent
 *     twice), on a second processor it is charged to that one as well, because that is
 *     the box that has to carry the wall when the first dies;
 *   - a trunk is charged for a backup whose primary runs from a different trunk.
 *
 * This is a plan of which socket closes which loop, checked for capacity. It is NOT a
 * check that the controller can be configured that way: which ports may pair, and
 * whether a box does port or device backup at all, is the vendor's rule, and the
 * library records only a coarse `ProcessorSpec.redundancy`. A box recorded as `none`
 * is flagged; nothing finer is claimed.
 */

import { outputLinks } from './breakout';
import { portCapacity, processorCapacity } from './capacity';
import type {
  CabinetInstance,
  CabinetSpec,
  Chain,
  ChainBackup,
  PortSpec,
  ProcessorInstance,
  ProcessorSpec,
  Project,
  SignalFormat,
} from './types';
import { cabinetPixels } from './types';
import type { Issue, SpecLookup } from './wall';

export interface PortLoad {
  processor: ProcessorInstance;
  processorSpec: ProcessorSpec;
  /** The output link the chain runs from — a processor port, or one breakout output. */
  port: PortSpec;
  /** The trunk port, when `port` is an output of the breakout box on it. */
  trunk?: PortSpec;
  chain?: Chain;
  cabinets: { inst: CabinetInstance; spec: CabinetSpec }[];
  usedPx: number;
  capacityPx: number;
  utilisation: number;
  headroomPx: number;
  /** Highest frame rate this load could run at, at the project bit depth. */
  maxFrameRateHz: number;
  /** The chain this output closes the loop of, when it is somebody's backup. */
  backupFor?: Chain;
  /** That chain's pixels: what this output carries if the primary fails. */
  backupPx: number;
}

/**
 * One trunk port and the breakout outputs behind it. The outputs are each checked as
 * a port; this is the check that they fit down the trunk between them. On every box in
 * the library the outputs sum to the trunk (the XD-T's twelve included: the QD-S trunk
 * carries all twelve), so it binds only on a box with more outputs than its trunk
 * carries. Daisy-chained XDs sharing a trunk will be the first, once they are modelled.
 */
export interface TrunkLoad {
  port: PortSpec;
  outputs: PortLoad[];
  /** Includes `backupPx`. */
  usedPx: number;
  /** Backups on this trunk whose primary runs from somewhere else. */
  backupPx: number;
  capacityPx: number;
  utilisation: number;
}

export interface ProcessorLoad {
  processor: ProcessorInstance;
  spec: ProcessorSpec;
  /** One entry per output link: breakout outputs replace the trunk they hang off. */
  ports: PortLoad[];
  trunks: TrunkLoad[];
  usedPx: number;
  /** Pixels this box stands by for: backups here of chains on another processor. */
  backupPx: number;
  capacityPx: number;
  /** Of `usedPx + backupPx`: the load if every chain it backs up comes over. */
  utilisation: number;
}

/** Pixels on a chain, from the cabinets that still exist. */
function chainPixels(
  chain: Chain,
  cabinetById: Map<string, CabinetInstance>,
  cabinetSpec: SpecLookup,
): number {
  return chain.cabinetIds.reduce((n, id) => {
    const inst = cabinetById.get(id);
    const spec = inst ? cabinetSpec(inst.specId) : undefined;
    return n + (spec ? cabinetPixels(spec) : 0);
  }, 0);
}

const sameOutput = (b: ChainBackup | undefined, processorId: string, portId: string) =>
  !!b && b.processorId === processorId && b.portId === portId;

export function computeLoads(
  project: Project,
  cabinetSpec: SpecLookup,
  processorSpec: (id: string) => ProcessorSpec | undefined,
): ProcessorLoad[] {
  const cabinetById = new Map(project.cabinets.map((c) => [c.id, c]));
  const out: ProcessorLoad[] = [];

  for (const proc of project.processors) {
    const spec = processorSpec(proc.specId);
    if (!spec) continue;

    const ports: PortLoad[] = outputLinks(spec).map(({ port, trunk }) => {
      const chain = project.chains.find(
        (c) => c.processorId === proc.id && c.portId === port.id,
      );
      const cabinets = (chain?.cabinetIds ?? [])
        .map((id) => {
          const inst = cabinetById.get(id);
          const cs = inst ? cabinetSpec(inst.specId) : undefined;
          return inst && cs ? { inst, spec: cs } : undefined;
        })
        .filter((r): r is { inst: CabinetInstance; spec: CabinetSpec } => !!r);

      const usedPx = cabinets.reduce((n, c) => n + cabinetPixels(c.spec), 0);
      const cap = portCapacity(port, project.signal);
      const backupFor = project.chains.find((c) => sameOutput(c.backup, proc.id, port.id));
      return {
        processor: proc,
        processorSpec: spec,
        port,
        ...(trunk ? { trunk } : {}),
        chain,
        cabinets,
        usedPx,
        capacityPx: cap.capacityPx,
        utilisation: cap.capacityPx > 0 ? usedPx / cap.capacityPx : 0,
        headroomPx: cap.capacityPx - usedPx,
        maxFrameRateHz:
          usedPx > 0
            ? (cap.payloadBps / cap.bitsPerPixel / usedPx)
            : Infinity,
        ...(backupFor ? { backupFor } : {}),
        backupPx: backupFor ? chainPixels(backupFor, cabinetById, cabinetSpec) : 0,
      };
    });

    const trunks: TrunkLoad[] = spec.ports
      .filter((port) => port.breakout)
      .map((port) => {
        const outputs = ports.filter((p) => p.trunk === port);
        // A backup whose primary is on this same trunk adds nothing to it: between
        // them the two outputs never carry more than the one chain.
        const backupPx = outputs
          .filter(
            (p) =>
              p.backupFor &&
              !(
                p.backupFor.processorId === proc.id &&
                outputs.some((o) => o.port.id === p.backupFor!.portId)
              ),
          )
          .reduce((n, p) => n + p.backupPx, 0);
        const used = outputs.reduce((n, p) => n + p.usedPx, 0) + backupPx;
        const cap = portCapacity(port, project.signal).capacityPx;
        return {
          port,
          outputs,
          usedPx: used,
          backupPx,
          capacityPx: cap,
          utilisation: cap > 0 ? used / cap : 0,
        };
      });

    const usedPx = ports.reduce((n, p) => n + p.usedPx, 0);
    const backupPx = ports
      .filter((p) => p.backupFor && p.backupFor.processorId !== proc.id)
      .reduce((n, p) => n + p.backupPx, 0);
    const capacityPx = processorCapacity(spec, project.signal);
    out.push({
      processor: proc,
      spec,
      ports,
      trunks,
      usedPx,
      backupPx,
      capacityPx,
      utilisation: capacityPx > 0 ? (usedPx + backupPx) / capacityPx : 0,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export function validateWiring(
  project: Project,
  loads: ProcessorLoad[],
  cabinetSpec: SpecLookup,
): Issue[] {
  const issues: Issue[] = [];

  // Every cabinet on at most one port, and ideally on one.
  const seen = new Map<string, string[]>();
  for (const chain of project.chains) {
    for (const id of chain.cabinetIds) {
      const list = seen.get(id) ?? [];
      list.push(chain.id);
      seen.set(id, list);
    }
  }

  const doubled = [...seen.entries()].filter(([, chains]) => chains.length > 1);
  if (doubled.length) {
    issues.push({
      severity: 'error',
      code: 'double-patched',
      message: `${doubled.length} cabinet(s) are patched to more than one port.`,
      refs: doubled.map(([id]) => id),
    });
  }

  const unpatched = project.cabinets.filter((c) => !seen.has(c.id));
  if (unpatched.length) {
    issues.push({
      severity: 'warning',
      code: 'unpatched',
      message: `${unpatched.length} cabinet(s) are not patched to any port — they will be dark.`,
      refs: unpatched.map((c) => c.id),
    });
  }

  const orphaned = [...seen.keys()].filter(
    (id) => !project.cabinets.some((c) => c.id === id),
  );
  if (orphaned.length) {
    issues.push({
      severity: 'error',
      code: 'orphan-patch',
      message: `${orphaned.length} chain entr(ies) point at cabinets that no longer exist.`,
      refs: orphaned,
    });
  }

  for (const load of loads) {
    for (const port of load.ports) {
      if (port.usedPx > port.capacityPx) {
        issues.push({
          severity: 'error',
          code: 'port-over-capacity',
          message: `${load.processor.name} ${port.port.label} is over capacity: ${port.usedPx.toLocaleString()} px on a ${port.capacityPx.toLocaleString()} px port (${Math.round(port.utilisation * 100)}%). Max frame rate at this load is ${port.maxFrameRateHz.toFixed(1)} Hz.`,
          refs: port.chain ? [port.chain.id] : [],
        });
      } else if (port.utilisation > 0.9) {
        issues.push({
          severity: 'warning',
          code: 'port-tight',
          message: `${load.processor.name} ${port.port.label} is at ${Math.round(port.utilisation * 100)}% — under 10% headroom.`,
          refs: port.chain ? [port.chain.id] : [],
        });
      }
    }

    for (const trunk of load.trunks) {
      if (trunk.usedPx > trunk.capacityPx) {
        issues.push({
          severity: 'error',
          code: 'trunk-over-capacity',
          message: `${load.processor.name} ${trunk.port.label} is over capacity: its ${trunk.port.breakout!.model} outputs carry ${trunk.usedPx.toLocaleString()} px between them${trunk.backupPx ? ` (${trunk.backupPx.toLocaleString()} px of that as backups)` : ''} on a ${trunk.capacityPx.toLocaleString()} px trunk (${Math.round(trunk.utilisation * 100)}%). Each output has room; the trunk does not.`,
          refs: trunk.outputs.flatMap((p) => (p.chain ? [p.chain.id] : [])),
        });
      }
    }

    if (load.usedPx > load.capacityPx) {
      issues.push({
        severity: 'error',
        code: 'processor-over-capacity',
        message: `${load.processor.name} (${load.spec.model}) is over its device capacity: ${load.usedPx.toLocaleString()} px of ${load.capacityPx.toLocaleString()} px. The ports have room but the device does not.`,
        refs: [load.processor.id],
      });
    } else if (load.usedPx + load.backupPx > load.capacityPx) {
      issues.push({
        severity: 'error',
        code: 'processor-backup-over-capacity',
        message: `${load.processor.name} (${load.spec.model}) could not take over the chains it backs up: its own ${load.usedPx.toLocaleString()} px plus ${load.backupPx.toLocaleString()} px of backups is more than its ${load.capacityPx.toLocaleString()} px.`,
        refs: [load.processor.id],
      });
    }
  }

  issues.push(...validateBackups(project, loads));

  // A chain must name an output that exists. A file saved before breakout boxes were
  // modelled has chains patched to the trunk itself (`out1-opt1`), which is not
  // something a cabinet can plug into — and the pixels on it are not counted anywhere.
  for (const chain of project.chains) {
    const load = loads.find((l) => l.processor.id === chain.processorId);
    if (!load || load.ports.some((p) => p.port.id === chain.portId)) continue;
    const trunk = load.spec.ports.find((p) => p.id === chain.portId);
    issues.push({
      severity: 'error',
      code: 'no-such-output',
      message: trunk?.breakout
        ? `A chain is patched to ${load.processor.name} ${trunk.label}, a trunk to a ${trunk.breakout.model} — cabinets run from the box's outputs, not the trunk. Re-run auto-wire.`
        : `A chain is patched to ${chain.portId} on ${load.processor.name}, which has no such output. Re-run auto-wire.`,
      refs: [chain.id],
    });
  }

  // Input signal has to be able to carry the wall.
  for (const load of loads) {
    const best = load.spec.inputs.reduce<{ w: number; h: number } | null>(
      (acc, i) =>
        !acc || i.maxWidthPx * i.maxHeightPx > acc.w * acc.h
          ? { w: i.maxWidthPx, h: i.maxHeightPx }
          : acc,
      null,
    );
    if (best && load.usedPx > best.w * best.h) {
      issues.push({
        severity: 'warning',
        code: 'input-too-small',
        message: `${load.processor.name} is carrying ${load.usedPx.toLocaleString()} px but its largest input is ${best.w}x${best.h} (${(best.w * best.h).toLocaleString()} px). You will need more than one input, or a lower-resolution feed scaled up.`,
        refs: [load.processor.id],
      });
    }
    const tooFast = load.spec.inputs.every((i) => i.maxFps < project.signal.frameRateHz);
    if (load.spec.inputs.length && tooFast) {
      issues.push({
        severity: 'error',
        code: 'input-fps',
        message: `${load.processor.name} has no input that accepts ${project.signal.frameRateHz} Hz.`,
        refs: [load.processor.id],
      });
    }
  }

  // Chains that jump around the wall cost cable and are usually a mistake.
  const cabinetById = new Map(project.cabinets.map((c) => [c.id, c]));
  for (const chain of project.chains) {
    const jumps = countDiscontinuities(chain, cabinetById, cabinetSpec);
    if (jumps > 0) {
      issues.push({
        severity: 'info',
        code: 'chain-jumps',
        message: `Chain on ${chain.portId} makes ${jumps} non-adjacent jump(s) — check the cable lengths.`,
        refs: [chain.id],
      });
    }
  }

  return issues;
}

/** Where a chain runs from, as a tech would say it: "MX40 Pro 1 ETH 3". */
export function outputName(loads: ProcessorLoad[], processorId: string, portId: string): string {
  const load = loads.find((l) => l.processor.id === processorId);
  const port = load?.ports.find((p) => p.port.id === portId);
  return load && port ? `${load.processor.name} ${port.port.label}` : portId;
}

/** Every check on `Chain.backup`. See "Backup ports" at the top of this file. */
function validateBackups(project: Project, loads: ProcessorLoad[]): Issue[] {
  const issues: Issue[] = [];
  const flaggedNone = new Set<string>();

  for (const chain of project.chains) {
    const b = chain.backup;
    if (!b) continue;
    const from = outputName(loads, chain.processorId, chain.portId);
    const load = loads.find((l) => l.processor.id === b.processorId);
    const port = load?.ports.find((p) => p.port.id === b.portId);

    if (!load || !port) {
      issues.push({
        severity: 'error',
        code: 'backup-no-such-output',
        message: `The backup for ${from} names an output that does not exist any more. Pick another, or take the backup off.`,
        refs: [...chain.cabinetIds],
      });
      continue;
    }
    const to = `${load.processor.name} ${port.port.label}`;

    if (b.processorId === chain.processorId && b.portId === chain.portId) {
      issues.push({
        severity: 'error',
        code: 'backup-same-port',
        message: `${from} is set as its own backup.`,
        refs: [...chain.cabinetIds],
      });
      continue;
    }
    if (port.chain) {
      issues.push({
        severity: 'error',
        code: 'backup-port-in-use',
        message: `${to} is the backup for ${from} and also carries ${port.cabinets.length} cabinet(s) of its own. A backup port can do one or the other.`,
        refs: [...chain.cabinetIds],
      });
    }
    if (port.backupFor && port.backupFor.id !== chain.id) {
      issues.push({
        severity: 'error',
        code: 'backup-port-shared',
        message: `${to} is set as the backup for more than one chain. It can close one loop.`,
        refs: [...chain.cabinetIds],
      });
    } else if (port.backupPx > port.capacityPx) {
      issues.push({
        severity: 'error',
        code: 'backup-over-capacity',
        message: `${to} cannot back up ${from}: the chain is ${port.backupPx.toLocaleString()} px and that output carries ${port.capacityPx.toLocaleString()} px.`,
        refs: [...chain.cabinetIds],
      });
    }
    for (const l of [load, loads.find((x) => x.processor.id === chain.processorId)]) {
      if (l && l.spec.redundancy === 'none' && !flaggedNone.has(l.processor.id)) {
        flaggedNone.add(l.processor.id);
        issues.push({
          severity: 'warning',
          code: 'backup-not-listed',
          message: `${l.processor.name} (${l.spec.model}) is recorded as having no backup mode. Check its manual before relying on a backup port.`,
          refs: [l.processor.id],
        });
      }
    }
  }
  return issues;
}

/**
 * The outputs a chain could take as its backup: nothing patched to them, and not
 * already somebody else's backup. Its own port is left out.
 */
export function backupCandidates(loads: ProcessorLoad[], chain: Chain): PortLoad[] {
  return loads.flatMap((l) =>
    l.ports.filter(
      (p) =>
        !p.chain &&
        (!p.backupFor || p.backupFor.id === chain.id) &&
        !(l.processor.id === chain.processorId && p.port.id === chain.portId),
    ),
  );
}

/** Count steps in a chain where consecutive cabinets do not touch. */
function countDiscontinuities(
  chain: Chain,
  cabinetById: Map<string, CabinetInstance>,
  cabinetSpec: SpecLookup,
): number {
  let jumps = 0;
  for (let i = 1; i < chain.cabinetIds.length; i++) {
    const a = cabinetById.get(chain.cabinetIds[i - 1]);
    const b = cabinetById.get(chain.cabinetIds[i]);
    if (!a || !b) continue;
    const sa = cabinetSpec(a.specId);
    const sb = cabinetSpec(b.specId);
    if (!sa || !sb) continue;
    const touchesX =
      Math.abs(a.xMm + sa.widthMm - b.xMm) < 1 ||
      Math.abs(b.xMm + sb.widthMm - a.xMm) < 1;
    const touchesY =
      Math.abs(a.yMm + sa.heightMm - b.yMm) < 1 ||
      Math.abs(b.yMm + sb.heightMm - a.yMm) < 1;
    const sameRow = Math.abs(a.yMm - b.yMm) < 1;
    const sameCol = Math.abs(a.xMm - b.xMm) < 1;
    const adjacent = (touchesX && sameRow) || (touchesY && sameCol);
    if (!adjacent) jumps++;
  }
  return jumps;
}

// ---------------------------------------------------------------------------
// Auto-wiring
// ---------------------------------------------------------------------------

export type WirePattern = 'serpentine-v' | 'serpentine-h' | 'column' | 'row';

export interface AutoWireOptions {
  pattern: WirePattern;
  /** Stop filling a port at this utilisation, leaving headroom. 0.85 = 15% spare. */
  fillTo: number;
  /** Only wire cabinets that are not already patched. */
  skipPatched: boolean;
}

export const DEFAULT_AUTOWIRE: AutoWireOptions = {
  pattern: 'serpentine-v',
  fillTo: 0.9,
  skipPatched: false,
};

/**
 * Order cabinets for wiring.
 *
 * `serpentine-v` runs down a column, then up the next — the standard way to hang
 * a wall, because it keeps the cable run short and the loop closes near the start.
 * `serpentine-h` is the same left-right. `column`/`row` reset to the same edge each
 * time, which costs more cable but is easier to fault-find.
 */
export function orderCabinets(
  cabinets: { inst: CabinetInstance; spec: CabinetSpec }[],
  pattern: WirePattern,
): { inst: CabinetInstance; spec: CabinetSpec }[] {
  const TOL = 1;
  const key = (v: number) => Math.round(v / TOL);

  if (pattern === 'serpentine-v' || pattern === 'column') {
    const cols = new Map<number, typeof cabinets>();
    for (const c of cabinets) {
      const k = key(c.inst.xMm);
      if (!cols.has(k)) cols.set(k, []);
      cols.get(k)!.push(c);
    }
    const sortedKeys = [...cols.keys()].sort((a, b) => a - b);
    const out: typeof cabinets = [];
    sortedKeys.forEach((k, i) => {
      const col = cols.get(k)!.sort((a, b) => a.inst.yMm - b.inst.yMm);
      const flip = pattern === 'serpentine-v' && i % 2 === 1;
      out.push(...(flip ? col.reverse() : col));
    });
    return out;
  }

  const rows = new Map<number, typeof cabinets>();
  for (const c of cabinets) {
    const k = key(c.inst.yMm);
    if (!rows.has(k)) rows.set(k, []);
    rows.get(k)!.push(c);
  }
  const sortedKeys = [...rows.keys()].sort((a, b) => a - b);
  const out: typeof cabinets = [];
  sortedKeys.forEach((k, i) => {
    const row = rows.get(k)!.sort((a, b) => a.inst.xMm - b.inst.xMm);
    const flip = pattern === 'serpentine-h' && i % 2 === 1;
    out.push(...(flip ? row.reverse() : row));
  });
  return out;
}

export interface AutoWireResult {
  chains: Chain[];
  /** Cabinets that would not fit on the available ports. */
  unassigned: string[];
  notes: string[];
}

/**
 * Fill the available ports in order, walking the wall in the chosen pattern.
 *
 * Deliberately simple and predictable rather than optimal: a tech has to be able
 * to look at the result and see why each cabinet went where it did. It fills each
 * port to `fillTo` of capacity and moves on. It does not try to balance ports.
 */
export function autoWire(
  project: Project,
  cabinetSpec: SpecLookup,
  processorSpec: (id: string) => ProcessorSpec | undefined,
  options: AutoWireOptions,
  idFactory: () => string,
): AutoWireResult {
  const notes: string[] = [];

  const alreadyPatched = new Set(
    options.skipPatched ? project.chains.flatMap((c) => c.cabinetIds) : [],
  );

  const placed = project.cabinets
    .filter((c) => !alreadyPatched.has(c.id))
    .map((inst) => ({ inst, spec: cabinetSpec(inst.specId) }))
    .filter((r): r is { inst: CabinetInstance; spec: CabinetSpec } => !!r.spec);

  const queue = orderCabinets(placed, options.pattern);

  const slots: {
    proc: ProcessorInstance;
    spec: ProcessorSpec;
    port: PortSpec;
    trunk?: PortSpec;
  }[] = [];
  for (const proc of project.processors) {
    const spec = processorSpec(proc.specId);
    if (!spec) continue;
    for (const { port, trunk } of outputLinks(spec)) {
      // A kept chain's port is taken, and so is the port that closes its loop.
      const taken =
        options.skipPatched &&
        project.chains.some(
          (c) =>
            (c.processorId === proc.id && c.portId === port.id) ||
            sameOutput(c.backup, proc.id, port.id),
        );
      if (!taken) slots.push({ proc, spec, port, trunk });
    }
  }

  // What each trunk has left, filled to the same limit as its outputs. Outputs already
  // patched (skipPatched) are charged against it first.
  const trunkLeft = new Map<string, number>();
  const trunkKey = (procId: string, trunk: PortSpec) => `${procId}\u0000${trunk.id}`;
  for (const proc of project.processors) {
    const spec = processorSpec(proc.specId);
    for (const trunk of spec?.ports.filter((p) => p.breakout) ?? []) {
      const kept = alreadyPatched.size
        ? project.chains
            .filter((c) => c.processorId === proc.id && c.portId.startsWith(`${trunk.id}/`))
            .flatMap((c) => c.cabinetIds)
            .reduce((n, id) => {
              const inst = project.cabinets.find((c) => c.id === id);
              const cs = inst ? cabinetSpec(inst.specId) : undefined;
              return n + (cs ? cabinetPixels(cs) : 0);
            }, 0)
        : 0;
      const cap = Math.floor(portCapacity(trunk, project.signal).capacityPx * options.fillTo);
      trunkLeft.set(trunkKey(proc.id, trunk), cap - kept);
    }
  }

  if (!slots.length) {
    return {
      chains: [],
      unassigned: queue.map((c) => c.inst.id),
      notes: ['No processor ports available — add a processor first.'],
    };
  }

  const chains: Chain[] = [];
  const trunkFull = new Set<string>();
  let cursor = 0;

  for (const slot of slots) {
    if (cursor >= queue.length) break;
    const key = slot.trunk ? trunkKey(slot.proc.id, slot.trunk) : undefined;
    const portCap = Math.floor(
      portCapacity(slot.port, project.signal).capacityPx * options.fillTo,
    );
    const cap = key ? Math.min(portCap, trunkLeft.get(key) ?? 0) : portCap;
    const ids: string[] = [];
    let used = 0;
    while (cursor < queue.length) {
      const next = queue[cursor];
      const px = cabinetPixels(next.spec);
      if (used + px > cap) break;
      ids.push(next.inst.id);
      used += px;
      cursor++;
    }
    if (key) trunkLeft.set(key, (trunkLeft.get(key) ?? 0) - used);
    if (ids.length) {
      chains.push({
        id: idFactory(),
        processorId: slot.proc.id,
        portId: slot.port.id,
        cabinetIds: ids,
      });
    } else if (cursor < queue.length && key && cap < portCap) {
      // Said once per trunk: every output after this one is out of trunk too.
      if (!trunkFull.has(key)) {
        trunkFull.add(key);
        notes.push(
          `${slot.proc.name} ${slot.trunk!.label} ran out of trunk before its ${slot.trunk!.breakout!.model} ran out of outputs — the rest of its outputs were left empty.`,
        );
      }
    } else if (cursor < queue.length) {
      notes.push(
        `${slot.proc.name} ${slot.port.label} was skipped — the next cabinet alone (${cabinetPixels(queue[cursor].spec).toLocaleString()} px) exceeds the ${Math.round(options.fillTo * 100)}% fill limit of ${cap.toLocaleString()} px.`,
      );
    }
  }

  const unassigned = queue.slice(cursor).map((c) => c.inst.id);
  if (unassigned.length) {
    notes.push(
      `${unassigned.length} cabinet(s) did not fit on the available ports. Add another processor, raise the fill limit, or drop the bit depth / frame rate.`,
    );
  }

  return { chains, unassigned, notes };
}

/** Colour for a chain in the wiring view — stable, derived from index. */
export function chainColour(index: number): string {
  const palette = [
    '#4fc3f7', '#ffb74d', '#81c784', '#e57373', '#ba68c8',
    '#4db6ac', '#fff176', '#f06292', '#9575cd', '#a1887f',
    '#64b5f6', '#ffd54f', '#aed581', '#ff8a65', '#7986cb',
  ];
  return palette[index % palette.length];
}

/** Per-signal-format summary used in the header and the PDF. */
export function systemSummary(loads: ProcessorLoad[], signal: SignalFormat) {
  const usedPx = loads.reduce((n, l) => n + l.usedPx, 0);
  const capacityPx = loads.reduce((n, l) => n + l.capacityPx, 0);
  const portCount = loads.reduce((n, l) => n + l.ports.length, 0);
  const portsUsed = loads.reduce(
(n, l) => n + l.ports.filter((p) => p.usedPx > 0 || p.backupFor).length,
    0,
  );
  return {
    usedPx,
    capacityPx,
    utilisation: capacityPx > 0 ? usedPx / capacityPx : 0,
    portCount,
    portsUsed,
    signal,
  };
}
