/**
 * PinBench main workbench module.
 * Exports App (with App.page) so page buttons, site-actions.js, site.js, and Node tests
 * all share the exact same state machine and validation rules.
 */

import { BOARDS, PERIPHERALS, PRESETS, PAGE_FACTS } from "./js/hardware-data.js";
import { evaluateBench, sha256Hex } from "./js/drc-engine.js";

class BenchPage {
  constructor() {
    this.version = 1;
    this.receiptCounter = 1;
    this.latestDossier = null;
    this.dossierHistory = [];
    this.activeExportTab = "header";
    this.state = this.clonePreset("esp32-weather-node");
    this.listeners = new Set();
  }

  clonePreset(presetId) {
    const preset = PRESETS[presetId] || PRESETS["esp32-weather-node"];
    return {
      presetId: preset.id,
      boardId: preset.boardId,
      wifiEnabled: preset.wifiEnabled,
      batteryMah: preset.batteryMah,
      dutyCyclePct: preset.dutyCyclePct,
      peripherals: preset.peripherals.map((p) => ({
        id: p.id,
        pins: { ...(p.pins || {}) },
      })),
    };
  }

  onChange(fn) {
    this.listeners.add(fn);
  }

  notify() {
    for (const fn of this.listeners) {
      fn();
    }
  }

  boardIds() {
    return Object.keys(BOARDS);
  }

  peripheralIds() {
    return Object.keys(PERIPHERALS);
  }

  presetIds() {
    return Object.keys(PRESETS);
  }

  /**
   * Read-only snapshot of the full workbench state, catalogs, live DRC, power, BOM, and exports.
   */
  getState() {
    const evaluation = evaluateBench(this.state);
    return {
      version: this.version,
      siteFacts: PAGE_FACTS,
      catalogs: {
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
          category: p.category,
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
      },
      currentConfig: {
        presetId: this.state.presetId,
        boardId: this.state.boardId,
        wifiEnabled: evaluation.wifiEnabled,
        batteryMah: evaluation.power.batteryMah,
        dutyCyclePct: evaluation.power.dutyCyclePct,
        peripherals: this.state.peripherals.map((p) => ({
          id: p.id,
          pins: { ...p.pins },
        })),
      },
      evaluation: {
        board: evaluation.board,
        wiring: evaluation.wiring,
        drc: evaluation.drc,
        power: evaluation.power,
        bom: evaluation.bom,
        exports: evaluation.exports,
      },
      latestDossier: this.latestDossier,
      dossierCount: this.dossierHistory.length,
    };
  }

  /**
   * Pure stateless audit of any proposed hardware spec (used on-page and via peer action bridge).
   */
  auditSpec(spec) {
    if (!spec || typeof spec !== "object") {
      return { ok: false, reason: "Hardware specification object is required." };
    }
    const board = BOARDS[spec.boardId];
    if (!board) {
      return {
        ok: false,
        reason: `Unknown boardId "${spec.boardId}". Supported boards: ${this.boardIds().join(", ")}.`,
        field: "boardId",
      };
    }
    const rawPeripherals = Array.isArray(spec.peripherals) ? spec.peripherals : [];
    const normalized = [];
    for (const item of rawPeripherals) {
      const id = typeof item === "string" ? item : item && item.id;
      if (!PERIPHERALS[id]) {
        return {
          ok: false,
          reason: `Unknown peripheral id "${id}". Supported peripherals: ${this.peripheralIds().join(", ")}.`,
          field: "peripherals",
        };
      }
      const pins = item && typeof item === "object" && item.pins && typeof item.pins === "object"
        ? item.pins
        : {};
      normalized.push({ id, pins });
    }
    const evaluation = evaluateBench({
      boardId: spec.boardId,
      wifiEnabled: spec.wifiEnabled !== undefined ? Boolean(spec.wifiEnabled) : board.hasWifi,
      batteryMah: Number.isFinite(spec.batteryMah) ? spec.batteryMah : 2500,
      dutyCyclePct: Number.isFinite(spec.dutyCyclePct) ? spec.dutyCyclePct : 10,
      peripherals: normalized,
    });
    return {
      ok: true,
      board: evaluation.board,
      wifiEnabled: evaluation.wifiEnabled,
      wiring: evaluation.wiring,
      drc: evaluation.drc,
      power: evaluation.power,
      bom: evaluation.bom,
      boardPinsH: evaluation.exports.boardPinsH,
    };
  }

  /**
   * Switch board, load a preset, or toggle Wi-Fi radio state.
   */
  configureBoard(args) {
    if (!args || typeof args !== "object") {
      return { ok: false, reason: "Configuration parameters are required." };
    }
    if (args.presetId !== undefined) {
      if (!PRESETS[args.presetId]) {
        return {
          ok: false,
          reason: `Unknown preset "${args.presetId}". Choose from: ${this.presetIds().join(", ")}.`,
          field: "presetId",
        };
      }
      this.state = this.clonePreset(args.presetId);
      this.version += 1;
      this.notify();
      return this.mutationResult(`Loaded preset ${PRESETS[args.presetId].name}.`);
    }

    if (args.boardId !== undefined) {
      if (!BOARDS[args.boardId]) {
        return {
          ok: false,
          reason: `Unknown board "${args.boardId}". Choose from: ${this.boardIds().join(", ")}.`,
          field: "boardId",
        };
      }
      if (this.state.boardId !== args.boardId) {
        this.state.boardId = args.boardId;
        this.state.presetId = "custom";
        this.state.wifiEnabled = BOARDS[args.boardId].hasWifi;
        // Clear board-specific custom pin overrides when changing MCU family
        this.state.peripherals = this.state.peripherals.map((p) => ({ id: p.id, pins: {} }));
      }
    }

    if (args.wifiEnabled !== undefined) {
      const board = BOARDS[this.state.boardId];
      if (args.wifiEnabled && !board.hasWifi) {
        return {
          ok: false,
          reason: `${board.name} does not have an onboard Wi-Fi radio.`,
          field: "wifiEnabled",
        };
      }
      this.state.wifiEnabled = Boolean(args.wifiEnabled);
      this.state.presetId = "custom";
    }

    this.version += 1;
    this.notify();
    return this.mutationResult(`Updated board configuration for ${BOARDS[this.state.boardId].name}.`);
  }

  /**
   * Attach, remove, or re-map GPIO pins on a peripheral.
   */
  setPeripheral(args) {
    if (!args || typeof args !== "object") {
      return { ok: false, reason: "Peripheral parameters are required." };
    }
    const spec = PERIPHERALS[args.peripheralId];
    if (!spec) {
      return {
        ok: false,
        reason: `Unknown peripheral "${args.peripheralId}". Choose from: ${this.peripheralIds().join(", ")}.`,
        field: "peripheralId",
      };
    }

    const board = BOARDS[this.state.boardId];
    const validPins = new Set(board.pins.map((p) => p.id));
    const pinOverrides = args.pins && typeof args.pins === "object" ? args.pins : null;

    if (pinOverrides) {
      for (const [sig, pinId] of Object.entries(pinOverrides)) {
        if (!spec.signals.includes(sig)) {
          return {
            ok: false,
            reason: `Signal "${sig}" is not valid for ${spec.name}. Valid signals: ${spec.signals.join(", ")}.`,
            field: "pins",
          };
        }
        if (pinId !== "" && !validPins.has(pinId)) {
          return {
            ok: false,
            reason: `Pin "${pinId}" does not exist on ${board.name}.`,
            field: "pins",
          };
        }
      }
    }

    const idx = this.state.peripherals.findIndex((p) => p.id === spec.id);
    if (args.attached === false) {
      if (idx >= 0) {
        this.state.peripherals.splice(idx, 1);
      }
    } else {
      if (idx >= 0) {
        if (pinOverrides) {
          this.state.peripherals[idx].pins = {
            ...this.state.peripherals[idx].pins,
            ...pinOverrides,
          };
        }
      } else {
        this.state.peripherals.push({
          id: spec.id,
          pins: pinOverrides ? { ...pinOverrides } : {},
        });
      }
    }

    this.state.presetId = "custom";
    this.version += 1;
    this.notify();
    const verb = args.attached === false ? "Removed" : "Updated";
    return this.mutationResult(`${verb} ${spec.name} on ${board.name}.`);
  }

  /**
   * Update battery capacity and active duty cycle for runtime calculations.
   */
  setPowerProfile(args) {
    if (!args || typeof args !== "object") {
      return { ok: false, reason: "Power profile parameters are required." };
    }
    if (args.batteryMah !== undefined) {
      const mAh = Number(args.batteryMah);
      if (!Number.isFinite(mAh) || mAh < 100 || mAh > 50000) {
        return {
          ok: false,
          reason: "batteryMah must be a number between 100 and 50000 mAh.",
          field: "batteryMah",
        };
      }
      this.state.batteryMah = Math.round(mAh);
    }
    if (args.dutyCyclePct !== undefined) {
      const duty = Number(args.dutyCyclePct);
      if (!Number.isFinite(duty) || duty < 1 || duty > 100) {
        return {
          ok: false,
          reason: "dutyCyclePct must be a number between 1 and 100 percent.",
          field: "dutyCyclePct",
        };
      }
      this.state.dutyCyclePct = Math.round(duty);
    }
    this.state.presetId = "custom";
    this.version += 1;
    this.notify();
    return this.mutationResult(
      `Power profile set to ${this.state.batteryMah} mAh at ${this.state.dutyCyclePct}% active duty cycle.`
    );
  }

  /**
   * Synchronous read-only pre-check called by BOTH confirmation dialog and sealBuildDossier.
   */
  checkBuildDossier(args) {
    if (!args || typeof args !== "object") {
      return { ok: false, reason: "Dossier details are required." };
    }
    const requesterName = typeof args.requesterName === "string" ? args.requesterName.trim() : "";
    const projectLabel = typeof args.projectLabel === "string" ? args.projectLabel.trim() : "";
    const notes = typeof args.notes === "string" ? args.notes.trim() : "";

    if (!requesterName) {
      return { ok: false, reason: "Requester name is required to seal a build dossier.", field: "requesterName" };
    }
    if (requesterName.length > 80) {
      return { ok: false, reason: "Requester name must be 80 characters or fewer.", field: "requesterName" };
    }
    if (!projectLabel) {
      return { ok: false, reason: "Project label is required to seal a build dossier.", field: "projectLabel" };
    }
    if (projectLabel.length > 80) {
      return { ok: false, reason: "Project label must be 80 characters or fewer.", field: "projectLabel" };
    }
    if (!Number.isInteger(args.expectedVersion) || args.expectedVersion !== this.version) {
      return {
        ok: false,
        reason: `Bench state changed (expected version ${args.expectedVersion}, current version ${this.version}). Read the latest bench state and confirm again.`,
        field: "expectedVersion",
      };
    }

    const evaluation = evaluateBench(this.state);
    if (evaluation.wiring.length === 0) {
      return {
        ok: false,
        reason: "Attach at least one peripheral before sealing a build dossier.",
        field: "peripherals",
      };
    }
    if (evaluation.drc.errorCount > 0) {
      const firstErr = evaluation.drc.findings.find((f) => f.severity === "error");
      return {
        ok: false,
        reason: `Cannot seal dossier while ${evaluation.drc.errorCount} electrical DRC error(s) remain (e.g., ${firstErr.code}: ${firstErr.title}). Fix the errors first.`,
        field: "drc",
      };
    }

    return {
      ok: true,
      requesterName,
      projectLabel,
      notes,
      version: this.version,
      boardName: evaluation.board.name,
      peripherals: evaluation.wiring.map((w) => w.name),
      drcStatus: evaluation.drc.status,
      warningCount: evaluation.drc.warningCount,
      peakMa: evaluation.power.totalPeakMa,
      averageMa: evaluation.power.averageMa,
      runtimeHours: evaluation.power.runtimeHours,
      bomTotalUsd: evaluation.bom.totalUsd,
      evaluation,
    };
  }

  /**
   * Irreversible action: seal a browser-local build dossier with a real Web Crypto SHA-256 digest.
   */
  async sealBuildDossier(args) {
    const check = this.checkBuildDossier(args);
    if (!check.ok) {
      return check;
    }

    const dossierId = `PB-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${String(this.receiptCounter).padStart(3, "0")}`;
    this.receiptCounter += 1;
    const sealedAt = new Date().toISOString();

    const canonicalPayload = {
      dossierId,
      sealedAt,
      version: check.version,
      requesterName: check.requesterName,
      projectLabel: check.projectLabel,
      notes: check.notes,
      boardId: this.state.boardId,
      wifiEnabled: check.evaluation.wifiEnabled,
      wiring: check.evaluation.wiring.map((w) => ({ id: w.id, bus: w.bus, pins: w.pins })),
      drcStatus: check.drcStatus,
      power: {
        batteryMah: check.evaluation.power.batteryMah,
        dutyCyclePct: check.evaluation.power.dutyCyclePct,
        totalPeakMa: check.peakMa,
        averageMa: check.averageMa,
        runtimeHours: check.runtimeHours,
      },
      bomTotalUsd: check.bomTotalUsd,
    };

    const sha256 = await sha256Hex(canonicalPayload);
    const receipt = {
      ok: true,
      simulated: true,
      notice: "Browser-local engineering sign-off dossier sealed with Web Crypto SHA-256. No parts were purchased and no payment was charged.",
      dossierId,
      sealedAt,
      sha256,
      requesterName: check.requesterName,
      projectLabel: check.projectLabel,
      notes: check.notes,
      boardName: check.boardName,
      peripherals: check.peripherals,
      drcStatus: check.drcStatus,
      warningCount: check.warningCount,
      peakMa: check.peakMa,
      averageMa: check.averageMa,
      runtimeHours: check.runtimeHours,
      bomTotalUsd: check.bomTotalUsd,
      boardPinsH: check.evaluation.exports.boardPinsH,
    };

    this.latestDossier = receipt;
    this.dossierHistory.unshift(receipt);
    this.version += 1;
    this.notify();
    return receipt;
  }

  mutationResult(summary) {
    const ev = evaluateBench(this.state);
    return {
      ok: true,
      summary,
      version: this.version,
      boardId: this.state.boardId,
      boardName: ev.board.name,
      wifiEnabled: ev.wifiEnabled,
      drcStatus: ev.drc.status,
      errorCount: ev.drc.errorCount,
      warningCount: ev.drc.warningCount,
      findings: ev.drc.findings,
      power: ev.power,
      bom: ev.bom,
    };
  }
}

export class App {
  static BOARDS = BOARDS;
  static PERIPHERALS = PERIPHERALS;
  static PRESETS = PRESETS;
  static page = new BenchPage();

  static mountUI() {
    if (typeof document === "undefined") {
      return;
    }
    const root = document.querySelector("#bench-root");
    if (!root) {
      return;
    }

    App.bindStaticControls();
    App.page.onChange(() => App.render());
    App.render();
  }

  static bindStaticControls() {
    const boardSelect = document.querySelector("#board-select");
    const wifiToggle = document.querySelector("#wifi-toggle");
    const batteryInput = document.querySelector("#battery-mah");
    const dutyInput = document.querySelector("#duty-cycle");
    const presetButtons = document.querySelectorAll("[data-preset]");
    const tabHeaderBtn = document.querySelector("#tab-header");
    const tabPioBtn = document.querySelector("#tab-pio");
    const copyCodeBtn = document.querySelector("#copy-code-btn");
    const sealForm = document.querySelector("#seal-form");

    if (boardSelect) {
      boardSelect.innerHTML = "";
      for (const b of Object.values(BOARDS)) {
        const opt = document.createElement("option");
        opt.value = b.id;
        opt.textContent = `${b.name} (${b.logicVoltage}V, LDO ${b.rail3v3MaxMa} mA)`;
        boardSelect.append(opt);
      }
      boardSelect.addEventListener("change", () => {
        App.page.configureBoard({ boardId: boardSelect.value });
      });
    }

    if (wifiToggle) {
      wifiToggle.addEventListener("change", () => {
        App.page.configureBoard({ wifiEnabled: wifiToggle.checked });
      });
    }

    if (batteryInput) {
      batteryInput.addEventListener("change", () => {
        App.page.setPowerProfile({ batteryMah: Number(batteryInput.value) });
      });
    }

    if (dutyInput) {
      dutyInput.addEventListener("input", () => {
        App.page.setPowerProfile({ dutyCyclePct: Number(dutyInput.value) });
      });
    }

    for (const btn of presetButtons) {
      btn.addEventListener("click", () => {
        App.page.configureBoard({ presetId: btn.dataset.preset });
      });
    }

    if (tabHeaderBtn && tabPioBtn) {
      tabHeaderBtn.addEventListener("click", () => {
        App.page.activeExportTab = "header";
        App.renderCodeExport(evaluateBench(App.page.state));
      });
      tabPioBtn.addEventListener("click", () => {
        App.page.activeExportTab = "pio";
        App.renderCodeExport(evaluateBench(App.page.state));
      });
    }

    if (copyCodeBtn) {
      copyCodeBtn.addEventListener("click", async () => {
        const codeEl = document.querySelector("#firmware-code");
        if (!codeEl) return;
        try {
          await navigator.clipboard.writeText(codeEl.textContent || "");
          copyCodeBtn.textContent = "Copied";
          setTimeout(() => {
            copyCodeBtn.textContent = "Copy code";
          }, 1500);
        } catch {
          copyCodeBtn.textContent = "Copy manually";
        }
      });
    }

    if (sealForm) {
      sealForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const feedback = document.querySelector("#seal-feedback");
        const requesterName = document.querySelector("#seal-requester")?.value || "";
        const projectLabel = document.querySelector("#seal-project")?.value || "";
        const notes = document.querySelector("#seal-notes")?.value || "";
        const result = await App.page.sealBuildDossier({
          requesterName,
          projectLabel,
          notes,
          expectedVersion: App.page.version,
        });
        if (feedback) {
          if (result.ok) {
            feedback.className = "feedback-ok";
            feedback.textContent = `Sealed ${result.dossierId} (SHA-256: ${result.sha256.slice(0, 16)}...)`;
          } else {
            feedback.className = "feedback-err";
            feedback.textContent = result.reason;
          }
        }
      });
    }
  }

  static render() {
    const ev = evaluateBench(App.page.state);
    const board = BOARDS[App.page.state.boardId];

    // Sync controls
    const boardSelect = document.querySelector("#board-select");
    if (boardSelect) boardSelect.value = App.page.state.boardId;

    const wifiToggle = document.querySelector("#wifi-toggle");
    if (wifiToggle) {
      wifiToggle.disabled = !board.hasWifi;
      wifiToggle.checked = ev.wifiEnabled;
    }
    const wifiLabel = document.querySelector("#wifi-note");
    if (wifiLabel) {
      wifiLabel.textContent = board.hasWifi
        ? "Wi-Fi active blocks ADC2 sampling on GPIO11-GPIO20"
        : "No onboard Wi-Fi radio on this board";
    }

    const batteryInput = document.querySelector("#battery-mah");
    if (batteryInput) batteryInput.value = String(ev.power.batteryMah);

    const dutyInput = document.querySelector("#duty-cycle");
    if (dutyInput) dutyInput.value = String(ev.power.dutyCyclePct);
    const dutyOut = document.querySelector("#duty-cycle-val");
    if (dutyOut) dutyOut.textContent = `${ev.power.dutyCyclePct}%`;

    // Highlight active preset button
    for (const btn of document.querySelectorAll("[data-preset]")) {
      btn.classList.toggle("active", btn.dataset.preset === App.page.state.presetId);
    }

    // Summary metrics bar
    App.setText("#metric-drc", ev.drc.status.replace(/_/g, " "));
    const drcBadge = document.querySelector("#metric-drc-card");
    if (drcBadge) {
      drcBadge.dataset.status = ev.drc.status;
    }
    App.setText("#metric-drc-sub", `${ev.drc.errorCount} errors, ${ev.drc.warningCount} warnings`);
    App.setText("#metric-peak", `${ev.power.totalPeakMa} mA`);
    App.setText("#metric-ldo", `3.3V LDO: ${ev.power.rail3v3PeakMa}/${ev.power.rail3v3MaxMa} mA (${ev.power.ldoLoadPct}%)`);
    App.setText("#metric-runtime", `${ev.power.runtimeHours} h`);
    App.setText("#metric-runtime-sub", `${ev.power.runtimeDays} days at ${ev.power.averageMa} mA avg`);
    App.setText("#metric-bom", `$${ev.bom.totalUsd.toFixed(2)}`);
    App.setText("#metric-bom-sub", `${ev.bom.itemCount} items (rev v${App.page.version})`);

    App.renderPinoutSvg(board, ev);
    App.renderPeripherals(board, ev);
    App.renderDrcFindings(ev);
    App.renderCodeExport(ev);
    App.renderDossierReceipt();
  }

  static renderPinoutSvg(board, ev) {
    const host = document.querySelector("#pinout-svg-host");
    if (!host) return;
    const leftPins = ev.pinStates.filter((p) => p.side === "left");
    const rightPins = ev.pinStates.filter((p) => p.side === "right");
    const rows = Math.max(leftPins.length, rightPins.length);
    const rowH = 26;
    const topPad = 48;
    const height = topPad + rows * rowH + 28;
    const width = 560;

    const statusFill = (status) => {
      if (status === "error") return "#B42318";
      if (status === "warning") return "#9A5B13";
      if (status === "assigned") return "#1B4965";
      return "#E2E6EA";
    };
    const statusText = (status) => (status === "free" ? "#344054" : "#FFFFFF");

    const parts = [
      `<svg viewBox="0 0 ${width} ${height}" class="pinout-svg" role="img" aria-label="${App.esc(board.name)} pinout diagram">`,
      `<rect x="175" y="16" width="210" height="${height - 32}" rx="4" fill="#1F2933" stroke="#0F172A" stroke-width="1.5"/>`,
      `<rect x="235" y="6" width="90" height="16" rx="2" fill="#94A3B8" stroke="#475569" stroke-width="1"/>`,
      `<text x="280" y="17" text-anchor="middle" font-size="9" font-family="monospace" fill="#0F172A">USB-C</text>`,
      `<text x="280" y="42" text-anchor="middle" font-size="11" font-weight="700" font-family="monospace" fill="#F8FAFC">${App.esc(board.name)}</text>`,
      `<text x="280" y="58" text-anchor="middle" font-size="9.5" font-family="monospace" fill="#CBD5E1">${board.logicVoltage}V Logic | LDO ${board.rail3v3MaxMa} mA</text>`,
    ];

    leftPins.forEach((pin, idx) => {
      const y = topPad + idx * rowH;
      const label = pin.uses.length > 0
        ? pin.uses.map((u) => `${u.peripheralId}:${u.signal.toUpperCase()}`).join(", ")
        : pin.roles.slice(0, 2).join("/");
      parts.push(
        `<rect x="122" y="${y}" width="53" height="19" rx="2" fill="${statusFill(pin.status)}"/>`,
        `<text x="148" y="${y + 13}" text-anchor="middle" font-size="9.5" font-family="monospace" font-weight="600" fill="${statusText(pin.status)}">${App.esc(pin.id)}</text>`,
        `<text x="116" y="${y + 13}" text-anchor="end" font-size="9" font-family="monospace" fill="${pin.status === "error" ? "#B42318" : "#475569"}">${App.esc(label.slice(0, 22))}</text>`
      );
    });

    rightPins.forEach((pin, idx) => {
      const y = topPad + idx * rowH;
      const label = pin.uses.length > 0
        ? pin.uses.map((u) => `${u.peripheralId}:${u.signal.toUpperCase()}`).join(", ")
        : pin.roles.slice(0, 2).join("/");
      parts.push(
        `<rect x="385" y="${y}" width="53" height="19" rx="2" fill="${statusFill(pin.status)}"/>`,
        `<text x="411" y="${y + 13}" text-anchor="middle" font-size="9.5" font-family="monospace" font-weight="600" fill="${statusText(pin.status)}">${App.esc(pin.id)}</text>`,
        `<text x="444" y="${y + 13}" text-anchor="start" font-size="9" font-family="monospace" fill="${pin.status === "error" ? "#B42318" : "#475569"}">${App.esc(label.slice(0, 22))}</text>`
      );
    });

    parts.push("</svg>");
    host.innerHTML = parts.join("");
  }

  static renderPeripherals(board, ev) {
    const tbody = document.querySelector("#peripherals-tbody");
    if (!tbody) return;
    tbody.innerHTML = "";
    const attachedMap = new Map(ev.wiring.map((w) => [w.id, w]));

    for (const spec of Object.values(PERIPHERALS)) {
      const attached = attachedMap.get(spec.id);
      const tr = document.createElement("tr");
      tr.className = attached ? "row-attached" : "";

      const tdCheck = document.createElement("td");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = Boolean(attached);
      cb.setAttribute("aria-label", `Attach ${spec.name}`);
      cb.addEventListener("change", () => {
        App.page.setPeripheral({ peripheralId: spec.id, attached: cb.checked });
      });
      tdCheck.append(cb);

      const tdName = document.createElement("td");
      tdName.innerHTML = `<div class="part-name">${App.esc(spec.name)}</div><div class="part-meta">${App.esc(spec.bus.toUpperCase())}${spec.i2cAddress ? ` ${App.esc(spec.i2cAddress)}` : ""} | ${spec.logicVoltages.join("/")}V | ${spec.supplyRail}</div>`;

      const tdCurrent = document.createElement("td");
      tdCurrent.className = "mono num";
      tdCurrent.textContent = `${spec.activeMa} mA`;

      const tdCost = document.createElement("td");
      tdCost.className = "mono num";
      tdCost.textContent = `$${spec.unitCostUsd.toFixed(2)}`;

      const tdPins = document.createElement("td");
      tdPins.className = "pin-cell";
      if (attached) {
        for (const sig of spec.signals) {
          const wrap = document.createElement("label");
          wrap.className = "pin-override";
          const span = document.createElement("span");
          span.textContent = sig.toUpperCase();
          const sel = document.createElement("select");
          sel.setAttribute("aria-label", `${spec.name} ${sig} pin`);
          for (const pin of board.pins) {
            const opt = document.createElement("option");
            opt.value = pin.id;
            opt.textContent = pin.id;
            if (attached.pins[sig] === pin.id) opt.selected = true;
            sel.append(opt);
          }
          sel.addEventListener("change", () => {
            App.page.setPeripheral({
              peripheralId: spec.id,
              attached: true,
              pins: { [sig]: sel.value },
            });
          });
          wrap.append(span, sel);
          tdPins.append(wrap);
        }
      } else {
        tdPins.innerHTML = `<span class="muted">Not wired</span>`;
      }

      tr.append(tdCheck, tdName, tdCurrent, tdCost, tdPins);
      tbody.append(tr);
    }
  }

  static renderDrcFindings(ev) {
    const list = document.querySelector("#drc-findings");
    if (!list) return;
    list.innerHTML = "";
    if (ev.drc.findings.length === 0) {
      const okBox = document.createElement("div");
      okBox.className = "drc-item drc-pass";
      okBox.innerHTML = `<div class="drc-head"><span class="tag tag-pass">PASS</span><strong>All 6 electrical checks passed</strong></div><p>No GPIO collisions, I2C address clashes, logic voltage mismatches, ADC2 Wi-Fi conflicts, strapping hazards, or 3.3V regulator overloads detected.</p>`;
      list.append(okBox);
      return;
    }

    for (const f of ev.drc.findings) {
      const box = document.createElement("div");
      box.className = `drc-item drc-${f.severity}`;
      box.innerHTML = `<div class="drc-head"><span class="tag tag-${f.severity}">${App.esc(f.code)}</span><strong>${App.esc(f.title)}</strong></div><p>${App.esc(f.detail)}</p><p class="drc-fix">Action: ${App.esc(f.fix)}</p>`;
      list.append(box);
    }
  }

  static renderCodeExport(ev) {
    const codeEl = document.querySelector("#firmware-code");
    const tabHeaderBtn = document.querySelector("#tab-header");
    const tabPioBtn = document.querySelector("#tab-pio");
    if (!codeEl) return;
    const isHeader = App.page.activeExportTab === "header";
    if (tabHeaderBtn) tabHeaderBtn.classList.toggle("active", isHeader);
    if (tabPioBtn) tabPioBtn.classList.toggle("active", !isHeader);
    codeEl.textContent = isHeader ? ev.exports.boardPinsH : ev.exports.platformioIni;
  }

  static renderDossierReceipt() {
    const box = document.querySelector("#latest-dossier");
    if (!box) return;
    const d = App.page.latestDossier;
    if (!d) {
      box.innerHTML = `<p class="muted">No build dossier sealed in this browser session yet.</p>`;
      return;
    }
    box.innerHTML = `
      <dl class="receipt-dl">
        <dt>Dossier ID</dt><dd class="mono">${App.esc(d.dossierId)}</dd>
        <dt>SHA-256 Digest</dt><dd class="mono break">${App.esc(d.sha256)}</dd>
        <dt>Project / Requester</dt><dd>${App.esc(d.projectLabel)} (${App.esc(d.requesterName)})</dd>
        <dt>Board &amp; Peripherals</dt><dd>${App.esc(d.boardName)}: ${App.esc(d.peripherals.join(", "))}</dd>
        <dt>DRC &amp; Power</dt><dd>${App.esc(d.drcStatus)} | ${d.peakMa} mA peak | ${d.runtimeHours} h est. | $${d.bomTotalUsd.toFixed(2)} BOM</dd>
      </dl>
    `;
  }

  static setText(selector, value) {
    const el = document.querySelector(selector);
    if (el) el.textContent = value;
  }

  static esc(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
}

if (typeof window !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => App.mountUI());
  } else {
    App.mountUI();
  }
}
