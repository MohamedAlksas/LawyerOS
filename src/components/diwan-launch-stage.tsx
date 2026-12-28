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

const DUST_PARTICLES: ReadonlyArray<readonly [number, number, number, number]> = Array.from(
  { length: 52 },
  (_, i) => [
    0.5 + 0.47 * Math.sin(i * 632.1),
    0.5 + 0.48 * Math.cos(i * 12.23),
    0.45 + 0.6 * ((i % 7) / 6),
    i * 6.84,
  ]
);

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

function paintSealAt(refs: SealRefs, idPrefix: string, t: number): void {
  const shift = smooth(t, 920, 740);

  if (refs.symbol) {
    refs.symbol.setAttribute('transform', `translate(${-267.5 * (1 - shift)} 0)`);
  }

  const trace = (key: TraceKey, start: number, duration: number) => {
    const a = smooth(t, start, duration);
    const pathEl = refs.traces[key];
    if (pathEl) {
      pathEl.setAttribute('stroke-dashoffset', String(1 - a));
    }
    const groupEl = refs.parts[key];
    if (groupEl) {
      groupEl.style.opacity = String(clamp01(a * 18));
      if (a >= 1) {
        groupEl.removeAttribute('mask');
      } else {
        groupEl.setAttribute('mask', `url(#${idPrefix}-dm${key})`);
      }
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
    const a = easeOutCubic(t, start, duration);
    const groupEl = refs.parts[key];
    if (!groupEl) return;
    groupEl.style.opacity = String(a);
    setTransformAround(groupEl, x, y, a, rotate * (1 - a));
  };

  for (const side of ['L', 'R'] as const) {
    trace(`Vault_${side}`, -96, 590);
    trace(`Folio_${side}`, 370, 335);

    const beamScale = easeOutCubic(t, 475, 285);
    const beamEl = refs.parts[`Beam_${side}`];
    if (beamEl) {
      beamEl.setAttribute(
        'transform',
        `translate(667.5 0) scale(${beamScale} 1) translate(-667.5 0)`
      );
    }

    const ropeScale = easeOutCubic(t, 608, 235);
    const ropeEl = refs.parts[`Ropes_${side}`];
    if (ropeEl) {
      ropeEl.setAttribute(
        'transform',
        `translate(0 87) scale(1 ${ropeScale}) translate(0 -87)`
      );
    }

    const panX = side === 'L' ? 621.5 : 713.5;
    grow(`Pan_${side}`, panX, 137, 722, 252);
  }

  const tilt =
    -6 * (1 - smooth(t, 555, 360)) +
    2.2 * (smooth(t, 710, 205) - smooth(t, 915, 306));
  setTransformAround(refs.balance, 667.5, 83, 1, tilt);
  setTransformAround(refs.left, 621.5, 90, 1, -tilt);
  setTransformAround(refs.right, 713.5, 90, 1, -tilt);

  const nibProgress = easeOutCubic(t, 218, 438);
  const nibEl = refs.parts.Nib;
  if (nibEl) {
    nibEl.style.opacity = String(nibProgress);
    nibEl.setAttribute('transform', `translate(0 ${(1 - nibProgress) * -34})`);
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

  const shine = progress(t, 1970, 574);
  if (refs.light) {
    refs.light.setAttribute('transform', `translate(${830 - 1090 * shine} 0)`);
    refs.light.style.opacity = String(0.73 * Math.sin(shine * Math.PI));
  }
}

function paintDustCanvas(
  ctx: CanvasRenderingContext2D | null,
  width: number,
  height: number,
  t: number,
  fadeFactor: number
): void {
  if (!ctx || width <= 0 || height <= 0) return;
  try {
    ctx.clearRect(0, 0, width, height);
    for (const [x0, y0, r, ph] of DUST_PARTICLES) {
      const x = x0 * width + 8 * Math.sin(t * 0.001 + ph);
      const y = y0 * height - t * 0.012 * r;
      const alpha =
        (0.15 + 0.38 * (0.5 + 0.5 * Math.cos(ph + t * 0.0027))) *
        (1 - fadeFactor * 0.74);
      if (alpha <= 0.002) continue;
      ctx.fillStyle = `rgba(244,211,143,${alpha})`;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
  } catch {
    // Gracefully skip canvas drawing if context fails mid-frame
  }
}

function DiwanArchitecturalArches({
  idPrefix,
  hallRef,
  settled,
}: {
  idPrefix: string;
  hallRef: React.RefObject<SVGGElement | null>;
  settled: boolean;
}) {
  return (
    <svg
      className="block absolute inset-0 w-full h-full pointer-events-none select-none"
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
      <g
        ref={hallRef}
        fill="none"
        stroke={`url(#${idPrefix}-dline)`}
        strokeWidth="1.1"
        transform={
          settled
            ? 'translate(500 285) scale(1.26) translate(-500 -285)'
            : 'translate(500 285) scale(1.09) translate(-500 -285)'
        }
        style={{ opacity: settled ? 0.45 : 0.84 }}
      >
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
  );
}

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
  const hallRef = useRef<SVGGElement>(null);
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
    const sealRefs = collectSealRefs(logoRef.current);

    if (!isIntroActive) {
      if (typeof document !== 'undefined') {
        document.documentElement.removeAttribute('data-diwan-launch');
      }
      paintSealAt(sealRefs, idPrefix, DIWAN_LAUNCH_DURATION_MS);
      if (hallRef.current) {
        hallRef.current.setAttribute('transform', 'translate(500 285) scale(1.26) translate(-500 -285)');
        hallRef.current.style.opacity = '0.45';
      }
      if (logoRef.current) {
        logoRef.current.style.transform = '';
      }
      if (mottoRef.current) {
        mottoRef.current.style.opacity = '0';
        mottoRef.current.hidden = true;
      }
      if (cardEl) {
        cardEl.inert = false;
        cardEl.removeAttribute('inert');
        cardEl.style.opacity = '';
        cardEl.style.transform = '';
        const staggerItems = Array.from(
          cardEl.querySelectorAll<HTMLElement>('[data-diwan-stagger-item="true"]')
        );
        staggerItems.forEach((el) => {
          el.style.opacity = '';
          el.style.transform = '';
        });
      }
      return;
    }

    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-diwan-launch', 'playing');
    }

    let rafId = 0;
    let settled = false;
    let canvasCtx: CanvasRenderingContext2D | null = null;
    let viewW = typeof window !== 'undefined' ? window.innerWidth : 1024;
    let viewH = typeof window !== 'undefined' ? window.innerHeight : 768;
    let slotCenterX = viewW / 2;
    let slotCenterY = 74;
    let compactW = Math.min(180, viewW * 0.54);

    const measureLayout = () => {
      try {
        viewW = window.innerWidth || 1024;
        viewH = window.innerHeight || 768;
        const slot = logoSlotRef.current;
        if (slot) {
          const rect = slot.getBoundingClientRect();
          if (rect.width > 0) {
            compactW = rect.width;
            slotCenterX = rect.left + rect.width / 2;
            slotCenterY = rect.top + rect.height / 2;
          }
        }
        const cv = canvasRef.current;
        if (cv) {
          const dpr = Math.min(window.devicePixelRatio || 1, 2);
          cv.width = Math.max(1, Math.round(viewW * dpr));
          cv.height = Math.max(1, Math.round(viewH * dpr));
          if (!canvasCtx) {
            try {
              canvasCtx = cv.getContext('2d');
            } catch {
              canvasCtx = null;
            }
          }
          if (canvasCtx && typeof canvasCtx.setTransform === 'function') {
            canvasCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
          }
        }
      } catch {
        canvasCtx = null;
      }
    };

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

    const paintFrame = (t: number) => {
      const clampedT = Math.max(0, Math.min(DIWAN_LAUNCH_DURATION_MS, t));
      const shift = smooth(clampedT, 920, 740);
      const fly = smooth(clampedT, 2340, 625);
      const fullW = Math.min(viewW * 0.76, 454);
      const safeCompactW = compactW > 0 ? compactW : Math.min(180, viewW * 0.54);
      const introScale = (1.22 - 0.22 * shift) * (fullW / safeCompactW);
      const scale = introScale * (1 - fly) + fly;
      const dx = (viewW / 2 - slotCenterX) * (1 - fly);
      const dy = (viewH / 2 - 21 * shift - slotCenterY) * (1 - fly);

      if (logoRef.current) {
        if (clampedT >= DIWAN_LAUNCH_DURATION_MS) {
          logoRef.current.style.transform = '';
        } else {
          logoRef.current.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(${scale})`;
        }
      }

      if (hallRef.current) {
        const hallScale = 1.09 - 0.09 * easeOutCubic(clampedT, 0, 2000) + 0.26 * fly;
        hallRef.current.setAttribute(
          'transform',
          `translate(500 285) scale(${hallScale}) translate(-500 -285)`
        );
        hallRef.current.style.opacity = String(0.84 - 0.39 * fly);
      }

      paintSealAt(sealRefs, idPrefix, clampedT);

      const mottoEl = mottoRef.current;
      if (mottoEl) {
        const u = easeOutCubic(clampedT, 1800, 410);
        const mottoOpacity = u * (1 - smooth(clampedT, 2320, 323));
        mottoEl.hidden = clampedT >= DIWAN_LAUNCH_DURATION_MS || mottoOpacity <= 0.001;
        mottoEl.style.opacity = String(mottoOpacity);
        mottoEl.style.transform = `translateY(${viewH / 2 + fullW * 0.137 + 12 * (1 - u) - fly * 85}px)`;
      }

      if (cardEl) {
        const enter = easeOutCubic(clampedT, 2770, 560);
        const cardOpacity = smooth(clampedT, 2770, 391);
        const isLocked = clampedT < DIWAN_LAUNCH_DURATION_MS;
        if (isLocked) {
          cardEl.inert = true;
          cardEl.setAttribute('inert', '');
          cardEl.style.opacity = String(cardOpacity);
          cardEl.style.transform = `translateY(${54 * (1 - enter)}px) scale(${0.97 + 0.03 * enter})`;
        } else {
          cardEl.inert = false;
          cardEl.removeAttribute('inert');
          cardEl.style.opacity = '';
          cardEl.style.transform = '';
        }

        const staggerItems = getStaggerItems();
        staggerItems.forEach((item, index) => {
          if (isLocked) {
            const k = easeOutCubic(clampedT, 2780 + index * 104, 404);
            item.style.opacity = String(k);
            item.style.transform = `translateY(${(1 - k) * 16}px)`;
          } else {
            item.style.opacity = '';
            item.style.transform = '';
          }
        });
      }

      paintDustCanvas(canvasCtx, viewW, viewH, clampedT, fly);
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
      if (cardEl) {
        cardEl.inert = false;
        cardEl.removeAttribute('inert');
        cardEl.style.opacity = '';
        cardEl.style.transform = '';
      }
      if (logoRef.current) {
        logoRef.current.style.transform = '';
      }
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
        measureLayout();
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
      measureLayout();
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
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
      window.clearTimeout(fallbackTimer);
      window.removeEventListener('resize', onWindowResize);
      resizeObserver?.disconnect();
      unsubscribeReducedMotion();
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
  const hallRef = useRef<SVGGElement>(null);
  const logoRef = useRef<SVGSVGElement>(null);
  const mottoRef = useRef<HTMLDivElement>(null);
  const onCompleteRef = useRef(onComplete);
  useEffect(() => {
    onCompleteRef.current = onComplete;
  }, [onComplete]);

  useIsomorphicLayoutEffect(() => {
    const sealRefs = collectSealRefs(logoRef.current);
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-diwan-launch', 'playing');
    }

    let rafId = 0;
    let settled = false;
    let canvasCtx: CanvasRenderingContext2D | null = null;
    let viewW = typeof window !== 'undefined' ? window.innerWidth : 1024;
    let viewH = typeof window !== 'undefined' ? window.innerHeight : 768;

    const measureCanvas = () => {
      try {
        viewW = window.innerWidth || 1024;
        viewH = window.innerHeight || 768;
        const cv = canvasRef.current;
        if (cv) {
          const dpr = Math.min(window.devicePixelRatio || 1, 2);
          cv.width = Math.max(1, Math.round(viewW * dpr));
          cv.height = Math.max(1, Math.round(viewH * dpr));
          if (!canvasCtx) {
            try {
              canvasCtx = cv.getContext('2d');
            } catch {
              canvasCtx = null;
            }
          }
          if (canvasCtx && typeof canvasCtx.setTransform === 'function') {
            canvasCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
          }
        }
      } catch {
        canvasCtx = null;
      }
    };

    const paintOverlayFrame = (t: number) => {
      const clampedT = Math.max(0, Math.min(DIWAN_LAUNCH_DURATION_MS, t));
      const shift = smooth(clampedT, 920, 740);
      const dissolve = smooth(clampedT, 2750, 850);
      const scale = (1.22 - 0.22 * shift) * (1 + 0.03 * dissolve);

      if (logoRef.current) {
        logoRef.current.style.transform = `translate3d(0, ${-21 * shift}px, 0) scale(${scale})`;
      }

      if (hallRef.current) {
        const hallScale = 1.09 - 0.09 * easeOutCubic(clampedT, 0, 2000) + 0.14 * dissolve;
        hallRef.current.setAttribute(
          'transform',
          `translate(500 285) scale(${hallScale}) translate(-500 -285)`
        );
        hallRef.current.style.opacity = String(0.84 * (1 - 0.45 * dissolve));
      }

      paintSealAt(sealRefs, idPrefix, clampedT);

      if (mottoRef.current) {
        const u = easeOutCubic(clampedT, 1800, 410);
        const mottoOpacity = u * (1 - dissolve);
        mottoRef.current.style.opacity = String(mottoOpacity);
        mottoRef.current.style.transform = `translateY(${12 * (1 - u)}px)`;
      }

      if (overlayRef.current) {
        overlayRef.current.style.opacity = String(1 - dissolve);
        overlayRef.current.style.transform = `scale(${1 + 0.015 * dissolve})`;
      }

      paintDustCanvas(canvasCtx, viewW, viewH, clampedT, dissolve);
    };

    const finishOverlay = () => {
      if (settled) return;
      settled = true;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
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
      measureCanvas();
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
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
      window.clearTimeout(fallbackTimer);
      window.removeEventListener('resize', onResize);
      unsubscribeReducedMotion();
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

