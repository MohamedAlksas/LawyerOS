import appearanceColors from './src/app/appearance-colors.mjs';

const postcssConfig = {
  plugins: [
    // Resolve semantic colors before the production CSS minifier shortens hex values.
    ['@tailwindcss/postcss', { optimize: false }],
    appearanceColors(),
  ],
};

export default postcssConfig;
