// Runs before the page is drawn, so it never flashes in the wrong colours.
(() => {
  const dark = matchMedia('(prefers-color-scheme: dark)'),
    read = () => {
      try {
        return localStorage.getItem('theme');
      } catch {
        return null;
      }
    };
  let choice = ['day', 'night'].includes(read()) ? read() : 'auto';
  const show = () => {
    document.documentElement.dataset.theme = choice === 'auto' ? (dark.matches ? 'night' : 'day') : choice;
  };
  dark.addEventListener('change', show);
  show();
  window.wipfelTheme = {
    get choice() {
      return choice;
    },
    next() {
      choice = { auto: 'day', day: 'night', night: 'auto' }[choice];
      try {
        localStorage.setItem('theme', choice);
      } catch {
        /* not remembered then */
      }
      show();
      return choice;
    },
  };
})();
