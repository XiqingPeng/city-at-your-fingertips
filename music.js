const tracks = {
  day: './audio/canal-morning.mp3',
  night: './audio/lantern-waltz.mp3'
};
const playbackVolume = .70;

export function setupMusic() {
  const audio = document.querySelector('#background-music');
  const button = document.querySelector('#music-toggle');
  const label = document.querySelector('#music-state');
  const status = document.querySelector('#music-status');
  let time = document.body.dataset.time || 'day';
  let enabled = false;
  let pageSuspended = false;
  let attempt = 0;
  let fadeFrame = 0;

  // Some mobile browsers leave volume control to the device.
  audio.volume = playbackVolume;
  const canFade = audio.volume === playbackVolume;

  const shouldPlay = () => enabled && !pageSuspended && !document.hidden;

  function render(state, message = '') {
    button.setAttribute('aria-pressed', String(enabled));
    button.toggleAttribute('data-unavailable', Boolean(message));
    label.textContent = state;
    status.textContent = message;
  }

  function cancelFade() {
    cancelAnimationFrame(fadeFrame);
    fadeFrame = 0;
  }

  function fadeTo(volume, duration, done) {
    const from = audio.volume;
    if (!canFade || from === volume) {
      done?.();
      return;
    }
    const start = performance.now();
    function step() {
      const progress = Math.min(1, (performance.now() - start) / duration);
      audio.volume = from + (volume - from) * progress;
      if (progress < 1) fadeFrame = requestAnimationFrame(step);
      else {
        fadeFrame = 0;
        done?.();
      }
    }
    fadeFrame = requestAnimationFrame(step);
  }

  function fail(id, message = 'Music could not play. Select Music to try again.') {
    if (id !== attempt || !shouldPlay()) return;
    enabled = false;
    attempt += 1;
    cancelFade();
    audio.pause();
    render('Retry', message);
  }

  function playTrack(track, id) {
    if (id !== attempt || !shouldPlay()) return;
    if (audio.getAttribute('src') !== track) {
      audio.pause();
      audio.src = track;
    } else if (audio.error) {
      audio.load();
    }

    if (audio.paused && canFade) audio.volume = 0;
    if (audio.paused || audio.readyState < audio.HAVE_FUTURE_DATA) render('…');
    // The first play call stays within the Music button's click handler.
    audio.play().then(() => {
      if (id !== attempt || !shouldPlay() || audio.paused) return;
      render('On');
      fadeTo(playbackVolume, 220);
    }, () => fail(id));
  }

  function syncPlayback() {
    const id = ++attempt;
    cancelFade();
    if (!shouldPlay()) {
      audio.pause();
      render(enabled ? 'On' : 'Off');
      return;
    }

    const track = tracks[time];
    if (canFade && track !== audio.getAttribute('src') && !audio.paused && audio.readyState >= audio.HAVE_FUTURE_DATA) {
      fadeTo(0, 160, () => playTrack(track, id));
    } else {
      playTrack(track, id);
    }
  }

  button.addEventListener('click', () => {
    enabled = !enabled;
    syncPlayback();
  });
  audio.addEventListener('error', () => {
    if (audio.error && audio.getAttribute('src') === tracks[time]) fail(attempt);
  });
  audio.addEventListener('play', () => {
    if (!shouldPlay()) audio.pause();
  });
  audio.addEventListener('pause', () => {
    if (audio.paused && !audio.error) fail(attempt, 'Music paused. Select Music to play it again.');
  });
  document.addEventListener('visibilitychange', () => {
    if (enabled) syncPlayback();
  });
  window.addEventListener('pagehide', () => {
    pageSuspended = true;
    if (enabled) syncPlayback();
  });
  window.addEventListener('pageshow', () => {
    pageSuspended = false;
    if (enabled) syncPlayback();
  });

  return function setTime(nextTime) {
    if (nextTime === time) return;
    time = nextTime;
    if (enabled) syncPlayback();
  };
}
