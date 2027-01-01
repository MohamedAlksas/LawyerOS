// Tailwind utilities in existing screens use the same colors for different roles
// (e.g. pine text vs. a primary button). Resolve them once at build time. Keep
// the original light value as fallback, including hover/focus/responsive rules.
// New screens should use semantic custom properties directly.
const roles = {
  background: {
    paper: 'ffffff fffdf7 fffdf9 fcfeff',
    canvas: 'f5f6f2 f7f8f5 f5f7f3',
    subtle: 'd5dfe3 f4f6f7 f8fafb fafdfb efefef eff2ef f2f7f9 f3f6f8 f4f7f9 f5f8f6 f5f9f6 f8fbfd f9fbf7 f9fbfc fafbf8 fafbfb fbfbf9 e8eeea dce6e0 e1e5df',
    mint: 'edf7f2 d5ebdf d8eae0 dcece3 e4f1ea e6f4ea e8f2ed e8f5f0 e9f3ed eaf1eb eaf2ed edf3ec edf5f1 edf6f0 edf7f3',
    warning: 'fff7e6 fff8e6 fff9ed fbf3df fdf6e7 fef7e0 fff1da fff4dc fff4e5 fffdf5',
    danger: 'fdf1f1 f9ddd6 fbe9e4 fce3d5 fcece8 fdecea ffe8e8 fff0e8 fff3ee fff4f4',
    info: 'cee3ef dceaf0 e8f1f3 e9f2f5 e9f5ff',
    violet: 'f1edfa',
    action: '15594b 11574b',
    hover: '0e4338 0c4339 0d473b',
  },
  foreground: {
    ink: '003e4f 172a35 102f2b 162e2a 182e2a',
    text: '4d606a 36564d 435e56',
    muted: '70787c 526860 547269 586b65 586e68 8ea39b',
    green: '00422d 075b41 176449 0e4338 11574b 137333 145c4a 15594b 1f5e3b 206452',
    amber: '7a4100 5c3a06 66460f 70460e 714408 735116 75430d 7a4a00 80500f 805c24 895613 8a5a00 944224 a67124 b67a21',
    red: '6b1910 8a2015 962f24 982e22 a4262c a83828 ab3828 b3261e',
    blue: '14566b 1e566e',
    purple: '694c8c',
  },
  edge: {
    line: 'd5dfe3 e5ecee c2d9e2 c3d1d7 c6d5cd cadbd2 cbdad2 cfe3d9 d6dfd8 d7e0d9 dfe6df e1e5df e5ecef e6eae5 e6f0e9 e8ede8 e8f2ed e9ede7',
    control: '4d606a 6e828c 74877e 75948a 76978c 7b909b 95aaa0 9db7aa a7b9c1 b6c7bf b8c7ce',
    green: '82c5a5 176449 11574b 137333 15594b 206452 25554b 28564c b6dfd0 b7dfbf',
    blue: '14566b 96cfe7 1e566e b9d3dc c5dce3',
    amber: 'e0b46a f0d09b 805c24 895613 944224 b67a21 d4a44c e3c88f eaca88 f2d09b f2d58a f3d5c6 f6d365',
    red: 'f1a5a9 a4262c a83828 e7c6bf f5c2c7',
  },
};

const palette = Object.fromEntries(Object.entries(roles).map(([kind, groups]) => [
  kind, new Map(Object.entries(groups).flatMap(([token, codes]) =>
    codes.split(' ').map(code => [code, token]))),
]));

const families = {
  amber: ['warning', 'amber'], red: ['danger', 'red'], rose: ['danger', 'red'],
  emerald: ['mint', 'green'], green: ['mint', 'green'], teal: ['mint', 'green'],
  blue: ['info', 'blue'], sky: ['info', 'blue'], purple: ['violet', 'purple'],
  violet: ['violet', 'purple'],
};

function role(kind, value) {
  if (value.startsWith('#')) return palette[kind].get(value.slice(1).toLowerCase());
  if (value === 'var(--color-white)' && kind === 'background') return 'paper';
  if (value === 'var(--color-black)' && kind === 'foreground') return 'ink';

  const found = /^var\(--color-([a-z]+)-(\d+)\)$/.exec(value);
  if (!found) return;
  const [, family, step] = found;
  const shade = Number(step);
  const pair = families[family];
  if (kind === 'background' && shade <= 300) return pair?.[0] ?? (shade < 100 ? 'subtle' : 'line');
  if (kind === 'foreground' && shade >= 500) return pair?.[1] ?? (shade < 800 ? 'text' : 'ink');
  if (kind === 'edge') return pair?.[1] ?? 'control';
}

export default function appearanceColors() {
  return {
    postcssPlugin: 'diwan-appearance',
    OnceExit(root) {
      // Only process generated utilities, not artwork, CSS modules or print layouts.
      root.walkAtRules('layer', layer => {
        if (layer.params !== 'utilities') return;
        layer.walkDecls(decl => {
          const kind = decl.prop === 'background-color' ? 'background'
            : decl.prop === 'color' ? 'foreground'
            : /^(?:border(?:-[a-z-]+)?-color|outline-color|--tw-ring-color|accent-color)$/.test(decl.prop) ? 'edge'
            : null;
          if (!kind) return;
          // Preserve alpha/transparent variants, especially hover and tint utilities.
          decl.value = decl.value.replace(/#[a-f0-9]{6}\b|var\(--color-[a-z0-9-]+\)/gi, value => {
            const token = role(kind, value);
            if (!token) return value;
            if (value === 'var(--color-white)' && /white\\\/(?:[1-5]?[0-9])(?!\d)/.test(decl.parent.selector ?? '')) return value;
            return 'var(--night-' + token + ', ' + value + ')';
          });
        });
      });
    },
  };
}
