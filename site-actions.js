/**
 * Registers PinBench's on-page operations with the Open Agentic Web browser runtime.
 * Every action wraps App.page in script.js so page buttons and agents share one state machine.
 */

import { App } from "./script.js";

const PIN_OVERRIDE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  description: "Optional custom pin map keyed by signal name (e.g. sig, sda, scl, data).",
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

class SiteActions {
  static registerActions(actions) {
    actions.register(SiteActions.getBenchStateAction());
    actions.register(SiteActions.auditHardwareSpecAction());
    actions.register(SiteActions.configureBoardAction());
    actions.register(SiteActions.setPeripheralAction());
    actions.register(SiteActions.setPowerProfileAction());
    actions.register(SiteActions.sealBuildDossierAction());
  }

  static getBenchStateAction() {
    return {
      name: "get_bench_state",
      description: "Read the current hardware workbench state: supported MCU boards, peripheral catalog, current board/Wi-Fi/power settings, state version, wired pin map, electrical DRC findings, power and battery runtime numbers, BOM total, generated board_pins.h and platformio.ini, latest sealed SHA-256 dossier, and site limitations. Call this before answering hardware facts and before sealing a dossier.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: () => App.page.getState(),
    };
  }

  static auditHardwareSpecAction() {
    return {
      name: "audit_hardware_spec",
      description: "Run a stateless read-only electrical DRC, power budget, BOM, and board_pins.h audit on any proposed board and peripheral combination without modifying the visitor's active workbench.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["boardId"],
        properties: {
          boardId: {
            type: "string",
            enum: App.page.boardIds(),
            description: "Target MCU board id.",
          },
          wifiEnabled: {
            type: "boolean",
            description: "Whether Wi-Fi radio is enabled (ESP32-S3 only).",
          },
          batteryMah: {
            type: "integer",
            minimum: 100,
            maximum: 50000,
            description: "Battery capacity in mAh.",
          },
          dutyCyclePct: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Active duty cycle percentage (1-100).",
          },
          peripherals: {
            type: "array",
            maxItems: 10,
            description: "List of peripherals to wire and check.",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["id"],
              properties: {
                id: {
                  type: "string",
                  enum: App.page.peripheralIds(),
                },
                pins: PIN_OVERRIDE_SCHEMA,
              },
            },
          },
        },
      },
      execute: (args) => App.page.auditSpec(args),
    };
  }

  static configureBoardAction() {
    return {
      name: "configure_board",
      description: "Change the active MCU development board, load a reference hardware preset, or enable/disable the Wi-Fi radio on the visible workbench. Returns the updated version, DRC findings, power budget, and BOM.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          presetId: {
            type: "string",
            enum: App.page.presetIds(),
            description: "Optional reference preset to load.",
          },
          boardId: {
            type: "string",
            enum: App.page.boardIds(),
            description: "Target board id from website_get_bench_state.",
          },
          wifiEnabled: {
            type: "boolean",
            description: "Enable or disable onboard Wi-Fi radio (ESP32-S3 only).",
          },
        },
      },
      execute: (args) => App.page.configureBoard(args),
    };
  }

  static setPeripheralAction() {
    return {
      name: "set_peripheral",
      description: "Attach, remove, or remap GPIO pins for a peripheral module on the visible workbench. Returns the updated version and live electrical DRC results.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["peripheralId", "attached"],
        properties: {
          peripheralId: {
            type: "string",
            enum: App.page.peripheralIds(),
            description: "Peripheral id from website_get_bench_state.",
          },
          attached: {
            type: "boolean",
            description: "True to attach or update pin assignments, false to remove.",
          },
          pins: PIN_OVERRIDE_SCHEMA,
        },
      },
      execute: (args) => App.page.setPeripheral(args),
    };
  }

  static setPowerProfileAction() {
    return {
      name: "set_power_profile",
      description: "Update the battery capacity (mAh) and active duty cycle (%) on the workbench to recalculate average current draw and runtime hours.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          batteryMah: {
            type: "integer",
            minimum: 100,
            maximum: 50000,
            description: "Battery capacity in mAh (100-50000).",
          },
          dutyCyclePct: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Active duty cycle percentage (1-100).",
          },
        },
      },
      execute: (args) => App.page.setPowerProfile(args),
    };
  }

  static sealBuildDossierAction() {
    return {
      name: "seal_build_dossier",
      description: "Seal a simulated browser-local engineering sign-off dossier with a Web Crypto SHA-256 digest for the current workbench configuration. Always call website_get_bench_state first in the same turn to obtain the current version and confirm there are 0 electrical DRC errors. Ask the visitor for requesterName and projectLabel if not already given. The browser shows a confirmation dialog before sealing.",
      effect: "irreversible",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["requesterName", "projectLabel", "expectedVersion"],
        properties: {
          requesterName: {
            type: "string",
            maxLength: 80,
            description: "Engineer or requester name.",
          },
          projectLabel: {
            type: "string",
            maxLength: 80,
            description: "Short project or board revision label.",
          },
          notes: {
            type: "string",
            maxLength: 200,
            description: "Optional bench review notes.",
          },
          expectedVersion: {
            type: "integer",
            minimum: 1,
            description: "Latest state version from website_get_bench_state or the most recent write in this turn.",
          },
        },
      },
      execute: (args) => App.page.sealBuildDossier(args),
    };
  }
}

export const registerActions = SiteActions.registerActions;
