/**
 * Read-only hardware DRC and datasheet actions shared with peer Open Agentic Websites
 * via PinBench's action bridge. Returns only public datasheet specs and deterministic
 * electrical checks; zero visitor personal data leaves this origin.
 */

import { BOARDS, PERIPHERALS, PRESETS, PAGE_FACTS } from "../js/hardware-data.js";
import { evaluateBench } from "../js/drc-engine.js";

const PIN_OVERRIDE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  description: "Optional custom pin map keyed by signal name.",
  properties: {
    sda: { type: "string" },
    scl: { type: "string" },
    sck: { type: "string" },
    mosi: { type: "string" },
    miso: { type: "string" },
    cs: { type: "string" },
    bclk: { type: "string" },
    lrclk: { type: "string" },
    din: { type: "string" },
    tx: { type: "string" },
    rx: { type: "string" },
    sig: { type: "string" },
    data: { type: "string" },
  },
};

class BridgeActions {
  static CALLERS = ["*"];

  static registerActions(actions) {
    actions.register(BridgeActions.getBenchStateAction());
    actions.register(BridgeActions.auditHardwareSpecAction());
  }

  static getBenchStateAction() {
    return {
      name: "get_bench_state",
      description: "Read PinBench's public MCU board datasheets (ESP32-S3, STM32F411, Arduino UNO R4), peripheral specifications, reference presets, and site capabilities. Changes nothing.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.CALLERS,
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: () => ({
        siteFacts: PAGE_FACTS,
        boards: Object.values(BOARDS).map((b) => ({
          id: b.id,
          name: b.name,
          mcu: b.mcu,
          logicVoltage: b.logicVoltage,
          rail3v3MaxMa: b.rail3v3MaxMa,
          hasWifi: b.hasWifi,
          unitCostUsd: b.unitCostUsd,
          pinIds: b.pins.map((p) => p.id),
        })),
        peripherals: Object.values(PERIPHERALS).map((p) => ({
          id: p.id,
          name: p.name,
          bus: p.bus,
          i2cAddress: p.i2cAddress,
          logicVoltages: p.logicVoltages,
          supplyRail: p.supplyRail,
          activeMa: p.activeMa,
          sleepMa: p.sleepMa,
          unitCostUsd: p.unitCostUsd,
          signals: p.signals,
        })),
        presets: Object.values(PRESETS).map((p) => ({
          id: p.id,
          name: p.name,
          description: p.description,
        })),
      }),
    };
  }

  static auditHardwareSpecAction() {
    return {
      name: "audit_hardware_spec",
      description: "Run a read-only electrical DRC, power budget, BOM cost, and board_pins.h audit for an ESP32-S3, STM32F411, or Arduino UNO R4 wiring configuration.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.CALLERS,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["boardId"],
        properties: {
          boardId: {
            type: "string",
            enum: Object.keys(BOARDS),
          },
          wifiEnabled: { type: "boolean" },
          batteryMah: { type: "integer", minimum: 100, maximum: 50000 },
          dutyCyclePct: { type: "integer", minimum: 1, maximum: 100 },
          peripherals: {
            type: "array",
            maxItems: 10,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["id"],
              properties: {
                id: { type: "string", enum: Object.keys(PERIPHERALS) },
                pins: PIN_OVERRIDE_SCHEMA,
              },
            },
          },
        },
      },
      execute: (args) => {
        const board = BOARDS[args.boardId];
        if (!board) {
          return { ok: false, reason: `Unknown boardId "${args.boardId}".` };
        }
        const peripherals = Array.isArray(args.peripherals) ? args.peripherals : [];
        for (const p of peripherals) {
          if (!PERIPHERALS[p.id]) {
            return { ok: false, reason: `Unknown peripheral "${p.id}".` };
          }
        }
        const ev = evaluateBench({
          boardId: args.boardId,
          wifiEnabled: args.wifiEnabled !== undefined ? Boolean(args.wifiEnabled) : board.hasWifi,
          batteryMah: Number.isFinite(args.batteryMah) ? args.batteryMah : 2500,
          dutyCyclePct: Number.isFinite(args.dutyCyclePct) ? args.dutyCyclePct : 10,
          peripherals,
        });
        return {
          ok: true,
          board: ev.board,
          wifiEnabled: ev.wifiEnabled,
          drc: ev.drc,
          power: ev.power,
          bom: ev.bom,
          boardPinsH: ev.exports.boardPinsH,
        };
      },
    };
  }
}

export const registerActions = BridgeActions.registerActions;
