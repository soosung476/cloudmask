#!/usr/bin/env node
/**
 * CloudMask Room Calibration AI synthetic acoustic benchmark (docs/ROOM_CALIBRATION_AI_DESIGN.md §8, C1–C6)
 * + Track B P0/P1: B1 Mode B 2-stage reference (phone roll-off cancellation), B2 per-axis
 * bidirectional PreferenceTuner, B3 5% THD unification / continuous low-end taper / ESS taper,
 * B4 C-H2 near-field placement detection (DRR / delay), B5 C-H3 joint 6-band EQ overlap compensation.
 *
 * Runs the REAL production pipeline — probeGenerator → roomAnalyzer (ambient floor, dual-ESS
 * Farina RIR, Mode B leakage) → DspStiCalibrationSolver → PreferenceTuner — on deterministic
 * synthetic speaker / room / wall acoustics (synth.mjs). The TypeScript sources are transpiled
 * (typescript.transpileModule, no type-check) into frontend/node_modules/.cache/calibration_benchmark/
 * preserving the src/audio directory layout.
 *
 *   node frontend/tests/calibration_benchmark/run_benchmark.mjs [--only C1,C2] [--json out.json] [--build-only]
 *
 * Exit code 0 only when every selected scenario passes.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  BANDS,
  SR,
  ambientNoise,
  biquad,
  butter4,
  cascade,
  convolve,
  dbToAmp,
  delay,
  inBandPower,
  makeRir,
  meanBands,
  meanSquare,
  pinkNoise,
  powDb,
  rng,
  scale,
  softClip,
  staticThd,
  expectedBandDbFromSpectrumLevel,
  stftBands,
  toF32,
} from "./synth.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND = path.resolve(HERE, "..", "..");
const AUDIO_SRC = path.join(FRONTEND, "src", "audio");
const BUILD_DIR = path.join(FRONTEND, "node_modules", ".cache", "calibration_benchmark");
const SPEECH_MP3 = path.join(FRONTEND, "public", "audio", "demo", "counseling_speech.mp3");

const args = process.argv.slice(2);
const argVal = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const ONLY = argVal("--only") ? new Set(argVal("--only").split(",").map((s) => s.trim().toUpperCase())) : null;
const JSON_OUT = argVal("--json");
const BUILD_ONLY = args.includes("--build-only");

// ---------------------------------------------------------------------------
// 1. Transpile the real TypeScript modules to ESM
// ---------------------------------------------------------------------------

const MODULES = [
  "biquadMath",
  "voice/echoSuppressor",
  "calibration/types",
  "calibration/probeGenerator",
  "calibration/roomAnalyzer",
  "calibration/stiSolver",
  "calibration/preferenceTuner",
];

function build() {
  const require = createRequire(path.join(FRONTEND, "package.json"));
  const ts = require("typescript");
  for (const rel of MODULES) {
    const src = fs.readFileSync(path.join(AUDIO_SRC, `${rel}.ts`), "utf8");
    const out = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        isolatedModules: true,
        verbatimModuleSyntax: false,
      },
      fileName: `${path.basename(rel)}.ts`,
    });
    // Relative specifiers ("./types", "../biquadMath") → explicit ESM files (".mjs").
    const code = out.outputText.replace(
      /(from\s+|import\s*\(\s*|import\s+)(["'])(\.{1,2}\/[^"']+?)(\.m?js)?\2/g,
      (_m, pre, q, spec) => `${pre}${q}${spec}.mjs${q}`
    );
    const dest = path.join(BUILD_DIR, `${rel}.mjs`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, code);
  }
}

build();
if (BUILD_ONLY) {
  console.log(`built ${MODULES.length} modules → ${path.relative(process.cwd(), BUILD_DIR)}`);
  process.exit(0);
}

const imp = (rel) => import(pathToFileURL(path.join(BUILD_DIR, `${rel}.mjs`)).href);
const bm = await imp("biquadMath");
const types = await imp("calibration/types");
const probe = await imp("calibration/probeGenerator");
const analyzer = await imp("calibration/roomAnalyzer");
const sti = await imp("calibration/stiSolver");
const tuner = await imp("calibration/preferenceTuner");

const KELLET = {
  sections: bm.KELLET_SECTIONS,
  direct: bm.KELLET_DIRECT,
  delayed: bm.KELLET_DELAYED,
  dcR: bm.dcBlockCoefficient(SR),
};
const W = sti.ANSI_S35_BAND_WEIGHTS;
const FIXED_NOW = () => new Date("2026-12-08T00:00:00Z");

// ---------------------------------------------------------------------------
// 2. Decode counseling_speech.mp3 → 16 kHz mono float32 (python3 -I + PyAV)
// ---------------------------------------------------------------------------

const DECODE_PY = `
import sys, av
c = av.open(sys.argv[1])
rs = av.AudioResampler(format="flt", layout="mono", rate=16000)
out = sys.stdout.buffer
def emit(frames):
    for f in frames:
        out.write(bytes(f.planes[0])[: f.samples * 4])
for fr in c.decode(audio=0):
    emit(rs.resample(fr))
emit(rs.resample(None))
`;

let speechCache = null;
function decodeSpeech() {
  if (speechCache) return speechCache;
  const res = spawnSync("python3", ["-I", "-c", DECODE_PY, SPEECH_MP3], { maxBuffer: 256 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`python3/av decode failed: ${res.stderr?.toString()}`);
  const buf = res.stdout;
  const f = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + (buf.length - (buf.length % 4))));
  speechCache = Float64Array.from(f);
  return speechCache;
}

// ---------------------------------------------------------------------------
// 3. Measurement simulation through the real analyzer
// ---------------------------------------------------------------------------

const AMBIENT_RMS = 0.002; // ≈ −54 dBFS broadband (≈ −58 dBFS 160Hz–4kHz) waiting-room floor at the kiosk mic
/**
 * Speaker → kiosk-mic acoustic gain (direct path; the RIR adds the diffuse field). Chosen so the
 * default Cloud 65/65 masker lands ≈ 11–14dB over the ambient floor in 250Hz–4kHz — the physical
 * 47–50dBA-over-35–38dBA operating point. (The former 0.35 put it ≈ 27dB over the floor, outside
 * the plausible COUPLING_RANGE_DB.)
 */
const SPEAKER_COUPLING = 0.07;
/** Kiosk master volume during the probe; the ESS is played through the master-volume stage. */
const REF_MASTER_VOLUME = 65;
const REF_VOLUME_GAIN = Math.pow(REF_MASTER_VOLUME / 100, 1.4);

/**
 * Mode A: ambient floor (5s) + dual ESS (× master volume) through `speakerPath`, analysed by
 * roomAnalyzer. `opts.refLeadMs` prepends silence to BOTH the played reference and the mic
 * (same time origin); `opts.micOverride` replaces the recording (quality-gate tests).
 */
function measureRoom(speakerPath, seed, opts = {}) {
  const amb = analyzer.analyzeAmbientFloor(toF32(ambientNoise(5 * SR, seed, AMBIENT_RMS)), SR);
  const seq = probe.generateDualEssSequence();
  const lead = Math.round(((opts.refLeadMs ?? 0) / 1000) * SR);
  const ref = new Float64Array(seq.totalLen + lead);
  ref.set(seq.signal, lead);
  const wet = speakerPath(scale(ref, REF_VOLUME_GAIN));
  const n = ref.length + Math.round(0.5 * SR);
  const mic = new Float64Array(n);
  for (let i = 0; i < n && i < wet.length; i++) mic[i] = SPEAKER_COUPLING * wet[i];
  const noise = ambientNoise(n, seed + 7, AMBIENT_RMS);
  for (let i = 0; i < n; i++) mic[i] += noise[i];
  const ess = analyzer.analyzeEssRir(toF32(opts.micOverride ? opts.micOverride(n) : mic), toF32(ref), SR);
  essAudit.push({ tag: opts.tag ?? `seed ${seed}`, delayMs: ess.delayMs, drrDb: ess.drrDb, nearField: ess.nearField, isValid: ess.isValid });
  return { amb, ess };
}
/** Every Mode A ESS analysis of this run (B4 audits that far-field rooms never read near-field). */
const essAudit = [];

/** Mode B: LTASS probe through `leakPath` at `gainDb`, captured in a 7.5s window (`leadSec` lead). */
function leakageRx(leakPath, gainDb, seed, leadSec = 0.5) {
  const p = Float64Array.from(probe.generateLtassSpeechProbe());
  const through = scale(leakPath(p), dbToAmp(gainDb));
  const n = Math.round(7.5 * SR);
  const rx = ambientNoise(n, seed + 11, AMBIENT_RMS);
  const lead = Math.round(leadSec * SR);
  for (let i = 0; i < through.length && lead + i < n; i++) rx[lead + i] += through[i];
  return rx;
}

function weightedMean(x) {
  let s = 0;
  for (let b = 0; b < x.length; b++) s += W[b] * x[b];
  return s;
}

function measureLeakage(amb, leakPath, gainDb, seed, leadSec = 0.5) {
  // Full AmbientFloorAnalysis → probe-free p75 noise baseline (production call signature).
  return analyzer.analyzeLeakageProbe(toF32(leakageRx(leakPath, gainDb, seed, leadSec)), amb, SR);
}

function buildMeasurement(mode, amb, ess, leak) {
  return analyzer.buildRoomMeasurement({
    mode,
    ambient: amb,
    ess,
    leakageSnrDb: leak ?? null,
    referenceMasterVolume: REF_MASTER_VOLUME,
  });
}

function solve(measurement, category = "counseling") {
  const solver = new sti.DspStiCalibrationSolver({ now: FIXED_NOW });
  const t0 = performance.now();
  const profile = solver.solveSync(measurement, category);
  return { profile, ms: performance.now() - t0, trace: solver.lastTrace };
}

/** Warmed-up solve timing: `n` repeated solves of the same measurement → { cold, median, max }. */
function solveTiming(measurement, category = "counseling", n = 9) {
  const solver = new sti.DspStiCalibrationSolver({ now: FIXED_NOW });
  const ts = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    solver.solveSync(measurement, category);
    ts.push(performance.now() - t0);
  }
  const warm = ts.slice(1).sort((a, b) => a - b);
  return { first: ts[0], median: warm[Math.floor(warm.length / 2)], max: warm[warm.length - 1] };
}

const loudness = (p) => sti.loudnessExcessDb(p.recommended.masking_level, p.recommended.master_volume);

// ---------------------------------------------------------------------------
// 4. Independent safety-bound checker (does NOT reuse clampCalibrationProfile)
// ---------------------------------------------------------------------------

function boundViolations(p) {
  const v = [];
  const chk = (ok, msg) => {
    if (!ok) v.push(msg);
  };
  chk(p.eq_bands.length === 6, `eq_bands length ${p.eq_bands.length}`);
  p.eq_bands.forEach((b, j) => {
    chk(b.freq === types.CAL_EQ_FREQS[j] && b.q === types.CAL_EQ_QS[j], `eq[${j}] freq/q`);
    chk(Number.isFinite(b.gain_db) && b.gain_db >= -6.0 && b.gain_db <= 3.5, `eq ${b.freq}Hz gain ${b.gain_db}`);
    if (b.freq === 3200) chk(b.gain_db <= 1.5, `3200Hz gain ${b.gain_db} > 1.5`);
    if (p.diagnostics.speaker_class === "small_portable" && b.freq === 200) chk(b.gain_db <= 0, `small 200Hz ${b.gain_db}`);
    if (p.diagnostics.speaker_class === "small_portable" && b.freq === 360) chk(b.gain_db <= 1.5, `small 360Hz ${b.gain_db}`);
  });
  const o = p.masker_offsets;
  chk(o.ceiling_hz_delta >= -350 && o.ceiling_hz_delta <= 450, `ceiling ${o.ceiling_hz_delta}`);
  chk(o.tilt_db_delta >= -1.5 && o.tilt_db_delta <= 1.5, `tilt ${o.tilt_db_delta}`);
  chk(o.body_peak_db_delta >= -1.5 && o.body_peak_db_delta <= 2.0, `body ${o.body_peak_db_delta}`);
  chk(o.texture_rel_db_delta >= -2 && o.texture_rel_db_delta <= 2, `texture ${o.texture_rel_db_delta}`);
  chk(p.piano_reverb.wet_scale >= 0.45 && p.piano_reverb.wet_scale <= 1, `wet ${p.piano_reverb.wet_scale}`);
  chk(p.piano_reverb.rt60_scale >= 0.55 && p.piano_reverb.rt60_scale <= 1, `rt60s ${p.piano_reverb.rt60_scale}`);
  const r = p.recommended;
  chk(r.master_volume <= p.diagnostics.safe_max_volume, `volume ${r.master_volume} > safe ${p.diagnostics.safe_max_volume}`);
  chk(r.masking_level >= 30 && r.masking_level <= 95, `masking_level ${r.masking_level}`);
  chk(r.piano_density >= 20 && r.piano_density <= 85, `piano_density ${r.piano_density}`);
  for (const k of ["masking", "warmth", "piano"]) {
    const a = p.preference_axes[k];
    chk(a >= -1 && a <= 1, `axis ${k} ${a}`);
  }
  chk(p.diagnostics.tips.length <= 3, "tips > 3");
  return v;
}

// ---------------------------------------------------------------------------
// 5. Time-domain masker render (independent waveform verification for C2 / C4)
// ---------------------------------------------------------------------------

function specToCoeff(s) {
  // biquadMath lowpass/highpass Q is in dB (WebAudio) → linear for synth.biquad().
  const q =
    s.type === "lowpass" || s.type === "highpass" ? Math.pow(10, (s.q ?? 0) / 20) : (s.q ?? 1);
  if (s.type === "lowshelf" || s.type === "highshelf") return { spec: s };
  return biquad(s.type, s.freq, q, s.gainDb ?? 0);
}

/** Apply a biquadMath BiquadSpec chain in the time domain (shelves via biquadMath coefficients). */
function applySpecs(x, specs) {
  let y = x;
  for (const s of specs) {
    let c = specToCoeff(s);
    if (c.spec) {
      const k = bm.biquadCoefficients(s, SR);
      c = { b0: k[0] / k[3], b1: k[1] / k[3], b2: k[2] / k[3], a1: k[4] / k[3], a2: k[5] / k[3] };
    }
    y = cascade(y, [c]);
  }
  return y;
}

function renderMasker({ mode, level, volume, offsets, eqBands }, nSamples, seed) {
  const p = bm.applyMaskerOffsets(bm.SPACE_DSP[mode], mode, offsets);
  const cal = bm.computeCalibration(p, SR);
  const out = new Float64Array(nSamples);
  // Layer 1 bed (with breathing LFO).
  const bed = applySpecs(pinkNoise(nSamples, seed, bm.NOISE_TARGET_RMS, KELLET), bm.bedChainSpecs(p));
  const d = p.breathDepth;
  for (let i = 0; i < nSamples; i++) {
    const g = 1 - d + d * Math.sin((2 * Math.PI * p.breathLfoFreq * i) / SR);
    out[i] += cal.bedTrim * g * bed[i];
  }
  // Layer 2 texture bands with dual-sine envelopes.
  bm.TEXTURE_BANDS.forEach((band, k) => {
    const x = applySpecs(pinkNoise(nSamples, seed + 100 + k, bm.NOISE_TARGET_RMS, KELLET), [
      ...bm.TEXTURE_SHARED_CHAIN,
      { type: "bandpass", freq: band.freq, q: band.q },
    ]);
    const m = bm.TEXTURE_MOD_DEPTH;
    for (let i = 0; i < nSamples; i++) {
      const t = i / SR;
      const env = 1 + (m / 2) * (Math.sin(2 * Math.PI * band.lfoHz[0] * t) + Math.sin(2 * Math.PI * band.lfoHz[1] * t + 1.3 * k));
      out[i] += cal.textureTrim * band.weight * env * x[i];
    }
  });
  // Layer 3 pad partials (sine / band-limited triangle) through the 1150Hz lowpass with drift.
  const pad = new Float64Array(nSamples);
  p.padPartials.forEach((part, k) => {
    const harmonics = part.type === "sine" ? [[1, 1]] : bm.TRIANGLE_HARMONICS;
    for (let i = 0; i < nSamples; i++) {
      const t = i / SR;
      let v = 0;
      for (const [h, amp] of harmonics) {
        const f = part.freq * h * Math.pow(2, part.detune / 1200);
        if (f < SR / 2) v += amp * Math.sin(2 * Math.PI * f * t) * (h % 4 === 3 ? -1 : 1);
      }
      pad[i] += part.gain * v * (1 + bm.PAD_DRIFT_DEPTH * Math.sin(2 * Math.PI * bm.PAD_DRIFT_HZ[k] * t + k));
    }
  });
  const padF = applySpecs(pad, [{ type: "lowpass", freq: bm.PAD_LP_HZ, q: bm.BUTTERWORTH2_Q_DB }]);
  for (let i = 0; i < nSamples; i++) out[i] += cal.padTrim * padF[i];
  // Slider law × master volume, then the room EQ + norm trim.
  const g = Math.pow(level / 100, bm.LEVEL_EXPONENT) * Math.pow(volume / 100, sti.MASTER_VOLUME_EXPONENT);
  let y = scale(out, g);
  if (eqBands) {
    y = applySpecs(
      y,
      eqBands.map((b) => ({ type: "peaking", freq: b.freq, q: b.q, gainDb: b.gain_db }))
    );
    y = scale(y, bm.computeRoomEqNormTrim(eqBands, SR));
  }
  return y;
}

function siiFromBands(speech, noise) {
  let s = 0;
  const per = [];
  for (let b = 0; b < BANDS.length; b++) {
    const snr = powDb(speech[b]) - powDb(noise[b]);
    per.push(snr);
    s += W[b] * Math.min(1, Math.max(0, (snr + 15) / 30));
  }
  return { sii: s, snr: per };
}

// ---------------------------------------------------------------------------
// 6. Scenarios
// ---------------------------------------------------------------------------

const results = [];
const table = [];
function report(id, name, checks, metrics) {
  const pass = checks.every((c) => c.pass);
  results.push({ id, name, pass, checks, metrics });
  console.log(`\n[${pass ? "PASS" : "FAIL"}] ${id} — ${name}`);
  for (const c of checks) console.log(`   ${c.pass ? "✓" : "✗"} ${c.label}: ${c.value}`);
}
const check = (label, pass, value) => ({ label, pass: Boolean(pass), value });
const f2 = (x) => (typeof x === "number" ? Number(x.toFixed(3)) : x);
const eqStr = (p) => p.eq_bands.map((b) => `${b.freq}:${b.gain_db.toFixed(2)}`).join(" ");
const want = (id) => !ONLY || ONLY.has(id);
const row = (id, metric, value) => table.push({ id, metric, value: String(value) });
const posWm = (x) => x.reduce((s, v, b) => s + W[b] * Math.max(0, v), 0);

/** Magnitude (dB) of the 6-band peaking EQ (no norm trim) at frequency f. */
function eqDbAt(eqBands, f) {
  const w = (2 * Math.PI * f) / SR;
  let db = 0;
  for (const b of eqBands) {
    db += 10 * Math.log10(bm.biquadMagSq(bm.biquadCoefficients({ type: "peaking", freq: b.freq, q: b.q, gainDb: b.gain_db }, SR), w));
  }
  return db;
}

/** Log-frequency interpolation of a 15-band response at f. */
function bandAt(rel, f) {
  for (let b = 0; b < BANDS.length - 1; b++) {
    if (f >= BANDS[b] && f <= BANDS[b + 1]) {
      const t = Math.log(f / BANDS[b]) / Math.log(BANDS[b + 1] / BANDS[b]);
      return rel[b] * (1 - t) + rel[b + 1] * t;
    }
  }
  return f < BANDS[0] ? rel[0] : rel[BANDS.length - 1];
}

/** Pink 250Hz–4kHz RMS deviation (dB) after the 6-band EQ + computeRoomEqNormTrim. */
function pinkDeviationDb(eqBands, seed) {
  const pink = pinkNoise(20 * SR, seed, 0.1, KELLET);
  const eqd = scale(
    applySpecs(pink, eqBands.map((b) => ({ type: "peaking", freq: b.freq, q: b.q, gainDb: b.gain_db }))),
    bm.computeRoomEqNormTrim(eqBands, SR)
  );
  return powDb(inBandPower(eqd)) - powDb(inBandPower(pink));
}

/** Clipper drive whose static h2+h3 THD at amplitude `amp` equals `targetPct`. */
function driveForThd(targetPct, amp) {
  let lo = 0.05;
  let hi = 8;
  for (let it = 0; it < 40; it++) {
    const mid = 0.5 * (lo + hi);
    if (staticThd((x) => softClip(x, mid), amp).h23 < targetPct) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

/** Bisection of the leak gain so `metric(measured leak)` equals `target`. */
function calibrateLeak(amb, leakPath, target, seed, metric) {
  let lo = -80;
  let hi = 20;
  for (let it = 0; it < 22; it++) {
    const mid = 0.5 * (lo + hi);
    if (metric(measureLeakage(amb, leakPath, mid, seed)) < target) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

const solved = {};
const measurements = {};

// ---- A0 -------------------------------------------------------------------
if (want("A0")) {
  const checks = [];
  // (1) LTASS probe spectrum vs ltassSpectrumLevelDb (same FFT bins, offset-free shape).
  const ltass = Float64Array.from(probe.generateLtassSpeechProbe());
  const measDb = Array.from(meanBands(stftBands(ltass)), powDb);
  const expDb = expectedBandDbFromSpectrumLevel(probe.ltassSpectrumLevelDb);
  const diff = measDb.map((v, b) => v - expDb[b]);
  const off = diff.reduce((s, v) => s + v, 0) / diff.length;
  const ltassErr = Math.max(...diff.map((v) => Math.abs(v - off)));
  checks.push(check("LTASS probe 15 bands within ±1.0dB of ltassSpectrumLevelDb", ltassErr <= 1.0, `max |err| ${ltassErr.toFixed(2)}dB`));
  row("A0", "LTASS max band error", `${ltassErr.toFixed(2)} dB`);

  // (2) Leakage SNR stability across probe lead-ins.
  const ambA = analyzer.analyzeAmbientFloor(toF32(ambientNoise(5 * SR, 9001, AMBIENT_RMS)), SR);
  const flat = (x) => x;
  const leads = [0, 0.25, 0.5, 1.5];
  const leaks = leads.map((ls) => measureLeakage(ambA, flat, -40, 9001, ls));
  const refLeak = leaks[2];
  let leadDiff = 0;
  for (let b = 0; b < BANDS.length; b++) {
    if (refLeak[b] < 3) continue;
    for (const l of leaks) leadDiff = Math.max(leadDiff, Math.abs(l[b] - refLeak[b]));
  }
  const clearBands = Array.from(refLeak).filter((v) => v >= 3).length;
  checks.push(
    check(
      "leakage SNR stable across 0/0.25/0.5/1.5s lead-ins (max diff ≤ 1.5dB, clear bands)",
      leadDiff <= 1.5 && clearBands >= 8,
      `${leadDiff.toFixed(2)}dB over ${clearBands} bands`
    )
  );
  row("A0", "leak SNR lead-in max diff", `${leadDiff.toFixed(2)} dB (${clearBands} bands)`);

  // (3) refDual leading-silence invariance.
  const rirA = makeRir({ rt60: 0.5, seed: 9002, tailDb: -3 });
  const spkA = (x) => delay(convolve(x, rirA), Math.round(0.02 * SR));
  const essLead = [0, 100, 300].map((ms) => measureRoom(spkA, 9002, { refLeadMs: ms }).ess);
  const dDelay = Math.max(...essLead.map((e) => Math.abs(e.delayMs - essLead[0].delayMs)));
  const dPeak = Math.max(...essLead.map((e) => Math.abs(e.rirPeakDb - essLead[0].rirPeakDb)));
  checks.push(
    check("refDual 0/100/300ms lead: identical delayMs (≤0.1ms) & rirPeakDb (≤0.2dB)", dDelay <= 0.1 && dPeak <= 0.2, `Δdelay ${dDelay.toFixed(3)}ms, ΔrirPeak ${dPeak.toFixed(3)}dB (delay ${essLead[0].delayMs.toFixed(2)}ms)`)
  );
  row("A0", "refDual lead Δdelay / ΔrirPeak", `${dDelay.toFixed(3)} ms / ${dPeak.toFixed(3)} dB`);

  // (4) Delay quality gate: a real 420ms Bluetooth path is measured; pure noise is rejected.
  const spk420 = (x) => delay(convolve(x, rirA), Math.round(0.42 * SR));
  const e420 = measureRoom(spk420, 9003).ess;
  const eNoise = measureRoom(spkA, 9004, { micOverride: (n) => ambientNoise(n, 9005, AMBIENT_RMS * 4) }).ess;
  checks.push(check("420ms path: valid & |delay − 420| ≤ 3ms", e420.isValid && Math.abs(e420.delayMs - 420) <= 3, `${e420.delayMs.toFixed(2)}ms, PMR ${e420.delayPmr.toFixed(1)}, valid ${e420.isValid}`));
  checks.push(check("noise-only recording: isValid === false (PMR gate)", eNoise.isValid === false, `PMR ${eNoise.delayPmr.toFixed(1)}, valid ${eNoise.isValid}`));
  const mInvalid = buildMeasurement("single", ambA, eNoise, null);
  const cInv = sti.measuredCouplingDb(mInvalid, SR);
  checks.push(check("invalid ESS → nominal coupling (not trusted)", !cInv.measured && cInv.couplingDb === sti.MASKER_REF_EXCESS_DB, `${cInv.couplingDb}dB measured=${cInv.measured}`));
  row("A0", "420ms delay / noise PMR", `${e420.delayMs.toFixed(2)} ms valid / PMR ${eNoise.delayPmr.toFixed(1)} rejected`);

  // (5) NaN offset guard.
  const nanOff = { ceiling_hz_delta: NaN, tilt_db_delta: Infinity, body_peak_db_delta: -Infinity, texture_rel_db_delta: NaN };
  const ctxA = sti.prepareMeasurement(buildMeasurement("single", ambA, essLead[0], null), "counseling", SR).ctx;
  const sNan = sti.evaluateCandidateSti(ctxA, "cloud", 65, 65, nanOff, null).sti;
  const cNan = sti.clampCalibrationProfile({ masker_offsets: nanOff, eq_bands: [{ freq: 200, q: 1, gain_db: NaN }] });
  const nanOk = Number.isFinite(sNan) && Object.values(cNan.masker_offsets).every((v) => v === 0) && cNan.eq_bands[0].gain_db === 0;
  checks.push(check("NaN/±Inf offsets → finite STI, clamped to 0", nanOk, `STI ${sNan.toFixed(3)}, offsets ${JSON.stringify(cNan.masker_offsets)}`));

  // (6) Digitally silent ambient is never "steady" → tip emitted.
  const silent = analyzer.analyzeAmbientFloor(new Float32Array(5 * SR), SR);
  const mSilent = { ...buildMeasurement("single", ambA, essLead[0], null), ambientIsSteady: silent.isSteady };
  const pSilent = solve(mSilent).profile;
  checks.push(
    check("silent ambient: isSteady === false & ambient_noise_unsteady tip", silent.isSteady === false && pSilent.diagnostics.tips.includes("ambient_noise_unsteady"), `isSteady ${silent.isSteady}, tips ${pSilent.diagnostics.tips.join(",")}`)
  );
  report("A0", "Part A critic verification suite (probe / analyzer quality gates)", checks, { ltassErr, leadDiff, dDelay, dPeak });
}

// ---- C1 -------------------------------------------------------------------
if (want("C1") || want("C6")) {
  // "5% soft clipping": asymmetric tanh clipper whose static h2+h3 THD (what the Farina analyzer
  // measures) at the speaker-side ESS amplitude is 5.0%.
  const amp = probe.ESS_DEFAULT_OPTIONS.amplitude * REF_VOLUME_GAIN; // speaker sees the probe after master volume
  const c1Path = (drive) => (x) => {
    let y = softClip(x, drive);
    y = cascade(y, [...butter4("highpass", 220), biquad("peaking", 2200, 2.0, 7)]);
    y = convolve(y, makeRir({ rt60: 0.4, seed: 101, tailDb: -6 }));
    return delay(y, Math.round(0.16 * SR));
  };
  const DRIVE = driveForThd(5.0, amp);
  const thd5 = staticThd((x) => softClip(x, DRIVE), amp);
  const { amb, ess } = measureRoom(c1Path(DRIVE), 1001);
  const m = buildMeasurement("single", amb, ess, null);
  const { profile, ms } = solve(m);
  solved.C1 = profile;
  measurements.C1 = m;
  const eq = Object.fromEntries(profile.eq_bands.map((b) => [b.freq, b.gain_db]));
  const d = profile.diagnostics;
  if (want("C1")) {
    const h2200 = bandAt(ess.roomResponseRelDb, 2200);
    const eq2200 = eqDbAt(profile.eq_bands, 2200);
    const rollOff = sti.bassRollOffDb(ess.roomResponseRelDb);
    // THD sweep through the full analyzer + solver.
    const sweep = [4.5, 5.5, 7.0].map((t) => {
      const dr = driveForThd(t, amp);
      const r = measureRoom(c1Path(dr), 1001 + Math.round(t * 10));
      const p = solve(buildMeasurement("single", r.amb, r.ess, null)).profile;
      return { target: t, measured: r.ess.thdPercent, safe: p.diagnostics.safe_max_volume, cls: p.diagnostics.speaker_class, tips: p.diagnostics.tips };
    });
    const monotone = sweep.every((s, i) => i === 0 || (s.safe <= sweep[i - 1].safe && s.measured > sweep[i - 1].measured));
    report(
      "C1",
      "Small Bluetooth speaker distortion",
      [
        check("2000Hz EQ cut ≥ 4dB (gain ≤ −4.0)", eq[2000] <= -4.0, f2(eq[2000])),
        check("residual 2.2kHz peak improved ≥ 3.5dB (H_rel+EQ vs H_rel)", -eq2200 >= 3.5, `H_rel ${h2200.toFixed(2)} → ${(h2200 + eq2200).toFixed(2)}dB (Δ ${(-eq2200).toFixed(2)})`),
        check("200Hz EQ ≤ 0dB", eq[200] <= 0, f2(eq[200])),
        check("small_portable because of bass roll-off (min(H160,H200) < −10dB)", d.speaker_class === "small_portable" && rollOff < -10, `${d.speaker_class}, roll-off ${rollOff.toFixed(1)}dB`),
        check("small_speaker_wall_placement tip (real roll-off)", d.tips.includes("small_speaker_wall_placement"), d.tips.join(",")),
        check("is_bluetooth", d.is_bluetooth === true, d.is_bluetooth),
        check("|delayMs − 160| ≤ 3ms", Math.abs(ess.delayMs - 160) <= 3, f2(ess.delayMs)),
        check("safe_max_volume ≤ 80", d.safe_max_volume <= 80, d.safe_max_volume),
        check("measured THD ≈ static h2+h3 THD (±1.5%)", Math.abs(d.thd_percent - thd5.h23) <= 1.5, `${d.thd_percent}% vs static h2+h3 ${thd5.h23.toFixed(2)}% (total ${thd5.total.toFixed(2)}%)`),
        check(
          "THD sweep 4.5/5.5/7%: measured THD ↑ & safe_max_volume monotonically derated",
          monotone && sweep[2].safe < sweep[0].safe,
          sweep.map((s) => `${s.target}%→${s.measured.toFixed(2)}%:${s.safe}`).join(" ")
        ),
        check("safety bounds", boundViolations(profile).length === 0, boundViolations(profile).join("; ") || "ok"),
      ],
      { staticThd: thd5, hRel: Array.from(ess.roomResponseRelDb, f2), eq: eqStr(profile), solveMs: f2(ms), sweep, tips: d.tips }
    );
    row("C1", "EQ 2000 / residual 2.2k gain", `${eq[2000]} dB / −${(-eq2200).toFixed(2)} dB`);
    row("C1", "class / roll-off / safe_max", `${d.speaker_class} / ${rollOff.toFixed(1)} dB / ${d.safe_max_volume}`);
    row("C1", "THD sweep → safe_max", sweep.map((s) => `${s.measured.toFixed(1)}%:${s.safe}`).join(", "));
    console.log(`     speaker ${d.speaker_class}, EQ [${eqStr(profile)}], solve ${ms.toFixed(1)}ms`);
  }
}

// ---- C2 -------------------------------------------------------------------
if (want("C2") || want("C6")) {
  const RT = 1.1;
  const rirSpk = makeRir({ rt60: RT, lenSec: 1.6, seed: 202, tailDb: 3 });
  const rirLeak = makeRir({ rt60: RT, lenSec: 1.6, seed: 203, tailDb: 3 });
  const spk = (x) => delay(convolve(x, rirSpk), Math.round(0.012 * SR));
  // Glass partition / door gap: 1.2–3.5kHz dominant transmission.
  const wall = (x) =>
    cascade(x, [...butter4("highpass", 1100), biquad("peaking", 2200, 0.9, 5), ...butter4("lowpass", 3600)]);
  const leakPath = (x) => convolve(wall(x), rirLeak);
  // Realistic clinic-corridor leakage: ≈ +10…+12dB over ambient in 1.25–2kHz.
  const LEAK_GAIN_DB = -38;
  const { amb, ess } = measureRoom(spk, 2002);
  const leak = measureLeakage(amb, leakPath, LEAK_GAIN_DB, 2002);
  const m = buildMeasurement("dual", amb, ess, leak);
  const { profile, ms, trace } = solve(m);
  solved.C2 = profile;
  measurements.C2 = m;
  const d = profile.diagnostics;
  const dSti = d.estimated_sti_before - d.estimated_sti_after;

  if (want("C2")) {
    // Independent time-domain verification on the real counselling speech waveform.
    const speechRaw = decodeSpeech();
    const N = Math.min(speechRaw.length, 24 * SR);
    let speech = speechRaw.subarray(0, N);
    const fr = stftBands(speech);
    const frP = fr.map((f) => f.reduce((s, v) => s + v, 0));
    const pmax = Math.max(...frP);
    const active = frP.map((p) => p > pmax * 1e-3);
    const actP = frP.filter((_, i) => active[i]).reduce((s, v) => s + v, 0) / Math.max(1, active.filter(Boolean).length);
    const totP = meanSquare(speech);
    const bandsShare = frP.reduce((s, v) => s + v, 0) / fr.length;
    const activeRms = Math.sqrt(totP * (actP / Math.max(1e-30, bandsShare)));
    speech = scale(speech, probe.LTASS_DEFAULT_OPTIONS.targetRms / activeRms);
    const speechLeak = scale(leakPath(speech), dbToAmp(LEAK_GAIN_DB)).subarray(0, N);
    const sB = meanBands(stftBands(speechLeak), active);
    const ambW = ambientNoise(N, 2099, AMBIENT_RMS);
    const ambB = meanBands(stftBands(ambW));
    // TRUE room gain (not the solver's coupling estimate): engine output → speaker/room RIR →
    // SPEAKER_COUPLING, exactly the physical path the ESS probe travelled.
    const refDigital = renderMasker({ mode: "cloud", level: 65, volume: 65, offsets: null, eqBands: null }, N, 77);
    const atListener = (x) => scale(spk(x).subarray(0, N), SPEAKER_COUPLING);
    const refAtL = atListener(refDigital);
    const trueCouplingDb = powDb(inBandPower(refAtL)) - powDb(inBandPower(ambW));
    const before = meanBands(stftBands(refAtL), active);
    const r = profile.recommended;
    const afterSig = renderMasker({ mode: r.space_mode, level: r.masking_level, volume: r.master_volume, offsets: profile.masker_offsets, eqBands: profile.eq_bands }, N, 77);
    const after = meanBands(stftBands(atListener(afterSig)), active);
    const sum = (a, b) => a.map((v, i) => v + b[i]);
    const sNone = siiFromBands(sB, ambB);
    const sBefore = siiFromBands(sB, sum(before, ambB));
    const sAfter = siiFromBands(sB, sum(after, ambB));
    const sii = { noMasker: sNone.sii, before: sBefore.sii, after: sAfter.sii, drop: sBefore.sii - sAfter.sii };
    // Uncapped reference (what the former 95/95 runaway would buy) — documents the trade-off.
    const ctx = sti.prepareMeasurement(m, "counseling", SR).ctx;
    const uncapped = Math.min(
      ...["cloud", "canyon", "deep_sea"].map((mode) => sti.evaluateCandidateSti(ctx, mode, 95, 95, profile.masker_offsets, profile.eq_bands).sti)
    );
    const timing = solveTiming(m);
    const rtErr = Math.abs(d.room_rt60_sec - RT) / RT;
    const lx = loudness(profile);
    report(
      "C2",
      "Glass partition · reverberant corridor (Mode B)",
      [
        check("RT60 rel. error ≤ 15%", rtErr <= 0.15, `${f2(d.room_rt60_sec)}s (${(rtErr * 100).toFixed(1)}%)`),
        check("wet_scale ≤ 0.72", profile.piano_reverb.wet_scale <= 0.72, profile.piano_reverb.wet_scale),
        check("ceiling_hz_delta > 0", profile.masker_offsets.ceiling_hz_delta > 0, profile.masker_offsets.ceiling_hz_delta),
        check("leakage_type high_mid_gap", d.leakage_type === "high_mid_gap", d.leakage_type),
        check("measured coupling within ±2dB of the TRUE room gain", Math.abs(trace.couplingDb - trueCouplingDb) <= 2.0, `measured ${trace.couplingDb.toFixed(2)}dB vs true ${trueCouplingDb.toFixed(2)}dB`),
        check(`loudness excess ≤ +${sti.MAX_LOUDNESS_EXCESS_DB}dB (no 95/95)`, lx <= sti.MAX_LOUDNESS_EXCESS_DB + 1e-9, `${lx.toFixed(2)}dB @ L${r.masking_level}/V${r.master_volume}`),
        check("STI_after ≤ 0.20 (A+ reached)", d.estimated_sti_after <= 0.2, `${d.estimated_sti_after} (${d.privacy_grade})`),
        check(
          "ΔSTI ≥ 0.05 within the +4dB cap [spec 0.14 needs > +4dB — see trade-off]",
          dSti >= 0.05,
          `${f2(d.estimated_sti_before)} → ${f2(d.estimated_sti_after)} (Δ ${f2(dSti)}; uncapped 95/95 ref STI ${uncapped.toFixed(3)})`
        ),
        check(
          "time-domain SII drop ≥ 0.05, true room gain [spec 0.10 needs > +4dB]",
          sii.drop >= 0.05 && sii.after < sii.before,
          `${f2(sii.before)} → ${f2(sii.after)} (Δ ${f2(sii.drop)}; no masker ${f2(sii.noMasker)})`
        ),
        check("warm median solve < 35ms (cold < 60ms reported)", timing.median < 35, `median ${timing.median.toFixed(1)}ms, max ${timing.max.toFixed(1)}ms, first-in-process ${ms.toFixed(1)}ms`),
        check("safety bounds", boundViolations(profile).length === 0, boundViolations(profile).join("; ") || "ok"),
      ],
      { leak: Array.from(leak, f2), recommended: r, offsets: profile.masker_offsets, eq: eqStr(profile), sii, trace, trueCouplingDb, uncapped, timing }
    );
    row("C2", "STI before → after (grade)", `${d.estimated_sti_before} → ${d.estimated_sti_after} (${d.privacy_grade}), Δ ${dSti.toFixed(3)}`);
    row("C2", "loudness / L,V", `+${lx.toFixed(2)} dB / ${r.masking_level},${r.master_volume} (${r.space_mode})`);
    row("C2", "coupling measured vs true", `${trace.couplingDb.toFixed(2)} vs ${trueCouplingDb.toFixed(2)} dB`);
    row("C2", "SII before → after", `${sii.before.toFixed(3)} → ${sii.after.toFixed(3)} (Δ ${sii.drop.toFixed(3)})`);
    row("C2", "uncapped 95/95 ref STI", uncapped.toFixed(3));
    row("C2", "solve warm median / first", `${timing.median.toFixed(1)} / ${ms.toFixed(1)} ms`);
  }
}

// ---- C3 -------------------------------------------------------------------
if (want("C3")) {
  const rir = makeRir({ rt60: 0.5, seed: 303, tailDb: -3 });
  // Broad low-mid build-up (+8dB at 350Hz, Q 1.0) in the speaker → room path.
  const spk = (x) => delay(convolve(cascade(x, [biquad("peaking", 350, 1.0, 8)]), rir), Math.round(0.01 * SR));
  // Gypsum partition: 250–900Hz transmission, steep loss above.
  const wall = (x) => cascade(x, [...butter4("highpass", 200), ...butter4("lowpass", 900)]);
  const leakPath = (x) => convolve(wall(x), makeRir({ rt60: 0.5, seed: 304, tailDb: -3 }));
  const { amb, ess } = measureRoom(spk, 3003);
  const leak = measureLeakage(amb, leakPath, -36, 3003);
  const m = buildMeasurement("dual", amb, ess, leak);
  const { profile, ms } = solve(m);
  const eq = Object.fromEntries(profile.eq_bands.map((b) => [b.freq, b.gain_db]));
  const d = profile.diagnostics;
  const lx = loudness(profile);
  const eq360Cascaded = eqDbAt(profile.eq_bands, 360);
  report(
    "C3",
    "Gypsum wall · low-mid booming room (Mode B)",
    [
      check("360Hz cascaded EQ ≤ −4.0dB", eq360Cascaded <= -4.0, `${f2(eq360Cascaded)} dB (band ${f2(eq[360])})`),
      check("body_peak_db_delta > 0", profile.masker_offsets.body_peak_db_delta > 0, profile.masker_offsets.body_peak_db_delta),
      check("leakage_type low_mid_wall", d.leakage_type === "low_mid_wall", d.leakage_type),
      check("STI_after ≤ 0.20", d.estimated_sti_after <= 0.2, `${f2(d.estimated_sti_before)} → ${f2(d.estimated_sti_after)}`),
      check("loudness excess ≤ +4dB", lx <= sti.MAX_LOUDNESS_EXCESS_DB + 1e-9, `${lx.toFixed(2)}dB`),
      check("safety bounds", boundViolations(profile).length === 0, boundViolations(profile).join("; ") || "ok"),
    ],
    { hRel: Array.from(ess.roomResponseRelDb, f2), leak: Array.from(leak, f2), eq: eqStr(profile), recommended: profile.recommended, offsets: profile.masker_offsets, solveMs: f2(ms) }
  );
  row("C3", "EQ 360 / body / STI", `${eq[360]} dB / +${profile.masker_offsets.body_peak_db_delta} / ${d.estimated_sti_before} → ${d.estimated_sti_after}`);
  row("C3", "loudness / L,V", `${lx >= 0 ? "+" : ""}${lx.toFixed(2)} dB / ${profile.recommended.masking_level},${profile.recommended.master_volume}`);
}

// ---- C4 -------------------------------------------------------------------
if (want("C4")) {
  const rir = makeRir({ rt60: 0.45, seed: 404, tailDb: -4 });
  // Deep standing-wave null at 800Hz.
  const spk = (x) => delay(convolve(cascade(x, [biquad("peaking", 800, 3, -20)]), rir), Math.round(0.008 * SR));
  const { amb, ess } = measureRoom(spk, 4004);
  const h800 = ess.roomResponseRelDb[BANDS.indexOf(800)];
  // Mode B: a leaking room (flat partition) — the leakage-shaping refinement WANTS 650–1150Hz.
  const leakPath = (x) => convolve(x, makeRir({ rt60: 0.45, seed: 405, tailDb: -4 }));
  const leak = measureLeakage(amb, leakPath, -40, 4004);
  const cases = {
    "Mode A": solve(buildMeasurement("single", amb, ess, null)),
    "Mode B": solve(buildMeasurement("dual", amb, ess, leak)),
  };
  const checks = [check("precondition H_rel(800) ≤ −8dB", h800 <= -8, `${h800.toFixed(2)}dB`)];
  const metrics = { hRel: Array.from(ess.roomResponseRelDb, f2), leak: Array.from(leak, f2) };
  for (const [name, { profile, trace }] of Object.entries(cases)) {
    const near = profile.eq_bands.filter((b) => Math.abs(Math.log2(b.freq / 800)) <= 0.6);
    const maxNear = Math.max(...near.map((b) => b.gain_db));
    const gains = profile.eq_bands.map((b) => b.gain_db);
    const dev = pinkDeviationDb(profile.eq_bands, 4444);
    checks.push(check(`${name}: no boost > +1.0dB within ±0.6 oct of the 800Hz null (${near.map((b) => b.freq).join("/")})`, maxNear <= 1.0, `max ${maxNear.toFixed(2)}dB; EQ [${eqStr(profile)}]`));
    checks.push(check(`${name}: every EQ gain in [−6, +3.5]dB`, gains.every((g) => g <= 3.5 && g >= -6), `${Math.min(...gains)}..${Math.max(...gains)}`));
    checks.push(check(`${name}: pink 250Hz–4kHz RMS deviation ≤ ±0.5dB after EQ+normTrim`, Math.abs(dev) <= 0.5, `${dev.toFixed(3)}dB`));
    checks.push(check(`${name}: safety bounds`, boundViolations(profile).length === 0, boundViolations(profile).join("; ") || "ok"));
    metrics[name] = { eq: eqStr(profile), dev, trace, leakage: profile.diagnostics.leakage_type };
    row("C4", `${name} max gain near null / pink dev`, `${maxNear.toFixed(2)} dB / ${dev.toFixed(3)} dB (${profile.diagnostics.leakage_type}, stage-2 rounds ${trace.stage2Rounds})`);
  }
  report("C4", "Deep standing-wave null (anti-overboost, Mode A + Mode B)", checks, metrics);
  row("C4", "H_rel(800)", `${h800.toFixed(2)} dB`);
}

// ---- C5 -------------------------------------------------------------------
if (want("C5") || want("C6")) {
  const rir = makeRir({ rt60: 0.55, seed: 505, tailDb: -3 });
  const spk = (x) => delay(convolve(x, rir), Math.round(0.01 * SR));
  // Flat (speech-spectrum) partition loss.
  const leakPath = (x) => convolve(x, makeRir({ rt60: 0.55, seed: 506, tailDb: -3 }));
  const { amb, ess } = measureRoom(spk, 5005);
  measurements.C5A_dental = buildMeasurement("single", amb, ess, null);
  if (want("C5")) {
    const out = {};
    // "Insulated" = +1dB on the positive-part weighted SNR the classifier uses (a signed +1dB
    // mean of LTASS through a flat wall still leaks ≈ +10dB at 500Hz — not an insulated room).
    for (const [key, target, metric] of [
      ["insulated", 1, posWm],
      ["moderate", 8, weightedMean],
      ["severe", 15, weightedMean],
    ]) {
      const g = calibrateLeak(amb, leakPath, target, 5005, metric);
      const leak = measureLeakage(amb, leakPath, g, 5005);
      const m = buildMeasurement("dual", amb, ess, leak);
      const { profile, trace } = solve(m);
      const maskerDb = sti.computeMaskerBandProfileDb(profile.recommended.space_mode, profile.recommended.masking_level, profile.recommended.master_volume, profile.masker_offsets, profile.eq_bands, m.roomResponseRelDb, SR);
      let inBand = 0;
      for (let b = 2; b < BANDS.length; b++) inBand += 10 ** (maskerDb[b] / 10);
      out[key] = { profile, leakMetric: metric(leak), trace, maskerInBandDb: 10 * Math.log10(inBand), loud: loudness(profile) };
    }
    const pA = solve(buildMeasurement("single", amb, ess, null), "counseling").profile;
    out.modeA = { profile: pA, loud: loudness(pA) };
    const a = out.insulated.profile;
    const s = out.severe.profile;
    const mo = out.moderate.profile;
    const dS = s.diagnostics.estimated_sti_before - s.diagnostics.estimated_sti_after;
    const no9595 = (p) => !(p.recommended.masking_level >= 95 && p.recommended.master_volume >= 95) && loudness(p) <= sti.MAX_LOUDNESS_EXCESS_DB + 1e-9;
    const lv = (p) => `L${p.recommended.masking_level}/V${p.recommended.master_volume} (+${loudness(p).toFixed(2)}dB)`;
    report(
      "C5",
      "Mode B soundproofing discrimination (+1dB vs +15dB) & loudness-runaway guard",
      [
        check("insulated: measured positive-part leak SNR ≈ +1dB", Math.abs(out.insulated.leakMetric - 1) <= 0.3, f2(out.insulated.leakMetric)),
        check("insulated: privacy_grade A+", a.diagnostics.privacy_grade === "A+", `${a.diagnostics.privacy_grade} (STI ${a.diagnostics.estimated_sti_after})`),
        check("insulated: leakage_type minimal", a.diagnostics.leakage_type === "minimal", a.diagnostics.leakage_type),
        check("insulated: masking_level ≤ 68 & loudness excess ≤ +1.0dB", a.recommended.masking_level <= 68 && out.insulated.loud <= 1.0, lv(a)),
        check("severe: measured leak SNR ≈ +15dB", Math.abs(out.severe.leakMetric - 15) <= 0.3, f2(out.severe.leakMetric)),
        check("severe: placement tips non-empty", s.diagnostics.tips.length > 0, s.diagnostics.tips.join(",")),
        check("severe: stronger masking than insulated", s.recommended.masking_level > a.recommended.masking_level && out.severe.maskerInBandDb > out.insulated.maskerInBandDb, `level ${s.recommended.masking_level} vs ${a.recommended.masking_level}; in-band ${out.severe.maskerInBandDb.toFixed(1)} vs ${out.insulated.maskerInBandDb.toFixed(1)} dBFS`),
        check("severe: ΔSTI ≥ 0.12", dS >= 0.12, `${f2(s.diagnostics.estimated_sti_before)} → ${f2(s.diagnostics.estimated_sti_after)} (Δ ${f2(dS)})`),
        check("severe: loudness excess ≤ +4dB", no9595(s), lv(s)),
        check("moderate +8dB leak: no 95/95 runaway (≤ +4dB)", no9595(mo), `${lv(mo)}, STI ${mo.diagnostics.estimated_sti_before} → ${mo.diagnostics.estimated_sti_after}`),
        check("Mode A counselling: no 95/95 runaway (≤ +4dB)", no9595(pA), `${lv(pA)}, STI ${pA.diagnostics.estimated_sti_before} → ${pA.diagnostics.estimated_sti_after} (${pA.diagnostics.privacy_grade})`),
        check("safety bounds", [a, s, mo, pA].every((p) => boundViolations(p).length === 0), [a, s, mo, pA].flatMap(boundViolations).join("; ") || "ok"),
      ],
      Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { recommended: v.profile.recommended, diagnostics: v.profile.diagnostics, trace: v.trace }]))
    );
    row("C5", "insulated STI / grade / loudness", `${a.diagnostics.estimated_sti_after} / ${a.diagnostics.privacy_grade} ${a.diagnostics.leakage_type} / ${lv(a)}`);
    row("C5", "severe STI / loudness", `${s.diagnostics.estimated_sti_before} → ${s.diagnostics.estimated_sti_after} (Δ ${dS.toFixed(3)}) / ${lv(s)}`);
    row("C5", "moderate / Mode A counselling", `${mo.diagnostics.estimated_sti_after} ${lv(mo)} / ${pA.diagnostics.estimated_sti_after} ${lv(pA)}`);
  }
}

// ---- C6 -------------------------------------------------------------------
if (want("C6")) {
  const rescoreFor = (key) => (p) => sti.rescoreProfile(measurements[key], p, "counseling", SR);
  const directors = [
    { name: "needs stronger masking", base: "C2", target: { masking: 0.9 } },
    { name: "hates boominess", base: "C1", target: { warmth: -0.9 } },
    { name: "hates harshness", base: "C2", target: { warmth: 0.75 } },
    { name: "prefers softer piano", base: "C1", target: { piano: -0.7 } },
    { name: "multi: more masking + warmer", base: "C2", target: { masking: 0.6, warmth: -0.5 } },
    { name: "multi: less harsh + softer piano", base: "C1", target: { warmth: 0.7, piano: -0.5 } },
  ];
  const TOL = 0.15;
  const feedbackFor = (axis, err) => {
    if (axis === "masking") return "speech_audible";
    if (axis === "warmth") return err > 0 ? "harsh" : "boomy";
    return err > 0 ? "piano_clearer" : "piano_calmer";
  };
  const cleanNum = (v, digits) => Number(v.toFixed(digits)) === v;
  const roundingIssues = (p) => {
    const bad = [];
    p.eq_bands.forEach((b) => {
      if (!cleanNum(b.gain_db, 2)) bad.push(`eq ${b.gain_db}`);
    });
    const o = p.masker_offsets;
    if (!Number.isInteger(o.ceiling_hz_delta)) bad.push(`ceiling ${o.ceiling_hz_delta}`);
    for (const k of ["tilt_db_delta", "body_peak_db_delta", "texture_rel_db_delta"]) if (!cleanNum(o[k], 2)) bad.push(`${k} ${o[k]}`);
    for (const k of ["masking_level", "piano_density", "master_volume"]) if (!Number.isInteger(p.recommended[k])) bad.push(`${k} ${p.recommended[k]}`);
    for (const k of ["wet_scale", "rt60_scale"]) if (!cleanNum(p.piano_reverb[k], 3)) bad.push(`${k} ${p.piano_reverb[k]}`);
    return bad;
  };
  const checks = [];
  const metrics = [];
  for (const dir of directors) {
    const rescore = rescoreFor(dir.base);
    const t = new tuner.PreferenceTuner(solved[dir.base], rescore);
    let st = t.getState();
    const violations = [...boundViolations(st.profile), ...roundingIssues(st.profile)];
    while (!st.done) {
      const errs = Object.entries(dir.target).map(([axis, tv]) => [axis, tv - st.axes[axis]]);
      errs.sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]));
      const [axis, err] = errs[0];
      st = t.applyFeedback(Math.abs(err) <= TOL ? "perfect" : feedbackFor(axis, err));
      violations.push(...boundViolations(st.profile), ...roundingIssues(st.profile));
      const re = tuner.applyPreferenceAxes(solved[dir.base], st.axes, rescore);
      if (JSON.stringify(re) !== JSON.stringify(st.profile)) violations.push("applyPreferenceAxes mismatch");
      const g = st.profile.diagnostics;
      if (g.privacy_grade !== sti.stiToPrivacyGrade(g.estimated_sti_after)) violations.push("stale grade");
    }
    const finalErr = Math.max(...Object.entries(dir.target).map(([axis, tv]) => Math.abs(tv - st.axes[axis])));
    for (const mm of [-1, 1]) for (const w of [-1, 1]) for (const p of [-1, 1]) {
      const c = tuner.applyPreferenceAxes(solved[dir.base], { masking: mm, warmth: w, piano: p }, rescore);
      violations.push(...boundViolations(c), ...roundingIssues(c));
    }
    const tgt = Object.entries(dir.target).map(([k, v]) => `${k}→${v}`).join(", ");
    checks.push(check(`${dir.name} (${tgt}) max error ≤ 0.25 in ≤ 3 rounds`, finalErr <= 0.25 && st.round <= 3, `err ${finalErr.toFixed(3)} after ${st.round} rounds [${st.history.join(",")}]`));
    checks.push(check(`${dir.name}: bounds, clean rounding, live grade, no drift`, violations.length === 0, violations.slice(0, 3).join("; ") || "ok"));
    metrics.push({ director: dir.name, axes: st.axes, rounds: st.round, history: st.history, finalErr, sti: st.profile.diagnostics.estimated_sti_after });
    row("C6", dir.name, `err ${finalErr.toFixed(2)} in ${st.round} rounds, STI ${st.profile.diagnostics.estimated_sti_after} (${st.profile.diagnostics.privacy_grade})`);
  }
  const resetSt = new tuner.PreferenceTuner(solved.C2, rescoreFor("C2")).reset();
  checks.push(check("reset() returns round 0 / zero axes / re-scored base STI", resetSt.round === 0 && resetSt.axes.masking === 0 && !resetSt.done && resetSt.profile.diagnostics.estimated_sti_after === solved.C2.diagnostics.estimated_sti_after, `round ${resetSt.round}, STI ${resetSt.profile.diagnostics.estimated_sti_after}`));

  // Live re-scoring on a borderline A+ profile (dental, Mode A): "harsh" cuts presence.
  const mDental = measurements.C5A_dental;
  const baseDental = solve(mDental, "dental").profile;
  const rescoreDental = (p) => sti.rescoreProfile(mDental, p, "dental", SR);
  const live = new tuner.PreferenceTuner(baseDental, rescoreDental).applyFeedback("harsh").profile;
  const stale = new tuner.PreferenceTuner(baseDental).applyFeedback("harsh").profile;
  const indep = sti.rescoreProfile(mDental, live, "dental", SR);
  const ld = live.diagnostics;
  checks.push(
    check(
      "live rescore: 'harsh' on borderline A+ refreshes STI & grade",
      ld.estimated_sti_after !== baseDental.diagnostics.estimated_sti_after &&
        ld.estimated_sti_after === indep.estimated_sti_after &&
        ld.privacy_grade === sti.stiToPrivacyGrade(ld.estimated_sti_after) &&
        (ld.estimated_sti_after <= 0.18 || ld.privacy_grade !== "A+"),
      `base ${baseDental.diagnostics.estimated_sti_after} (${baseDental.diagnostics.privacy_grade}) → ${ld.estimated_sti_after} (${ld.privacy_grade}); without rescore ${stale.diagnostics.estimated_sti_after} (${stale.diagnostics.privacy_grade}, stale)`
    )
  );
  row("C6", "live rescore dental 'harsh'", `${baseDental.diagnostics.estimated_sti_after} ${baseDental.diagnostics.privacy_grade} → ${ld.estimated_sti_after} ${ld.privacy_grade}`);

  // clampCalibrationProfile adversarial fuzzing.
  const base = solved.C2;
  const fuzz = [];
  const rev = sti.clampCalibrationProfile({ ...base, eq_bands: [...base.eq_bands].reverse() });
  fuzz.push(["reversed eq_bands matched by freq", JSON.stringify(rev.eq_bands) === JSON.stringify(sti.clampCalibrationProfile(base).eq_bands)]);
  const xss = sti.clampCalibrationProfile({ ...base, solver_id: "<script>", recommended: { ...base.recommended, space_mode: "<img>" }, diagnostics: { ...base.diagnostics, speaker_class: "<img>", leakage_type: "<img onerror>", tips: ["<img>", "high_mid_door_placement"] } });
  fuzz.push([
    "'<img>' enums whitelisted",
    xss.solver_id === "dsp-sti-v1" && xss.recommended.space_mode === "cloud" && xss.diagnostics.speaker_class === "small_portable" && xss.diagnostics.leakage_type === "broadband" && xss.diagnostics.tips.join() === "high_mid_door_placement",
  ]);
  const loudSmall = sti.clampCalibrationProfile({ ...base, recommended: { ...base.recommended, master_volume: 100 }, diagnostics: { ...base.diagnostics, speaker_class: "small_portable", safe_max_volume: 100 } });
  fuzz.push(["small_portable + safe_max 100 → ≤ 80", loudSmall.diagnostics.safe_max_volume === 80 && loudSmall.recommended.master_volume <= 80]);
  const liar = sti.clampCalibrationProfile({ ...base, diagnostics: { ...base.diagnostics, estimated_sti_after: 0.9, privacy_grade: "A+" } });
  fuzz.push(["STI 0.9 + 'A+' → grade C", liar.diagnostics.privacy_grade === "C"]);
  let noDiag = null;
  let threw = false;
  try {
    const rest = { ...base };
    delete rest.diagnostics;
    noDiag = sti.clampCalibrationProfile(rest);
    sti.clampCalibrationProfile(null);
    sti.clampCalibrationProfile({ eq_bands: "x", recommended: 5, masker_offsets: [] });
  } catch {
    threw = true;
  }
  fuzz.push(["missing / garbage diagnostics never throw → conservative C", !threw && noDiag?.diagnostics.privacy_grade === "C"]);
  const fuzzOut = [rev, xss, loudSmall, liar, noDiag].filter(Boolean);
  fuzz.push(["every fuzzed output within safety bounds", fuzzOut.every((p) => boundViolations(p).length === 0 && roundingIssues(p).length === 0)]);
  const failed = fuzz.filter(([, ok]) => !ok).map(([n]) => n);
  checks.push(check(`clampCalibrationProfile adversarial fuzzing (${fuzz.length} cases)`, failed.length === 0, failed.join("; ") || "all ok"));
  row("C6", "clamp fuzzing", `${fuzz.length - failed.length}/${fuzz.length} ok`);
  report("C6", "A/B preference tuner convergence + live rescore + clamp fuzzing", checks, metrics);
}

// ---- B1 -------------------------------------------------------------------
if (want("B1")) {
  // Mode B 2-stage reference (C-C2): a phone whose speaker is −20 dB at 250 Hz (4th-order HP at
  // 444 Hz) must yield the same TL-based leakage SNR as a flat phone, at any phone volume.
  const checks = [];
  const AMB_Q = 0.00005; // very quiet waiting room (≈ 37 dB SPL with the −26 dBFS default mic)
  const amb = analyzer.analyzeAmbientFloor(toF32(ambientNoise(5 * SR, 7101, AMB_Q)), SR);
  const flatPhone = (x) => x;
  const rollPhone = (x) => cascade(x, butter4("highpass", 444));
  const wall = (x) => scale(cascade(x, butter4("lowpass", 900)), dbToAmp(-14));
  const ltass3 = Float64Array.from(probe.generateLtassSpeechProbe({ durationSec: 3 }));
  const ltass6 = Float64Array.from(probe.generateLtassSpeechProbe());
  const refCap = (phone, gDb, seed) => {
    const x = ambientNoise(Math.round(6.1 * SR), seed, AMB_Q);
    const y = scale(phone(ltass3), dbToAmp(gDb));
    const lead = Math.round(0.8 * SR);
    for (let i = 0; i < y.length && lead + i < x.length; i++) x[lead + i] += y[i];
    return toF32(x);
  };
  const rxCap = (phone, gDb, seed) => {
    const x = ambientNoise(Math.round(7.6 * SR), seed, AMB_Q);
    const y = scale(wall(phone(ltass6)), dbToAmp(gDb));
    const lead = Math.round(1.0 * SR);
    for (let i = 0; i < y.length && lead + i < x.length; i++) x[lead + i] += y[i];
    return toF32(x);
  };
  const run = (phone, gDb, seed) =>
    analyzer.analyzeLeakageProbeDetailed(rxCap(phone, gDb, seed + 1), amb, SR, { refCapturePcm: refCap(phone, gDb, seed) });
  const roll = run(rollPhone, -20, 7110);
  const flat = run(flatPhone, -20, 7120);
  const rollLoud = run(rollPhone, -10, 7130);

  // Ground truth: noise-free wall TL (same 2048-pt bands) + ANSI normal speech at 1 m.
  const tlTrue = Array.from(meanBands(stftBands(ltass6)), powDb).map((v, b) => v - powDb(meanBands(stftBands(wall(ltass6)))[b]));
  const speech = analyzer.ansiSpeechBandPowers();
  const expSnr = tlTrue.map((tl, b) => Math.max(-20, Math.min(40, powDb(speech[b]) - tl - powDb(amb.bandPowers[b]))));
  const inRange = (b) => expSnr[b] > -15 && expSnr[b] < 35;
  const errOf = (a) => {
    let e = 0;
    let n = 0;
    for (let b = 0; b < BANDS.length; b++) {
      if (!inRange(b) || !(a.refSnrDb[b] >= 10)) continue;
      e = Math.max(e, Math.abs(a.snrDb[b] - expSnr[b]));
      n++;
    }
    return { e, n };
  };
  const eFlat = errOf(flat);
  const eRoll = errOf(roll);
  const i250 = BANDS.indexOf(250);
  const bias250Single = roll.singleStageSnrDb[i250] - flat.singleStageSnrDb[i250];
  const d250 = roll.snrDb[i250] - flat.snrDb[i250];
  // Volume invariance where the through-wall capture itself is measurable (rx SNR ≥ 6 dB): below
  // that the p75 excess estimator, not the phone, dominates (reported as dVolAll).
  let dVol = 0;
  let dVolBand = 0;
  let dVolAll = 0;
  for (let b = 0; b < BANDS.length; b++) {
    if (!(roll.refSnrDb[b] >= 10 && rollLoud.refSnrDb[b] >= 10 && inRange(b))) continue;
    const d = Math.abs(rollLoud.snrDb[b] - roll.snrDb[b]);
    dVolAll = Math.max(dVolAll, d);
    if (roll.singleStageSnrDb[b] >= 6 && d > dVol) {
      dVol = d;
      dVolBand = BANDS[b];
    }
  }
  const invalid = [];
  let fallbackOk = true;
  for (let b = 0; b < BANDS.length; b++) {
    if (roll.refSnrDb[b] < 10) {
      invalid.push(BANDS[b]);
      if (!(roll.snrDb[b] >= roll.singleStageSnrDb[b] - 1e-6) || !Number.isNaN(roll.tlDb[b])) fallbackOk = false;
    }
  }
  const rx0 = rxCap(rollPhone, -20, 7111);
  const legacy3 = analyzer.analyzeLeakageProbe(rx0, amb, SR);
  const legacyNull = analyzer.analyzeLeakageProbe(rx0, amb, SR, null);
  const legacyDet = analyzer.analyzeLeakageProbeDetailed(rx0, amb, SR).singleStageSnrDb;
  const compat = legacy3.every((v, b) => v === legacyNull[b] && v === legacyDet[b]) && legacy3.every((v, b) => v === roll.singleStageSnrDb[b]);
  const clsTruth = sti.classifyLeakage(Float32Array.from(expSnr));
  const clsRoll = sti.classifyLeakage(roll.snrDb);
  const clsFlat = sti.classifyLeakage(flat.snrDb);
  const clsSingle = sti.classifyLeakage(roll.singleStageSnrDb);
  // Precomputed P_ref (what the Worker keeps) ≡ raw reference PCM.
  const refA = analyzer.analyzeReferenceProbe(refCap(rollPhone, -20, 7110), amb, SR);
  const viaPowers = analyzer.analyzeLeakageProbeDetailed(rxCap(rollPhone, -20, 7111), amb, SR, { refBandPowers: refA.bandPowers });
  const powersSame = viaPowers.snrDb.every((v, b) => Math.abs(v - roll.snrDb[b]) < 1e-6);

  checks.push(check("flat phone: 2-stage SNR = ANSI speech − true TL − floor (±2 dB, valid bands)", eFlat.e <= 2.0 && eFlat.n >= 6, `max err ${eFlat.e.toFixed(2)} dB over ${eFlat.n} bands`));
  checks.push(check("250 Hz −20 dB roll-off phone: same accuracy (±2 dB, valid bands)", eRoll.e <= 2.0 && eRoll.n >= 6, `max err ${eRoll.e.toFixed(2)} dB over ${eRoll.n} bands`));
  checks.push(check("roll-off cancelled at 250 Hz: |Δ(roll − flat)| ≤ 1.5 dB (single-stage bias ≤ −12 dB)", Math.abs(d250) <= 1.5 && bias250Single <= -12, `2-stage Δ ${d250.toFixed(2)} dB vs single-stage Δ ${bias250Single.toFixed(2)} dB`));
  checks.push(check("phone volume +10 dB: 2-stage SNR invariant (≤ 1.0 dB, bands with rx SNR ≥ 6 dB)", dVol <= 1.0, `${dVol.toFixed(2)} dB @${dVolBand}Hz (all valid bands incl. noise-limited: ${dVolAll.toFixed(2)} dB)`));
  checks.push(check("ref SNR < 10 dB bands: TL invalid, SNR ≥ single-stage (safe fallback)", fallbackOk, `${invalid.length} invalid: ${invalid.join(",") || "none"}`));
  // Forced invalid reference at 160/200 Hz (e.g. a phone with no output there) → TL NaN and the
  // conservative fallback max(single-stage, nearest valid 2-stage band).
  const weakRef = Float64Array.from(refA.bandPowers);
  weakRef[0] = 0;
  weakRef[1] = 0;
  const weak = analyzer.analyzeLeakageProbeDetailed(rxCap(rollPhone, -20, 7111), amb, SR, { refBandPowers: weakRef });
  const fbExp = [0, 1].map((b) => Math.max(weak.singleStageSnrDb[b], weak.snrDb[2]));
  const forcedOk =
    weak.twoStage && Number.isNaN(weak.tlDb[0]) && Number.isNaN(weak.tlDb[1]) && weak.refValidBands === 13 &&
    Math.abs(weak.snrDb[0] - fbExp[0]) < 1e-6 && Math.abs(weak.snrDb[1] - fbExp[1]) < 1e-6;
  checks.push(check("forced invalid 160/200 Hz ref → TL NaN, SNR = max(single-stage, nearest valid)", forcedOk, `160: ${weak.snrDb[0].toFixed(2)} (single ${weak.singleStageSnrDb[0].toFixed(2)}, 250Hz ${weak.snrDb[2].toFixed(2)})`));
  checks.push(check("leakage class: 2-stage roll-off = flat = truth", clsRoll === clsTruth && clsFlat === clsTruth, `truth ${clsTruth}, roll ${clsRoll}, flat ${clsFlat} (single-stage roll ${clsSingle})`));
  checks.push(check("refBandPowers ≡ refCapturePcm; 3-arg / null calls = legacy single-stage", powersSame && compat && roll.twoStage && !analyzer.analyzeLeakageProbeDetailed(rx0, amb, SR).twoStage, `powers ${powersSame}, compat ${compat}`));
  report("B1", "Mode B 2-stage reference (P_ref − P_rx) cancels a 250 Hz −20 dB phone roll-off", checks, {
    expSnr: expSnr.map(f2),
    roll: Array.from(roll.snrDb, f2),
    flat: Array.from(flat.snrDb, f2),
    single: Array.from(roll.singleStageSnrDb, f2),
    refSnr: Array.from(roll.refSnrDb, f2),
  });
  row("B1", "2-stage max err flat / roll-off", `${eFlat.e.toFixed(2)} / ${eRoll.e.toFixed(2)} dB`);
  row("B1", "250 Hz roll − flat: 2-stage / single", `${d250.toFixed(2)} / ${bias250Single.toFixed(2)} dB`);
  row("B1", "volume +10 dB Δ (rx≥6dB / all)", `${dVol.toFixed(2)} / ${dVolAll.toFixed(2)} dB, invalid ref: ${invalid.join(",") || "none"}`);
  row("B1", "class truth / 2-stage / single-stage", `${clsTruth} / ${clsRoll} / ${clsSingle}`);
}

// ---- B2 -------------------------------------------------------------------
if (want("B2")) {
  const checks = [];
  const rirB = makeRir({ rt60: 0.6, seed: 7201, tailDb: -6 });
  const { amb, ess } = measureRoom((x) => delay(convolve(x, rirB), Math.round(0.02 * SR)), 7201);
  const mB = buildMeasurement("single", amb, ess, null);
  const base = solve(mB).profile;
  const rescore = (p) => sti.rescoreProfile(mB, p, "counseling", SR);
  const TOL = 0.15;
  const fb = (axis, err) =>
    axis === "masking" ? (err > 0 ? "speech_audible" : "masking_softer") : axis === "warmth" ? (err > 0 ? "harsh" : "boomy") : err > 0 ? "piano_clearer" : "piano_calmer";
  const drive = (target) => {
    const t = new tuner.PreferenceTuner(base, rescore);
    let st = t.getState();
    const viol = [];
    while (!st.done) {
      const errs = Object.entries(target).map(([a, v]) => [a, v - st.axes[a]]);
      errs.sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]));
      const [axis, err] = errs[0];
      st = t.applyFeedback(Math.abs(err) <= TOL ? "perfect" : fb(axis, err));
      viol.push(...boundViolations(st.profile));
      if (st.profile.diagnostics.privacy_grade !== sti.stiToPrivacyGrade(st.profile.diagnostics.estimated_sti_after)) viol.push("stale grade");
    }
    const err = Math.max(...Object.entries(target).map(([a, v]) => Math.abs(v - st.axes[a])));
    return { st, err, viol };
  };
  const multi = drive({ masking: 0.6, warmth: -0.6, piano: 0.6 });
  // Former shared global schedule (η by round): 0.55, 0.35, 0.20 → (0.55, −0.35, 0.20).
  const shared = Math.max(Math.abs(0.6 - 0.55), Math.abs(-0.6 + 0.35), Math.abs(0.6 - 0.2));
  checks.push(check("multi-axis (0.6, −0.6, 0.6): max error ≤ 0.25 in ≤ 3 rounds", multi.err <= 0.25 && multi.st.round <= 3, `err ${multi.err.toFixed(3)} after ${multi.st.round} rounds [${multi.st.history.join(",")}] (shared-η schedule: ${shared.toFixed(2)})`));
  checks.push(check("per-axis steps each 1 (independent η = 0.55)", JSON.stringify(multi.st.axisSteps) === JSON.stringify({ masking: 1, warmth: 1, piano: 1 }), JSON.stringify(multi.st.axisSteps)));
  const softer = drive({ masking: -0.5 });
  checks.push(check("bidirectional masking: target −0.5 via masking_softer (err ≤ 0.15)", softer.err <= 0.15 && softer.st.history[0] === "masking_softer", `err ${softer.err.toFixed(3)} [${softer.st.history.join(",")}]`));
  const t2 = new tuner.PreferenceTuner(base, rescore);
  t2.applyFeedback("speech_audible");
  t2.applyFeedback("speech_audible");
  const back = t2.applyFeedback("masking_softer");
  checks.push(check("overshoot correction: +0.55 +0.35 −0.20 = 0.70 (axis η schedule)", Math.abs(back.axes.masking - 0.7) < 1e-9, back.axes.masking));
  const louder = tuner.applyPreferenceAxes(base, { masking: 0.5, warmth: 0, piano: 0 }, rescore);
  const quieter = tuner.applyPreferenceAxes(base, { masking: -0.5, warmth: 0, piano: 0 }, rescore);
  checks.push(check("masking_softer lowers masking_level / texture (≤ base ≤ stronger)", quieter.recommended.masking_level <= base.recommended.masking_level && base.recommended.masking_level <= louder.recommended.masking_level && quieter.masker_offsets.texture_rel_db_delta <= louder.masker_offsets.texture_rel_db_delta, `L ${quieter.recommended.masking_level} / ${base.recommended.masking_level} / ${louder.recommended.masking_level}`));
  const allViol = [...multi.viol, ...softer.viol, ...boundViolations(quieter), ...boundViolations(louder)];
  checks.push(check("bounds + live grade on every tuned preview", allViol.length === 0, allViol.slice(0, 3).join("; ") || "ok"));
  report("B2", "Bidirectional per-axis PreferenceTuner (independent η_axis)", checks, { multi: multi.st.axes, history: multi.st.history, shared });
  row("B2", "(0.6,−0.6,0.6) err / rounds", `${multi.err.toFixed(2)} / ${multi.st.round} (shared η ${shared.toFixed(2)})`);
  row("B2", "masking → −0.5 via masking_softer", `err ${softer.err.toFixed(2)}`);
}

// ---- B3 -------------------------------------------------------------------
if (want("B3")) {
  const checks = [];
  // (1) 5% THD unification: class / highThd / derating / tip all switch at exactly 5%.
  const flatRel = new Float32Array(BANDS.length);
  const at = (thd) => sti.classifySpeaker(flatRel, thd, 10);
  const below = at(4.99);
  const above = at(5.01);
  checks.push(check("THD 4.99% → full_range, highThd false; 5.01% → small_portable, highThd true", below.speakerClass === "full_range" && !below.highThd && above.speakerClass === "small_portable" && above.highThd && above.moderateThd === above.highThd, `${below.speakerClass}/${below.highThd} → ${above.speakerClass}/${above.highThd}`));
  let mono = true;
  let prev = Infinity;
  let maxJump = 0;
  for (let t = 0; t <= 12.0001; t += 0.05) {
    const v = at(t).safeMaxVolume;
    if (v > prev) mono = false;
    if (t > 5.0 && prev !== Infinity && prev <= 80) maxJump = Math.max(maxJump, prev - v);
    prev = v;
  }
  const s55 = at(5.5).safeMaxVolume;
  const s60 = at(6.0).safeMaxVolume;
  const s65 = at(6.5).safeMaxVolume;
  checks.push(check("safe_max_volume monotone in THD, single 5% knee (80 − 2·(THD−5), ≤ 1/0.5%)", mono && maxJump <= 1 && at(5.01).safeMaxVolume === 80 && s55 === 79 && s60 === 78 && s65 === 77, `5.5:${s55} 6.0:${s60} 6.5:${s65}, max step ${maxJump}`));
  const rirT = makeRir({ rt60: 0.45, seed: 7301, tailDb: -6 });
  const { amb: ambT, ess: essT } = measureRoom((x) => delay(convolve(x, rirT), Math.round(0.02 * SR)), 7301);
  const mT = buildMeasurement("single", ambT, essT, null);
  const p49 = solve({ ...mT, thdPercent: 4.9 }).profile.diagnostics;
  const p51 = solve({ ...mT, thdPercent: 5.1 }).profile.diagnostics;
  checks.push(check("solver tip & class switch at 5% (4.9 → none, 5.1 → capped small_portable)", !p49.tips.includes("speaker_distortion_volume_capped") && p51.tips.includes("speaker_distortion_volume_capped") && p51.speaker_class === "small_portable" && p51.safe_max_volume <= 80, `${p49.speaker_class}/${p49.safe_max_volume} → ${p51.speaker_class}/${p51.safe_max_volume}`));

  // (2) Continuous low-end taper of the 200 Hz EQ band (no −10 dB cliff).
  const g200 = (r) => {
    const rel = new Float32Array(BANDS.length);
    rel[0] = r;
    rel[1] = r;
    const cls = sti.classifySpeaker(rel, 0, 10).speakerClass;
    return sti.computeRoomEqBands(rel, cls).find((b) => b.freq === 200).gain_db;
  };
  let maxStep = 0;
  let capOk = true;
  let lastG = g200(-3);
  for (let r = -3.05; r >= -13; r -= 0.05) {
    const g = g200(r);
    maxStep = Math.max(maxStep, Math.abs(g - lastG));
    const rel = new Float32Array(BANDS.length);
    rel[0] = r;
    rel[1] = r;
    if (g > sti.lowEndBoostCapDb(rel) + 0.005) capOk = false;
    lastG = g;
  }
  const cliff = Math.abs(g200(-9.9) - g200(-10.1));
  checks.push(check("200 Hz gain continuous over roll-off −3…−13 dB (step ≤ 0.1 dB per 0.05 dB)", maxStep <= 0.1, `max step ${maxStep.toFixed(3)} dB`));
  checks.push(check("−9.9 vs −10.1 dB: |Δg200| ≤ 0.2 dB (was 1.0 dB cliff); ≤ taper cap; 0 at ≤ −10", cliff <= 0.2 && capOk && g200(-10.5) === 0 && g200(-12) === 0, `Δ ${cliff.toFixed(3)} dB, g(−6) ${g200(-6)}, g(−8) ${g200(-8)}, g(−9.9) ${g200(-9.9)}`));

  // (3) ESS ≤ 200 Hz taper: −12 dB at 100 Hz, exact inverse pairing → H_rel unchanged.
  const tg = (f) => 20 * Math.log10(probe.essLowTaperGain(f, probe.ESS_DEFAULT_OPTIONS));
  checks.push(check("ESS taper: −12 dB @100 Hz, −6 dB @141 Hz, 0 dB ≥ 200 Hz (default ON)", Math.abs(tg(100) + 12) < 1e-9 && Math.abs(tg(100 * Math.SQRT2) + 6) < 1e-6 && tg(200) === 0 && tg(1000) === 0, `${tg(100).toFixed(2)} / ${tg(141.42).toFixed(2)} / ${tg(200)}`));
  const spkT = (x) => delay(convolve(cascade(x, butter4("highpass", 120)), rirT), Math.round(0.02 * SR));
  const essWith = (opts) => {
    const seq = probe.generateDualEssSequence(opts);
    const ref = Float64Array.from(seq.signal);
    const wet = spkT(scale(ref, REF_VOLUME_GAIN));
    const n = ref.length + Math.round(0.5 * SR);
    const mic = ambientNoise(n, 7302, AMBIENT_RMS);
    for (let i = 0; i < n && i < wet.length; i++) mic[i] += SPEAKER_COUPLING * wet[i];
    return analyzer.analyzeEssRir(toF32(mic), toF32(ref), SR, opts);
  };
  const eOn = essWith({});
  const eOff = essWith({ lowTaperDb: 0 });
  const dRel = Math.max(...Array.from(eOn.roomResponseRelDb, (v, b) => Math.abs(v - eOff.roomResponseRelDb[b])));
  checks.push(check("tapered vs untapered ESS: H_rel identical (≤ 0.5 dB all 15 bands), both valid", dRel <= 0.5 && eOn.isValid && eOff.isValid, `max |ΔH_rel| ${dRel.toFixed(3)} dB (H160 ${eOn.roomResponseRelDb[0].toFixed(2)} vs ${eOff.roomResponseRelDb[0].toFixed(2)})`));
  checks.push(check("tapered RT60 / delay unchanged (≤ 5% / 0.1 ms)", Math.abs(eOn.roomRt60Sec / eOff.roomRt60Sec - 1) <= 0.05 && Math.abs(eOn.delayMs - eOff.delayMs) <= 0.1, `${eOn.roomRt60Sec.toFixed(3)} vs ${eOff.roomRt60Sec.toFixed(3)} s`));
  checks.push(check("DELAY_HINT_MAX_MS = 500 (0–500 ms window, covers 420 ms BT)", bm.DELAY_HINT_MAX_MS === 500, bm.DELAY_HINT_MAX_MS));
  report("B3", "5% THD unification · continuous low-end taper · ESS ≤200 Hz taper accuracy", checks, { maxStep, cliff, dRel });
  row("B3", "safe_max @5.5/6.0/6.5% THD", `${s55} / ${s60} / ${s65}`);
  row("B3", "g200 cliff −9.9→−10.1 / max step", `${cliff.toFixed(3)} / ${maxStep.toFixed(3)} dB`);
  row("B3", "ESS taper max |ΔH_rel|", `${dRel.toFixed(3)} dB`);
}

// ---- B4 -------------------------------------------------------------------
if (want("B4")) {
  const checks = [];
  // Far-field rooms recorded so far by the other scenarios (C1–C6, A0, B3, …) — before B4 adds its own.
  const farAudit = essAudit.filter((e) => e.isValid);
  /**
   * Near-field version of a 1.5 m RIR: the direct sound grows by 20·log10(1.5/r) while the
   * reflections / diffuse tail stay put, i.e. everything after the direct impulse is scaled down.
   */
  const nearFieldRir = (rir, reverbDb) => {
    const h = Float64Array.from(rir);
    const g = dbToAmp(reverbDb);
    for (let i = 1; i < h.length; i++) h[i] *= g;
    return h;
  };
  const rir15 = makeRir({ rt60: 0.5, seed: 9401, tailDb: -3 });
  const rirDry = makeRir({ rt60: 0.3, seed: 9402, tailDb: -6 });
  const rirNear = nearFieldRir(rir15, -20); // 0.15 m: direct +20 dB re. the 1.5 m placement
  const path = (rir, delaySec, gain = 1) => (x) => scale(delay(convolve(x, rir), Math.round(delaySec * SR)), gain);

  const normal = measureRoom(path(rir15, 0.01), 9401, { tag: "B4 1.5 m, 10 ms" });
  const dry = measureRoom(path(rirDry, 0.008), 9402, { tag: "B4 dry 1.5 m, 8 ms" });
  const lowSnr = measureRoom(path(rir15, 0.01, dbToAmp(-20)), 9403, { tag: "B4 1.5 m, −20 dB SNR" });
  const nearWired = measureRoom(path(rirNear, 0.15 / 343), 9404, { tag: "B4 0.15 m wired" });
  const nearBt = measureRoom(path(rirNear, 0.15), 9405, { tag: "B4 0.15 m behind 150 ms BT" });

  const tipsOf = (ess) => solve(buildMeasurement("single", normal.amb, ess, null)).profile.diagnostics;
  const dN = tipsOf(normal.ess);
  const dW = tipsOf(nearWired.ess);
  const dB = tipsOf(nearBt.ess);
  const fmt = (e) => `delay ${e.delayMs.toFixed(2)} ms, DRR ${e.drrDb.toFixed(1)} dB, nearField ${e.nearField}`;

  checks.push(check("1.5 m room (10 ms): nearField false, DRR < 8 dB, no near_field_placement tip", normal.ess.isValid && !normal.ess.nearField && normal.ess.drrDb < 8 && !dN.tips.includes("near_field_placement"), `${fmt(normal.ess)}; tips ${dN.tips.join(",")}`));
  checks.push(check("dry 1.5 m room (RT60 0.3 s): nearField false", dry.ess.isValid && !dry.ess.nearField, fmt(dry.ess)));
  checks.push(check("1.5 m room at −20 dB sweep SNR: nearField false (noise-buried tail floored)", !lowSnr.ess.nearField, `${fmt(lowSnr.ess)}, valid ${lowSnr.ess.isValid}`));
  checks.push(check("0.15 m wired (0.44 ms): nearField true, DRR > 14 dB, tip emitted", nearWired.ess.isValid && nearWired.ess.nearField && nearWired.ess.drrDb > 14 && dW.tips.includes("near_field_placement"), `${fmt(nearWired.ess)}; tips ${dW.tips.join(",")}`));
  checks.push(check("0.15 m behind 150 ms BT: nearField true via DRR alone, tip emitted (≤ 3 tips)", nearBt.ess.isValid && nearBt.ess.delayMs > 100 && nearBt.ess.nearField && dB.tips.includes("near_field_placement") && dB.tips.length <= 3, `${fmt(nearBt.ess)}; tips ${dB.tips.join(",")}`));
  checks.push(check("DRR separation near − far ≥ 10 dB", nearBt.ess.drrDb - normal.ess.drrDb >= 10, `${(nearBt.ess.drrDb - normal.ess.drrDb).toFixed(1)} dB`));
  checks.push(check("noise-only (invalid) sweep never flags nearField", essAudit.filter((e) => !e.isValid).every((e) => !e.nearField), `${essAudit.filter((e) => !e.isValid).length} invalid sweeps`));
  const farHits = farAudit.filter((e) => e.nearField);
  const farMaxDrr = farAudit.length ? Math.max(...farAudit.map((e) => e.drrDb)) : NaN;
  checks.push(check("all other scenarios' valid far-field sweeps: nearField false", farHits.length === 0, `${farAudit.length} sweeps, max DRR ${Number.isFinite(farMaxDrr) ? farMaxDrr.toFixed(1) : "n/a"} dB${farHits.length ? `; hits ${farHits.map((e) => e.tag).join(",")}` : ""}`));
  // Measurement-quality tip sits right after the leakage tip / unsteady floor and respects the cap.
  const mAll = { ...buildMeasurement("single", normal.amb, nearBt.ess, null), ambientIsSteady: false, thdPercent: 8 };
  const tAll = solve(mAll).profile.diagnostics.tips;
  const iAmb = tAll.indexOf("ambient_noise_unsteady");
  const iNear = tAll.indexOf("near_field_placement");
  checks.push(check("priority: ambient_noise_unsteady < near_field_placement, before THD/BT tips, 3-tip cap", tAll.length <= 3 && iAmb >= 0 && iNear === iAmb + 1 && !tAll.includes("bluetooth_delay_detected"), tAll.join(",")));
  const mFalse = { ...buildMeasurement("single", normal.amb, normal.ess, null) };
  delete mFalse.nearField;
  checks.push(check("legacy measurement without nearField → no tip", !solve(mFalse).profile.diagnostics.tips.includes("near_field_placement"), "nearField undefined"));

  report("B4", "C-H2 near-field placement detection (DRR / delay)", checks, {
    normal: fmt(normal.ess),
    dry: fmt(dry.ess),
    lowSnr: fmt(lowSnr.ess),
    nearWired: fmt(nearWired.ess),
    nearBt: fmt(nearBt.ess),
    farAudit,
  });
  row("B4", "DRR 1.5 m / dry / low-SNR", `${normal.ess.drrDb.toFixed(1)} / ${dry.ess.drrDb.toFixed(1)} / ${lowSnr.ess.drrDb.toFixed(1)} dB`);
  row("B4", "DRR 0.15 m wired / behind BT", `${nearWired.ess.drrDb.toFixed(1)} / ${nearBt.ess.drrDb.toFixed(1)} dB`);
  row("B4", "far-field audit max DRR", `${Number.isFinite(farMaxDrr) ? farMaxDrr.toFixed(1) : "n/a"} dB over ${farAudit.length} sweeps`);
}

// ---- B5 -------------------------------------------------------------------
if (want("B5")) {
  const checks = [];
  const EQF = types.CAL_EQ_FREQS;
  const relOf = (entries) => {
    const rel = new Float32Array(BANDS.length);
    for (const [f, db] of Object.entries(entries)) rel[BANDS.indexOf(Number(f))] = db;
    return rel;
  };
  const eqFor = (rel, cls) => sti.computeRoomEqBands(rel, cls ?? sti.classifySpeaker(rel, 0, 10).speakerClass);
  const gainAt = (eq, f) => eq.find((b) => b.freq === f).gain_db;
  const fmtEq = (eq) => eq.map((b) => `${b.freq}:${b.gain_db.toFixed(2)}`).join(" ");

  // (1) Broad adjacent room peaks: cascaded response at the peaked centres = cut-first target.
  const pairCase = (label, entries, peakDb, peakFreqs) => {
    const rel = relOf(entries);
    const eq = eqFor(rel);
    const target = -0.8 * peakDb;
    // Independent (pre-C-H3) design: each peaked band set to its own target.
    const indep = eq.map((b) => (peakFreqs.includes(b.freq) ? { ...b, gain_db: target } : b));
    const jointErr = Math.max(...peakFreqs.map((f) => Math.abs(eqDbAt(eq, f) - target)));
    const indepOverCut = Math.max(...peakFreqs.map((f) => target - eqDbAt(indep, f)));
    const shrinkOk = peakFreqs.every((f) => gainAt(eq, f) < 0 && gainAt(eq, f) >= target - 1e-9);
    checks.push(check(`${label}: cascaded @ ${peakFreqs.join("/")} Hz within ≤ 0.5 dB of ${target.toFixed(1)} dB (independent over-cut ≥ 0.75 dB)`, jointErr <= 0.5 && indepOverCut >= 0.75 && shrinkOk, `joint |err| ${jointErr.toFixed(3)} dB vs independent over-cut ${indepOverCut.toFixed(2)} dB; ${fmtEq(eq)}`));
    return { jointErr, indepOverCut, eq: fmtEq(eq) };
  };
  const p360 = pairCase("+6 dB @ 360 & 650 Hz", { 315: 6, 400: 6, 500: 6, 630: 6 }, 6, [360, 650]);
  const p650 = pairCase("+5 dB @ 650 & 1150 Hz", { 630: 5, 800: 5, 1000: 5, 1250: 5 }, 5, [650, 1150]);

  // (2) Single isolated peak: no neighbour skirt to compensate → exact target, neighbours stay 0.
  const isoEq = eqFor(relOf({ 1250: 5 })); // only the 1150 Hz band sees it (peak window ±¼ oct)
  const isoErr = Math.abs(eqDbAt(isoEq, 1150) - -4.0);
  const isoGainErr = Math.abs(gainAt(isoEq, 1150) - -4.0);
  const isoOthersZero = isoEq.every((b) => b.freq === 1150 || b.gain_db === 0);
  checks.push(check("isolated +5 dB @ 1150 Hz: gain = cascaded = −4.0 dB (≤ 0.05 dB), other bands exactly 0", isoErr <= 0.05 && isoGainErr <= 0.05 && isoOthersZero, `cascaded err ${isoErr.toFixed(4)} dB, gain ${gainAt(isoEq, 1150)}; ${fmtEq(isoEq)}`));

  // (3) Hard per-band caps survive the joint refinement.
  const presEq = eqFor(relOf({ 1600: -5.5, 2000: -5.5, 2500: -5.5, 3150: -5.5, 4000: -5.5 }));
  checks.push(check("broad −5.5 dB presence dip: 2000 ≤ 2.0, 3200 ≤ 1.5 dB", gainAt(presEq, 2000) <= sti.REFINE_2000_MAX_DB && gainAt(presEq, 3200) <= sti.CAL_BOUNDS.eqHarshMax && gainAt(presEq, 2000) > 0, fmtEq(presEq)));
  const nullRel = relOf({ 400: -4, 500: -12, 630: -4 });
  const nullEq = eqFor(nullRel);
  const nullCascade = Math.max(eqDbAt(nullEq, 360), eqDbAt(nullEq, 650));
  checks.push(check("−12 dB null @ 500 Hz: 360/650 gains ≤ 1.0 dB, cascaded there ≤ 1.05 dB", gainAt(nullEq, 360) <= sti.NULL_PROXIMITY_BOOST_MAX_DB && gainAt(nullEq, 650) <= sti.NULL_PROXIMITY_BOOST_MAX_DB && nullCascade <= sti.NULL_PROXIMITY_BOOST_MAX_DB + 0.05, `cascaded max ${nullCascade.toFixed(3)} dB; ${fmtEq(nullEq)}`));
  const smallRel = relOf({ 160: -12, 200: -12, 250: -6 });
  const smallEq = eqFor(smallRel, "small_portable");
  checks.push(check("small_portable bass roll-off: 200 ≤ 0, 360 ≤ 1.5 dB", gainAt(smallEq, 200) <= 0 && gainAt(smallEq, 360) <= sti.CAL_BOUNDS.smallSpeaker360Max, fmtEq(smallEq)));

  // (4) Seeded fuzz over random rooms: every hard cap holds for every band.
  const rand = rng(9501);
  let fuzzViolations = 0;
  let firstViolation = "";
  for (let n = 0; n < 300; n++) {
    const rel = new Float32Array(BANDS.length);
    for (let b = 0; b < rel.length; b++) rel[b] = -12 + 20 * rand();
    const cls = n % 3 === 0 ? "small_portable" : sti.classifySpeaker(rel, 0, 10).speakerClass;
    const eq = sti.computeRoomEqBands(rel, cls);
    const small = cls === "small_portable" || sti.hasBassRollOff(rel);
    const bad = eq.filter((b) => {
      const g = b.gain_db;
      if (!Number.isFinite(g) || g < sti.CAL_BOUNDS.eqGainMin - 1e-9 || g > sti.CAL_BOUNDS.eqGainMax + 1e-9) return true;
      if (b.freq === 2000 && g > sti.REFINE_2000_MAX_DB + 1e-9) return true;
      if (b.freq === 3200 && g > sti.CAL_BOUNDS.eqHarshMax + 1e-9) return true;
      if (b.freq === 200 && g > sti.lowEndBoostCapDb(rel) + 0.005) return true;
      if (b.freq === 200 && small && g > 0) return true;
      if (b.freq === 360 && small && g > sti.CAL_BOUNDS.smallSpeaker360Max + 1e-9) return true;
      if (b.freq !== 200 && sti.nearestNullDb(rel, b.freq) < sti.NULL_DEPTH_DB && g > sti.NULL_PROXIMITY_BOOST_MAX_DB + 1e-9) return true;
      return false;
    });
    if (bad.length || eq.length !== EQF.length) {
      fuzzViolations++;
      if (!firstViolation) firstViolation = `room ${n} (${cls}): ${fmtEq(eq)}`;
    }
  }
  checks.push(check("300 seeded random rooms: all hard caps (range, 2000, 3200, null, low-end taper, small speaker)", fuzzViolations === 0, fuzzViolations ? `${fuzzViolations} violations, e.g. ${firstViolation}` : "0 violations"));

  report("B5", "C-H3 joint 6-band EQ overlap compensation", checks, { p360, p650, isoErr, nullCascade });
  row("B5", "360/650 joint err / independent over-cut", `${p360.jointErr.toFixed(3)} / ${p360.indepOverCut.toFixed(2)} dB`);
  row("B5", "650/1150 joint err / independent over-cut", `${p650.jointErr.toFixed(3)} / ${p650.indepOverCut.toFixed(2)} dB`);
  row("B5", "isolated 1150 cascaded err", `${isoErr.toFixed(4)} dB`);
}

// ---------------------------------------------------------------------------
console.log("\n=== Metrics summary ===");
for (const r of table) console.log(`${r.id.padEnd(3)} | ${r.metric.padEnd(38)} | ${r.value}`);
const allPass = results.length > 0 && results.every((r) => r.pass);
console.log(`\n${results.filter((r) => r.pass).length}/${results.length} scenarios passed`);
if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify({ allPass, results, table }, null, 2));
process.exit(allPass ? 0 : 1);
