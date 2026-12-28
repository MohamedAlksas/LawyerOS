'use client';

import React, {
  Component,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from 'react';
import { usePathname } from 'next/navigation';
import {
  DIWAN_LAUNCH_DURATION_MS,
  DIWAN_LAUNCH_FALLBACK_TIMEOUT_MS,
  getLaunchElapsedMs,
  markLaunchCompleted,
  resolveInitialLaunchDecision,
  subscribeLaunchLifecycle,
  subscribeLaunchReducedMotion,
  type DiwanLaunchDecision,
} from '@/lib/diwan-launch-lifecycle';
import { DiwanCompactLockup } from './diwan-artwork';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const STAGE_BG_STYLE: React.CSSProperties = {
  background:
    'radial-gradient(ellipse at 49% 42%, #20584b 0%, #143f37 34%, #0e302b 65%, #071e1d 100%)',
};

type DustParticle = readonly [number, number, number, number];

const DUST_PARTICLES: ReadonlyArray<DustParticle> = Array.from(
  { length: 52 },
  (_, i) => [
    0.5 + 0.47 * Math.sin(i * 632.1),
    0.5 + 0.48 * Math.cos(i * 12.23),
    0.45 + 0.6 * ((i % 7) / 6),
    i * 6.84,
  ]
);

const DUST_PARTICLES_MOBILE: ReadonlyArray<DustParticle> = Array.from(
  { length: 28 },
  (_, i) => DUST_PARTICLES[Math.floor((i * DUST_PARTICLES.length) / 28)]
);

const DUST_BUCKET_COUNT = 4;
const DUST_BUCKET_BASE_ALPHAS: ReadonlyArray<number> = [0.1975, 0.2925, 0.3875, 0.4825];
const DUST_FILL_COLOR = '#F4D38F';

function isLowCapabilityDevice(viewW: number): boolean {
  if (viewW <= 768) return true;
  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.hardwareConcurrency === 'number' &&
    navigator.hardwareConcurrency <= 4
  ) {
    return true;
  }
  return false;
}

interface DustBuckets {
  xs: Float32Array[];
  ys: Float32Array[];
  rs: Float32Array[];
  counts: Int16Array;
}

function createDustBuckets(): DustBuckets {
  return {
    xs: Array.from({ length: DUST_BUCKET_COUNT }, () => new Float32Array(DUST_PARTICLES.length)),
    ys: Array.from({ length: DUST_BUCKET_COUNT }, () => new Float32Array(DUST_PARTICLES.length)),
    rs: Array.from({ length: DUST_BUCKET_COUNT }, () => new Float32Array(DUST_PARTICLES.length)),
    counts: new Int16Array(DUST_BUCKET_COUNT),
  };
}

function releaseCanvas(cv: HTMLCanvasElement | null, ctx: CanvasRenderingContext2D | null): void {
  if (!cv) return;
  try {
    if (ctx && cv.width > 0 && cv.height > 0) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, cv.width, cv.height);
    }
    cv.width = 0;
    cv.height = 0;
  } catch {
    // Ignore canvas cleanup errors during teardown
  }
}

function clearWillChange(el: HTMLElement | SVGElement | null): void {
  if (el && el.style.willChange) {
    el.style.willChange = '';
  }
}

function clamp01(x: number): number {
  return Math.max(0, Math.min(1, x));
}

function progress(t: number, start: number, duration: number): number {
  return clamp01((t - start) / duration);
}

function smoothstep(x: number): number {
  return x * x * (3 - 2 * x);
}

function smooth(t: number, start: number, duration: number): number {
  return smoothstep(progress(t, start, duration));
}

function easeOutCubic(t: number, start: number, duration: number): number {
  return 1 - (1 - progress(t, start, duration)) ** 3;
}

function setTransformAround(
  el: SVGGElement | null,
  x: number,
  y: number,
  scale = 1,
  rotate = 0
): void {
  if (!el) return;
  el.setAttribute(
    'transform',
    `translate(${x} ${y}) rotate(${rotate}) scale(${scale}) translate(${-x} ${-y})`
  );
}

type TraceKey =
  | 'Dal'
  | 'Ya_and_Waw'
  | 'Alif'
  | 'Nun'
  | 'Vault_L'
  | 'Vault_R'
  | 'Folio_L'
  | 'Folio_R';

type PartKey =
  | TraceKey
  | 'Nib'
  | 'Beam_L'
  | 'Beam_R'
  | 'Ropes_L'
  | 'Ropes_R'
  | 'Pan_L'
  | 'Pan_R'
  | 'Diamond'
  | 'Kasra'
  | 'Fatha'
  | 'Nun_point'
  | 'Ya_1'
  | 'Ya_2';

interface SealRefs {
  symbol: SVGGElement | null;
  balance: SVGGElement | null;
  left: SVGGElement | null;
  right: SVGGElement | null;
  light: SVGRectElement | null;
  traces: Partial<Record<TraceKey, SVGPathElement | null>>;
  parts: Partial<Record<PartKey, SVGGElement | null>>;
}

function collectSealRefs(svg: SVGSVGElement | null): SealRefs {
  const refs: SealRefs = {
    symbol: null,
    balance: null,
    left: null,
    right: null,
    light: null,
    traces: {},
    parts: {},
  };
  if (!svg) return refs;

  refs.symbol = svg.querySelector<SVGGElement>('[data-diwan-group="symbol"]');
  refs.balance = svg.querySelector<SVGGElement>('[data-diwan-group="balance"]');
  refs.left = svg.querySelector<SVGGElement>('[data-diwan-group="left"]');
  refs.right = svg.querySelector<SVGGElement>('[data-diwan-group="right"]');
  refs.light = svg.querySelector<SVGRectElement>('[data-diwan-group="light"]');

  svg.querySelectorAll<SVGPathElement>('[data-diwan-trace]').forEach((el) => {
    const key = el.getAttribute('data-diwan-trace') as TraceKey | null;
    if (key) refs.traces[key] = el;
  });
  svg.querySelectorAll<SVGGElement>('[data-diwan-part]').forEach((el) => {
    const key = el.getAttribute('data-diwan-part') as PartKey | null;
    if (key) refs.parts[key] = el;
  });

  return refs;
}

/** 0 = uninitialized, 1 = hidden, 2 = active, 3 = settled */
type AnimPhase = 0 | 1 | 2 | 3;

interface SealPaintState {
  symbolPhase: AnimPhase;
  symbolQ: number;
  balancePhase: AnimPhase;
  tiltQ: number;
  nibPhase: AnimPhase;
  nibQ: number;
  lightPhase: AnimPhase;
  lightShineQ: number;
  lightOpacityQ: number;
  beamPhase: { L: AnimPhase; R: AnimPhase };
  beamQ: { L: number; R: number };
  ropePhase: { L: AnimPhase; R: AnimPhase };
  ropeQ: { L: number; R: number };
  tracePhase: Partial<Record<TraceKey, AnimPhase>>;
  traceDashQ: Partial<Record<TraceKey, number>>;
  traceOpacityQ: Partial<Record<TraceKey, number>>;
  growPhase: Partial<Record<PartKey, AnimPhase>>;
  growQ: Partial<Record<PartKey, number>>;
}

function createSealPaintState(): SealPaintState {
  return {
    symbolPhase: 0,
    symbolQ: -1,
    balancePhase: 0,
    tiltQ: 999999,
    nibPhase: 0,
    nibQ: -1,
    lightPhase: 0,
    lightShineQ: -1,
    lightOpacityQ: -1,
    beamPhase: { L: 0, R: 0 },
    beamQ: { L: -1, R: -1 },
    ropePhase: { L: 0, R: 0 },
    ropeQ: { L: -1, R: -1 },
    tracePhase: {},
    traceDashQ: {},
    traceOpacityQ: {},
    growPhase: {},
    growQ: {},
  };
}

function paintSealAt(
  refs: SealRefs,
  state: SealPaintState,
  idPrefix: string,
  t: number
): void {
  const shift = smooth(t, 920, 740);
  if (refs.symbol) {
    if (shift <= 0) {
      if (state.symbolPhase !== 1) {
        refs.symbol.setAttribute('transform', 'translate(-267.5 0)');
        state.symbolPhase = 1;
        state.symbolQ = 0;
      }
    } else if (shift >= 1) {
      if (state.symbolPhase !== 3) {
        refs.symbol.removeAttribute('transform');
        state.symbolPhase = 3;
        state.symbolQ = 10000;
      }
    } else {
      const q = Math.round(shift * 10000);
      if (state.symbolPhase !== 2 || state.symbolQ !== q) {
        refs.symbol.setAttribute('transform', `translate(${-267.5 * (1 - shift)} 0)`);
        state.symbolPhase = 2;
        state.symbolQ = q;
      }
    }
  }

  const trace = (key: TraceKey, start: number, duration: number) => {
    const a = smooth(t, start, duration);
    const prevPhase = state.tracePhase[key] ?? 0;
    const pathEl = refs.traces[key];
    const groupEl = refs.parts[key];

    if (a <= 0) {
      if (prevPhase !== 1) {
        if (groupEl) {
          groupEl.style.opacity = '0';
          groupEl.removeAttribute('mask');
        }
        if (pathEl) {
          pathEl.setAttribute('stroke-dashoffset', '1');
        }
        state.tracePhase[key] = 1;
        state.traceDashQ[key] = 1000;
        state.traceOpacityQ[key] = 0;
      }
      return;
    }

    if (a >= 1) {
      if (prevPhase !== 3) {
        if (groupEl) {
          groupEl.style.opacity = '1';
          groupEl.removeAttribute('mask');
        }
        if (pathEl) {
          pathEl.setAttribute('stroke-dashoffset', '0');
        }
        state.tracePhase[key] = 3;
        state.traceDashQ[key] = 0;
        state.traceOpacityQ[key] = 100;
      }
      return;
    }

    if (prevPhase !== 2 && groupEl) {
      groupEl.setAttribute('mask', `url(#${idPrefix}-dm${key})`);
    }
    state.tracePhase[key] = 2;

    const dashOffset = 1 - a;
    const dashQ = Math.round(dashOffset * 1000);
    if (pathEl && state.traceDashQ[key] !== dashQ) {
      pathEl.setAttribute('stroke-dashoffset', String(dashOffset));
      state.traceDashQ[key] = dashQ;
    }

    const op = clamp01(a * 18);
    const opQ = Math.round(op * 100);
    if (groupEl && state.traceOpacityQ[key] !== opQ) {
      groupEl.style.opacity = String(op);
      state.traceOpacityQ[key] = opQ;
    }
  };

  const grow = (
    key: PartKey,
    x: number,
    y: number,
    start: number,
    duration: number,
    rotate = 0
  ) => {
    const groupEl = refs.parts[key];
    if (!groupEl) return;
    const a = easeOutCubic(t, start, duration);
    const prevPhase = state.growPhase[key] ?? 0;

    if (a <= 0) {
      if (prevPhase !== 1) {
        groupEl.style.opacity = '0';
        groupEl.removeAttribute('transform');
        state.growPhase[key] = 1;
        state.growQ[key] = 0;
      }
      return;
    }

    if (a >= 1) {
      if (prevPhase !== 3) {
        groupEl.style.opacity = '1';
        groupEl.removeAttribute('transform');
        state.growPhase[key] = 3;
        state.growQ[key] = 10000;
      }
      return;
    }

    const q = Math.round(a * 10000);
    if (prevPhase !== 2 || state.growQ[key] !== q) {
      groupEl.style.opacity = String(a);
      setTransformAround(groupEl, x, y, a, rotate * (1 - a));
      state.growPhase[key] = 2;
      state.growQ[key] = q;
    }
  };

  const beamScale = easeOutCubic(t, 475, 285);
  const beamQ = Math.round(beamScale * 10000);
  const ropeScale = easeOutCubic(t, 608, 235);
  const ropeQ = Math.round(ropeScale * 10000);

  for (const side of ['L', 'R'] as const) {
    trace(`Vault_${side}`, -96, 590);
    trace(`Folio_${side}`, 370, 335);

    const beamEl = refs.parts[`Beam_${side}`];
    if (beamEl) {
      if (beamScale <= 0) {
        if (state.beamPhase[side] !== 1) {
          beamEl.style.opacity = '0';
          beamEl.removeAttribute('transform');
          state.beamPhase[side] = 1;
          state.beamQ[side] = 0;
        }
      } else if (beamScale >= 1) {
        if (state.beamPhase[side] !== 3) {
          beamEl.style.opacity = '1';
          beamEl.removeAttribute('transform');
          state.beamPhase[side] = 3;
          state.beamQ[side] = 10000;
        }
      } else if (state.beamPhase[side] !== 2 || state.beamQ[side] !== beamQ) {
        if (state.beamPhase[side] !== 2) {
          beamEl.style.opacity = '1';
        }
        beamEl.setAttribute(
          'transform',
          `translate(667.5 0) scale(${beamScale} 1) translate(-667.5 0)`
        );
        state.beamPhase[side] = 2;
        state.beamQ[side] = beamQ;
      }
    }

    const ropeEl = refs.parts[`Ropes_${side}`];
    if (ropeEl) {
      if (ropeScale <= 0) {
        if (state.ropePhase[side] !== 1) {
          ropeEl.style.opacity = '0';
          ropeEl.removeAttribute('transform');
          state.ropePhase[side] = 1;
          state.ropeQ[side] = 0;
        }
      } else if (ropeScale >= 1) {
        if (state.ropePhase[side] !== 3) {
          ropeEl.style.opacity = '1';
          ropeEl.removeAttribute('transform');
          state.ropePhase[side] = 3;
          state.ropeQ[side] = 10000;
        }
      } else if (state.ropePhase[side] !== 2 || state.ropeQ[side] !== ropeQ) {
        if (state.ropePhase[side] !== 2) {
          ropeEl.style.opacity = '1';
        }
        ropeEl.setAttribute(
          'transform',
          `translate(0 87) scale(1 ${ropeScale}) translate(0 -87)`
        );
        state.ropePhase[side] = 2;
        state.ropeQ[side] = ropeQ;
      }
    }

    const panX = side === 'L' ? 621.5 : 713.5;
    grow(`Pan_${side}`, panX, 137, 722, 252);
  }

  if (t >= 1221) {
    if (state.balancePhase !== 3) {
      refs.balance?.removeAttribute('transform');
      refs.left?.removeAttribute('transform');
      refs.right?.removeAttribute('transform');
      state.balancePhase = 3;
      state.tiltQ = 0;
    }
  } else if (t <= 555) {
    if (state.balancePhase !== 1) {
      setTransformAround(refs.balance, 667.5, 83, 1, -6);
      setTransformAround(refs.left, 621.5, 90, 1, 6);
      setTransformAround(refs.right, 713.5, 90, 1, 6);
      state.balancePhase = 1;
      state.tiltQ = -6000;
    }
  } else {
    const tilt =
      -6 * (1 - smooth(t, 555, 360)) +
      2.2 * (smooth(t, 710, 205) - smooth(t, 915, 306));
    const tiltQ = Math.round(tilt * 1000);
    if (state.balancePhase !== 2 || state.tiltQ !== tiltQ) {
      setTransformAround(refs.balance, 667.5, 83, 1, tilt);
      setTransformAround(refs.left, 621.5, 90, 1, -tilt);
      setTransformAround(refs.right, 713.5, 90, 1, -tilt);
      state.balancePhase = 2;
      state.tiltQ = tiltQ;
    }
  }

  const nibEl = refs.parts.Nib;
  if (nibEl) {
    const nibProgress = easeOutCubic(t, 218, 438);
    if (nibProgress <= 0) {
      if (state.nibPhase !== 1) {
        nibEl.style.opacity = '0';
        nibEl.removeAttribute('transform');
        state.nibPhase = 1;
        state.nibQ = 0;
      }
    } else if (nibProgress >= 1) {
      if (state.nibPhase !== 3) {
        nibEl.style.opacity = '1';
        nibEl.removeAttribute('transform');
        state.nibPhase = 3;
        state.nibQ = 10000;
      }
    } else {
      const q = Math.round(nibProgress * 10000);
      if (state.nibPhase !== 2 || state.nibQ !== q) {
        nibEl.style.opacity = String(nibProgress);
        nibEl.setAttribute('transform', `translate(0 ${(1 - nibProgress) * -34})`);
        state.nibPhase = 2;
        state.nibQ = q;
      }
    }
  }

  grow('Diamond', 667.5, 55, 835, 303, 65);

  trace('Dal', 1140, 378);
  trace('Ya_and_Waw', 1340, 492);
  trace('Alif', 1570, 268);
  trace('Nun', 1660, 345);

  grow('Kasra', 469, 210, 1520, 243);
  grow('Ya_2', 365, 207, 1690, 240, 36);
  grow('Ya_1', 330, 207, 1760, 240, 36);
  grow('Fatha', 230, 68, 1780, 236);
  grow('Nun_point', 75, 113, 1910, 238, 45);

  const lightEl = refs.light;
  if (lightEl) {
    const shine = progress(t, 1970, 574);
    if (shine <= 0 || shine >= 1) {
      if (state.lightPhase !== 1) {
        lightEl.style.opacity = '0';
        state.lightPhase = 1;
        state.lightShineQ = -1;
        state.lightOpacityQ = 0;
      }
    } else {
      const shineQ = Math.round(shine * 1000);
      const op = 0.73 * Math.sin(shine * Math.PI);
      const opQ = Math.round(op * 1000);
      if (state.lightPhase !== 2 || state.lightShineQ !== shineQ) {
        lightEl.setAttribute('transform', `translate(${830 - 1090 * shine} 0)`);
        state.lightShineQ = shineQ;
      }
      if (state.lightPhase !== 2 || state.lightOpacityQ !== opQ) {
        lightEl.style.opacity = String(op);
        state.lightOpacityQ = opQ;
      }
      state.lightPhase = 2;
    }
  }
}

function paintDustCanvas(
  ctx: CanvasRenderingContext2D | null,
  buckets: DustBuckets,
  particles: ReadonlyArray<DustParticle>,
  width: number,
  height: number,
  t: number,
  fadeFactor: number
): void {
  if (!ctx || width <= 0 || height <= 0) return;
  try {
    const fadeScale = 1 - fadeFactor * 0.74;
    if (fadeScale <= 0.002) {
      ctx.clearRect(0, 0, width, height);
      return;
    }

    const { xs, ys, rs, counts } = buckets;
    counts[0] = 0;
    counts[1] = 0;
    counts[2] = 0;
    counts[3] = 0;

    const driftT = t * 0.001;
    const riseT = t * 0.012;
    const twinkleT = t * 0.0027;

    for (let i = 0; i < particles.length; i += 1) {
      const [x0, y0, r, ph] = particles[i];
      const baseAlpha = 0.15 + 0.38 * (0.5 + 0.5 * Math.cos(ph + twinkleT));
      const b = Math.min(
        DUST_BUCKET_COUNT - 1,
        Math.max(0, Math.floor(((baseAlpha - 0.15) / 0.38) * DUST_BUCKET_COUNT))
      );
      const idx = counts[b];
      xs[b][idx] = x0 * width + 8 * Math.sin(driftT + ph);
      ys[b][idx] = y0 * height - riseT * r;
      rs[b][idx] = r;
      counts[b] = idx + 1;
    }

    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = DUST_FILL_COLOR;

    for (let b = 0; b < DUST_BUCKET_COUNT; b += 1) {
      const count = counts[b];
      if (count === 0) continue;
      const alpha = DUST_BUCKET_BASE_ALPHAS[b] * fadeScale;
      if (alpha <= 0.002) continue;
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      const bx = xs[b];
      const by = ys[b];
      const br = rs[b];
      for (let j = 0; j < count; j += 1) {
        const px = bx[j];
        const py = by[j];
        const pr = br[j];
        ctx.moveTo(px + pr, py);
        ctx.arc(px, py, pr, 0, Math.PI * 2);
      }
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  } catch {
    // Gracefully skip canvas drawing if context fails mid-frame
  }
}

const DiwanArchitecturalArches = React.memo(function DiwanArchitecturalArches({
  idPrefix,
  hallRef,
  settled,
}: {
  idPrefix: string;
  hallRef: React.RefObject<HTMLDivElement | null>;
  settled: boolean;
}) {
  return (
    <>
      {/* Static geometric side tiles rendered independently so animating arches never repaints them */}
      <svg
        className="block absolute inset-0 w-full h-full pointer-events-none select-none"
        viewBox="0 0 1000 570"
        preserveAspectRatio="none"
        aria-hidden="true"
        focusable="false"
      >
        <defs>
          <pattern
            id={`${idPrefix}-dtiles`}
            patternUnits="userSpaceOnUse"
            width="76"
            height="76"
          >
            <path
              d="M0 0H20L38 18 56 0H76V20L58 38 76 56V76H56L38 58 20 76H0V56L18 38 0 20ZM18 18H58V58H18ZM10 38L38 10 66 38 38 66Z"
              fill="none"
              stroke="#d4bd81"
              strokeWidth="0.7"
            />
          </pattern>
          <linearGradient id={`${idPrefix}-dmfade`}>
            <stop stopColor="white" />
            <stop offset="0.28" stopColor="black" />
            <stop offset="0.72" stopColor="black" />
            <stop offset="1" stopColor="white" />
          </linearGradient>
          <mask id={`${idPrefix}-dsides`}>
            <rect width="1000" height="570" fill={`url(#${idPrefix}-dmfade)`} />
          </mask>
        </defs>
        <rect
          width="1000"
          height="570"
          fill={`url(#${idPrefix}-dtiles)`}
          mask={`url(#${idPrefix}-dsides)`}
          opacity="0.18"
        />
      </svg>

      {/* GPU-composited arches layer animated via CSS transform/opacity instead of SVG transform attributes */}
      <div
        ref={hallRef}
        aria-hidden="true"
        className="block absolute inset-0 w-full h-full pointer-events-none select-none origin-center"
        style={{
          transform: settled
            ? 'translate3d(0, 0, 0) scale(1.26)'
            : 'translate3d(0, 0, 0) scale(1.09)',
          opacity: settled ? 0.45 : 0.84,
        }}
      >
        <svg
          className="block w-full h-full pointer-events-none select-none"
          viewBox="0 0 1000 570"
          preserveAspectRatio="none"
          aria-hidden="true"
          focusable="false"
        >
          <defs>
            <linearGradient id={`${idPrefix}-dline`} x2="0" y2="1">
              <stop stopColor="#f0ce84" stopOpacity="0.6" />
              <stop offset="0.7" stopColor="#bc9956" stopOpacity="0.22" />
              <stop offset="1" stopColor="#c99c59" stopOpacity="0.04" />
            </linearGradient>
            <path
              id={`${idPrefix}-darc`}
              d="M500 24 C420 91 170 96 170 274 V580 M500 24 C580 91 830 96 830 274 V580"
            />
          </defs>
          <g fill="none" stroke={`url(#${idPrefix}-dline)`} strokeWidth="1.1">
            <use href={`#${idPrefix}-darc`} transform="translate(-180 -74) scale(1.36 1.1)" opacity="0.56" />
            <use href={`#${idPrefix}-darc`} transform="translate(-155 -60) scale(1.31 1.12)" opacity="0.46" />
            <use
              href={`#${idPrefix}-darc`}
              transform="translate(-46 -22) scale(1.092 1.04)"
              strokeWidth="14"
              opacity="0.1"
            />
            <use href={`#${idPrefix}-darc`} transform="translate(-22 -10) scale(1.044 1.03)" opacity="0.7" />
            <use href={`#${idPrefix}-darc`} />
            <path
              fill="#eecc84"
              stroke="none"
              d="M500 14l6 10-6 10-6-10Z M170 279l6 13-6 13-6-13ZM830 279l6 13-6 13-6-13Z"
            />
          </g>
        </svg>
      </div>
    </>
  );
});

function DiwanAnimatedSeal({
  idPrefix,
  svgRef,
  className,
  testId,
}: {
  idPrefix: string;
  svgRef: React.RefObject<SVGSVGElement | null>;
  className: string;
  testId?: string;
}) {
  return (
    <svg
      ref={svgRef}
      viewBox="0 0 800 258"
      role="img"
      aria-label="ديوان"
      data-testid={testId}
      xmlns="http://www.w3.org/2000/svg"
      focusable="false"
      className={className}
    >
      <defs>
        <mask id={`${idPrefix}-dmDal`} maskUnits="userSpaceOnUse" x="0" y="0" width="800" height="258">
          <path
            data-diwan-trace="Dal"
            d="M469 59 C530 115 539 163 495 163 H430 Q397 163 418 128"
            pathLength={1}
            fill="none"
            stroke="white"
            strokeWidth="44"
            strokeDasharray="1 1"
            strokeDashoffset="0"
            strokeLinecap="round"
          />
        </mask>
        <mask id={`${idPrefix}-dmYa_and_Waw`} maskUnits="userSpaceOnUse" x="0" y="0" width="800" height="258">
          <path
            data-diwan-trace="Ya_and_Waw"
            d="M363 97 Q396 163 340 163 H225 C177 163 203 107 227 111 C276 113 261 236 147 220"
            pathLength={1}
            fill="none"
            stroke="white"
            strokeWidth="44"
            strokeDasharray="1 1"
            strokeDashoffset="0"
            strokeLinecap="round"
          />
        </mask>
        <mask id={`${idPrefix}-dmAlif`} maskUnits="userSpaceOnUse" x="0" y="0" width="800" height="258">
          <path
            data-diwan-trace="Alif"
            d="M159 22 L159 184"
            pathLength={1}
            fill="none"
            stroke="white"
            strokeWidth="30"
            strokeDasharray="1 1"
            strokeDashoffset="0"
            strokeLinecap="round"
          />
        </mask>
        <mask id={`${idPrefix}-dmNun`} maskUnits="userSpaceOnUse" x="0" y="0" width="800" height="258">
          <path
            data-diwan-trace="Nun"
            d="M114 100 C177 238 -12 259 39 135"
            pathLength={1}
            fill="none"
            stroke="white"
            strokeWidth="49"
            strokeDasharray="1 1"
            strokeDashoffset="0"
            strokeLinecap="round"
          />
        </mask>
        <mask id={`${idPrefix}-dmVault_L`} maskUnits="userSpaceOnUse" x="0" y="0" width="800" height="258">
          <path
            data-diwan-trace="Vault_L"
            d="M668 24 C624 55 582 50 582 96 L582 178"
            pathLength={1}
            fill="none"
            stroke="white"
            strokeWidth="24"
            strokeDasharray="1 1"
            strokeDashoffset="0"
            strokeLinecap="round"
          />
        </mask>
        <mask id={`${idPrefix}-dmVault_R`} maskUnits="userSpaceOnUse" x="0" y="0" width="800" height="258">
          <path
            data-diwan-trace="Vault_R"
            d="M667 24 C711 55 753 50 753 96 L753 178"
            pathLength={1}
            fill="none"
            stroke="white"
            strokeWidth="24"
            strokeDasharray="1 1"
            strokeDashoffset="0"
            strokeLinecap="round"
          />
        </mask>
        <mask id={`${idPrefix}-dmFolio_L`} maskUnits="userSpaceOnUse" x="0" y="0" width="800" height="258">
          <path
            data-diwan-trace="Folio_L"
            d="M574 182 L669 232"
            pathLength={1}
            fill="none"
            stroke="white"
            strokeWidth="25"
            strokeDasharray="1 1"
            strokeDashoffset="0"
            strokeLinecap="round"
          />
        </mask>
        <mask id={`${idPrefix}-dmFolio_R`} maskUnits="userSpaceOnUse" x="0" y="0" width="800" height="258">
          <path
            data-diwan-trace="Folio_R"
            d="M761 182 L666 232"
            pathLength={1}
            fill="none"
            stroke="white"
            strokeWidth="25"
            strokeDasharray="1 1"
            strokeDashoffset="0"
            strokeLinecap="round"
          />
        </mask>
        <linearGradient id={`${idPrefix}-dgloss`} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="160" y2="40">
          <stop stopColor="white" stopOpacity="0" />
          <stop offset="0.53" stopColor="#fffdf2" stopOpacity="0.87" />
          <stop offset="1" stopColor="white" stopOpacity="0" />
        </linearGradient>
        <clipPath id={`${idPrefix}-dcut`}>
          <path d="M462 81 L478 56 C509 80 534 113 534 137 C534 162 522 175 497 175 L425 175 C406 175 400 156 415 130 L419 132 C416.333 144 422.333 150 437 150 L495 150 C513.667 150 519.667 144.667 513 134 C504.333 118.667 487.333 101 462 81 Z" />
          <path d="M225 175 C198 175 190 164 190 148 C190 122 211 98 229 98 C254 98 264 124 265 150 L340 150 C366 150 371 140 356 116 L371 94 C393 121 390 175 345 175 L261 175 C250 216 202 241 150 220 L148 216 C190 216 229 198 243 175 Z M246 150 C242 128 232 120 222 122 C212.667 124 207 129.333 205 138 C204.333 146 211.667 150 227 150 Z" />
          <polygon points="315,207 330,192 345,207 330,222" />
          <polygon points="350,207 365,192 380,207 365,222" />
          <polygon points="147,45 171,31 170,158 150,177" />
          <path d="M106 116 L125 95 C135 121 137 141 132 167 C124 209 89 230 54 221 C21 212 17 173 36 138 L41 139 C32 176 46 196 76 196 C105 196 128 175 108 118 Z" />
          <polygon points="447,215 497,195 492,206 442,226" />
          <polygon points="208,72 257,52 252,63 203,83" />
          <polygon points="58,113 75,96 92,113 75,130" />
          <path d="M667.5 17 C644.78 37.59 574.49 44.69 574.49 95.81 L574.49 161.13 L590.82 170.36 L590.82 96.52 C590.82 59.6 646.2 50.37 667.5 34.04 Z" />
          <path d="M667.5 17 C690.22 37.59 760.51 44.69 760.51 95.81 L760.51 161.13 L744.18 170.36 L744.18 96.52 C744.18 59.6 688.8 50.37 667.5 34.04 Z" />
          <polygon points="574.49,173.91 667.5,221.48 667.5,240.65 574.49,192.37" />
          <polygon points="760.51,173.91 667.5,221.48 667.5,240.65 760.51,192.37" />
          <path d="M667.5 73.09 C644.07 73.09 630.58 90.84 600.05 81.61 C605.02 100.07 627.74 99.36 642.65 94.39 L667.5 90.84 Z" />
          <path d="M667.5 73.09 C690.93 73.09 704.42 90.84 734.95 81.61 C729.98 100.07 707.26 99.36 692.35 94.39 L667.5 90.84 Z" />
          <path d="M596.5 136.28 L646.91 136.28 C640.52 163.26 602.89 163.26 596.5 136.28 Z" />
          <path d="M738.5 136.28 L688.09 136.28 C694.48 163.26 732.11 163.26 738.5 136.28 Z" />
          <polygon points="597.21,127.76 617.8,87.29 624.9,87.29 646.2,127.76 635.55,127.76 621.35,100.07 607.86,127.76" />
          <polygon points="737.79,127.76 717.2,87.29 710.1,87.29 688.8,127.76 699.45,127.76 713.65,100.07 727.14,127.76" />
          <polygon points="667.5,42.56 680.28,55.34 667.5,68.12 654.72,55.34" />
          <path d="M654.72 82.32 L680.28 82.32 L675.31 122.79 L691.64 163.97 L671.05 203.73 L671.05 168.94 C681.7 164.68 678.86 150.48 667.5 150.48 C656.14 150.48 653.3 164.68 663.95 168.94 L663.95 203.73 L643.36 163.97 L659.69 122.79 Z" />
        </clipPath>
      </defs>

      <g data-diwan-group="symbol">
        <g data-diwan-part="Vault_L">
          <path
            d="M667.5 17 C644.78 37.59 574.49 44.69 574.49 95.81 L574.49 161.13 L590.82 170.36 L590.82 96.52 C590.82 59.6 646.2 50.37 667.5 34.04 Z"
            fill="#efce89"
          />
        </g>
        <g data-diwan-part="Vault_R">
          <path
            d="M667.5 17 C690.22 37.59 760.51 44.69 760.51 95.81 L760.51 161.13 L744.18 170.36 L744.18 96.52 C744.18 59.6 688.8 50.37 667.5 34.04 Z"
            fill="#efce89"
          />
        </g>
        <g data-diwan-part="Folio_L">
          <polygon points="574.49,173.91 667.5,221.48 667.5,240.65 574.49,192.37" fill="#efce89" />
        </g>
        <g data-diwan-part="Folio_R">
          <polygon points="760.51,173.91 667.5,221.48 667.5,240.65 760.51,192.37" fill="#efce89" />
        </g>
        <g data-diwan-part="Nib">
          <path
            d="M654.72 82.32 L680.28 82.32 L675.31 122.79 L691.64 163.97 L671.05 203.73 L671.05 168.94 C681.7 164.68 678.86 150.48 667.5 150.48 C656.14 150.48 653.3 164.68 663.95 168.94 L663.95 203.73 L643.36 163.97 L659.69 122.79 Z"
            fill="#efce89"
          />
        </g>
        <g data-diwan-group="balance">
          <g data-diwan-part="Beam_L">
            <path
              d="M667.5 73.09 C644.07 73.09 630.58 90.84 600.05 81.61 C605.02 100.07 627.74 99.36 642.65 94.39 L667.5 90.84 Z"
              fill="#efce89"
            />
          </g>
          <g data-diwan-part="Beam_R">
            <path
              d="M667.5 73.09 C690.93 73.09 704.42 90.84 734.95 81.61 C729.98 100.07 707.26 99.36 692.35 94.39 L667.5 90.84 Z"
              fill="#efce89"
            />
          </g>
          <g data-diwan-group="left">
            <g data-diwan-part="Ropes_L">
              <polygon
                points="597.21,127.76 617.8,87.29 624.9,87.29 646.2,127.76 635.55,127.76 621.35,100.07 607.86,127.76"
                fill="#efce89"
              />
            </g>
            <g data-diwan-part="Pan_L">
              <path
                d="M596.5 136.28 L646.91 136.28 C640.52 163.26 602.89 163.26 596.5 136.28 Z"
                fill="#efce89"
              />
            </g>
          </g>
          <g data-diwan-group="right">
            <g data-diwan-part="Ropes_R">
              <polygon
                points="737.79,127.76 717.2,87.29 710.1,87.29 688.8,127.76 699.45,127.76 713.65,100.07 727.14,127.76"
                fill="#efce89"
              />
            </g>
            <g data-diwan-part="Pan_R">
              <path
                d="M738.5 136.28 L688.09 136.28 C694.48 163.26 732.11 163.26 738.5 136.28 Z"
                fill="#efce89"
              />
            </g>
          </g>
        </g>
        <g data-diwan-part="Diamond">
          <polygon points="667.5,42.56 680.28,55.34 667.5,68.12 654.72,55.34" fill="#efce89" />
        </g>
      </g>

      <g data-diwan-part="Dal">
        <path
          d="M462 81 L478 56 C509 80 534 113 534 137 C534 162 522 175 497 175 L425 175 C406 175 400 156 415 130 L419 132 C416.333 144 422.333 150 437 150 L495 150 C513.667 150 519.667 144.667 513 134 C504.333 118.667 487.333 101 462 81 Z"
          fill="#fcf7ea"
        />
      </g>
      <g data-diwan-part="Ya_and_Waw">
        <path
          d="M225 175 C198 175 190 164 190 148 C190 122 211 98 229 98 C254 98 264 124 265 150 L340 150 C366 150 371 140 356 116 L371 94 C393 121 390 175 345 175 L261 175 C250 216 202 241 150 220 L148 216 C190 216 229 198 243 175 Z M246 150 C242 128 232 120 222 122 C212.667 124 207 129.333 205 138 C204.333 146 211.667 150 227 150 Z"
          fill="#fcf7ea"
        />
      </g>
      <g data-diwan-part="Alif">
        <polygon points="147,45 171,31 170,158 150,177" fill="#fcf7ea" />
      </g>
      <g data-diwan-part="Nun">
        <path
          d="M106 116 L125 95 C135 121 137 141 132 167 C124 209 89 230 54 221 C21 212 17 173 36 138 L41 139 C32 176 46 196 76 196 C105 196 128 175 108 118 Z"
          fill="#fcf7ea"
        />
      </g>
      <g data-diwan-part="Kasra">
        <polygon points="447,215 497,195 492,206 442,226" fill="#efce89" />
      </g>
      <g data-diwan-part="Fatha">
        <polygon points="208,72 257,52 252,63 203,83" fill="#efce89" />
      </g>
      <g data-diwan-part="Nun_point">
        <polygon points="58,113 75,96 92,113 75,130" fill="#efce89" />
      </g>
      <g data-diwan-part="Ya_1">
        <polygon points="315,207 330,192 345,207 330,222" fill="#efce89" />
      </g>
      <g data-diwan-part="Ya_2">
        <polygon points="350,207 365,192 380,207 365,222" fill="#efce89" />
      </g>
      <g clipPath={`url(#${idPrefix}-dcut)`}>
        <rect
          data-diwan-group="light"
          y="0"
          width="200"
          height="258"
          fill={`url(#${idPrefix}-dgloss)`}
          x="-220"
          style={{ opacity: 0 }}
        />
      </g>
    </svg>
  );
}

interface LaunchErrorBoundaryProps {
  fallback: React.ReactNode;
  children: React.ReactNode;
}

interface LaunchErrorBoundaryState {
  hasError: boolean;
}

class DiwanLaunchErrorBoundary extends Component<
  LaunchErrorBoundaryProps,
  LaunchErrorBoundaryState
> {
  state: LaunchErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): LaunchErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(): void {
    markLaunchCompleted();
    if (typeof document !== 'undefined') {
      document.documentElement.removeAttribute('data-diwan-launch');
    }
  }

  render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

export interface DiwanAuthStageProps {
  playIntro?: boolean;
  children: React.ReactNode | ((state: { isIntroActive: boolean }) => React.ReactNode);
}

function getSkipSnapshot(): DiwanLaunchDecision {
  return 'skip';
}

function DiwanAuthStageInner({ playIntro = true, children }: DiwanAuthStageProps) {
  const pathname = usePathname();
  const rawId = useId();
  const idPrefix = `dw-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const decision = useSyncExternalStore<DiwanLaunchDecision>(
    subscribeLaunchLifecycle,
    () => (playIntro ? resolveInitialLaunchDecision(pathname) : 'skip'),
    getSkipSnapshot
  );

  const isIntroActive = playIntro && decision === 'play';

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hallRef = useRef<HTMLDivElement>(null);
  const logoSlotRef = useRef<HTMLDivElement>(null);
  const logoRef = useRef<SVGSVGElement>(null);
  const mottoRef = useRef<HTMLDivElement>(null);
  const cardWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!playIntro) {
      markLaunchCompleted();
      if (typeof document !== 'undefined') {
        document.documentElement.removeAttribute('data-diwan-launch');
      }
    }
  }, [playIntro]);

  useIsomorphicLayoutEffect(() => {
    const cardEl = cardWrapRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    const hallEl = hallRef.current;
    const logoEl = logoRef.current;
    const mottoEl = mottoRef.current;
    const cvEl = canvasRef.current;
    const sealRefs = collectSealRefs(logoEl);
    const sealState = createSealPaintState();

    const getStaggerItems = (): HTMLElement[] => {
      if (!cardEl) return [];
      const tagged = Array.from(
        cardEl.querySelectorAll<HTMLElement>('[data-diwan-stagger-item="true"]')
      );
      if (tagged.length > 0) return tagged;
      const staggerRoot = cardEl.querySelector<HTMLElement>('[data-diwan-stagger-root="true"]');
      if (!staggerRoot) return [];
      return Array.from(staggerRoot.children).filter(
        (node): node is HTMLElement => node instanceof HTMLElement
      );
    };

    const staggerItems = getStaggerItems();

    if (!isIntroActive) {
      if (typeof document !== 'undefined') {
        document.documentElement.removeAttribute('data-diwan-launch');
      }
      paintSealAt(sealRefs, sealState, idPrefix, DIWAN_LAUNCH_DURATION_MS);
      if (hallEl) {
        hallEl.style.transform = 'translate3d(0, 0, 0) scale(1.26)';
        hallEl.style.opacity = '0.45';
        clearWillChange(hallEl);
      }
      if (logoEl) {
        if (logoEl.style.transform) logoEl.style.transform = '';
        clearWillChange(logoEl);
      }
      if (mottoEl) {
        mottoEl.style.opacity = '0';
        if (mottoEl.style.transform) mottoEl.style.transform = '';
        clearWillChange(mottoEl);
        mottoEl.hidden = true;
      }
      releaseCanvas(cvEl, null);
      if (cardEl) {
        cardEl.inert = false;
        cardEl.removeAttribute('inert');
        if (cardEl.style.opacity) cardEl.style.opacity = '';
        if (cardEl.style.transform) cardEl.style.transform = '';
        clearWillChange(cardEl);
        for (let i = 0; i < staggerItems.length; i += 1) {
          const item = staggerItems[i];
          if (item.style.opacity) item.style.opacity = '';
          if (item.style.transform) item.style.transform = '';
          clearWillChange(item);
        }
      }
      return;
    }

    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-diwan-launch', 'playing');
    }

    // Apply compositor hints only while actively animating; lock card once at intro start.
    if (logoEl) logoEl.style.willChange = 'transform';
    if (hallEl) hallEl.style.willChange = 'transform, opacity';
    if (cardEl) {
      cardEl.inert = true;
      cardEl.setAttribute('inert', '');
    }

    let rafId = 0;
    let settled = false;
    let canvasCtx: CanvasRenderingContext2D | null = null;
    const dustBuckets = createDustBuckets();
    let activeParticles: ReadonlyArray<DustParticle> = DUST_PARTICLES;
    let viewW = typeof window !== 'undefined' ? window.innerWidth : 1024;
    let viewH = typeof window !== 'undefined' ? window.innerHeight : 768;
    let slotCenterX = viewW / 2;
    let slotCenterY = 74;
    let compactW = Math.min(180, viewW * 0.54);
    let lastCanvasW = -1;
    let lastCanvasH = -1;

    // Dirty-tracking state so unchanged layers/DOM nodes are skipped every frame
    let lastLogoDxQ = 999999;
    let lastLogoDyQ = 999999;
    let lastLogoScaleQ = -1;
    let lastHallScaleQ = -1;
    let lastHallOpacityQ = -1;
    let mottoPhase: AnimPhase = 0;
    let lastMottoOpacityQ = -1;
    let lastMottoYQ = 999999;
    let cardPhase: AnimPhase = 0;
    let lastCardOpacityQ = -1;
    let lastCardYQ = 999999;
    let lastCardScaleQ = -1;
    const itemOpacityQ = new Int16Array(staggerItems.length).fill(-1);
    const itemYQ = new Int32Array(staggerItems.length).fill(999999);

    const clearAllCompositorHints = () => {
      clearWillChange(logoEl);
      clearWillChange(hallEl);
      clearWillChange(mottoEl);
      clearWillChange(cardEl);
      for (let i = 0; i < staggerItems.length; i += 1) {
        clearWillChange(staggerItems[i]);
      }
    };

    const measureLayout = (): boolean => {
      try {
        const nextW = window.innerWidth || 1024;
        const nextH = window.innerHeight || 768;
        let nextCompactW = Math.min(180, nextW * 0.54);
        let nextSlotCenterX = nextW / 2;
        let nextSlotCenterY = 74;
        const slot = logoSlotRef.current;
        if (slot) {
          const rect = slot.getBoundingClientRect();
          if (rect.width > 0) {
            nextCompactW = rect.width;
            nextSlotCenterX = rect.left + rect.width / 2;
            nextSlotCenterY = rect.top + rect.height / 2;
          }
        }

        const layoutChanged =
          nextW !== viewW ||
          nextH !== viewH ||
          Math.abs(nextCompactW - compactW) > 0.25 ||
          Math.abs(nextSlotCenterX - slotCenterX) > 0.25 ||
          Math.abs(nextSlotCenterY - slotCenterY) > 0.25 ||
          lastCanvasW < 0;

        viewW = nextW;
        viewH = nextH;
        compactW = nextCompactW;
        slotCenterX = nextSlotCenterX;
        slotCenterY = nextSlotCenterY;

        if (layoutChanged) {
          lastLogoDxQ = 999999;
          lastMottoYQ = 999999;
        }

        if (cvEl) {
          const lowCap = isLowCapabilityDevice(viewW);
          activeParticles = lowCap ? DUST_PARTICLES_MOBILE : DUST_PARTICLES;
          const dpr = Math.min(window.devicePixelRatio || 1, lowCap ? 1 : 1.5);
          const targetW = Math.max(1, Math.round(viewW * dpr));
          const targetH = Math.max(1, Math.round(viewH * dpr));
          if (targetW !== lastCanvasW || targetH !== lastCanvasH) {
            cvEl.width = targetW;
            cvEl.height = targetH;
            lastCanvasW = targetW;
            lastCanvasH = targetH;
            if (!canvasCtx) {
              try {
                canvasCtx = cvEl.getContext('2d');
              } catch {
                canvasCtx = null;
              }
            }
            if (canvasCtx && typeof canvasCtx.setTransform === 'function') {
              canvasCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
            }
          }
        }
        return layoutChanged;
      } catch {
        canvasCtx = null;
        return true;
      }
    };

    const paintFrame = (t: number) => {
      const clampedT = Math.max(0, Math.min(DIWAN_LAUNCH_DURATION_MS, t));
      const isComplete = clampedT >= DIWAN_LAUNCH_DURATION_MS;
      const shift = smooth(clampedT, 920, 740);
      const fly = smooth(clampedT, 2340, 625);
      const fullW = Math.min(viewW * 0.76, 454);
      const safeCompactW = compactW > 0 ? compactW : Math.min(180, viewW * 0.54);
      const introScale = (1.22 - 0.22 * shift) * (fullW / safeCompactW);
      const scale = introScale * (1 - fly) + fly;
      const dx = (viewW / 2 - slotCenterX) * (1 - fly);
      const dy = (viewH / 2 - 21 * shift - slotCenterY) * (1 - fly);

      if (logoEl) {
        if (isComplete) {
          if (logoEl.style.transform) logoEl.style.transform = '';
          lastLogoDxQ = 0;
          lastLogoDyQ = 0;
          lastLogoScaleQ = 10000;
        } else {
          const dxQ = Math.round(dx * 100);
          const dyQ = Math.round(dy * 100);
          const scaleQ = Math.round(scale * 10000);
          if (dxQ !== lastLogoDxQ || dyQ !== lastLogoDyQ || scaleQ !== lastLogoScaleQ) {
            logoEl.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(${scale})`;
            lastLogoDxQ = dxQ;
            lastLogoDyQ = dyQ;
            lastLogoScaleQ = scaleQ;
          }
        }
      }

      if (hallEl) {
        const hallScale = 1.09 - 0.09 * easeOutCubic(clampedT, 0, 2000) + 0.26 * fly;
        const hallOpacity = 0.84 - 0.39 * fly;
        const hallScaleQ = Math.round(hallScale * 10000);
        const hallOpacityQ = Math.round(hallOpacity * 1000);
        if (hallScaleQ !== lastHallScaleQ) {
          hallEl.style.transform = `translate3d(0, 0, 0) scale(${hallScale})`;
          lastHallScaleQ = hallScaleQ;
        }
        if (hallOpacityQ !== lastHallOpacityQ) {
          hallEl.style.opacity = String(hallOpacity);
          lastHallOpacityQ = hallOpacityQ;
        }
      }

      paintSealAt(sealRefs, sealState, idPrefix, clampedT);

      // Motto is only visible within 1800ms..2643ms; skip all writes outside 1790ms..2690ms
      if (mottoEl) {
        if (clampedT < 1790) {
          if (mottoPhase !== 1) {
            mottoEl.hidden = true;
            mottoEl.style.opacity = '0';
            if (mottoEl.style.transform) mottoEl.style.transform = '';
            clearWillChange(mottoEl);
            mottoPhase = 1;
            lastMottoOpacityQ = 0;
            lastMottoYQ = 999999;
          }
        } else if (clampedT > 2690 || isComplete) {
          if (mottoPhase !== 3) {
            mottoEl.hidden = true;
            mottoEl.style.opacity = '0';
            if (mottoEl.style.transform) mottoEl.style.transform = '';
            clearWillChange(mottoEl);
            mottoPhase = 3;
            lastMottoOpacityQ = 0;
            lastMottoYQ = 999999;
          }
        } else {
          const u = easeOutCubic(clampedT, 1800, 410);
          const mottoOpacity = u * (1 - smooth(clampedT, 2320, 323));
          const shouldHide = mottoOpacity <= 0.001;
          if (mottoPhase !== 2) {
            mottoEl.style.willChange = 'transform, opacity';
            mottoPhase = 2;
          }
          if (mottoEl.hidden !== shouldHide) {
            mottoEl.hidden = shouldHide;
          }
          if (!shouldHide) {
            const opQ = Math.round(mottoOpacity * 1000);
            const y = viewH / 2 + fullW * 0.137 + 12 * (1 - u) - fly * 85;
            const yQ = Math.round(y * 100);
            if (opQ !== lastMottoOpacityQ) {
              mottoEl.style.opacity = String(mottoOpacity);
              lastMottoOpacityQ = opQ;
            }
            if (yQ !== lastMottoYQ) {
              mottoEl.style.transform = `translate3d(0, ${y}px, 0)`;
              lastMottoYQ = yQ;
            }
          }
        }
      }

      // Card and stagger items are hidden until 2760ms; skip all writes before 2760ms and after completion
      if (cardEl) {
        if (isComplete) {
          if (cardPhase !== 3) {
            cardEl.inert = false;
            cardEl.removeAttribute('inert');
            cardEl.style.opacity = '';
            cardEl.style.transform = '';
            clearWillChange(cardEl);
            for (let i = 0; i < staggerItems.length; i += 1) {
              const item = staggerItems[i];
              item.style.opacity = '';
              item.style.transform = '';
              clearWillChange(item);
            }
            cardPhase = 3;
          }
        } else if (clampedT < 2760) {
          if (cardPhase !== 1) {
            cardEl.style.opacity = '0';
            cardEl.style.transform = 'translate3d(0, 54px, 0) scale(0.97)';
            for (let i = 0; i < staggerItems.length; i += 1) {
              const item = staggerItems[i];
              item.style.opacity = '0';
              item.style.transform = 'translate3d(0, 16px, 0)';
              itemOpacityQ[i] = 0;
              itemYQ[i] = 1600;
            }
            cardPhase = 1;
            lastCardOpacityQ = 0;
            lastCardYQ = 5400;
            lastCardScaleQ = 9700;
          }
        } else {
          if (cardPhase !== 2) {
            cardEl.style.willChange = 'transform, opacity';
            for (let i = 0; i < staggerItems.length; i += 1) {
              staggerItems[i].style.willChange = 'transform, opacity';
            }
            cardPhase = 2;
          }
          const enter = easeOutCubic(clampedT, 2770, 560);
          const cardOpacity = smooth(clampedT, 2770, 391);
          const opQ = Math.round(cardOpacity * 1000);
          const cardY = 54 * (1 - enter);
          const cardYQ = Math.round(cardY * 100);
          const cardScale = 0.97 + 0.03 * enter;
          const cardScaleQ = Math.round(cardScale * 10000);
          if (opQ !== lastCardOpacityQ) {
            cardEl.style.opacity = String(cardOpacity);
            lastCardOpacityQ = opQ;
          }
          if (cardYQ !== lastCardYQ || cardScaleQ !== lastCardScaleQ) {
            cardEl.style.transform = `translate3d(0, ${cardY}px, 0) scale(${cardScale})`;
            lastCardYQ = cardYQ;
            lastCardScaleQ = cardScaleQ;
          }

          for (let i = 0; i < staggerItems.length; i += 1) {
            const k = easeOutCubic(clampedT, 2780 + i * 104, 404);
            const kOpQ = Math.round(k * 1000);
            const itemY = (1 - k) * 16;
            const kYQ = Math.round(itemY * 100);
            const item = staggerItems[i];
            if (kOpQ !== itemOpacityQ[i]) {
              item.style.opacity = String(k);
              itemOpacityQ[i] = kOpQ;
            }
            if (kYQ !== itemYQ[i]) {
              item.style.transform = `translate3d(0, ${itemY}px, 0)`;
              itemYQ[i] = kYQ;
            }
          }
        }
      }

      if (!isComplete) {
        paintDustCanvas(canvasCtx, dustBuckets, activeParticles, viewW, viewH, clampedT, fly);
      }
    };

    const finishIntro = () => {
      if (settled) return;
      settled = true;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      try {
        paintFrame(DIWAN_LAUNCH_DURATION_MS);
      } catch {
        // Ensure unlock even if final paint fails
      }
      releaseCanvas(cvEl, canvasCtx);
      canvasCtx = null;
      if (cardEl) {
        cardEl.inert = false;
        cardEl.removeAttribute('inert');
        cardEl.style.opacity = '';
        cardEl.style.transform = '';
      }
      if (logoEl) {
        logoEl.style.transform = '';
      }
      clearAllCompositorHints();
      if (typeof document !== 'undefined') {
        document.documentElement.removeAttribute('data-diwan-launch');
      }
      markLaunchCompleted();
    };

    const tick = () => {
      if (settled) return;
      try {
        const elapsed = getLaunchElapsedMs();
        paintFrame(elapsed);
        if (elapsed >= DIWAN_LAUNCH_DURATION_MS) {
          finishIntro();
          return;
        }
        rafId = window.requestAnimationFrame(tick);
      } catch {
        finishIntro();
      }
    };

    measureLayout();
    try {
      const initialElapsed = getLaunchElapsedMs();
      paintFrame(initialElapsed);
      if (initialElapsed >= DIWAN_LAUNCH_DURATION_MS) {
        finishIntro();
        return;
      }
    } catch {
      finishIntro();
      return;
    }

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function' && stageRef.current) {
      resizeObserver = new ResizeObserver(() => {
        if (settled) return;
        if (!measureLayout()) return;
        try {
          paintFrame(getLaunchElapsedMs());
        } catch {
          finishIntro();
        }
      });
      resizeObserver.observe(stageRef.current);
    }

    const onWindowResize = () => {
      if (settled) return;
      if (!measureLayout()) return;
      try {
        paintFrame(getLaunchElapsedMs());
      } catch {
        finishIntro();
      }
    };
    window.addEventListener('resize', onWindowResize);

    const unsubscribeReducedMotion = subscribeLaunchReducedMotion(finishIntro);

    const remainingFallbackMs = Math.max(
      120,
      DIWAN_LAUNCH_FALLBACK_TIMEOUT_MS - getLaunchElapsedMs()
    );
    const fallbackTimer = window.setTimeout(finishIntro, remainingFallbackMs);

    try {
      rafId = window.requestAnimationFrame(tick);
    } catch {
      finishIntro();
    }

    return () => {
      settled = true;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
      window.clearTimeout(fallbackTimer);
      window.removeEventListener('resize', onWindowResize);
      resizeObserver?.disconnect();
      unsubscribeReducedMotion();
      releaseCanvas(cvEl, canvasCtx);
      canvasCtx = null;
      clearAllCompositorHints();
    };
  }, [isIntroActive, idPrefix]);

  const content = typeof children === 'function' ? children({ isIntroActive }) : children;

  return (
    <div
      ref={stageRef}
      dir="rtl"
      lang="ar-EG"
      data-testid="diwan-auth-stage"
      data-diwan-launch-state={isIntroActive ? 'playing' : 'complete'}
      style={STAGE_BG_STYLE}
      className="relative min-h-dvh w-full overflow-x-clip flex flex-col items-center justify-center px-[12px] sm:px-[16px] py-8 sm:py-10 gap-5 text-[#FCF7EA]"
    >
      {/* Decorative architectural backdrop + floating gold particles (fixed, non-interactive, print-hidden) */}
      <div
        aria-hidden="true"
        data-diwan-launch-backdrop="true"
        data-decorative-art="true"
        className="fixed inset-0 pointer-events-none overflow-hidden z-0 print:hidden"
        style={STAGE_BG_STYLE}
      >
        <DiwanArchitecturalArches
          idPrefix={idPrefix}
          hallRef={hallRef}
          settled={!isIntroActive}
        />
        <canvas
          ref={canvasRef}
          aria-hidden="true"
          className="block absolute inset-0 w-full h-full pointer-events-none"
        />
        <div
          ref={mottoRef}
          hidden={!isIntroActive}
          style={{ opacity: 0 }}
          className="diwan-launch-motto absolute inset-x-0 top-0 text-center text-[15px] sm:text-[17px] text-[#F3D99E] flex items-center justify-center gap-2.5 sm:gap-4 px-4 select-none"
        >
          <span>نظام إدارة مكاتب المحاماة</span>
        </div>
      </div>

      {/* Single in-flow Diwan logo (FLIP-glides from cinematic center to compact card header) */}
      <div
        ref={logoSlotRef}
        className="relative z-20 w-[min(180px,54vw)] shrink-0 pointer-events-none select-none"
      >
        <DiwanAnimatedSeal
          idPrefix={idPrefix}
          svgRef={logoRef}
          testId="diwan-brand-logo"
          className="block w-full h-auto overflow-visible origin-center pointer-events-none select-none"
        />
      </div>

      {/* Warm ivory operational auth card */}
      <div
        ref={cardWrapRef}
        data-testid="diwan-auth-card"
        data-launch-playable={playIntro ? 'true' : 'false'}
        inert={isIntroActive}
        style={isIntroActive ? { opacity: 0 } : undefined}
        className="diwan-launch-card relative z-10 w-full max-w-[408px] bg-[#FFFDF7] text-[#102F2B] rounded-[18px] shadow-[0_18px_52px_rgba(0,28,23,0.4)] ring-1 ring-inset ring-[#E3C88F] px-[18px] sm:px-[36px] pt-6 pb-7"
      >
        {content}
      </div>
    </div>
  );
}

export function DiwanAuthStage(props: DiwanAuthStageProps) {
  const settledFallbackContent =
    typeof props.children === 'function'
      ? props.children({ isIntroActive: false })
      : props.children;

  return (
    <DiwanLaunchErrorBoundary
      fallback={
        <div
          dir="rtl"
          lang="ar-EG"
          data-testid="diwan-auth-stage"
          data-diwan-launch-state="complete"
          style={STAGE_BG_STYLE}
          className="relative min-h-dvh w-full overflow-x-clip flex flex-col items-center justify-center px-[12px] sm:px-[16px] py-8 sm:py-10 gap-5 text-[#FCF7EA]"
        >
          <div className="w-[min(180px,54vw)] shrink-0">
            <DiwanCompactLockup
              variant="reversed"
              className="block w-full h-auto"
            />
            <span className="sr-only">ديوان</span>
          </div>
          <div
            data-testid="diwan-auth-card"
            className="diwan-launch-card w-full max-w-[408px] bg-[#FFFDF7] text-[#102F2B] rounded-[18px] shadow-[0_18px_52px_rgba(0,28,23,0.4)] ring-1 ring-inset ring-[#E3C88F] px-[18px] sm:px-[36px] pt-6 pb-7"
          >
            {settledFallbackContent}
          </div>
        </div>
      }
    >
      <DiwanAuthStageInner {...props} />
    </DiwanLaunchErrorBoundary>
  );
}

interface DiwanAppLaunchOverlayProps {
  onComplete: () => void;
}

function DiwanAppLaunchOverlayInner({ onComplete }: DiwanAppLaunchOverlayProps) {
  const rawId = useId();
  const idPrefix = `dwo-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const overlayRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hallRef = useRef<HTMLDivElement>(null);
  const logoRef = useRef<SVGSVGElement>(null);
  const mottoRef = useRef<HTMLDivElement>(null);
  const onCompleteRef = useRef(onComplete);
  useEffect(() => {
    onCompleteRef.current = onComplete;
  }, [onComplete]);

  useIsomorphicLayoutEffect(() => {
    const overlayEl = overlayRef.current;
    const hallEl = hallRef.current;
    const logoEl = logoRef.current;
    const mottoEl = mottoRef.current;
    const cvEl = canvasRef.current;
    const sealRefs = collectSealRefs(logoEl);
    const sealState = createSealPaintState();

    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-diwan-launch', 'playing');
    }

    if (logoEl) logoEl.style.willChange = 'transform';
    if (hallEl) hallEl.style.willChange = 'transform, opacity';

    let rafId = 0;
    let settled = false;
    let canvasCtx: CanvasRenderingContext2D | null = null;
    const dustBuckets = createDustBuckets();
    let activeParticles: ReadonlyArray<DustParticle> = DUST_PARTICLES;
    let viewW = typeof window !== 'undefined' ? window.innerWidth : 1024;
    let viewH = typeof window !== 'undefined' ? window.innerHeight : 768;
    let lastCanvasW = -1;
    let lastCanvasH = -1;

    let lastLogoDyQ = 999999;
    let lastLogoScaleQ = -1;
    let lastHallScaleQ = -1;
    let lastHallOpacityQ = -1;
    let mottoPhase: AnimPhase = 0;
    let lastMottoOpacityQ = -1;
    let lastMottoYQ = 999999;
    let overlayDissolveActive = false;
    let lastOverlayOpacityQ = -1;
    let lastOverlayScaleQ = -1;

    const clearAllCompositorHints = () => {
      clearWillChange(logoEl);
      clearWillChange(hallEl);
      clearWillChange(mottoEl);
      clearWillChange(overlayEl);
    };

    const measureCanvas = (): boolean => {
      try {
        const nextW = window.innerWidth || 1024;
        const nextH = window.innerHeight || 768;
        const changed = nextW !== viewW || nextH !== viewH || lastCanvasW < 0;
        viewW = nextW;
        viewH = nextH;
        if (cvEl) {
          const lowCap = isLowCapabilityDevice(viewW);
          activeParticles = lowCap ? DUST_PARTICLES_MOBILE : DUST_PARTICLES;
          const dpr = Math.min(window.devicePixelRatio || 1, lowCap ? 1 : 1.5);
          const targetW = Math.max(1, Math.round(viewW * dpr));
          const targetH = Math.max(1, Math.round(viewH * dpr));
          if (targetW !== lastCanvasW || targetH !== lastCanvasH) {
            cvEl.width = targetW;
            cvEl.height = targetH;
            lastCanvasW = targetW;
            lastCanvasH = targetH;
            if (!canvasCtx) {
              try {
                canvasCtx = cvEl.getContext('2d');
              } catch {
                canvasCtx = null;
              }
            }
            if (canvasCtx && typeof canvasCtx.setTransform === 'function') {
              canvasCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
            }
          }
        }
        return changed;
      } catch {
        canvasCtx = null;
        return true;
      }
    };

    const paintOverlayFrame = (t: number) => {
      const clampedT = Math.max(0, Math.min(DIWAN_LAUNCH_DURATION_MS, t));
      const isComplete = clampedT >= DIWAN_LAUNCH_DURATION_MS;
      const shift = smooth(clampedT, 920, 740);
      const dissolve = smooth(clampedT, 2750, 850);
      const scale = (1.22 - 0.22 * shift) * (1 + 0.03 * dissolve);
      const dy = -21 * shift;

      if (logoEl) {
        const dyQ = Math.round(dy * 100);
        const scaleQ = Math.round(scale * 10000);
        if (dyQ !== lastLogoDyQ || scaleQ !== lastLogoScaleQ) {
          logoEl.style.transform = `translate3d(0, ${dy}px, 0) scale(${scale})`;
          lastLogoDyQ = dyQ;
          lastLogoScaleQ = scaleQ;
        }
      }

      if (hallEl) {
        const hallScale = 1.09 - 0.09 * easeOutCubic(clampedT, 0, 2000) + 0.14 * dissolve;
        const hallOpacity = 0.84 * (1 - 0.45 * dissolve);
        const hallScaleQ = Math.round(hallScale * 10000);
        const hallOpacityQ = Math.round(hallOpacity * 1000);
        if (hallScaleQ !== lastHallScaleQ) {
          hallEl.style.transform = `translate3d(0, 0, 0) scale(${hallScale})`;
          lastHallScaleQ = hallScaleQ;
        }
        if (hallOpacityQ !== lastHallOpacityQ) {
          hallEl.style.opacity = String(hallOpacity);
          lastHallOpacityQ = hallOpacityQ;
        }
      }

      paintSealAt(sealRefs, sealState, idPrefix, clampedT);

      // Overlay motto fades in at 1800ms and dissolves with the overlay from 2750ms..3600ms
      if (mottoEl) {
        if (clampedT < 1790) {
          if (mottoPhase !== 1) {
            mottoEl.style.opacity = '0';
            if (mottoEl.style.transform) mottoEl.style.transform = '';
            clearWillChange(mottoEl);
            mottoPhase = 1;
            lastMottoOpacityQ = 0;
            lastMottoYQ = 999999;
          }
        } else {
          if (mottoPhase !== 2) {
            mottoEl.style.willChange = 'transform, opacity';
            mottoPhase = 2;
          }
          const u = easeOutCubic(clampedT, 1800, 410);
          const mottoOpacity = u * (1 - dissolve);
          const opQ = Math.round(mottoOpacity * 1000);
          const y = 12 * (1 - u);
          const yQ = Math.round(y * 100);
          if (opQ !== lastMottoOpacityQ) {
            mottoEl.style.opacity = String(mottoOpacity);
            lastMottoOpacityQ = opQ;
          }
          if (yQ !== lastMottoYQ) {
            mottoEl.style.transform = `translate3d(0, ${y}px, 0)`;
            lastMottoYQ = yQ;
          }
        }
      }

      if (overlayEl && dissolve > 0) {
        if (!overlayDissolveActive) {
          overlayEl.style.willChange = 'transform, opacity';
          overlayDissolveActive = true;
        }
        const op = 1 - dissolve;
        const opQ = Math.round(op * 1000);
        const ovScale = 1 + 0.015 * dissolve;
        const ovScaleQ = Math.round(ovScale * 10000);
        if (opQ !== lastOverlayOpacityQ) {
          overlayEl.style.opacity = String(op);
          lastOverlayOpacityQ = opQ;
        }
        if (ovScaleQ !== lastOverlayScaleQ) {
          overlayEl.style.transform = `translate3d(0, 0, 0) scale(${ovScale})`;
          lastOverlayScaleQ = ovScaleQ;
        }
      }

      if (!isComplete) {
        paintDustCanvas(canvasCtx, dustBuckets, activeParticles, viewW, viewH, clampedT, dissolve);
      }
    };

    const finishOverlay = () => {
      if (settled) return;
      settled = true;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      releaseCanvas(cvEl, canvasCtx);
      canvasCtx = null;
      clearAllCompositorHints();
      if (typeof document !== 'undefined') {
        document.documentElement.removeAttribute('data-diwan-launch');
      }
      markLaunchCompleted();
      onCompleteRef.current();
    };

    const tick = () => {
      if (settled) return;
      try {
        const elapsed = getLaunchElapsedMs();
        paintOverlayFrame(elapsed);
        if (elapsed >= DIWAN_LAUNCH_DURATION_MS) {
          finishOverlay();
          return;
        }
        rafId = window.requestAnimationFrame(tick);
      } catch {
        finishOverlay();
      }
    };

    measureCanvas();
    try {
      const initialElapsed = getLaunchElapsedMs();
      paintOverlayFrame(initialElapsed);
      if (initialElapsed >= DIWAN_LAUNCH_DURATION_MS) {
        finishOverlay();
        return;
      }
    } catch {
      finishOverlay();
      return;
    }

    const onResize = () => {
      if (settled) return;
      if (!measureCanvas()) return;
      try {
        paintOverlayFrame(getLaunchElapsedMs());
      } catch {
        finishOverlay();
      }
    };
    window.addEventListener('resize', onResize);

    const unsubscribeReducedMotion = subscribeLaunchReducedMotion(finishOverlay);
    const remainingFallbackMs = Math.max(
      120,
      DIWAN_LAUNCH_FALLBACK_TIMEOUT_MS - getLaunchElapsedMs()
    );
    const fallbackTimer = window.setTimeout(finishOverlay, remainingFallbackMs);

    try {
      rafId = window.requestAnimationFrame(tick);
    } catch {
      finishOverlay();
    }

    return () => {
      settled = true;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
      window.clearTimeout(fallbackTimer);
      window.removeEventListener('resize', onResize);
      unsubscribeReducedMotion();
      releaseCanvas(cvEl, canvasCtx);
      canvasCtx = null;
      clearAllCompositorHints();
    };
  }, [idPrefix]);

  return (
    <div
      ref={overlayRef}
      dir="rtl"
      lang="ar-EG"
      data-testid="diwan-launch-overlay"
      data-diwan-launch-state="playing"
      style={STAGE_BG_STYLE}
      className="fixed inset-0 z-[70] overflow-hidden flex flex-col items-center justify-center px-4 text-[#FCF7EA] print:hidden select-none"
    >
      <DiwanArchitecturalArches idPrefix={idPrefix} hallRef={hallRef} settled={false} />
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="block absolute inset-0 w-full h-full pointer-events-none"
      />
      <div className="relative z-10 flex flex-col items-center justify-center w-full">
        <div className="w-[min(76vw,454px)]">
          <DiwanAnimatedSeal
            idPrefix={idPrefix}
            svgRef={logoRef}
            testId="diwan-brand-logo"
            className="block w-full h-auto overflow-visible origin-center pointer-events-none select-none"
          />
        </div>
        <div
          ref={mottoRef}
          style={{ opacity: 0 }}
          className="diwan-launch-motto mt-3 text-center text-[15px] sm:text-[17px] text-[#F3D99E] flex items-center justify-center gap-2.5 sm:gap-4 w-full"
        >
          <span>نظام إدارة مكاتب المحاماة</span>
        </div>
      </div>
    </div>
  );
}

export function DiwanAppLaunchOverlay({ onComplete }: DiwanAppLaunchOverlayProps) {
  return (
    <DiwanLaunchErrorBoundary fallback={null}>
      <DiwanAppLaunchOverlayInner onComplete={onComplete} />
    </DiwanLaunchErrorBoundary>
  );
}

