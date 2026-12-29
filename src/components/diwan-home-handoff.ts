import { getLaunchElapsedMs } from '@/lib/diwan-launch-lifecycle';

export const FLIGHT_START = 2540;
const FLIGHT_DURATION = 940;
const SWEEP_START = 2820;
const SWEEP_DURATION = 745;
const SMOOTH = 'cubic-bezier(.33333, 0, .66667, 1)';

// The shell has already verified the session. Read layout once before the flight,
// then leave the large, feathered edge entirely on a transform animation.
export function startHomeHandoff(
  curtain: HTMLElement,
  artwork: HTMLElement,
  flight: HTMLElement,
  shell: HTMLElement
): (() => void) | undefined {
  if (typeof curtain.animate !== 'function' || getLaunchElapsedMs() >= FLIGHT_START) return;
  const target = Array.from(shell.querySelectorAll<HTMLElement>('[data-diwan-landing]'))
    .find((el) => el.offsetWidth > 0);
  if (!target) return;
  const lockup = target.querySelector('svg');
  const bounds = lockup?.getBoundingClientRect();
  const dest = bounds?.width ? bounds : target.getBoundingClientRect();
  const origin = flight.getBoundingClientRect();
  if (!origin.width || !dest.width) return;

  const vertical = curtain.clientWidth <= 850;
  const dx = dest.left + dest.width / 2 - origin.left - origin.width / 2;
  const dy = dest.top + dest.height / 2 - origin.top - origin.height / 2;
  const scale = dest.width / origin.width;
  const arc = vertical ? 0 : curtain.clientHeight * 0.07;
  const frames = Array.from({ length: 25 }, (_, i) => {
    const t = i / 24;
    const size = 1 + (scale - 1) * t;
    // The inner seal settles 21px above its container during the inscription.
    const y = (dy + 21 * scale) * t - arc * Math.sin(Math.PI * t);
    return { transform: `translate3d(${dx * t}px, ${y}px, 0) scale(${size})` };
  });

  const animations: Animation[] = [];
  const cancel = () => {
    for (const animation of animations) animation.cancel();
    delete curtain.dataset.sweep;
  };
  const elapsed = getLaunchElapsedMs();
  const play = (node: Element, keys: Keyframe[], start: number, duration: number) => {
    animations.push(node.animate(keys, {
      delay: start - elapsed, duration, easing: SMOOTH, fill: 'both',
    }));
  };
  try {
    // Paint the edge once, well before it moves. Fade the arches into the
    // matching green before the feather crosses the first visible pixel.
    curtain.dataset.sweep = vertical ? 'up' : 'right';
    play(artwork, [{ opacity: 1 }, { opacity: 0 }], 2430, 390);
    play(curtain, [
      { transform: 'translate3d(0,0,0)' },
      { transform: vertical ? 'translate3d(0,-118%,0)' : 'translate3d(118%,0,0)' },
    ], SWEEP_START, SWEEP_DURATION);
    play(flight, frames, FLIGHT_START, FLIGHT_DURATION);
    play(flight, [{ opacity: 1 }, { opacity: 0 }], 3420, 135);
    play(target, [{ opacity: 0 }, { opacity: 1 }], 3420, 135);
    return cancel;
  } catch {
    cancel();
    return;
  }
}
