import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AnkerApiError, AnkerCloud } from "./cloud.js";
import { spokenStripName } from "./protocol.js";
import { PLATFORM_NAME, PLUGIN_NAME } from "./settings.js";
import { StationLink } from "./station.js";
import { StripAccessory } from "./strip.js";
export class AnkerPrimePlatform {
    log;
    api;
    Service;
    Characteristic;
    cloud;
    link;
    cached = new Map();
    strips = new Map();
    config;
    retry = null;
    constructor(log, config, api) {
        this.log = log;
        this.api = api;
        this.Service = api.hap.Service;
        this.Characteristic = api.hap.Characteristic;
        this.config = config;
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
            if (this.retry)
                clearTimeout(this.retry);
            this.link.stop();
        });
    }
    configureAccessory(accessory) {
        this.cached.set(accessory.UUID, accessory);
    }
    async discover() {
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
            this.log.info("Prime station%s: %s.", devices.length === 1 ? "" : "s", devices.map((device) => `${device.pn} ${device.sn.slice(-4)}`).join(", "));
            this.publish(devices);
            const mqtt = await this.cloud.mqttInfo();
            await this.link.start(mqtt, devices, Number(this.config.pollInterval) || 45);
        }
        catch (error) {
            const message = error instanceof AnkerApiError || error instanceof Error ? error.message : "unknown";
            this.log.error("Anker Prime sign-in failed: %s", message);
            const wait = 120_000;
            this.log.warn("Retrying in %ss.", Math.round(wait / 1000));
            if (this.retry)
                clearTimeout(this.retry);
            this.retry = setTimeout(() => {
                void this.discover();
            }, wait);
        }
    }
    pick(found) {
        return selectStations(found, this.config.serial, this.config.stripName);
    }
    publish(devices) {
        const title = spokenStripName(this.config.stripName);
        const suffix = devices.length > 1;
        const keep = new Set();
        for (const device of devices) {
            const name = suffix ? `${title} ${device.sn.slice(-4)}` : title;
            const uuid = this.api.hap.uuid.generate(`anker-prime:${device.sn}`);
            keep.add(uuid);
            let accessory = this.cached.get(uuid);
            if (!accessory) {
                accessory = new this.api.platformAccessory(name, uuid, this.api.hap.Categories.OUTLET);
                accessory.context = { sn: device.sn, pn: device.pn };
                this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
                this.cached.set(uuid, accessory);
            }
            const context = accessory.context;
            const changed = accessory.displayName !== name || context.pn !== device.pn;
            accessory.displayName = name;
            context.sn = device.sn;
            context.pn = device.pn;
            if (accessory.category !== this.api.hap.Categories.OUTLET)
                accessory.category = this.api.hap.Categories.OUTLET;
            if (changed)
                this.api.updatePlatformAccessories([accessory]);
            const strip = new StripAccessory(this, accessory, device);
            this.strips.set(device.sn, strip);
            strip.apply({ ports: this.link.snapshot(device.sn) });
        }
        for (const [uuid, accessory] of this.cached) {
            if (keep.has(uuid))
                continue;
            this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
            this.cached.delete(uuid);
        }
    }
    setPort(sn, key, on) {
        return this.link.setPort(sn, key, on);
    }
}
/** Empty means every station. A string or a list limits the account to those serials. */
export function selectStations(found, serial, stripName) {
    const wanted = serialList(serial);
    if (wanted.length === 0)
        return found;
    return wanted.map((sn) => {
        return (found.find((device) => device.sn === sn) ?? {
            sn,
            pn: "A91B2",
            name: spokenStripName(stripName),
        });
    });
}
function serialList(serial) {
    const raw = Array.isArray(serial) ? serial : typeof serial === "string" ? serial.split(",") : [];
    const seen = new Set();
    const list = [];
    for (const item of raw) {
        const sn = String(item).trim();
        if (!sn || seen.has(sn))
            continue;
        seen.add(sn);
        list.push(sn);
    }
    return list;
}
function sessionPath(api) {
    return join(api.user.storagePath(), "anker-prime-session.json");
}
function readSession(api) {
    try {
        const parsed = JSON.parse(readFileSync(sessionPath(api), "utf8"));
        if (!parsed?.authToken || !parsed.userId)
            return null;
        return parsed;
    }
    catch {
        return null;
    }
}
function writeSession(api, session) {
    if (!session)
        return;
    try {
        writeFileSync(sessionPath(api), JSON.stringify(session), { mode: 0o600 });
    }
    catch {
        // The next sign-in will fetch a new token.
    }
}
//# sourceMappingURL=platform.js.map