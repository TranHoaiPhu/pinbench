/**
 * Pure deterministic Electrical DRC, Power Budget, Firmware Header generator,
 * and Web Crypto SHA-256 receipt module.
 * Zero DOM dependencies so it runs identically in the page, action bridge, and Node tests.
 */

import { BOARDS, PERIPHERALS } from "./hardware-data.js";

const SHARED_BUS_SIGNALS = {
  i2c: new Set(["sda", "scl"]),
  spi: new Set(["sck", "mosi", "miso"]),
};

/**
 * Resolve final pin map for each attached peripheral on the given board.
 */
export function resolveWiring(board, attachedPeripherals) {
  const pinLookup = new Map(board.pins.map((p) => [p.id, p]));
  const resolved = [];

  for (const entry of attachedPeripherals) {
    const spec = PERIPHERALS[entry.id];
    if (!spec) {
      continue;
    }
    const boardDefaults = board.defaults[spec.bus] || {};
    const pinMap = {};
    for (const sig of spec.signals) {
      const override = entry.pins && typeof entry.pins[sig] === "string" && entry.pins[sig].trim()
        ? entry.pins[sig].trim()
        : boardDefaults[sig];
      pinMap[sig] = override || "";
    }
    resolved.push({
      id: spec.id,
      name: spec.name,
      bus: spec.bus,
      i2cAddress: spec.i2cAddress,
      supplyRail: spec.supplyRail,
      logicVoltages: spec.logicVoltages,
      activeMa: spec.activeMa,
      sleepMa: spec.sleepMa,
      unitCostUsd: spec.unitCostUsd,
      pins: pinMap,
      validPins: Object.fromEntries(
        Object.entries(pinMap).map(([sig, pinId]) => [sig, pinLookup.has(pinId)])
      ),
    });
  }
  return resolved;
}

/**
 * Run all 6 deterministic electrical design rule checks (DRC).
 */
export function evaluateBench(config) {
  const board = BOARDS[config.boardId];
  if (!board) {
    return {
      ok: false,
      reason: `Unknown board id "${config.boardId}".`,
    };
  }

  const wifiEnabled = board.hasWifi ? Boolean(config.wifiEnabled) : false;
  const batteryMah = Number.isFinite(config.batteryMah) ? Math.max(100, Math.min(50000, Math.round(config.batteryMah))) : 2500;
  const dutyCyclePct = Number.isFinite(config.dutyCyclePct) ? Math.max(1, Math.min(100, Math.round(config.dutyCyclePct))) : 10;

  const pinLookup = new Map(board.pins.map((p) => [p.id, p]));
  const wiring = resolveWiring(board, config.peripherals || []);
  const findings = [];
  const pinUsage = new Map();
  const i2cAddresses = new Map();

  for (const item of wiring) {
    // Rule 1: Logic voltage mismatch
    if (!item.logicVoltages.includes(board.logicVoltage)) {
      findings.push({
        code: "DRC-VOLT-01",
        severity: "error",
        peripheralId: item.id,
        pins: Object.values(item.pins).filter(Boolean),
        title: `Logic level mismatch on ${item.name}`,
        detail: `${item.name} requires ${item.logicVoltages.join("/")}V logic, but ${board.name} drives ${board.logicVoltage}V GPIO.`,
        fix: `Add a bidirectional logic level shifter between ${board.name} and ${item.name}, or switch to a 3.3V board.`,
      });
    }

    // Track I2C address collisions
    if (item.bus === "i2c" && item.i2cAddress) {
      const existing = i2cAddresses.get(item.i2cAddress) || [];
      existing.push(item);
      i2cAddresses.set(item.i2cAddress, existing);
    }

    for (const [sig, pinId] of Object.entries(item.pins)) {
      if (!pinId || !pinLookup.has(pinId)) {
        findings.push({
          code: "DRC-PIN-00",
          severity: "error",
          peripheralId: item.id,
          pins: pinId ? [pinId] : [],
          title: `Unmapped or invalid pin on ${item.name} (${sig.toUpperCase()})`,
          detail: `Pin "${pinId || "none"}" does not exist on ${board.name}.`,
          fix: `Assign a valid GPIO from ${board.name}'s pinout table.`,
        });
        continue;
      }

      const pinMeta = pinLookup.get(pinId);
      const list = pinUsage.get(pinId) || [];
      list.push({ peripheralId: item.id, peripheralName: item.name, bus: item.bus, signal: sig });
      pinUsage.set(pinId, list);

      // Rule 2: ESP32-S3 ADC2 + Wi-Fi radio conflict
      if (item.bus === "adc" && wifiEnabled && pinMeta.adcUnit === 2) {
        findings.push({
          code: "DRC-ADC2-02",
          severity: "error",
          peripheralId: item.id,
          pins: [pinId],
          title: `ADC2 blocked by Wi-Fi on ${pinId}`,
          detail: `${item.name} uses ${pinId} (ADC2), which cannot sample reliably while Wi-Fi is active on ${board.name}.`,
          fix: `Move ${item.name} to an ADC1 pin such as GPIO1 or GPIO2, or disable Wi-Fi.`,
        });
      }

      // Rule 3: Analog signal assigned to non-ADC pin
      if (item.bus === "adc" && !pinMeta.adcUnit) {
        findings.push({
          code: "DRC-ADC-03",
          severity: "error",
          peripheralId: item.id,
          pins: [pinId],
          title: `Non-ADC pin assigned to ${item.name}`,
          detail: `${pinId} does not support analog ADC input on ${board.name}.`,
          fix: `Move ${item.name} to an ADC-capable pin.`,
        });
      }

      // Rule 4: Strapping / Boot or Debug pin hazard
      if (pinMeta.strapping) {
        findings.push({
          code: "DRC-BOOT-04",
          severity: "warning",
          peripheralId: item.id,
          pins: [pinId],
          title: `Boot strapping pin hazard on ${pinId}`,
          detail: `${item.name} (${sig.toUpperCase()}) is attached to strapping pin ${pinId}. ${pinMeta.note}`,
          fix: `Reassign ${sig.toUpperCase()} to a non-strapping GPIO so reset/boot state is never disturbed.`,
        });
      } else if (pinMeta.debugReserved) {
        findings.push({
          code: "DRC-DBG-05",
          severity: "warning",
          peripheralId: item.id,
          pins: [pinId],
          title: `Debug/programming interface overlap on ${pinId}`,
          detail: `${item.name} (${sig.toUpperCase()}) shares ${pinId}. ${pinMeta.note}`,
          fix: `Keep ${pinId} free during development so flashing and serial/SWD debugging remain available.`,
        });
      }
    }
  }

  // Rule 5: GPIO pin collisions (allowing shared I2C SDA/SCL and SPI SCK/MOSI/MISO)
  for (const [pinId, uses] of pinUsage.entries()) {
    if (uses.length <= 1) {
      continue;
    }
    const first = uses[0];
    const sharedOk = uses.every(
      (u) =>
        u.bus === first.bus &&
        u.signal === first.signal &&
        SHARED_BUS_SIGNALS[u.bus] &&
        SHARED_BUS_SIGNALS[u.bus].has(u.signal)
    );
    if (!sharedOk) {
      const owners = uses.map((u) => `${u.peripheralName} (${u.signal.toUpperCase()})`).join(" and ");
      findings.push({
        code: "DRC-COL-06",
        severity: "error",
        peripheralId: uses.map((u) => u.peripheralId).join(","),
        pins: [pinId],
        title: `GPIO pin collision on ${pinId}`,
        detail: `${pinId} is driven simultaneously by ${owners}.`,
        fix: `Reassign one conflicting signal to an unused GPIO pin.`,
      });
    }
  }

  // Rule 6: I2C address collisions
  for (const [addr, items] of i2cAddresses.entries()) {
    if (items.length > 1) {
      const names = items.map((i) => i.name).join(" and ");
      findings.push({
        code: "DRC-I2C-07",
        severity: "error",
        peripheralId: items.map((i) => i.id).join(","),
        pins: Object.values(items[0].pins).filter(Boolean),
        title: `Duplicate I2C address ${addr}`,
        detail: `${names} both default to I2C address ${addr} on the same bus.`,
        fix: `Strap SDO/AD0 high on one sensor to move it to 0x77, or remove the duplicate sensor.`,
      });
    }
  }

  // Power budget calculation
  const mcuActiveMa = wifiEnabled ? board.baseCurrentWifiOnMa : board.baseCurrentWifiOffMa;
  const mcuSleepMa = board.sleepCurrentMa;

  let rail3v3PeripheralsActiveMa = 0;
  let rail3v3PeripheralsSleepMa = 0;
  let rail5vPeripheralsActiveMa = 0;
  let rail5vPeripheralsSleepMa = 0;
  let peripheralsBomUsd = 0;

  for (const item of wiring) {
    peripheralsBomUsd += item.unitCostUsd;
    if (item.supplyRail === "5V") {
      rail5vPeripheralsActiveMa += item.activeMa;
      rail5vPeripheralsSleepMa += item.sleepMa;
    } else {
      rail3v3PeripheralsActiveMa += item.activeMa;
      rail3v3PeripheralsSleepMa += item.sleepMa;
    }
  }

  const rail3v3PeakMa = round2(mcuActiveMa + rail3v3PeripheralsActiveMa);
  const rail5vPeakMa = round2(rail5vPeripheralsActiveMa);
  const totalPeakMa = round2(rail3v3PeakMa + rail5vPeakMa);
  const totalSleepMa = round2(mcuSleepMa + rail3v3PeripheralsSleepMa + rail5vPeripheralsSleepMa);
  const dutyFrac = dutyCyclePct / 100;
  const averageMa = round2(totalPeakMa * dutyFrac + totalSleepMa * (1 - dutyFrac));
  const usableBatteryMah = batteryMah * 0.85; // 85% usable capacity derating for LiPo/regulator efficiency
  const runtimeHours = averageMa > 0 ? round2(usableBatteryMah / averageMa) : 0;
  const runtimeDays = round2(runtimeHours / 24);
  const ldoLoadPct = round2((rail3v3PeakMa / board.rail3v3MaxMa) * 100);
  const totalBomUsd = round2(board.unitCostUsd + peripheralsBomUsd);

  // Rule 7: 3.3V LDO regulator capacity check
  if (rail3v3PeakMa > board.rail3v3MaxMa) {
    findings.push({
      code: "DRC-PWR-08",
      severity: "error",
      peripheralId: "power-rail-3v3",
      pins: [],
      title: `3.3V regulator overload (${rail3v3PeakMa} mA > ${board.rail3v3MaxMa} mA)`,
      detail: `Combined 3.3V peak draw (${rail3v3PeakMa} mA) exceeds ${board.name}'s onboard 3.3V LDO rating of ${board.rail3v3MaxMa} mA.`,
      fix: `Power high-current modules from an external buck converter or remove heavy 3.3V loads.`,
    });
  } else if (ldoLoadPct >= 80) {
    findings.push({
      code: "DRC-PWR-09",
      severity: "warning",
      peripheralId: "power-rail-3v3",
      pins: [],
      title: `3.3V regulator margin tight (${ldoLoadPct}% of ${board.rail3v3MaxMa} mA)`,
      detail: `Peak 3.3V load (${rail3v3PeakMa} mA) exceeds 80% safe thermal derating.`,
      fix: `Verify brownout behavior during radio/SD write bursts or add bulk capacitance (470 uF).`,
    });
  }

  const errorCount = findings.filter((f) => f.severity === "error").length;
  const warningCount = findings.filter((f) => f.severity === "warning").length;
  const drcStatus = errorCount > 0 ? "FAIL" : warningCount > 0 ? "PASS_WITH_WARNINGS" : "PASS";

  const pinStates = board.pins.map((p) => {
    const uses = pinUsage.get(p.id) || [];
    const pinFindings = findings.filter((f) => f.pins.includes(p.id));
    const hasError = pinFindings.some((f) => f.severity === "error");
    const hasWarn = pinFindings.some((f) => f.severity === "warning");
    return {
      id: p.id,
      side: p.side,
      roles: p.roles,
      note: p.note,
      uses,
      status: hasError ? "error" : hasWarn ? "warning" : uses.length > 0 ? "assigned" : "free",
    };
  });

  const firmwareHeader = generateFirmwareHeader(board, wiring, wifiEnabled, {
    drcStatus,
    errorCount,
    warningCount,
    rail3v3PeakMa,
    totalPeakMa,
    averageMa,
    runtimeHours,
  });

  const platformioIni = generatePlatformioIni(board, wiring);

  return {
    ok: true,
    board: {
      id: board.id,
      name: board.name,
      mcu: board.mcu,
      logicVoltage: board.logicVoltage,
      rail3v3MaxMa: board.rail3v3MaxMa,
      hasWifi: board.hasWifi,
      unitCostUsd: board.unitCostUsd,
    },
    wifiEnabled,
    wiring,
    pinStates,
    drc: {
      status: drcStatus,
      errorCount,
      warningCount,
      findings,
    },
    power: {
      batteryMah,
      usableBatteryMah: round2(usableBatteryMah),
      dutyCyclePct,
      mcuActiveMa,
      rail3v3PeakMa,
      rail3v3MaxMa: board.rail3v3MaxMa,
      ldoLoadPct,
      rail5vPeakMa,
      totalPeakMa,
      totalSleepMa,
      averageMa,
      runtimeHours,
      runtimeDays,
    },
    bom: {
      boardUsd: board.unitCostUsd,
      peripheralsUsd: round2(peripheralsBomUsd),
      totalUsd: totalBomUsd,
      itemCount: 1 + wiring.length,
    },
    exports: {
      boardPinsH: firmwareHeader,
      platformioIni,
    },
  };
}

function pinMacroValue(pinId) {
  const m = /^GPIO(\d+)$/.exec(pinId);
  if (m) {
    return m[1];
  }
  const d = /^D(\d+)$/.exec(pinId);
  if (d) {
    return d[1];
  }
  return pinId;
}

function sanitizeMacro(text) {
  return text.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

function generateFirmwareHeader(board, wiring, wifiEnabled, stats) {
  const lines = [
    "/* Auto-generated by PinBench deterministic DRC engine */",
    `/* Target Board : ${board.name} (${board.mcu}) */`,
    `/* Logic Rail   : ${board.logicVoltage}V | Wi-Fi: ${wifiEnabled ? "ENABLED" : "DISABLED"} */`,
    `/* DRC Verdict  : ${stats.drcStatus} (${stats.errorCount} errors, ${stats.warningCount} warnings) */`,
    `/* Power Budget : ${stats.totalPeakMa} mA peak | ${stats.averageMa} mA avg | ~${stats.runtimeHours} h runtime */`,
    "#pragma once",
    "",
    `#define PINBENCH_BOARD_ID "${board.id}"`,
    `#define PINBENCH_LOGIC_MV ${Math.round(board.logicVoltage * 1000)}`,
    `#define PINBENCH_WIFI_ENABLED ${wifiEnabled ? 1 : 0}`,
    "",
  ];

  if (wiring.length === 0) {
    lines.push("/* No external peripherals attached yet. */");
  } else {
    for (const item of wiring) {
      const prefix = `PIN_${sanitizeMacro(item.id)}`;
      lines.push(`/* ${item.name} (${item.bus.toUpperCase()}${item.i2cAddress ? ` @ ${item.i2cAddress}` : ""}) */`);
      if (item.i2cAddress) {
        lines.push(`#define ${prefix}_I2C_ADDR ${item.i2cAddress}`);
      }
      for (const [sig, pinId] of Object.entries(item.pins)) {
        lines.push(`#define ${prefix}_${sanitizeMacro(sig)} ${pinMacroValue(pinId)} /* ${pinId} */`);
      }
      lines.push("");
    }
  }
  return lines.join("\n").trimEnd() + "\n";
}

function generatePlatformioIni(board, wiring) {
  const libs = [];
  for (const item of wiring) {
    if (item.id === "bme280") libs.push("  adafruit/Adafruit BME280 Library");
    if (item.id === "bmp280-alt") libs.push("  adafruit/Adafruit BMP280 Library");
    if (item.id === "ssd1306-oled") libs.push("  adafruit/Adafruit SSD1306");
    if (item.id === "mpu6050") libs.push("  adafruit/Adafruit MPU6050");
    if (item.id === "ina219") libs.push("  adafruit/Adafruit INA219");
    if (item.id === "ws2812b-8") libs.push("  adafruit/Adafruit NeoPixel");
  }
  const lines = [
    `[env:${board.id}]`,
    `platform = ${board.platformioEnv.platform}`,
    `board = ${board.platformioEnv.board}`,
    `framework = ${board.platformioEnv.framework}`,
    "monitor_speed = 115200",
  ];
  if (libs.length > 0) {
    lines.push("lib_deps =");
    lines.push(...libs);
  }
  return lines.join("\n") + "\n";
}

/**
 * Compute a real SHA-256 hex digest using Web Crypto (works in modern browsers and Node 22+).
 */
export async function sha256Hex(payload) {
  const canonical = typeof payload === "string" ? payload : JSON.stringify(payload);
  const bytes = new TextEncoder().encode(canonical);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function round2(n) {
  return Math.round(n * 100) / 100;
}
