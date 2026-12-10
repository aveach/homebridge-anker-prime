import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from "homebridge";

import { AnkerApiError, AnkerCloud, type SessionCache, type StationDevice } from "./cloud.js";
import { spokenStripName, type Model } from "./protocol.js";
import { PLATFORM_NAME, PLUGIN_NAME } from "./settings.js";
import { StationLink } from "./station.js";
import { StripAccessory } from "./strip.js";

interface PrimeConfig extends PlatformConfig {
  email?: string;
  password?: string;
  country?: string;
  timezone?: string;
  stripName?: string;
  serial?: string | string[];
  pollInterval?: number;
}

interface Cached {
  sn: string;
  pn: Model;
}

export class AnkerPrimePlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;
  private readonly cloud: AnkerCloud;
  private readonly link: StationLink;
  private readonly cached = new Map<string, PlatformAccessory>();
  private readonly strips = new Map<string, StripAccessory>();
  private readonly config: PrimeConfig;
  private retry: ReturnType<typeof setTimeout> | null = null;

  constructor(
    public readonly log: Logging,
    config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.config = config as PrimeConfig;
    this.cloud = new AnkerCloud({
      email: this.config.email ?? "",
      password: this.config.password ?? "",
      country: (this.config.country ?? "US").trim().toUpperCase(),
      timezone: this.config.timezone?.trim() || "America/Los_Angeles",
    });
    this.cloud.restore(readSession(api));
    this.link = new StationLink(log, (sn) => this.strips.get(sn)?.apply({ ports: this.link.snapshot(sn) }));
    this.api.on("didFinishLaunching", () => {
      void this.discover();
    });
    this.api.on("shutdown", () => {
      if (this.retry) clearTimeout(this.retry);
      this.link.stop();
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory);
  }

  private async discover(): Promise<void> {
    const email = this.config.email?.trim() ?? "";
    const password = this.config.password ?? "";
    if (!email || !password) {
      this.log.error("Anker Prime needs the email and password from the Anker app.");
      return;
    }
    try {
      const found = await this.cloud.stations();
      writeSession(this.api, this.cloud.currentSession());
      const devices = this.pick(found);
      if (devices.length === 0) {
        this.log.error("No Prime charging station on this Anker account. Bind it in the Anker app, or set the serial.");
        return;
      }
      this.log.info(
        "Prime station%s: %s.",
        devices.length === 1 ? "" : "s",
        devices.map((device) => `${device.pn} ${device.sn.slice(-4)}`).join(", "),
      );
      this.publish(devices);
      const mqtt = await this.cloud.mqttInfo();
      await this.link.start(mqtt, devices, Number(this.config.pollInterval) || 45);
    } catch (error) {
      const message = error instanceof AnkerApiError || error instanceof Error ? error.message : "unknown";
      this.log.error("Anker Prime sign-in failed: %s", message);
      const wait = 120_000;
      this.log.warn("Retrying in %ss.", Math.round(wait / 1000));
      if (this.retry) clearTimeout(this.retry);
      this.retry = setTimeout(() => {
        void this.discover();
      }, wait);
    }
  }

  private pick(found: StationDevice[]): StationDevice[] {
    return selectStations(found, this.config.serial, this.config.stripName);
  }

  private publish(devices: StationDevice[]): void {
    const title = spokenStripName(this.config.stripName);
    const suffix = devices.length > 1;
    const keep = new Set<string>();
    for (const device of devices) {
      const name = suffix ? `${title} ${device.sn.slice(-4)}` : title;
      const uuid = this.api.hap.uuid.generate(`anker-prime:${device.sn}`);
      keep.add(uuid);
      let accessory = this.cached.get(uuid);
      if (!accessory) {
        accessory = new this.api.platformAccessory(name, uuid, this.api.hap.Categories.OUTLET);
        accessory.context = { sn: device.sn, pn: device.pn } satisfies Cached;
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.cached.set(uuid, accessory);
      }
      const context = accessory.context as Cached;
      const changed = accessory.displayName !== name || context.pn !== device.pn;
      accessory.displayName = name;
      context.sn = device.sn;
      context.pn = device.pn;
      if (accessory.category !== this.api.hap.Categories.OUTLET) accessory.category = this.api.hap.Categories.OUTLET;
      if (changed) this.api.updatePlatformAccessories([accessory]);
      const strip = new StripAccessory(this, accessory, device);
      this.strips.set(device.sn, strip);
      strip.apply({ ports: this.link.snapshot(device.sn) });
    }
    for (const [uuid, accessory] of this.cached) {
      if (keep.has(uuid)) continue;
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.cached.delete(uuid);
    }
  }

  setPort(sn: string, key: string, on: boolean): Promise<void> {
    return this.link.setPort(sn, key, on);
  }
}

/** Empty means every station. A string or a list limits the account to those serials. */
export function selectStations(
  found: StationDevice[],
  serial: string | string[] | undefined,
  stripName: string | undefined,
): StationDevice[] {
  const wanted = serialList(serial);
  if (wanted.length === 0) return found;
  return wanted.map((sn) => {
    return (
      found.find((device) => device.sn === sn) ?? {
        sn,
        pn: "A91B2" as Model,
        name: spokenStripName(stripName),
      }
    );
  });
}

function serialList(serial: string | string[] | undefined): string[] {
  const raw = Array.isArray(serial) ? serial : typeof serial === "string" ? serial.split(",") : [];
  const seen = new Set<string>();
  const list: string[] = [];
  for (const item of raw) {
    const sn = String(item).trim();
    if (!sn || seen.has(sn)) continue;
    seen.add(sn);
    list.push(sn);
  }
  return list;
}

function sessionPath(api: API): string {
  return join(api.user.storagePath(), "anker-prime-session.json");
}

function readSession(api: API): SessionCache | null {
  try {
    const parsed = JSON.parse(readFileSync(sessionPath(api), "utf8")) as SessionCache;
    if (!parsed?.authToken || !parsed.userId) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeSession(api: API, session: SessionCache | null): void {
  if (!session) return;
  try {
    writeFileSync(sessionPath(api), JSON.stringify(session), { mode: 0o600 });
  } catch {
    // The next sign-in will fetch a new token.
  }
}
