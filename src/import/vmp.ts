/**
 * Pixel Peeker — NovaStar VMP project (`.nprj`) importer. READ-ONLY.
 *
 * Loads an existing VMP wall as a Pixel Peeker project: cabinets, their positions and
 * sizes, the processor each is on, and the Ethernet port. The container and the JSON
 * inside it are documented in docs/novastar-vmp-format.md; read that before changing
 * anything here.
 *
 * ############################################################################
 * # THE PORT IS A HYPOTHESIS.                                                #
 * #                                                                          #
 * # NovaStar's Unico REST packs a cabinet ID as                              #
 * #   MAC[3..5] << 32 | slot << 24 | port << 16 | card                       #
 * # and the one VMP sample we have fits that layout. This importer takes     #
 * # the Ethernet port from byte 5 on that basis, and the sending order from  #
 * # `connectID`. Neither has been checked against a project that uses more   #
 * # than one port. Every imported project says so in its notes and in the    #
 * # import report, and nothing here claims a hardware check.                 #
 * #                                                                          #
 * # This module never writes a .nprj. See src/export/novastar.ts for why.    #
 * ############################################################################
 *
 * VMP stores cabinet sizes in PIXELS only. Physical size is pixels × the pitch the user
 * gives at import, and the generated cabinet specs are flagged unverified.
 */

import type {
  CabinetInstance,
  CabinetSpec,
  Chain,
  ProcessorInstance,
  ProcessorSpec,
  Project,
} from '../domain/types';
import { ZipArchive } from './zip';

export const SCREEN_CONFIG_PATH = 'controller3.1/usrconfig/screenConfig.json';

export const PORT_HYPOTHESIS_NOTE =
  'Ethernet port is read from byte 5 of each cabinetID (the layout NovaStar Unico uses: ' +
  'MAC tail << 32 | slot << 24 | port << 16 | card) and sending order from connectID. ' +
  'This is UNCONFIRMED: it has not been checked against a VMP project with more than one ' +
  'port in use. Check the patch against VMP before relying on it.';

// ---------------------------------------------------------------------------
// cabinetID
// ---------------------------------------------------------------------------

export interface DecodedCabinetId {
  /** Low three octets of the owning device's MAC, as "33:38:11". */
  macTail: string;
  /** Byte 4 — matches the canvas's `outputCardId` in the sample. */
  slot: number;
  /** Byte 5 — the Ethernet port, 0-based. HYPOTHESIS, see the module header. */
  port: number;
  /** Bytes 6–7 — receiving-card index on the port. */
  card: number;
}

/** Decode a VMP cabinetID. Takes the decimal string, because the value exceeds 2^53. */
export function decodeCabinetId(id: string | bigint): DecodedCabinetId {
  const v = typeof id === 'bigint' ? id : BigInt(id);
  const byte = (shift: number) => Number((v >> BigInt(shift)) & 0xffn);
  return {
    macTail: [byte(48), byte(40), byte(32)]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(':'),
    slot: byte(24),
    port: byte(16),
    card: Number(v & 0xffffn),
  };
}

// ---------------------------------------------------------------------------
// Precision-safe JSON
// ---------------------------------------------------------------------------

/**
 * JSON.parse, except integers beyond Number.MAX_SAFE_INTEGER come back as decimal
 * strings instead of being silently rounded.
 *
 * This matters: a VMP cabinetID such as 14416869612060673 is above 2^53, where doubles
 * are spaced 2 apart, so plain JSON.parse turns neighbouring cabinets into the same ID.
 */
export function parseJsonLossless(text: string): unknown {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '-' || (ch >= '0' && ch <= '9')) {
      let j = i + 1;
      while (j < n && /[0-9eE.+-]/.test(text[j])) j++;
      const token = text.slice(i, j);
      const big = /^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token));
      out += big ? `"${token}"` : token;
      i = j;
    } else {
      out += ch;
      i++;
    }
  }
  return JSON.parse(out);
}

// ---------------------------------------------------------------------------
// Raw structure of a .nprj
// ---------------------------------------------------------------------------

export interface NprjCabinet {
  /** Decimal string — see parseJsonLossless. */
  cabinetId: string;
  decoded: DecodedCabinetId;
  connectId: number;
  outputId: number;
  /** Screen-space pixels: screen + canvas + cabinet position. */
  xPx: number;
  yPx: number;
  widthPx: number;
  heightPx: number;
  angle: number;
}

export interface NprjCanvas {
  canvasId: number;
  outputCardId?: number;
  cabinets: NprjCabinet[];
}

export interface NprjScreen {
  screenId: string;
  name: string;
  canvases: NprjCanvas[];
}

export interface NprjDevice {
  name: string;
  typeName: string;
  modelId?: number;
  ip?: string;
  mac?: string;
  dataFile: string;
  screens: NprjScreen[];
}

export interface NprjProject {
  projectName: string;
  vmpVersion?: string;
  devices: NprjDevice[];
  warnings: string[];
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function xmlTag(block: string, name: string): string | undefined {
  const m = block.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? xmlUnescape(m[1].trim()) : undefined;
}

function xmlAttr(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? xmlUnescape(m[1]) : undefined;
}

const num = (v: unknown, fallback = 0): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const pos = (v: unknown): { x: number; y: number } => {
  const o = (v ?? {}) as Record<string, unknown>;
  return { x: num(o.x), y: num(o.y) };
};

const size = (v: unknown): { width: number; height: number } => {
  const o = (v ?? {}) as Record<string, unknown>;
  return { width: num(o.width), height: num(o.height) };
};

/** Parse one device's screenConfig.json text into screens and cabinets. */
export function parseScreenConfig(text: string): NprjScreen[] {
  const doc = parseJsonLossless(text) as { screens?: unknown[] };
  const screens: NprjScreen[] = [];
  for (const rawScreen of doc.screens ?? []) {
    const s = rawScreen as Record<string, unknown>;
    const sp = pos(s.position);
    const canvases: NprjCanvas[] = [];
    for (const rawCanvas of (s.canvases as unknown[]) ?? []) {
      const c = rawCanvas as Record<string, unknown>;
      const cp = pos(c.position);
      const cabinets: NprjCabinet[] = [];
      for (const rawCab of (c.cabinets as unknown[]) ?? []) {
        const k = rawCab as Record<string, unknown>;
        const cabinetId = String(k.cabinetID);
        if (!/^\d+$/.test(cabinetId)) continue;
        const kp = pos(k.position);
        const ks = size(k.size);
        cabinets.push({
          cabinetId,
          decoded: decodeCabinetId(cabinetId),
          connectId: num(k.connectID),
          outputId: num(k.outputID),
          xPx: sp.x + cp.x + kp.x,
          yPx: sp.y + cp.y + kp.y,
          widthPx: ks.width,
          heightPx: ks.height,
          angle: num(k.angle),
        });
      }
      canvases.push({
        canvasId: num(c.canvasID),
        outputCardId: c.outputCardId === undefined ? undefined : num(c.outputCardId),
        cabinets,
      });
    }
    screens.push({
      screenId: String(s.screenID ?? ''),
      name: String(s.screenName ?? ''),
      canvases,
    });
  }
  return screens;
}

function findInner(zip: ZipArchive, path: string) {
  return zip.entries.find((e) => e.name === path || e.name.endsWith('/' + path));
}

/** Read a `.nprj` into its raw structure. Throws on anything that is not one. */
export async function readNprj(data: ArrayBuffer | Uint8Array): Promise<NprjProject> {
  let outer: ZipArchive;
  try {
    outer = new ZipArchive(data);
  } catch (e) {
    throw new Error(`Not a VMP project: ${(e as Error).message}`);
  }
  const warnings: string[] = [];

  let projectName = 'VMP project';
  let vmpVersion: string | undefined;
  type Declared = Omit<NprjDevice, 'screens'>;
  let declared: Declared[] = [];

  if (outer.has('check.xml')) {
    const xml = await outer.readText('check.xml');
    const head = xml.match(/<ProjectConfig\b[^>]*>/)?.[0] ?? '';
    projectName = xmlAttr(head, 'ProjectName') || projectName;
    vmpVersion = xmlAttr(head, 'VMPVersion');
    declared = [...xml.matchAll(/<Device\b[^>]*>([\s\S]*?)<\/Device>/g)].map((m) => {
      const b = m[1];
      const modelId = xmlTag(b, 'DeviceModelID');
      return {
        name: xmlTag(b, 'DeviceName') ?? '',
        typeName: xmlTag(b, 'DeviceTypeName') ?? '',
        modelId: modelId ? Number(modelId) : undefined,
        ip: xmlTag(b, 'DeviceIp'),
        mac: xmlTag(b, 'DeviceMAC'),
        dataFile: xmlTag(b, 'DeviceDataFilePath') ?? '',
      };
    });
  } else {
    warnings.push('No check.xml manifest: device names and models are unknown.');
  }

  // Devices the manifest did not declare, found by their per-device zip.
  for (const e of outer.entries) {
    if (e.name.endsWith('_project_') && !declared.some((d) => d.dataFile === e.name)) {
      declared.push({ name: e.name.replace(/_project_$/, ''), typeName: '', dataFile: e.name });
    }
  }
  if (!declared.length) {
    throw new Error('Not a VMP project: no device data found (expected <ip>_project_ entries).');
  }

  const devices: NprjDevice[] = [];
  for (const d of declared) {
    const entry = outer.find(d.dataFile);
    if (!entry) {
      warnings.push(`${d.name || d.dataFile}: device data file "${d.dataFile}" is missing.`);
      continue;
    }
    const inner = new ZipArchive(await outer.readEntry(entry));
    const sc = findInner(inner, SCREEN_CONFIG_PATH);
    if (!sc) {
      warnings.push(`${d.name || d.dataFile}: no ${SCREEN_CONFIG_PATH}.`);
      devices.push({ ...d, screens: [] });
      continue;
    }
    const text = new TextDecoder().decode(await inner.readEntry(sc));
    devices.push({ ...d, screens: parseScreenConfig(text) });
  }

  return { projectName, vmpVersion, devices, warnings };
}

// ---------------------------------------------------------------------------
// .nprj -> Pixel Peeker project
// ---------------------------------------------------------------------------

export interface VmpImportOptions {
  /** VMP stores pixels only. Physical size = pixels × this. */
  pitchMm: number;
  /** Processor library to match VMP device types against. */
  processorSpecs: ProcessorSpec[];
}

export interface VmpDeviceReport {
  name: string;
  typeName: string;
  ip?: string;
  processorSpecId: string | null;
  cabinets: number;
  /** 1-based port numbers in use, per the byte-5 hypothesis. */
  portsUsed: number[];
}

export interface VmpImportReport {
  projectName: string;
  vmpVersion?: string;
  cabinetCount: number;
  devices: VmpDeviceReport[];
  /** Devices declared in the project with no cabinets on them. */
  emptyDevices: string[];
  warnings: string[];
  portHypothesis: string;
}

export interface VmpImportResult {
  project: Project;
  report: VmpImportReport;
}

const normModel = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, '');

function matchProcessor(device: NprjDevice, specs: ProcessorSpec[]): ProcessorSpec | undefined {
  if (!device.typeName) return undefined;
  const want = normModel(device.typeName);
  return specs.find((s) => s.manufacturer === 'NovaStar' && normModel(s.model) === want);
}

const round = (v: number) => Math.round(v * 1000) / 1000;

export function nprjToProject(nprj: NprjProject, options: VmpImportOptions): VmpImportResult {
  const { pitchMm } = options;
  if (!(pitchMm > 0)) throw new Error('Pixel pitch must be a positive number of millimetres.');

  const warnings = [...nprj.warnings];
  const customCabinets = new Map<string, CabinetSpec>();
  const cabinets: CabinetInstance[] = [];
  const processors: ProcessorInstance[] = [];
  const chains: Chain[] = [];
  const devices: VmpDeviceReport[] = [];
  const emptyDevices: string[] = [];
  const usedIds = new Set<string>();

  const specFor = (w: number, h: number): string => {
    const id = `vmp-${w}x${h}-p${pitchMm}`;
    if (!customCabinets.has(id)) {
      customCabinets.set(id, {
        id,
        manufacturer: 'Custom',
        series: 'VMP import',
        model: `${w}×${h} px @ ${pitchMm} mm`,
        pixelPitchMm: pitchMm,
        widthMm: round(w * pitchMm),
        heightMm: round(h * pitchMm),
        depthMm: 0,
        pixelsX: w,
        pixelsY: h,
        weightKg: 0,
        powerMaxW: 0,
        powerAvgW: 0,
        verified: false,
        source:
          'Imported from a NovaStar VMP project. VMP records cabinet size in pixels only: ' +
          'the physical size is pixels × the pitch entered at import. Weight, depth and power are unknown (0).',
      });
    }
    return id;
  };

  // Every cabinet, in screen-space pixels, so the wall can be normalised to the origin.
  const all = nprj.devices.flatMap((d) =>
    d.screens.flatMap((s) => s.canvases.flatMap((c) => c.cabinets)),
  );
  const minX = all.length ? Math.min(...all.map((c) => c.xPx)) : 0;
  const minY = all.length ? Math.min(...all.map((c) => c.yPx)) : 0;

  let outputIdVaries = false;

  nprj.devices.forEach((device, di) => {
    const label = device.name || device.ip || device.dataFile;
    const placed: { cab: NprjCabinet; instId: string }[] = [];

    for (const screen of device.screens) {
      for (const canvas of screen.canvases) {
        for (const cab of canvas.cabinets) {
          if (cab.outputId !== canvas.canvasId) outputIdVaries = true;
          if (canvas.outputCardId !== undefined && cab.decoded.slot !== canvas.outputCardId) {
            warnings.push(
              `${label}: cabinet ${cab.cabinetId} has slot byte ${cab.decoded.slot} but the canvas's outputCardId is ${canvas.outputCardId}.`,
            );
          }
          if (device.mac) {
            const tail = device.mac.toLowerCase().split(/[:-]/).slice(3).join(':');
            if (tail && tail !== cab.decoded.macTail) {
              warnings.push(
                `${label}: cabinet ${cab.cabinetId} carries MAC tail ${cab.decoded.macTail}, but the device MAC is ${device.mac}.`,
              );
            }
          }
          if (cab.widthPx <= 0 || cab.heightPx <= 0) {
            warnings.push(`${label}: cabinet ${cab.cabinetId} has no size; skipped.`);
            continue;
          }
          let rotation: 0 | 180 = 0;
          if (cab.angle === 180) rotation = 180;
          else if (cab.angle !== 0) {
            warnings.push(
              `${label}: cabinet ${cab.cabinetId} is rotated ${cab.angle}°; Pixel Peeker only models 0° and 180°, imported at 0°.`,
            );
          }

          let instId = `vmp-${BigInt(cab.cabinetId).toString(16)}`;
          for (let k = 2; usedIds.has(instId); k++) instId = `vmp-${BigInt(cab.cabinetId).toString(16)}-${k}`;
          usedIds.add(instId);

          cabinets.push({
            id: instId,
            specId: specFor(cab.widthPx, cab.heightPx),
            xMm: round((cab.xPx - minX) * pitchMm),
            yMm: round((cab.yPx - minY) * pitchMm),
            rotation,
          });
          placed.push({ cab, instId });
        }
      }
    }

    if (!placed.length) {
      emptyDevices.push(label);
      return;
    }

    const spec = matchProcessor(device, options.processorSpecs);
    const report: VmpDeviceReport = {
      name: label,
      typeName: device.typeName,
      ip: device.ip,
      processorSpecId: spec?.id ?? null,
      cabinets: placed.length,
      portsUsed: [...new Set(placed.map((p) => p.cab.decoded.port + 1))].sort((a, b) => a - b),
    };
    devices.push(report);

    if (!spec) {
      warnings.push(
        `${label}: device type "${device.typeName || 'unknown'}" is not in the processor library; its ${placed.length} cabinet(s) are imported unpatched.`,
      );
      return;
    }

    const processorId = `vmp-proc-${di + 1}`;
    processors.push({ id: processorId, specId: spec.id, name: label });

    const byPort = new Map<number, typeof placed>();
    for (const p of placed) {
      const list = byPort.get(p.cab.decoded.port) ?? [];
      list.push(p);
      byPort.set(p.cab.decoded.port, list);
    }
    for (const [port, list] of [...byPort].sort((a, b) => a[0] - b[0])) {
      const portSpec = spec.ports[port];
      if (!portSpec) {
        warnings.push(
          `${label}: ${list.length} cabinet(s) decode to port index ${port}, but the ${spec.model} has ${spec.ports.length} ports; left unpatched.`,
        );
        continue;
      }
      list.sort((a, b) => a.cab.connectId - b.cab.connectId || a.cab.decoded.card - b.cab.decoded.card);
      chains.push({
        id: `${processorId}-${portSpec.id}`,
        processorId,
        portId: portSpec.id,
        cabinetIds: list.map((p) => p.instId),
      });
    }
  });

  if (outputIdVaries) {
    warnings.push(
      'outputID differs from canvasID on some cabinets. In the one sample studied it never did; it may encode the port. Compare the patch against VMP.',
    );
  }

  const specs = [...customCabinets.values()];
  const specById = new Map(specs.map((s) => [s.id, s]));
  let widthMm = 0;
  let heightMm = 0;
  for (const c of cabinets) {
    const s = specById.get(c.specId)!;
    widthMm = Math.max(widthMm, c.xMm + s.widthMm);
    heightMm = Math.max(heightMm, c.yMm + s.heightMm);
  }

  const screenName = nprj.devices.flatMap((d) => d.screens).find((s) => s.name)?.name;

  const project: Project = {
    schema: 'pixel-peeker/1',
    name: nprj.projectName,
    notes:
      `Imported from NovaStar VMP${nprj.vmpVersion ? ` ${nprj.vmpVersion}` : ''} project "${nprj.projectName}" ` +
      `at ${pitchMm} mm pitch. ${PORT_HYPOTHESIS_NOTE}`,
    canvas: {
      name: screenName || 'Main screen',
      widthMm: Math.ceil(widthMm) || 8000,
      heightMm: Math.ceil(heightMm) || 4500,
      snapMm: 1,
    },
    signal: { bitDepth: 8, frameRateHz: 60, ledRefreshHz: 3840 },
    cabinets,
    processors,
    chains,
    customCabinets: specs,
    customProcessors: [],
    customReceivers: [],
  };

  return {
    project,
    report: {
      projectName: nprj.projectName,
      vmpVersion: nprj.vmpVersion,
      cabinetCount: cabinets.length,
      devices,
      emptyDevices,
      warnings,
      portHypothesis: PORT_HYPOTHESIS_NOTE,
    },
  };
}

/** Read a `.nprj` and convert it in one step. */
export async function importNprj(
  data: ArrayBuffer | Uint8Array,
  options: VmpImportOptions,
): Promise<VmpImportResult> {
  return nprjToProject(await readNprj(data), options);
}

/** Plain-text summary of an import, for the confirmation shown after loading. */
export function describeImport(report: VmpImportReport): string {
  const lines = [
    `Imported "${report.projectName}"${report.vmpVersion ? ` (VMP ${report.vmpVersion})` : ''}: ${report.cabinetCount} cabinet(s).`,
  ];
  for (const d of report.devices) {
    lines.push(
      `• ${d.name} (${d.typeName || 'unknown type'}): ${d.cabinets} cabinet(s), ` +
        (d.processorSpecId ? `port(s) ${d.portsUsed.join(', ')}` : 'not in library, unpatched'),
    );
  }
  if (report.emptyDevices.length) {
    lines.push(`${report.emptyDevices.length} device(s) with no cabinets were skipped.`);
  }
  lines.push('', 'UNCONFIRMED: ' + report.portHypothesis);
  if (report.warnings.length) {
    lines.push('', 'Warnings:', ...report.warnings.slice(0, 8).map((w) => `• ${w}`));
    if (report.warnings.length > 8) lines.push(`…and ${report.warnings.length - 8} more.`);
  }
  return lines.join('\n');
}
