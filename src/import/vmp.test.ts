/**
 * VMP .nprj importer tests.
 *
 * The fixture is synthetic, built here in the shape documented in
 * docs/novastar-vmp-format.md. The real sample file the format was worked out from is
 * not committed, so nothing below depends on it.
 */

import { describe, expect, it } from 'vitest';
import { PROCESSOR_LIBRARY as processorLibrary } from '../data/processors';
import {
  decodeCabinetId,
  describeImport,
  importNprj,
  parseJsonLossless,
  readNprj,
} from './vmp';
import { ZipArchive } from './zip';

// --- a tiny zip writer, test-only -------------------------------------------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (const x of b) c = CRC_TABLE[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRaw(b: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([b as BlobPart]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

async function makeZip(files: Record<string, string | Uint8Array>, deflate = true) {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = typeof content === 'string' ? enc.encode(content) : content;
    const body = deflate ? await deflateRaw(data) : data;
    const nameBytes = enc.encode(name);
    const crc = crc32(data);

    const local = new Uint8Array(30 + nameBytes.length + body.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, deflate ? 8 : 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(body, 30 + nameBytes.length);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, deflate ? 8 : 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);

    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const cdSize = centrals.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdSize + 22);
  let p = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}

// --- the synthetic VMP project ----------------------------------------------

/** cabinetID per the Unico layout: MAC tail << 32 | slot << 24 | port << 16 | card. */
function cabinetId(macTail: number, slot: number, port: number, card: number): string {
  return (
    (BigInt(macTail) << 32n) |
    (BigInt(slot) << 24n) |
    (BigInt(port) << 16n) |
    BigInt(card)
  ).toString();
}

interface Cab {
  port: number;
  card: number;
  connect: number;
  x: number;
  y: number;
  w?: number;
  h?: number;
  angle?: number;
}

/**
 * screenConfig.json as text. IDs are written as bare integer literals, exactly as VMP
 * writes them — JSON.stringify of a Number could not express them.
 */
function screenConfig(macTail: number, slot: number, cabs: Cab[], canvasPos = { x: 4040, y: 0 }) {
  const cabinets = cabs
    .map(
      (c) =>
        `{"cabinetID":${cabinetId(macTail, slot, c.port, c.card)},"connectID":${c.connect},` +
        `"outputID":2048,"pageID":0,"position":{"x":${c.x},"y":${c.y}},` +
        `"size":{"width":${c.w ?? 192},"height":${c.h ?? 192}},"angle":${c.angle ?? 0},"lockStatus":false}`,
    )
    .join(',');
  return (
    `{"screens":[{"screenID":"{bed25068-0000-0000-0000-000000000000}","screenName":"Synthetic Screen",` +
    `"position":{"x":0,"y":0},"canvases":[{"canvasID":2048,"outputCardId":${slot},"outputCardModeId":5141,` +
    `"size":{"width":3840,"height":2160},"position":{"x":${canvasPos.x},"y":${canvasPos.y}},` +
    `"cabinets":[${cabinets}]}]}],"CanvasSizeInfo":[],"screenGroups":[]}`
  );
}

function device(i: number, typeName: string, modelId: number) {
  const ip = `192.168.0.${10 + i}`;
  return `
    <Device isBakcup="false" slaveMac="" masterMac="">
      <DeviceDataFilePath>${ip}_project_</DeviceDataFilePath>
      <ProejctName>Synthetic &amp; Test</ProejctName>
      <Screens><Screen name="Synthetic Screen"/></Screens>
      <DeviceName>${typeName}_${i + 1}</DeviceName>
      <DeviceKey>127.0.0.1@1000${i + 1}</DeviceKey>
      <DeviceIp>${ip}</DeviceIp>
      <DeviceMAC>00:11:22:33:38:${(0x11 + i).toString(16)}</DeviceMAC>
      <DeviceModelID>${modelId}</DeviceModelID>
      <DeviceTypeName>${typeName}</DeviceTypeName>
    </Device>`;
}

function checkXml(devices: string[]) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<ProjectConfig ProjectVersion="1" ProjectId="x" ProjectName="Synthetic &amp; Test" VMPVersion="V1.5.1" IsOnlineProject="false">
  <Devices DeviceNumber="${devices.length}">${devices.join('')}</Devices>
</ProjectConfig>`;
}

async function deviceZip(config: string) {
  return makeZip({
    'controller3.1/usrconfig/rvcardConfig.json': '{}',
    'controller3.1/usrconfig/screenConfig.json': config,
    'rvCardData/singleCabinetConfig.json': '[]',
  });
}

/**
 * Device 1 (MX40 Pro, MAC tail 33:38:11, slot 8): two columns of 192 px cabinets,
 * column 0 on port byte 0 and column 1 on port byte 1, listed out of order.
 * Device 2: declared, empty — as in the real sample.
 */
async function syntheticProject() {
  const cabs: Cab[] = [
    // port 0, sending order bottom-to-top, listed shuffled
    { port: 0, card: 2, connect: 2, x: 0, y: 0 },
    { port: 0, card: 0, connect: 0, x: 0, y: 384 },
    { port: 0, card: 1, connect: 1, x: 0, y: 192 },
    // port 1, top-to-bottom
    { port: 1, card: 0, connect: 0, x: 192, y: 0 },
    { port: 1, card: 1, connect: 1, x: 192, y: 192 },
    { port: 1, card: 2, connect: 2, x: 192, y: 384 },
  ];
  return makeZip({
    'check.xml': checkXml([device(0, 'MX40 Pro', 5141), device(1, 'MX40 Pro', 5141)]),
    'XCenterFile.zip': await makeZip({ 'projectDocData.json': '{}' }),
    '192.168.0.10_project_': await deviceZip(screenConfig(0x333811, 8, cabs)),
    '192.168.0.11_project_': await deviceZip(screenConfig(0x333812, 8, [])),
  });
}

const options = { pitchMm: 2.5, processorSpecs: processorLibrary };

// --- tests ------------------------------------------------------------------

describe('zip reader', () => {
  it('reads stored and deflated entries', async () => {
    for (const deflate of [false, true]) {
      const zip = new ZipArchive(await makeZip({ 'a.txt': 'hello', 'b/c.json': '{"x":1}' }, deflate));
      expect(zip.entries.map((e) => e.name)).toEqual(['a.txt', 'b/c.json']);
      expect(await zip.readText('a.txt')).toBe('hello');
      expect(await zip.readText('b/c.json')).toBe('{"x":1}');
    }
  });

  it('rejects something that is not a zip', () => {
    expect(() => new ZipArchive(new TextEncoder().encode('not a zip at all, sorry'))).toThrow(/not a zip/);
  });
});

describe('cabinetID', () => {
  it('decodes the Unico layout, including the sample\'s first cabinet', () => {
    // 0x0033381108000000 — the first cabinet of the real VMP V1.5.1 sample.
    expect(decodeCabinetId('14416869612060672')).toEqual({
      macTail: '33:38:11',
      slot: 8,
      port: 0,
      card: 0,
    });
    expect(decodeCabinetId(cabinetId(0xabcdef, 3, 5, 0x1234))).toEqual({
      macTail: 'ab:cd:ef',
      slot: 3,
      port: 5,
      card: 0x1234,
    });
  });

  it('keeps IDs above 2^53 exact instead of letting JSON.parse round them', () => {
    const text = '{"a":[14416869612060673,14416869612060672],"s":"14416869612060673","n":1.5e3}';
    // Plain JSON.parse collapses the two neighbouring IDs into one value.
    const naive = JSON.parse(text) as { a: number[] };
    expect(naive.a[0]).toBe(naive.a[1]);

    const safe = parseJsonLossless(text) as { a: string[]; s: string; n: number };
    expect(safe.a).toEqual(['14416869612060673', '14416869612060672']);
    expect(safe.s).toBe('14416869612060673');
    expect(safe.n).toBe(1500);
  });
});

describe('readNprj', () => {
  it('reads the manifest and every device', async () => {
    const nprj = await readNprj(await syntheticProject());
    expect(nprj.projectName).toBe('Synthetic & Test');
    expect(nprj.vmpVersion).toBe('V1.5.1');
    expect(nprj.devices.map((d) => [d.name, d.typeName, d.ip])).toEqual([
      ['MX40 Pro_1', 'MX40 Pro', '192.168.0.10'],
      ['MX40 Pro_2', 'MX40 Pro', '192.168.0.11'],
    ]);
    const cabs = nprj.devices[0].screens[0].canvases[0].cabinets;
    expect(cabs).toHaveLength(6);
    // Screen-space: canvas position (4040, 0) is added.
    expect(cabs[0]).toMatchObject({ xPx: 4040, yPx: 0, widthPx: 192, heightPx: 192 });
    expect(new Set(cabs.map((c) => c.cabinetId)).size).toBe(6);
  });

  it('refuses a zip that is not a VMP project', async () => {
    await expect(readNprj(await makeZip({ 'readme.txt': 'hi' }))).rejects.toThrow(/Not a VMP project/);
  });
});

describe('importNprj', () => {
  it('loads cabinets, positions, sizes, processor and ports', async () => {
    const { project, report } = await importNprj(await syntheticProject(), options);

    expect(project.schema).toBe('pixel-peeker/1');
    expect(project.name).toBe('Synthetic & Test');
    expect(project.cabinets).toHaveLength(6);

    // One custom spec: 192 px at 2.5 mm = 480 mm, flagged unverified.
    expect(project.customCabinets).toHaveLength(1);
    expect(project.customCabinets[0]).toMatchObject({
      pixelsX: 192,
      pixelsY: 192,
      widthMm: 480,
      heightMm: 480,
      pixelPitchMm: 2.5,
      verified: false,
    });

    // Normalised to the origin, in millimetres.
    const xs = [...new Set(project.cabinets.map((c) => c.xMm))].sort((a, b) => a - b);
    const ys = [...new Set(project.cabinets.map((c) => c.yMm))].sort((a, b) => a - b);
    expect(xs).toEqual([0, 480]);
    expect(ys).toEqual([0, 480, 960]);
    expect(project.canvas).toMatchObject({ widthMm: 960, heightMm: 1440 });

    // The device with cabinets maps to the library MX40 Pro; the empty one is skipped.
    expect(project.processors).toEqual([
      { id: 'vmp-proc-1', specId: 'novastar-mx40-pro', name: 'MX40 Pro_1' },
    ]);
    expect(report.emptyDevices).toEqual(['MX40 Pro_2']);

    // Port byte 0 -> ETH 1, byte 1 -> ETH 2; chains in connectID order.
    expect(project.chains.map((c) => c.portId)).toEqual(['eth1', 'eth2']);
    const pos = (id: string) => {
      const c = project.cabinets.find((k) => k.id === id)!;
      return [c.xMm, c.yMm];
    };
    expect(project.chains[0].cabinetIds.map(pos)).toEqual([
      [0, 960],
      [0, 480],
      [0, 0],
    ]);
    expect(project.chains[1].cabinetIds.map(pos)).toEqual([
      [480, 0],
      [480, 480],
      [480, 960],
    ]);

    expect(report.devices[0].portsUsed).toEqual([1, 2]);
    expect(report.warnings).toEqual([]);
  });

  it('says the port mapping is unconfirmed, in the project and the report', async () => {
    const { project, report } = await importNprj(await syntheticProject(), options);
    expect(project.notes).toMatch(/UNCONFIRMED/);
    expect(report.portHypothesis).toMatch(/more than one\s+port/);
    expect(describeImport(report)).toMatch(/UNCONFIRMED/);
  });

  it('imports cabinets on an unknown device unpatched, with a warning', async () => {
    const data = await makeZip({
      'check.xml': checkXml([device(0, 'Imaginary 9000', 1)]),
      '192.168.0.10_project_': await deviceZip(
        screenConfig(0x333811, 1, [{ port: 0, card: 0, connect: 0, x: 0, y: 0 }]),
      ),
    });
    const { project, report } = await importNprj(data, options);
    expect(project.cabinets).toHaveLength(1);
    expect(project.processors).toEqual([]);
    expect(project.chains).toEqual([]);
    expect(report.warnings.join('\n')).toMatch(/Imaginary 9000.*not in the processor library/);
  });

  it('flags a MAC tail that does not match the device, and odd rotations', async () => {
    const data = await makeZip({
      'check.xml': checkXml([device(0, 'MX40 Pro', 5141)]),
      '192.168.0.10_project_': await deviceZip(
        screenConfig(0x999999, 8, [
          { port: 0, card: 0, connect: 0, x: 0, y: 0, angle: 90 },
          { port: 0, card: 1, connect: 1, x: 192, y: 0, angle: 180 },
        ]),
      ),
    });
    const { project, report } = await importNprj(data, options);
    const w = report.warnings.join('\n');
    expect(w).toMatch(/MAC tail 99:99:99/);
    expect(w).toMatch(/rotated 90°/);
    expect(project.cabinets.map((c) => c.rotation)).toEqual([0, 180]);
  });

  it('leaves cabinets whose port byte exceeds the processor unpatched', async () => {
    const data = await makeZip({
      'check.xml': checkXml([device(0, 'MX40 Pro', 5141)]),
      '192.168.0.10_project_': await deviceZip(
        screenConfig(0x333811, 8, [{ port: 40, card: 0, connect: 0, x: 0, y: 0 }]),
      ),
    });
    const { project, report } = await importNprj(data, options);
    expect(project.chains).toEqual([]);
    expect(report.warnings.join('\n')).toMatch(/port index 40.*20 ports/);
  });

  it('rejects a non-positive pitch', async () => {
    await expect(importNprj(await syntheticProject(), { ...options, pitchMm: 0 })).rejects.toThrow(
      /pitch/,
    );
  });
});
