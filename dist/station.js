import { connect } from "mqtt";
import { clientSuffix } from "./cloud.js";
import { decodeFrame, portSwitch, publishEnvelope, realtimeTrigger, statusRequest, } from "./protocol.js";
/** One MQTT session for every Prime on the account. */
export class StationLink {
    log;
    onChange;
    client = null;
    live = new Map();
    statusTimer = null;
    realtimeTimer = null;
    material = null;
    pollMs = 45_000;
    constructor(log, onChange) {
        this.log = log;
        this.onChange = onChange;
    }
    snapshot(sn) {
        return { ...(this.live.get(sn)?.ports ?? {}) };
    }
    async start(material, devices, pollSeconds = 45) {
        this.material = material;
        this.pollMs = Math.min(300, Math.max(15, pollSeconds)) * 1000;
        for (const device of devices) {
            if (!this.live.has(device.sn))
                this.live.set(device.sn, { device, ports: {} });
            else
                this.live.get(device.sn).device = device;
        }
        for (const sn of [...this.live.keys()]) {
            if (!devices.some((device) => device.sn === sn))
                this.live.delete(sn);
        }
        this.stopClient();
        const client = connect(`mqtts://${material.endpoint}:8883`, {
            clientId: `${material.thingName}_${clientSuffix()}`,
            cert: material.certificatePem,
            key: material.privateKey,
            ca: material.rootCa || undefined,
            protocolVersion: 4,
            reconnectPeriod: 5_000,
            connectTimeout: 20_000,
            rejectUnauthorized: true,
        });
        this.client = client;
        client.on("connect", () => {
            this.log.info("Prime cloud connected.");
            for (const device of devices) {
                const topic = `dt/${material.appName}/${device.pn}/${device.sn}/#`;
                client.subscribe(topic, { qos: 1 }, (error) => {
                    if (error)
                        this.log.error("Prime subscribe failed for %s.", device.sn.slice(-4));
                });
            }
            this.refresh();
        });
        client.on("message", (topic, payload) => {
            this.ingest(topic, payload);
        });
        client.on("error", (error) => {
            this.log.error("Prime cloud connection failed: %s", error.message);
        });
        client.on("reconnect", () => {
            this.log.debug("Prime cloud reconnecting.");
        });
        this.armTimers();
    }
    async setPort(sn, key, on) {
        const station = this.live.get(sn);
        const material = this.material;
        if (!station || !material || !this.client)
            throw new Error("Prime is not connected.");
        const hex = portSwitch(station.device.pn, key, on);
        if (!hex)
            throw new Error("That port cannot be switched.");
        station.ports[key] = { ...(station.ports[key] ?? { on: null, powerW: null, inUse: false }), on };
        this.publish(station.device, hex);
        this.onChange(sn);
    }
    stop() {
        if (this.statusTimer)
            clearInterval(this.statusTimer);
        if (this.realtimeTimer)
            clearInterval(this.realtimeTimer);
        this.statusTimer = null;
        this.realtimeTimer = null;
        this.stopClient();
    }
    armTimers() {
        if (this.statusTimer)
            clearInterval(this.statusTimer);
        if (this.realtimeTimer)
            clearInterval(this.realtimeTimer);
        this.statusTimer = setInterval(() => this.refresh(), this.pollMs);
        this.realtimeTimer = setInterval(() => this.trigger(), 15_000);
    }
    refresh() {
        for (const station of this.live.values())
            this.publish(station.device, statusRequest());
        this.trigger();
    }
    trigger() {
        for (const station of this.live.values())
            this.publish(station.device, realtimeTrigger());
    }
    publish(device, hex) {
        const material = this.material;
        const client = this.client;
        if (!material || !client)
            return;
        const message = publishEnvelope({
            appName: material.appName,
            userId: material.userId,
            certificateId: material.certificateId,
            pn: device.pn,
            sn: device.sn,
            accountId: device.ownerUserId || material.userId,
            hex,
        });
        const topic = `cmd/${material.appName}/${device.pn}/${device.sn}/req`;
        client.publish(topic, message, { qos: 1 });
    }
    ingest(topic, payload) {
        const parts = topic.split("/");
        const pn = (parts[2] ?? "");
        const sn = parts[3] ?? "";
        if ((pn !== "A91B2" && pn !== "A2345") || !sn)
            return;
        const hex = payloadHex(payload);
        if (!hex)
            return;
        const updates = decodeFrame(pn, hex);
        if (updates.length === 0)
            return;
        const station = this.live.get(sn);
        if (!station)
            return;
        applyUpdates(station, updates);
        this.onChange(sn);
    }
    stopClient() {
        const client = this.client;
        this.client = null;
        if (!client)
            return;
        client.removeAllListeners();
        client.end(true);
    }
}
function applyUpdates(station, updates) {
    for (const update of updates) {
        const current = station.ports[update.key] ?? { on: null, powerW: null, inUse: false };
        station.ports[update.key] = {
            on: update.on !== undefined ? update.on : current.on,
            powerW: update.powerW !== undefined ? update.powerW : current.powerW,
            inUse: update.inUse !== undefined ? update.inUse : current.inUse,
        };
    }
}
function payloadHex(payload) {
    const text = payload.toString("utf8");
    try {
        const message = JSON.parse(text);
        const inner = typeof message.payload === "string" ? JSON.parse(message.payload) : null;
        const data = inner && typeof inner.data === "string" ? inner.data : null;
        if (!data)
            return null;
        return Buffer.from(data, "base64");
    }
    catch {
        if (payload.length > 9 && payload[0] === 0xff && payload[1] === 0x09)
            return payload;
        return null;
    }
}
//# sourceMappingURL=station.js.map