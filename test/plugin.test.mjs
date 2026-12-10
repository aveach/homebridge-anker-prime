import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

import { AnkerCloud, regionFor } from "../dist/cloud.js";
import {
  decodeFrame,
  parseFrame,
  portSwitch,
  publishEnvelope,
  realtimeTrigger,
  spokenStripName,
  statusRequest,
} from "../dist/protocol.js";
import { PLATFORM_NAME, PLUGIN_NAME } from "../dist/settings.js";
import { selectStations } from "../dist/platform.js";

test("generic strip names become Prime Station", () => {
  assert.equal(spokenStripName(undefined), "Prime Station");
  assert.equal(spokenStripName("Prime"), "Prime Station");
  assert.equal(spokenStripName("anker prime"), "Prime Station");
  assert.equal(spokenStripName("Office"), "Office");
});

test("port commands select the station relays", () => {
  const usb = parseFrame(portSwitch("A91B2", "usbc_1", true));
  assert.equal(usb.msgType, "0207");
  assert.equal(usb.fields.a2.value[0], 2);
  assert.equal(usb.fields.a3.value[0], 1);
  const ac = parseFrame(portSwitch("A91B2", "ac_1", false));
  assert.equal(ac.fields.a2.value[0], 0);
  assert.equal(ac.fields.a3.value[0], 0);
  const charger = parseFrame(portSwitch("A2345", "usba", true));
  assert.equal(charger.fields.a2.value[0], 4);
  assert.equal(portSwitch("A91B2", "usba_1", true), null);

  const status = statusRequest();
  assert.equal(status.readUInt16LE(2), status.length);
  assert.equal(status.subarray(7, 9).toString("hex"), "0200");
  const trigger = parseFrame(realtimeTrigger());
  assert.equal(trigger.msgType, "020b");
  assert.equal(trigger.fields.a2, undefined);
  assert.equal(trigger.fields.a1.value[0], 0x22);
});

test("status and switch notices update the right outlets", () => {
  const metrics = Buffer.alloc(7);
  metrics[0] = 1;
  metrics.writeInt16LE(5000, 1);
  metrics.writeInt16LE(400, 3);
  metrics.writeInt16LE(250, 5);
  const frame = message("0a00", [
    tagged(0xaa, Buffer.from([0]), 0x01),
    tagged(0xa4, metrics, 0x06),
  ]);
  const updates = decodeFrame("A91B2", frame);
  const ac = updates.find((item) => item.key === "ac_1");
  const usb = updates.find((item) => item.key === "usbc_1");
  assert.equal(ac.on, false);
  assert.equal(usb.powerW, 2.5);
  assert.equal(usb.inUse, true);
  assert.equal(updates.some((item) => item.key.startsWith("usba")), false);

  const notice = decodeFrame("A91B2", message("0302", [tagged(0xa2, Buffer.from([2]), 0x01), tagged(0xa3, Buffer.from([0]), 0x01)]));
  assert.deepEqual(notice, [{ key: "usbc_1", on: false }]);
});

test("publish envelope keeps the certificate payload base64", () => {
  const hex = statusRequest();
  const raw = publishEnvelope({
    appName: "anker_power",
    userId: "user-1",
    certificateId: "cert",
    pn: "A91B2",
    sn: "ABC12345",
    accountId: "user-1",
    hex,
    now: 1_700_000_000_000,
  });
  const message = JSON.parse(raw);
  assert.equal(message.head.client_id, "android-anker_power-user-1-cert");
  assert.equal(message.head.device_pn, "A91B2");
  const inner = JSON.parse(message.payload);
  assert.equal(inner.device_sn, "ABC12345");
  assert.equal(Buffer.from(inner.data, "base64").equals(hex), true);
  assert.equal(raw.includes("BEGIN"), false);
});

test("login uses the US cloud and does not send the password in the clear", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body), headers: init.headers });
    if (String(url).endsWith("/passport/login")) {
      return json({ code: 0, data: { auth_token: "tok", user_id: "user-1", token_expires_at: 4_000_000_000, nick_name: "Allen" } });
    }
    if (String(url).includes("get_relate_and_bind_devices")) {
      return json({ code: 0, data: { devices: [{ device_sn: "ABC12345", product_code: "A91B2", alias_name: "Desk" }] } });
    }
    return json({ code: 0, data: {} });
  };
  const cloud = new AnkerCloud({
    email: "allen@example.com",
    password: "correct horse",
    country: "us",
    timezone: "America/Los_Angeles",
    fetchImpl,
    now: () => 1_700_000_000_000,
  });
  const stations = await cloud.stations();
  assert.equal(regionFor("US").region, "com");
  assert.equal(regionFor("UK").base.includes("eu"), true);
  assert.equal(calls[0].url, "https://ankerpower-api.anker.com/passport/login");
  assert.equal(calls[0].body.password.includes("horse"), false);
  assert.equal(calls[0].body.client_secret_info.public_key.startsWith("04"), true);
  assert.equal(calls[0].body.client_secret_info.public_key.length, 130);
  assert.equal(calls[0].url.includes("horse"), false);
  assert.equal(stations[0].sn, "ABC12345");
  assert.equal(stations[0].pn, "A91B2");
  assert.equal(calls[1].headers["x-auth-token"], "tok");
  assert.equal(calls[1].headers.gtoken.length, 32);
});

test("an empty serial shows every device and a list shows a subset", () => {
  const found = [
    { sn: "ONE", pn: "A91B2", name: "Prime Station" },
    { sn: "TWO", pn: "A91B2", name: "Prime Station" },
    { sn: "THREE", pn: "A2345", name: "Prime Charger" },
  ];
  assert.deepEqual(selectStations(found, undefined, "Prime Station").map((device) => device.sn), ["ONE", "TWO", "THREE"]);
  assert.deepEqual(selectStations(found, "", "Prime Station").map((device) => device.sn), ["ONE", "TWO", "THREE"]);
  assert.deepEqual(selectStations(found, [], "Prime Station").map((device) => device.sn), ["ONE", "TWO", "THREE"]);
  assert.deepEqual(selectStations(found, "TWO", "Prime Station").map((device) => device.sn), ["TWO"]);
  assert.deepEqual(selectStations(found, ["THREE", "ONE"], "Prime Station").map((device) => device.sn), ["THREE", "ONE"]);
  assert.deepEqual(selectStations(found, "ONE, THREE", "Prime Station").map((device) => device.sn), ["ONE", "THREE"]);
});

test("package metadata matches what the Homebridge search list reads", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const schema = JSON.parse(readFileSync(new URL("../config.schema.json", import.meta.url), "utf8"));
  assert.equal(pkg.name, PLUGIN_NAME);
  assert.equal(pkg.displayName, "Anker Prime");
  assert.equal(pkg.author, "aveach");
  assert.equal(pkg.keywords.includes("homebridge-plugin"), true);
  assert.equal(pkg.keywords.includes("supports-hap"), true);
  assert.equal(pkg.engines.homebridge, "^1.8.0 || ^2.0.0");
  assert.equal(pkg.main, "dist/index.js");
  assert.equal(pkg.repository.url, "git+https://github.com/aveach/homebridge-anker-prime.git");
  assert.equal(pkg.bugs.url, "https://github.com/aveach/homebridge-anker-prime/issues");
  assert.equal(existsSync(new URL("../icon.png", import.meta.url)), true);
  assert.equal(schema.pluginAlias, PLATFORM_NAME);
  assert.equal(schema.pluginType, "platform");
  assert.deepEqual(schema.schema.required, ["name", "email", "password"]);
  assert.equal(schema.schema.properties.password.widget, "password");
});

test("outlets keep their own names when the strip is tapped", async () => {
  const { Accessory, Characteristic, Service, uuid } = await import("@homebridge/hap-nodejs");
  const { StripAccessory } = await import("../dist/strip.js");
  const calls = [];
  const platform = {
    Service,
    Characteristic,
    log: { error() {} },
    setPort: async (sn, key, on) => {
      calls.push([sn, key, on]);
    },
  };
  const accessory = new Accessory("Prime Station", uuid.generate("prime-test"));
  const strip = new StripAccessory(platform, accessory, { sn: "ABC12345", pn: "A91B2" });
  const outlets = () => accessory.services.filter((service) => service.UUID === Service.Outlet.UUID);
  assert.equal(outlets().length, 6);
  assert.deepEqual(
    outlets().map((service) => service.getCharacteristic(Characteristic.ConfiguredName).value),
    ["USB-C 1", "USB-C 2", "USB-C 3", "USB-C 4", "AC 1", "AC 2"],
  );
  assert.equal(accessory.getService(Service.ServiceLabel).getCharacteristic(Characteristic.ServiceLabelNamespace).value, Characteristic.ServiceLabelNamespace.ARABIC_NUMERALS);

  const original = Service.prototype.updateCharacteristic;
  Service.prototype.updateCharacteristic = function broken() {
    throw new TypeError("Cannot read properties of undefined (reading 'updateCharacteristic')");
  };
  try {
    const ac = outlets().find((service) => service.subtype === "ac_2");
    await new Promise((resolve, reject) => {
      ac.getCharacteristic(Characteristic.On).setValue(true, (error) => (error ? reject(error) : resolve()));
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    Service.prototype.updateCharacteristic = original;
  }
  assert.deepEqual(calls, [["ABC12345", "ac_2", true]]);
  assert.equal(typeof strip.apply, "function");
  strip.apply({ ports: { ac_2: { on: true, powerW: 12, inUse: true }, usbc_1: { on: false, powerW: 0, inUse: false } } });
  const ac = outlets().find((service) => service.subtype === "ac_2");
  assert.equal(ac.getCharacteristic(Characteristic.On).value, true);
  assert.equal(ac.getCharacteristic(Characteristic.OutletInUse).value, true);
  assert.equal(ac.getCharacteristic(Characteristic.Name).value, "AC 2");
  await new Promise((resolve, reject) => {
    ac.getCharacteristic(Characteristic.ConfiguredName).setValue("Office lamp", (error) => (error ? reject(error) : resolve()));
  });
  assert.equal(ac.getCharacteristic(Characteristic.Name).value, "Office lamp");
  strip.apply({ ports: { ac_2: { on: true, powerW: 12, inUse: true } } });
  assert.equal(ac.getCharacteristic(Characteristic.ConfiguredName).value, "Office lamp");
  assert.equal(ac.getCharacteristic(Characteristic.Name).value, "Office lamp");
  ac.updateCharacteristic(Characteristic.Name, "AC 2");
  new StripAccessory(platform, accessory, { sn: "ABC12345", pn: "A91B2" });
  assert.equal(ac.getCharacteristic(Characteristic.ConfiguredName).value, "Office lamp");
  assert.equal(ac.getCharacteristic(Characteristic.Name).value, "Office lamp");
});

function json(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function tagged(tag, value, type) {
  const body = Buffer.concat([Buffer.from([type]), value]);
  return Buffer.concat([Buffer.from([tag, body.length]), body]);
}

function message(msgType, parts) {
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(9);
  header[0] = 0xff;
  header[1] = 0x09;
  header[4] = 0x03;
  header[5] = 0x01;
  header[6] = 0x0f;
  header[7] = Number.parseInt(msgType.slice(0, 2), 16);
  header[8] = Number.parseInt(msgType.slice(2, 4), 16);
  header.writeUInt16LE(header.length + body.length, 2);
  return Buffer.concat([header, body]);
}
