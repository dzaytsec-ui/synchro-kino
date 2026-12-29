(() => {
  const video = document.getElementById('tide-video');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  video.muted = true;
  video.defaultPlaybackRate = 0.7;
  video.playbackRate = video.defaultPlaybackRate;
  function sync() {
    if (reduced.matches || document.hidden || document.fullscreenElement) {
      video.pause();
      return;
    }
    video.play().catch(error => {
      if (error.name === 'NotAllowedError') {
        document.addEventListener('pointerdown', sync, { once: true });
      }
    });
  }
  video.addEventListener('error', async () => {
    const source = [...video.querySelectorAll('source')].find(item => video.canPlayType(item.type));
    if (!source) return;
    const response = await fetch(source.src);
    if (!response.ok) return;
    const url = URL.createObjectURL(new Blob([await response.arrayBuffer()], {type: source.type}));
    video.src = url;
    window.addEventListener('pagehide', () => URL.revokeObjectURL(url), { once: true });
    sync();
  }, { once: true });
  reduced.addEventListener('change', sync);
  document.addEventListener('visibilitychange', sync);
  document.addEventListener('fullscreenchange', sync);
  document.addEventListener('keydown', sync, { once: true });
  sync();
})();
