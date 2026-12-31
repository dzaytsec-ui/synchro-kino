(() => {
  const video = document.getElementById('tide-video');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  video.muted = true;
  video.defaultPlaybackRate = 0.7;
  video.playbackRate = video.defaultPlaybackRate;
  let requested = false;
  async function loadLoop() {
    requested = true;
    try {
      // A single full response avoids repeated range requests on each loop.
      const res = await fetch('/assets/tide-lite-v1.mp4', {cache:'force-cache'});
      if (!res.ok) return;
      video.src = URL.createObjectURL(await res.blob());
      sync();
    } catch { /* keep the lightweight poster */ }
  }
  function sync() {
    if (reduced.matches || document.hidden || document.fullscreenElement) {
      video.pause();
      return;
    }
    if (!requested) return loadLoop();
    if (!video.src) return;
    video.play().catch(error => {
      if (error.name === 'NotAllowedError') {
        document.addEventListener('pointerdown', sync, { once: true });
      }
    });
  }
  reduced.addEventListener('change', sync);
  document.addEventListener('visibilitychange', sync);
  document.addEventListener('fullscreenchange', sync);
  document.addEventListener('keydown', sync, { once: true });
  sync();
})();
