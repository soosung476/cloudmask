"use client";

import { useEffect, useRef } from "react";
import type { PianoNoteEvent } from "@/audio/PianoGenerator";
import { resolveIsDark, type SpaceMode, type ThemeOverride } from "@/lib/types";

interface AtmosphereCanvasProps {
  mode: SpaceMode;
  themeOverride: ThemeOverride;
  isPlaying: boolean;
  latestNote: PianoNoteEvent | null;
  className?: string;
}

interface Palette {
  bgTop: string;
  bgBottom: string;
  orb1: string;
  orb2: string;
  orb3: string;
  ripple: string;
}

const PALETTES: Record<`${SpaceMode}_${"light" | "dark"}`, Palette> = {
  cloud_light: {
    bgTop: "#F6F4EF",
    bgBottom: "#E7E5DE",
    orb1: "rgba(182, 193, 200, 0.36)",
    orb2: "rgba(220, 214, 202, 0.44)",
    orb3: "rgba(143, 161, 173, 0.22)",
    ripple: "rgba(74, 92, 104, 0.16)",
  },
  cloud_dark: {
    bgTop: "#1A1E22",
    bgBottom: "#121518",
    orb1: "rgba(130, 146, 158, 0.18)",
    orb2: "rgba(176, 172, 162, 0.12)",
    orb3: "rgba(96, 115, 128, 0.16)",
    ripple: "rgba(224, 229, 232, 0.18)",
  },
  blue_sky_light: {
    bgTop: "#EFF5FA",
    bgBottom: "#DFECF6",
    orb1: "rgba(136, 180, 214, 0.32)",
    orb2: "rgba(246, 243, 236, 0.56)",
    orb3: "rgba(92, 146, 188, 0.2)",
    ripple: "rgba(44, 93, 130, 0.16)",
  },
  blue_sky_dark: {
    bgTop: "#121F2B",
    bgBottom: "#0B141D",
    orb1: "rgba(79, 132, 173, 0.22)",
    orb2: "rgba(146, 186, 214, 0.12)",
    orb3: "rgba(52, 98, 135, 0.18)",
    ripple: "rgba(191, 220, 242, 0.2)",
  },
  deep_sea_dark: {
    bgTop: "#0E1A22",
    bgBottom: "#081016",
    orb1: "rgba(46, 98, 118, 0.28)",
    orb2: "rgba(28, 66, 84, 0.34)",
    orb3: "rgba(104, 149, 164, 0.14)",
    ripple: "rgba(173, 209, 219, 0.2)",
  },
  deep_sea_light: {
    bgTop: "#EDF2F4",
    bgBottom: "#DCE7EC",
    orb1: "rgba(94, 140, 158, 0.26)",
    orb2: "rgba(142, 176, 188, 0.28)",
    orb3: "rgba(58, 102, 118, 0.14)",
    ripple: "rgba(38, 70, 83, 0.16)",
  },
  canyon_dark: {
    bgTop: "#1B1613",
    bgBottom: "#120E0C",
    orb1: "rgba(173, 116, 82, 0.24)",
    orb2: "rgba(116, 78, 56, 0.26)",
    orb3: "rgba(209, 167, 134, 0.12)",
    ripple: "rgba(227, 192, 163, 0.2)",
  },
  canyon_light: {
    bgTop: "#F6F1EA",
    bgBottom: "#E9DFD3",
    orb1: "rgba(186, 136, 103, 0.26)",
    orb2: "rgba(218, 193, 168, 0.38)",
    orb3: "rgba(148, 104, 77, 0.15)",
    ripple: "rgba(130, 84, 56, 0.16)",
  },
};

interface Ripple {
  x: number;
  y: number;
  radius: number;
  maxRadius: number;
  alpha: number;
}

export function AtmosphereCanvas({
  mode,
  themeOverride,
  isPlaying,
  latestNote,
  className = "",
}: AtmosphereCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const ripplesRef = useRef<Ripple[]>([]);
  const stateRef = useRef({ mode, themeOverride, isPlaying });
  /** Repaints a single static frame when the animation loop is paused (reduced motion). */
  const staticRedrawRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    stateRef.current = { mode, themeOverride, isPlaying };
    staticRedrawRef.current?.();
  }, [mode, themeOverride, isPlaying]);

  useEffect(() => {
    if (!latestNote) return;
    const normPitch = Math.max(0, Math.min(1, (latestNote.midi - 40) / 38));
    ripplesRef.current.push({
      x: 0.2 + normPitch * 0.6 + (Math.random() - 0.5) * 0.12,
      y: 0.34 + (1 - normPitch) * 0.32 + (Math.random() - 0.5) * 0.1,
      radius: 16,
      maxRadius: 180 + latestNote.velocity * 210,
      alpha: 0.72,
    });
    if (ripplesRef.current.length > 14) {
      ripplesRef.current.shift();
    }
  }, [latestNote]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const motionQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    let reducedMotion = motionQuery?.matches ?? false;
    let rafId = 0;
    let lastFrameMs: number | null = null;
    /** Accumulated animation time (s); only advances while visibly animating. */
    let animTime = 0;

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const rect = canvas.getBoundingClientRect();
      const nextW = Math.max(1, Math.floor(rect.width * dpr));
      const nextH = Math.max(1, Math.floor(rect.height * dpr));
      if (canvas.width !== nextW || canvas.height !== nextH) {
        canvas.width = nextW;
        canvas.height = nextH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // Resizing clears the bitmap; repaint immediately if the loop is paused
      if (rafId === 0 && !document.hidden) paint(false);
    };

    const paint = (animate: boolean) => {
      const { mode: m, themeOverride: to, isPlaying: playing } = stateRef.current;
      const isDark = resolveIsDark(m, to);
      const palette = PALETTES[`${m}_${isDark ? "dark" : "light"}`];

      const w = canvas.clientWidth;
      const h = canvas.clientHeight;

      // Vertical architectural wash
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, palette.bgTop);
      grad.addColorStop(1, palette.bgBottom);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);

      const t = animTime;

      // Three slowly breathing atmospheric currents
      const orbs = [
        {
          cx: w * (0.28 + Math.sin(t * 0.13) * 0.12),
          cy: h * (0.36 + Math.cos(t * 0.11) * 0.1),
          r: Math.max(w, h) * 0.48,
          color: palette.orb1,
        },
        {
          cx: w * (0.72 + Math.cos(t * 0.1) * 0.11),
          cy: h * (0.62 + Math.sin(t * 0.09) * 0.11),
          r: Math.max(w, h) * 0.52,
          color: palette.orb2,
        },
        {
          cx: w * (0.5 + Math.sin(t * 0.07 + 1.4) * 0.14),
          cy: h * (0.5 + Math.cos(t * 0.08 + 0.8) * 0.09),
          r: Math.max(w, h) * 0.36,
          color: palette.orb3,
        },
      ];

      for (const orb of orbs) {
        const rg = ctx.createRadialGradient(orb.cx, orb.cy, 0, orb.cx, orb.cy, orb.r);
        rg.addColorStop(0, orb.color);
        rg.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = rg;
        ctx.fillRect(0, 0, w, h);
      }

      // Gentle horizon strata for canyon & deep sea
      if (m === "canyon" || m === "deep_sea") {
        ctx.save();
        ctx.strokeStyle = palette.ripple;
        ctx.lineWidth = 1;
        for (let line = 0; line < 3; line++) {
          ctx.beginPath();
          const baseY = h * (0.56 + line * 0.11);
          for (let x = 0; x <= w; x += 24) {
            const wave =
              Math.sin(x * 0.004 + t * (0.22 + line * 0.06) + line) * (12 + line * 6);
            if (x === 0) ctx.moveTo(x, baseY + wave);
            else ctx.lineTo(x, baseY + wave);
          }
          ctx.stroke();
        }
        ctx.restore();
      }

      // Concentric acoustic ripples timed to real piano notes (omitted from calm static frames)
      const ripples = ripplesRef.current;
      if (!animate) return;
      for (let i = ripples.length - 1; i >= 0; i--) {
        const rp = ripples[i];
        rp.radius += playing ? 0.85 : 0.35;
        rp.alpha *= 0.99;
        if (rp.radius >= rp.maxRadius || rp.alpha < 0.01) {
          ripples.splice(i, 1);
          continue;
        }
        ctx.save();
        ctx.globalAlpha = rp.alpha;
        ctx.strokeStyle = palette.ripple;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.arc(rp.x * w, rp.y * h, rp.radius, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    };

    const frame = (now: number) => {
      // Clamp dt so returning from a paused/hidden tab never makes the scene jump
      const dt = lastFrameMs === null ? 0 : Math.min(0.1, (now - lastFrameMs) / 1000);
      lastFrameMs = now;
      animTime += dt * (stateRef.current.isPlaying ? 1 : 0.25);
      paint(true);
      rafId = requestAnimationFrame(frame);
    };

    const stopLoop = () => {
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      lastFrameMs = null;
    };

    /** Animate only when visible and motion is allowed; otherwise pause (static frame if reduced). */
    const syncLoop = () => {
      if (document.hidden) {
        stopLoop();
        return;
      }
      if (reducedMotion) {
        stopLoop();
        paint(false);
        return;
      }
      if (rafId === 0) {
        rafId = requestAnimationFrame(frame);
      }
    };

    const onMotionChange = (e: MediaQueryListEvent) => {
      reducedMotion = e.matches;
      syncLoop();
    };

    resize();
    syncLoop();

    // Track the container's real size (layout changes, not just window resizes)
    const container = canvas.parentElement ?? canvas;
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => resize());
      observer.observe(container);
    }
    // Window resize still catches devicePixelRatio changes (zoom / monitor moves)
    window.addEventListener("resize", resize);
    document.addEventListener("visibilitychange", syncLoop);
    motionQuery?.addEventListener("change", onMotionChange);

    staticRedrawRef.current = () => {
      if (rafId === 0 && !document.hidden) paint(false);
    };

    return () => {
      stopLoop();
      staticRedrawRef.current = null;
      observer?.disconnect();
      window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", syncLoop);
      motionQuery?.removeEventListener("change", onMotionChange);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={`pointer-events-none block h-full w-full ${className}`}
    />
  );
}
