/** Anker Solix binary frames for the Prime charging station and charger. */

export type Model = "A91B2" | "A2345";

export interface PortDef {
  key: string;
  label: string;
  /** 0207 a2 selector. Absent when the port has no relay. */
  select?: number;
  switchable: boolean;
}

export interface PortReading {
  on: boolean | null;
  powerW: number | null;
  inUse: boolean;
}

export interface PortUpdate {
  key: string;
  on?: boolean;
  powerW?: number;
  inUse?: boolean;
}

const GENERIC = new Set(["", "anker", "prime", "station", "charger", "anker prime", "prime station", "the station", "the charger"]);

/** Tile title. Generic words become Prime Station so outlet captions are not the tile name. */
export function spokenStripName(configured: string | undefined): string {
  const raw = (configured ?? "").trim();
  if (GENERIC.has(raw.toLowerCase())) return "Prime Station";
  return raw.slice(0, 40);
}

/** Outlets that can be switched, in grid order. USB-A on the station has no relay. */
export function portsFor(model: Model): PortDef[] {
  if (model === "A2345") {
    return [
      { key: "usbc_1", label: "USB-C 1", select: 0, switchable: true },
      { key: "usbc_2", label: "USB-C 2", select: 1, switchable: true },
      { key: "usbc_3", label: "USB-C 3", select: 2, switchable: true },
      { key: "usbc_4", label: "USB-C 4", select: 3, switchable: true },
      { key: "usba", label: "USB-A", select: 4, switchable: true },
    ];
  }
  return [
    { key: "usbc_1", label: "USB-C 1", select: 2, switchable: true },
    { key: "usbc_2", label: "USB-C 2", select: 3, switchable: true },
    { key: "usbc_3", label: "USB-C 3", select: 4, switchable: true },
    { key: "usbc_4", label: "USB-C 4", select: 5, switchable: true },
    { key: "ac_1", label: "AC 1", select: 0, switchable: true },
    { key: "ac_2", label: "AC 2", select: 1, switchable: true },
  ];
}

const SWITCH_TAGS: Record<Model, Record<string, string>> = {
  A91B2: { aa: "ac_1", ab: "ac_2", b0: "usbc_1", b1: "usbc_2", b2: "usbc_3", b3: "usbc_4" },
  A2345: { aa: "usbc_1", ab: "usbc_2", ac: "usbc_3", ad: "usbc_4", ae: "usba" },
};

const METER_0A: Record<string, string> = {
  a4: "usbc_1",
  a5: "usbc_2",
  a6: "usbc_3",
  a7: "usbc_4",
  a8: "usba_1",
  a9: "usba_2",
};

const METER_0303: Record<string, string> = {
  a2: "usbc_1",
  a3: "usbc_2",
  a4: "usbc_3",
  a5: "usbc_4",
  a6: "usba_1",
  a7: "usba_2",
};

const SELECT: Record<Model, Record<number, string>> = {
  A91B2: { 0: "ac_1", 1: "ac_2", 2: "usbc_1", 3: "usbc_2", 4: "usbc_3", 5: "usbc_4" },
  A2345: { 0: "usbc_1", 1: "usbc_2", 2: "usbc_3", 3: "usbc_4", 4: "usba" },
};

interface Field {
  type: number | null;
  value: Buffer;
}

export function statusRequest(): Buffer {
  return frame("0200", [pattern(), timestamp()]);
}

export function realtimeTrigger(): Buffer {
  return frame("020b", [pattern(), timestamp()]);
}

export function portSwitch(model: Model, key: string, on: boolean): Buffer | null {
  const port = portsFor(model).find((item) => item.key === key);
  if (!port || port.select === undefined) return null;
  return frame("0207", [pattern(), ui(0xa2, port.select), ui(0xa3, on ? 1 : 0), timestamp()]);
}

export function publishEnvelope(input: {
  appName: string;
  userId: string;
  certificateId: string;
  pn: string;
  sn: string;
  accountId: string;
  hex: Buffer;
  now?: number;
}): string {
  const inner = JSON.stringify({
    device_sn: input.sn,
    account_id: input.accountId,
    data: input.hex.toString("base64"),
  });
  return JSON.stringify({
    head: {
      version: "1.0.0.1",
      client_id: `android-${input.appName}-${input.userId}-${input.certificateId}`,
      sess_id: "1234-5678",
      msg_seq: 1,
      seed: 1,
      timestamp: Math.floor((input.now ?? Date.now()) / 1000),
      cmd_status: 2,
      cmd: 17,
      sign_code: 1,
      device_pn: input.pn,
      device_sn: input.sn,
    },
    payload: inner,
  });
}

export function decodeFrame(model: Model, buf: Buffer): PortUpdate[] {
  const parsed = parseFrame(buf);
  if (!parsed) return [];
  const updates = new Map<string, PortUpdate>();
  const touch = (key: string): PortUpdate => {
    const current = updates.get(key) ?? { key };
    updates.set(key, current);
    return current;
  };

  if (parsed.msgType === "0302") {
    const select = byte(parsed.fields.a2);
    const state = byte(parsed.fields.a3);
    const key = select === null ? undefined : SELECT[model][select];
    if (key && state !== null && state !== 0xff) touch(key).on = state === 1;
    return [...updates.values()];
  }

  const meters = parsed.msgType === "0303" ? METER_0303 : parsed.msgType === "0a00" ? METER_0A : null;
  if (meters) {
    for (const [tag, key] of Object.entries(meters)) {
      const field = parsed.fields[tag];
      if (!field) continue;
      const reading = metrics(field.value);
      const target = model === "A2345" && key.startsWith("usba") ? "usba" : key;
      if (model === "A91B2" && key.startsWith("usba")) continue;
      const slot = touch(target);
      if (reading.powerW !== null) {
        slot.powerW = Math.max(slot.powerW ?? 0, reading.powerW);
        slot.inUse = (slot.powerW ?? 0) > 0.5 || reading.status === 1 || reading.status === 2;
      } else if (reading.status !== null) {
        slot.inUse = reading.status > 0;
      }
    }
  }

  if (parsed.msgType === "0a00") {
    for (const [tag, key] of Object.entries(SWITCH_TAGS[model])) {
      const field = parsed.fields[tag];
      const state = field ? byte(field) : null;
      if (state === null || state === 0xff) continue;
      touch(key).on = state === 1;
    }
  }

  return [...updates.values()];
}

export function parseFrame(buf: Buffer): { msgType: string; fields: Record<string, Field> } | null {
  if (buf.length < 9 || buf[0] !== 0xff || buf[1] !== 0x09) return null;
  const declared = buf.readUInt16LE(2);
  let offset = 9;
  const next = buf[9];
  if (buf.length > 9 && (next === undefined || next < 0xa0)) offset = 10;
  const msgType = buf.subarray(7, 9).toString("hex");
  const fields: Record<string, Field> = {};
  const end = Math.min(buf.length, declared > 9 ? declared : buf.length);
  while (offset + 2 <= end) {
    const tag = buf[offset];
    const len = buf[offset + 1];
    if (tag === undefined || len === undefined || offset + 2 + len > end) break;
    const data = buf.subarray(offset + 2, offset + 2 + len);
    let type: number | null = null;
    let value = data;
    if (len > 1 && data[0] !== undefined && data[0] < 0x10) {
      type = data[0];
      value = data.subarray(1);
    }
    fields[(tag ?? 0).toString(16).padStart(2, "0")] = { type, value: Buffer.from(value) };
    offset += 2 + len;
  }
  return { msgType, fields };
}

function pattern(): Buffer {
  return Buffer.from([0xa1, 0x01, 0x22]);
}

function ui(tag: number, value: number): Buffer {
  return Buffer.from([tag, 0x02, 0x01, value & 0xff]);
}

function timestamp(now = Date.now()): Buffer {
  const body = Buffer.alloc(4);
  body.writeUInt32LE(Math.floor(now / 1000) >>> 0, 0);
  return Buffer.concat([Buffer.from([0xfe, 0x05, 0x03]), body]);
}

function frame(msgType: string, parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(9);
  header[0] = 0xff;
  header[1] = 0x09;
  header[4] = 0x03;
  header[5] = 0x00;
  header[6] = 0x0f;
  header[7] = Number.parseInt(msgType.slice(0, 2), 16);
  header[8] = Number.parseInt(msgType.slice(2, 4), 16);
  header.writeUInt16LE(header.length + body.length, 2);
  return Buffer.concat([header, body]);
}

function byte(field: Field | undefined): number | null {
  if (!field || field.value.length < 1) return null;
  return field.value[0] ?? null;
}

function sile(value: Buffer, offset: number): number | null {
  if (offset + 2 > value.length) return null;
  return value.readInt16LE(offset);
}

function metrics(value: Buffer): { status: number | null; powerW: number | null } {
  const status = value.length > 0 ? (value[0] ?? null) : null;
  const power = sile(value, 5);
  return { status, powerW: power === null ? null : power * 0.01 };
}
