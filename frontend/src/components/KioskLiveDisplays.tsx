"use client";

import { memo } from "react";
import type { PianoNoteEvent } from "@/audio/PianoGenerator";
import { AtmosphereCanvas } from "@/components/AtmosphereCanvas";
import { useBusValue, type ValueBus } from "@/lib/valueBus";
import type { SpaceMode, ThemeOverride } from "@/lib/types";

/**
 * Atmosphere canvas subscribed directly to the piano note bus: each note re-renders only this
 * component, not the kiosk page (seal, header, controls).
 */
export const KioskAtmosphere = memo(function KioskAtmosphere({
  noteBus,
  mode,
  themeOverride,
  isPlaying,
}: {
  noteBus: ValueBus<PianoNoteEvent | null>;
  mode: SpaceMode;
  themeOverride: ThemeOverride;
  isPlaying: boolean;
}) {
  const latestNote = useBusValue(noteBus, null);
  return (
    <AtmosphereCanvas mode={mode} themeOverride={themeOverride} isPlaying={isPlaying} latestNote={latestNote} />
  );
});

/** FFT boost readout, isolated so ~10 Hz sensor updates don't re-render the page. */
export const FftBoostReadout = memo(function FftBoostReadout({ fftBus }: { fftBus: ValueBus<number> }) {
  const boostDb = useBusValue(fftBus, 0);
  return <span>FFT +{boostDb.toFixed(1)}dB</span>;
});
