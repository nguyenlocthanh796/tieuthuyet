(() => {
  try {
    const saved = localStorage.getItem('ns_theme');
    const mode = saved === 'light' || saved === 'dark' ? saved
      : (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    document.documentElement.dataset.theme = mode;
  } catch (_) {
    document.documentElement.dataset.theme = 'light';
  }
})();
