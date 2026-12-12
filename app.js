(() => {
  const $ = (id) => document.getElementById(id);
  const RING_LEN = 2 * Math.PI * 90;
  const STORAGE_KEY = 'onebreath-settings';

  const screens = { setup: $('setup'), timer: $('timer'), result: $('result') };
  const inputs = {
    breatheMin: $('breathe-min'), breatheSec: $('breathe-sec'),
    holdMin: $('hold-min'), holdSec: $('hold-sec'),
  };

  let state = null;   // 진행 중인 세션
  let tickId = null;
  let wakeLock = null;
  let audioCtx = null;

  // ---------- 유틸 ----------
  const fmt = (sec) => {
    sec = Math.max(0, Math.ceil(sec));
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  };
  const fmtKor = (sec) => {
    const m = Math.floor(sec / 60), s = sec % 60;
    return m > 0 ? `${m}분 ${s}초` : `${s}초`;
  };
  const clampInt = (v) => Math.min(59, Math.max(0, parseInt(v, 10) || 0));
  const show = (name) => {
    Object.values(screens).forEach((s) => s.classList.remove('active'));
    screens[name].classList.add('active');
  };

  // ---------- 설정 저장/불러오기 ----------
  function loadSettings() {
    try {
      const s = JSON.parse(localStorage.getItem(STORAGE_KEY));
      if (!s) return;
      inputs.breatheMin.value = Math.floor(s.breathe / 60);
      inputs.breatheSec.value = s.breathe % 60;
      inputs.holdMin.value = Math.floor(s.hold / 60);
      inputs.holdSec.value = s.hold % 60;
    } catch (_) {}
  }
  function readSettings() {
    Object.values(inputs).forEach((el) => (el.value = clampInt(el.value)));
    return {
      breathe: clampInt(inputs.breatheMin.value) * 60 + clampInt(inputs.breatheSec.value),
      hold: clampInt(inputs.holdMin.value) * 60 + clampInt(inputs.holdSec.value),
    };
  }

  // ---------- 알림 (소리 + 진동) ----------
  function beep(freq, duration = 0.18, times = 1) {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      for (let i = 0; i < times; i++) {
        const t = audioCtx.currentTime + i * (duration + 0.08);
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(0.3, t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
        osc.connect(gain).connect(audioCtx.destination);
        osc.start(t);
        osc.stop(t + duration + 0.02);
      }
    } catch (_) {}
  }
  function signalPhase(phase) {
    if (phase === 'breathe') { beep(880, 0.15, 2); navigator.vibrate?.([120, 80, 120]); }
    else { beep(520, 0.4, 1); navigator.vibrate?.(300); }
  }

  // ---------- 한국어 음성 카운트다운 ----------
  const COUNT_WORDS = { 5: '오', 4: '사', 3: '삼', 2: '이', 1: '일' };
  const synth = window.speechSynthesis;
  let koVoice = null;

  function pickKoreanVoice() {
    if (!synth) return;
    const voices = synth.getVoices();
    koVoice = voices.find((v) => v.lang === 'ko-KR' && v.localService)
      || voices.find((v) => v.lang?.toLowerCase().startsWith('ko'))
      || null;
  }
  if (synth) {
    pickKoreanVoice();
    synth.addEventListener?.('voiceschanged', pickKoreanVoice);
  }

  function speak(text) {
    if (!synth) return;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'ko-KR';
    if (koVoice) u.voice = koVoice;
    u.rate = 1.1;
    u.volume = text.trim() ? 1 : 0;
    synth.cancel(); // 밀린 음성이 늦게 나오지 않도록
    synth.speak(u);
  }

  // 남은 초가 5→1로 바뀔 때마다 한 번씩 말하기
  function speakCountdown(remainingSec) {
    const n = Math.ceil(remainingSec);
    if (n === state.lastSpoken || !COUNT_WORDS[n]) return;
    state.lastSpoken = n;
    speak(COUNT_WORDS[n]);
  }

  // ---------- 화면 꺼짐 방지 ----------
  // 1순위: Wake Lock API (Android Chrome, iOS Safari 16.4+)
  // 2순위: 무음 영상 반복 재생 (Wake Lock이 없거나 실패하는 기기용)
  const keepAwakeVideo = $('keepawake-video');
  const awakeBadge = $('awake-badge');

  function setAwakeBadge(on) {
    awakeBadge.hidden = !on;
  }

  async function requestWakeLock() {
    if ('wakeLock' in navigator) {
      try {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => {
          // 다른 앱으로 전환 등으로 풀렸을 때 표시 갱신
          if (state && document.visibilityState === 'visible') requestWakeLock();
        });
        keepAwakeVideo.pause();
        setAwakeBadge(true);
        return;
      } catch (_) { /* 아래 대체 방법으로 */ }
    }
    try {
      await keepAwakeVideo.play();
      setAwakeBadge(true);
    } catch (_) {
      setAwakeBadge(false);
    }
  }
  function releaseWakeLock() {
    const lock = wakeLock;
    wakeLock = null;
    lock?.release().catch(() => {});
    keepAwakeVideo.pause();
    setAwakeBadge(false);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state) requestWakeLock();
  });

  // ---------- 타이머 ----------
  function startPhase(phase, startAt) {
    state.phase = phase;
    state.phaseStart = startAt;
    state.phaseDuration = phase === 'breathe' ? state.breathe : state.hold;
    state.lastSpoken = null;
    screens.timer.classList.toggle('hold', phase === 'hold');
    $('phase-label').textContent = phase === 'breathe' ? '숨쉬기' : '숨참기';
    $('round-label').textContent = `${state.completed + 1}회차`;
    $('next-label').textContent = phase === 'breathe'
      ? `다음: 숨참기 ${fmt(state.hold)}`
      : `다음: 숨쉬기 ${fmt(state.breathe)}`;
    signalPhase(phase);
  }

  function tick() {
    const now = Date.now();
    // 백그라운드에서 돌아왔을 때 밀린 구간을 한 번에 따라잡기
    let elapsed = (now - state.phaseStart) / 1000;
    while (elapsed >= state.phaseDuration) {
      const endAt = state.phaseStart + state.phaseDuration * 1000;
      if (state.phase === 'hold') {
        state.completed += 1;
        state.totalHold += state.hold;
        startPhase('breathe', endAt);
      } else {
        startPhase('hold', endAt);
      }
      elapsed = (now - state.phaseStart) / 1000;
    }
    const remaining = state.phaseDuration - elapsed;
    $('count-label').textContent = fmt(remaining);
    $('ring-fg').style.strokeDashoffset = RING_LEN * (1 - remaining / state.phaseDuration);
    speakCountdown(remaining);
  }

  function start() {
    const s = readSettings();
    if (s.breathe < 1 || s.hold < 1) { $('setup-error').hidden = false; return; }
    $('setup-error').hidden = true;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));

    // iPhone은 버튼을 누른 순간에 한 번 말해야 이후 음성이 허용됨
    speak(' ');

    state = { ...s, completed: 0, totalHold: 0, sessionStart: Date.now() };
    show('timer');
    startPhase('breathe', Date.now());
    tick();
    tickId = setInterval(tick, 100);
    requestWakeLock();
  }

  function stop() {
    if (!state) return;
    tick();
    clearInterval(tickId);
    synth?.cancel();
    releaseWakeLock();

    // 진행 중이던 숨참기 시간도 총 숨참은 시간에 포함
    let totalHold = state.totalHold;
    let lastHold = null;
    if (state.phase === 'hold') {
      lastHold = Math.floor((Date.now() - state.phaseStart) / 1000);
      totalHold += lastHold;
    } else if (state.completed > 0) {
      lastHold = state.hold; // 숨쉬기 중 종료: 직전 숨참기는 끝까지 참음
    }

    $('result-last-hold').textContent = lastHold === null ? '-' : fmtKor(lastHold);
    $('result-rounds').textContent = state.completed;
    $('result-hold').textContent = fmt(Math.floor(totalHold));
    $('result-total').textContent = fmt(Math.floor((Date.now() - state.sessionStart) / 1000));
    $('result-setting').textContent = `숨쉬기 ${fmt(state.breathe)} · 숨참기 ${fmt(state.hold)}`;
    state = null;
    show('result');
  }

  $('start-btn').addEventListener('click', start);
  $('stop-btn').addEventListener('click', stop);
  // 숨참기 도중에는 화면 아무 곳이나 눌러도 종료
  screens.timer.addEventListener('click', () => {
    if (state && state.phase === 'hold') stop();
  });
  $('again-btn').addEventListener('click', () => show('setup'));

  loadSettings();

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }
})();
