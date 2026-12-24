import test from "node:test";
import assert from "node:assert/strict";

import { evaluateBench } from "../js/drc-engine.js";
import { App } from "../script.js";
import { AssistantMount } from "../site.js";
import { registerActions as registerSiteActions } from "../site-actions.js";
import { registerActions as registerBridgeActions } from "../bridge/bridge-actions.js";
import { ActionRegistry } from "../runtime/actions.js";

test("default ESP32-S3 weather node preset passes DRC with 0 errors", () => {
  App.page.configureBoard({ presetId: "esp32-weather-node" });
  const state = App.page.getState();
  assert.equal(state.evaluation.board.id, "esp32-s3-devkitc");
  assert.equal(state.evaluation.drc.status, "PASS");
  assert.equal(state.evaluation.drc.errorCount, 0);
  assert.equal(state.evaluation.drc.warningCount, 0);
  assert.ok(state.evaluation.power.runtimeHours > 50);
  assert.match(state.evaluation.exports.boardPinsH, /#define PIN_BME280_I2C_ADDR 0x76/);
});

test("fault showcase preset flags ADC2 Wi-Fi conflict, duplicate I2C address, and strapping hazard", () => {
  const res = App.page.configureBoard({ presetId: "fault-showcase" });
  assert.equal(res.ok, true);
  assert.equal(res.drcStatus, "FAIL");
  const codes = new Set(res.findings.map((f) => f.code));
  assert.ok(codes.has("DRC-ADC2-02"), "expected ADC2 Wi-Fi error");
  assert.ok(codes.has("DRC-I2C-07"), "expected duplicate I2C 0x76 error");
  assert.ok(codes.has("DRC-BOOT-04"), "expected GPIO0 strapping warning");
});

test("5V Arduino UNO R4 with 3.3V-only BME280 triggers logic voltage mismatch error", () => {
  const ev = evaluateBench({
    boardId: "arduino-uno-r4",
    wifiEnabled: false,
    batteryMah: 2000,
    dutyCyclePct: 50,
    peripherals: [{ id: "bme280", pins: {} }],
  });
  assert.equal(ev.ok, true);
  assert.equal(ev.drc.status, "FAIL");
  assert.ok(ev.drc.findings.some((f) => f.code === "DRC-VOLT-01"));
});

test("GPIO pin collision is caught while shared I2C bus is permitted", () => {
  const ev = evaluateBench({
    boardId: "esp32-s3-devkitc",
    wifiEnabled: false,
    batteryMah: 2000,
    dutyCyclePct: 20,
    peripherals: [
      { id: "bme280", pins: { sda: "GPIO8", scl: "GPIO9" } },
      { id: "ssd1306-oled", pins: { sda: "GPIO8", scl: "GPIO9" } },
      { id: "ws2812b-8", pins: { data: "GPIO8" } },
    ],
  });
  assert.ok(ev.drc.findings.some((f) => f.code === "DRC-COL-06"));
});

test("sealBuildDossier refuses stale expectedVersion and open DRC errors, then seals SHA-256 cleanly", async () => {
  App.page.configureBoard({ presetId: "fault-showcase" });
  const faultState = App.page.getState();
  const blocked = await App.page.sealBuildDossier({
    requesterName: "Tran Hoai Phu",
    projectLabel: "Fault Test",
    expectedVersion: faultState.version,
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /DRC error/);

  App.page.configureBoard({ presetId: "esp32-weather-node" });
  const cleanState = App.page.getState();

  const stale = await App.page.sealBuildDossier({
    requesterName: "Tran Hoai Phu",
    projectLabel: "Rev A",
    expectedVersion: cleanState.version - 1,
  });
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /changed/i);

  const dialog = AssistantMount.dialogContent({
    action: "seal_build_dossier",
    origin: "https://tranhoaiphu.github.io",
    effect: "irreversible",
    arguments: {
      requesterName: "Tran Hoai Phu",
      projectLabel: "Weather Node Rev A",
      expectedVersion: cleanState.version,
    },
  });
  assert.equal(dialog.refusal, undefined);
  assert.equal(dialog.details["Target Board"], "ESP32-S3-DevKitC-1");

  const receipt = await App.page.sealBuildDossier({
    requesterName: "Tran Hoai Phu",
    projectLabel: "Weather Node Rev A",
    notes: "Bench verified",
    expectedVersion: cleanState.version,
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.simulated, true);
  assert.match(receipt.sha256, /^[0-9a-f]{64}$/);
  assert.match(receipt.dossierId, /^PB-\d{8}-\d{3}$/);
});

test("site actions and peer bridge actions pass real runtime ActionRegistry schema validation", () => {
  const scope = { base: "https://tranhoaiphu.github.io/pinbench", network: "pinbench", origin: "https://tranhoaiphu.github.io" };
  const realSiteReg = new ActionRegistry();
  registerSiteActions({ register: (def) => realSiteReg.register(scope, def) });
  assert.equal(realSiteReg.catalog(scope).length, 6);

  const realBridgeReg = new ActionRegistry();
  registerBridgeActions({ register: (def) => realBridgeReg.register(scope, def) });
  assert.equal(realBridgeReg.catalog(scope).length, 2);

  const siteMap = new Map();
  registerSiteActions({ register: (def) => siteMap.set(def.name, def) });
  assert.equal(siteMap.get("get_bench_state")?.effect, "read");
  assert.equal(siteMap.get("audit_hardware_spec")?.effect, "read");
  assert.equal(siteMap.get("configure_board")?.effect, "write");
  assert.equal(siteMap.get("set_peripheral")?.effect, "write");
  assert.equal(siteMap.get("set_power_profile")?.effect, "write");
  assert.equal(siteMap.get("seal_build_dossier")?.effect, "irreversible");

  const bridgeMap = new Map();
  registerBridgeActions({ register: (def) => bridgeMap.set(def.name, def) });
  assert.equal(bridgeMap.get("get_bench_state")?.effect, "read");
  assert.deepEqual(bridgeMap.get("get_bench_state")?.callerOrigins, ["*"]);
  assert.equal(bridgeMap.get("audit_hardware_spec")?.effect, "read");
  const auditOut = bridgeMap.get("audit_hardware_spec").execute({
    boardId: "stm32f411-blackpill",
    peripherals: [{ id: "sn65hvd230" }, { id: "sd-spi" }],
  });
  assert.equal(auditOut.ok, true);
  assert.equal(auditOut.drc.status, "PASS");
});
