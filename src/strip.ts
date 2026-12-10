import type { Characteristic, CharacteristicValue, Logging, PlatformAccessory, Service, WithUUID } from "homebridge";

import type { Model, PortDef, PortReading } from "./protocol.js";
import { portsFor } from "./protocol.js";

export interface StripPlatform {
  Service: typeof Service;
  Characteristic: typeof Characteristic;
  log: Logging;
  setPort: (sn: string, key: string, on: boolean) => Promise<void>;
}

export interface StripSnapshot {
  ports: Record<string, PortReading | undefined>;
}

const HOLD_MS = 8_000;

/** One power strip. Each controllable port is an outlet with its own name. */
export class StripAccessory {
  private readonly ports: PortDef[];
  private readonly outlets = new Map<string, Service>();
  private snapshot: StripSnapshot = { ports: {} };
  private readonly holdUntil = new Map<string, number>();
  private readonly optimistic = new Map<string, boolean>();

  constructor(
    private readonly platform: StripPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly device: { sn: string; pn: Model },
  ) {
    const { Characteristic, Service } = platform;
    this.ports = portsFor(device.pn);
    const info = accessory.getService(Service.AccessoryInformation);
    write(info, Characteristic.Manufacturer, "Anker");
    write(info, Characteristic.Model, device.pn === "A2345" ? "Prime Charger" : "Prime Charging Station");
    write(info, Characteristic.SerialNumber, device.sn.slice(0, 64) || "prime");
    seed(info, Characteristic.Name, accessory.displayName);
    seed(info, Characteristic.ConfiguredName, accessory.displayName);
    strip(accessory, [Service.Switch.UUID, Service.Television.UUID]);

    const labels =
      accessory.getService(Service.ServiceLabel) ?? accessory.addService(Service.ServiceLabel, "Ports", "labels");
    write(labels, Characteristic.ServiceLabelNamespace, Characteristic.ServiceLabelNamespace.ARABIC_NUMERALS);

    this.ports.forEach((port, index) => {
      this.outlets.set(port.key, this.bind(port, index + 1));
    });
    const known = new Set(this.ports.map((port) => port.key));
    for (const service of [...accessory.services]) {
      if (service.UUID === Service.Outlet.UUID && service.subtype && !known.has(service.subtype)) {
        accessory.removeService(service);
      }
    }
    this.outlets.values().next().value?.setPrimaryService(true);
    this.push();
  }

  apply(snapshot: StripSnapshot): void {
    this.snapshot = snapshot;
    this.push();
  }

  private bind(port: PortDef, index: number): Service {
    const { Characteristic, Service } = this.platform;
    const outlet =
      findService(this.accessory, Service.Outlet.UUID, port.key) ??
      this.accessory.addService(Service.Outlet, port.label, port.key);
    outlet.displayName = port.label;
    if (!outlet.testCharacteristic(Characteristic.ConfiguredName)) {
      outlet.addOptionalCharacteristic(Characteristic.ConfiguredName);
    }
    if (!outlet.testCharacteristic(Characteristic.ServiceLabelIndex)) {
      outlet.addOptionalCharacteristic(Characteristic.ServiceLabelIndex);
    }
    seed(outlet, Characteristic.Name, port.label);
    seed(outlet, Characteristic.ConfiguredName, port.label);
    this.followName(outlet, port.label);
    write(outlet, Characteristic.ServiceLabelIndex, index);
    outlet.getCharacteristic(Characteristic.OutletInUse).onGet(() => this.reading(port.key).inUse);
    outlet
      .getCharacteristic(Characteristic.On)
      .onGet(() => this.shown(port.key))
      .onSet((value: CharacteristicValue) => {
        const on = value === true;
        this.optimistic.set(port.key, on);
        this.holdUntil.set(port.key, Date.now() + HOLD_MS);
        setTimeout(() => this.push(), 0);
        void this.platform.setPort(this.device.sn, port.key, on).catch((error: unknown) => {
          this.holdUntil.delete(port.key);
          this.platform.log.error("Prime port %s failed: %s", port.label, error instanceof Error ? error.message : "unknown");
          setTimeout(() => this.push(), 0);
        });
      });
    return outlet;
  }

  private followName(outlet: Service, fallback: string): void {
    const { Characteristic } = this.platform;
    const configured = outlet.getCharacteristic(Characteristic.ConfiguredName);
    const chosen = labelOf(configured.value, fallback);
    outlet.displayName = chosen;
    if (outlet.getCharacteristic(Characteristic.Name).value !== chosen) write(outlet, Characteristic.Name, chosen);
    configured.onSet((value: CharacteristicValue) => {
      const name = labelOf(value, fallback);
      outlet.displayName = name;
      write(outlet, Characteristic.Name, name);
    });
  }

  private reading(key: string): PortReading {
    return this.snapshot.ports[key] ?? { on: null, powerW: null, inUse: false };
  }

  private shown(key: string): boolean {
    if ((this.holdUntil.get(key) ?? 0) > Date.now()) return this.optimistic.get(key) ?? false;
    return this.reading(key).on ?? false;
  }

  private push(): void {
    const { Characteristic } = this.platform;
    for (const port of this.ports) {
      const outlet = this.outlets.get(port.key);
      if (!outlet) continue;
      write(outlet, Characteristic.On, this.shown(port.key));
      write(outlet, Characteristic.OutletInUse, this.reading(port.key).inUse);
    }
  }
}

function labelOf(value: unknown, fallback: string): string {
  const name = String(value ?? "").trim();
  return (name || fallback).slice(0, 64);
}

function seed(
  service: Service | undefined,
  characteristic: WithUUID<new () => Characteristic>,
  value: CharacteristicValue,
): void {
  if (!service) return;
  let current: unknown;
  try {
    current = service.getCharacteristic(characteristic).value;
  } catch {
    service.addOptionalCharacteristic(characteristic);
    current = undefined;
  }
  if (current === null || current === undefined || current === "") write(service, characteristic, value);
}

function write(
  service: Service | undefined,
  characteristic: WithUUID<new () => Characteristic>,
  value: CharacteristicValue,
): void {
  try {
    service?.updateCharacteristic(characteristic, value);
  } catch {
    // A display update must not block the port command.
  }
}

function findService(accessory: PlatformAccessory, uuid: string, subtype: string): Service | undefined {
  return accessory.services.find((service) => service.UUID === uuid && service.subtype === subtype);
}

function strip(accessory: PlatformAccessory, uuids: string[]): void {
  for (const service of [...accessory.services]) {
    if (uuids.includes(service.UUID)) accessory.removeService(service);
  }
}
