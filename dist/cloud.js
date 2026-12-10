import { createCipheriv, createECDH, createHash, randomBytes } from "node:crypto";
const SERVER_PUBLIC = Buffer.from("04c5c00c4f8d1197cc7c3167c52bf7acb054d722f0ef08dcd7e0883236e0d72a3868d9750cb47fa4619248f3d83f0f662671dadc6e2d31c2f41db0161651c7c076", "hex");
const COM = new Set(["US", "CA", "AU", "NZ", "HK", "IN", "MX", "BR", "ZA", "KR", "TW", "AR", "RU"]);
export class AnkerApiError extends Error {
    constructor(message) {
        super(message);
        this.name = "AnkerApiError";
    }
}
export function regionFor(country) {
    const code = country.trim().toUpperCase();
    if (COM.has(code))
        return { region: "com", base: "https://ankerpower-api.anker.com" };
    return { region: "eu", base: "https://ankerpower-api-eu.anker.com" };
}
export function extractStations(payload) {
    const found = new Map();
    const walk = (node, depth) => {
        if (depth > 12 || node == null)
            return;
        if (Array.isArray(node)) {
            for (const item of node)
                walk(item, depth + 1);
            return;
        }
        if (typeof node !== "object")
            return;
        const record = node;
        const sn = stringField(record, ["device_sn", "sn", "deviceSn"]);
        const pn = stringField(record, ["device_pn", "product_code", "pn", "device_model"]);
        if (sn && (pn === "A91B2" || pn === "A2345") && !found.has(sn)) {
            found.set(sn, {
                sn,
                pn,
                name: stringField(record, ["alias_name", "device_name", "name"]) || (pn === "A91B2" ? "Prime Station" : "Prime Charger"),
                ownerUserId: stringField(record, ["owner_user_id", "user_id"]),
            });
        }
        for (const value of Object.values(record))
            walk(value, depth + 1);
    };
    walk(payload, 0);
    return [...found.values()];
}
export class AnkerCloud {
    options;
    session = null;
    constructor(options) {
        this.options = options;
    }
    async stations() {
        await this.ensureAuth();
        const lists = await Promise.all([
            this.post("power_service/v1/app/get_relate_and_bind_devices", {}).catch(() => null),
            this.post("power_service/v1/site/list_user_devices", {}).catch(() => null),
        ]);
        const merged = new Map();
        for (const list of lists) {
            for (const device of extractStations(list))
                merged.set(device.sn, device);
        }
        return [...merged.values()];
    }
    async mqttInfo() {
        await this.ensureAuth();
        const data = asRecord(await this.post("app/devicemanage/get_user_mqtt_info", {}));
        const userId = String(data.user_id ?? this.session?.userId ?? "");
        const material = {
            userId,
            appName: String(data.app_name ?? "anker_power"),
            thingName: String(data.thing_name ?? ""),
            certificateId: String(data.certificate_id ?? ""),
            certificatePem: String(data.certificate_pem ?? ""),
            privateKey: String(data.private_key ?? ""),
            endpoint: String(data.endpoint_addr ?? ""),
            rootCa: String(data.aws_root_ca1_pem ?? ""),
        };
        if (!material.endpoint || !material.certificatePem || !material.privateKey || !material.thingName) {
            throw new AnkerApiError("Anker did not return an MQTT certificate.");
        }
        return material;
    }
    restore(cache) {
        if (!cache)
            return;
        if (cache.email !== this.options.email || cache.country !== this.options.country.trim().toUpperCase())
            return;
        if (cache.expiresAt * 1000 < this.now() + 60_000)
            return;
        this.session = cache;
    }
    currentSession() {
        return this.session;
    }
    async ensureAuth() {
        if (this.session && this.session.expiresAt * 1000 > this.now() + 60_000)
            return;
        const { base } = regionFor(this.options.country);
        const ecdh = createECDH("prime256v1");
        ecdh.generateKeys();
        const shared = ecdh.computeSecret(SERVER_PUBLIC);
        const body = {
            ab: this.options.country.trim().toUpperCase(),
            client_secret_info: { public_key: ecdh.getPublicKey("hex", "uncompressed") },
            enc: 0,
            email: this.options.email.trim(),
            password: encryptPassword(this.options.password, shared),
            time_zone: offsetMs(this.options.timezone, this.now()),
            transaction: String(this.now()),
        };
        const data = asRecord(await this.request(base, "passport/login", body, this.baseHeaders()));
        const token = String(data.auth_token ?? "");
        const userId = String(data.user_id ?? "");
        if (!token || !userId)
            throw new AnkerApiError("Anker login did not return a token.");
        const expires = Number(data.token_expires_at ?? 0);
        this.session = {
            email: this.options.email.trim(),
            country: this.options.country.trim().toUpperCase(),
            authToken: token,
            userId,
            gtoken: createHash("md5").update(userId).digest("hex"),
            expiresAt: Number.isFinite(expires) && expires > 0 ? expires : Math.floor(this.now() / 1000) + 6 * 24 * 3600,
            nickName: String(data.nick_name ?? ""),
        };
    }
    async post(path, body) {
        const session = this.session;
        if (!session)
            throw new AnkerApiError("Not signed in.");
        const { base } = regionFor(this.options.country);
        return this.request(base, path, body, {
            ...this.baseHeaders(),
            gtoken: session.gtoken,
            "x-auth-token": session.authToken,
        });
    }
    async request(base, path, body, headers) {
        const fetchImpl = this.options.fetchImpl ?? fetch;
        const response = await fetchImpl(`${base}/${path}`, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify(body),
        });
        const text = await response.text();
        let parsed = {};
        try {
            parsed = text ? JSON.parse(text) : {};
        }
        catch {
            throw new AnkerApiError(`Anker ${path} returned an unreadable response (${response.status}).`);
        }
        const record = asRecord(parsed);
        const code = record.code;
        if (!response.ok || (code !== undefined && code !== 0 && code !== "0")) {
            const message = String(record.msg ?? record.message ?? `Anker ${path} failed (${response.status}).`);
            throw new AnkerApiError(message.slice(0, 180));
        }
        return record.data ?? record;
    }
    baseHeaders() {
        return {
            "model-type": "DESKTOP",
            "app-name": "anker_power",
            "os-type": "android",
            country: this.options.country.trim().toUpperCase(),
            timezone: gmtLabel(this.options.timezone, this.now()),
        };
    }
    now() {
        return this.options.now?.() ?? Date.now();
    }
}
export function encryptPassword(password, shared) {
    const cipher = createCipheriv("aes-256-cbc", shared.subarray(0, 32), shared.subarray(0, 16));
    return Buffer.concat([cipher.update(password, "utf8"), cipher.final()]).toString("base64");
}
function stringField(record, keys) {
    for (const key of keys) {
        const value = record[key];
        if (typeof value === "string" && value.trim())
            return value.trim();
    }
    return undefined;
}
function asRecord(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
export function offsetMs(timeZone, now = Date.now()) {
    try {
        const utc = new Date(new Date(now).toLocaleString("en-US", { timeZone: "UTC" }));
        const zoned = new Date(new Date(now).toLocaleString("en-US", { timeZone }));
        return zoned.getTime() - utc.getTime();
    }
    catch {
        return 0;
    }
}
export function gmtLabel(timeZone, now = Date.now()) {
    const ms = offsetMs(timeZone, now);
    const sign = ms >= 0 ? "+" : "-";
    const abs = Math.abs(ms);
    const hours = Math.floor(abs / 3_600_000);
    const minutes = Math.floor((abs % 3_600_000) / 60_000);
    return `GMT${sign}${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}
export function clientSuffix() {
    return randomBytes(2).readUInt16BE(0).toString().padStart(5, "0").slice(0, 5);
}
//# sourceMappingURL=cloud.js.map