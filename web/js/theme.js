// Applies a saved light/dark choice before the first paint, so the page doesn't
// flash the wrong theme. A classic script because modules can run too late.
// It only reads; storage.js writes the value.
try {
  const theme = localStorage.getItem('etawatch.theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
} catch { /* storage disabled: follow the system theme */ }
