// Inlined into <head> at build time (vite.config.mts), so the first paint already has the
// right theme. Same rule as theme.ts; keep it dependency free.
document.documentElement.classList.toggle('dark', matchMedia('(prefers-color-scheme: dark)').matches);
