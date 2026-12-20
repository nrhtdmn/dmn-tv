// ============================================================
// DmnTV | app.js — Canlı TV yayın motoru
// ============================================================
'use strict';

const AppConfig = {
    startHour:        6,
    startMinute:      30,
    endHour:          23,
    endMinute:        30,
    dataUrl:          'data.json',
    loopSchedule:     true,   // Liste bitince başa sar (gün boyu tekrar)
    upNextSec:        20,     // "Sıradaki" bandının görüneceği son saniyeler
    refreshDataMin:   5,      // data.json kaç dakikada bir yeniden kontrol edilsin
    driftToleranceSec: 8,     // Canlı yayından bu kadar sapma olursa senkronize et
    idleHideMs:       3000,   // Kontroller kaç ms hareketsizlikten sonra gizlensin
    maxSlots:         3000
};

const State = {
    items:        [],
    rawJson:      '',
    dayKey:       '',
    dayStart:     null,
    dayEnd:       null,
    slots:        [],
    current:      null,       // oynayan slot
    mediaStatus:  'idle',     // idle | playing | ended | error
    muted:        true,
    wantSound:    localStorage.getItem('dmn.sound') === '1',
    volume:       Number(localStorage.getItem('dmn.volume') ?? 80),
    filter:       'upcoming',
    lastListRender: 0,
    interacted:   false
};

let ytPlayer = null, ytReady = null, hls = null, idleTimer = null;
const $ = id => document.getElementById(id);

// ------------------------------------------------------------
// BAŞLATMA
// ------------------------------------------------------------
document.addEventListener('DOMContentLoaded', init);

async function init() {
    $('year').textContent = new Date().getFullYear();
    setupTheme();
    setupTheater();
    setupControls();
    setupKeyboard();
    setupIdle();
    setupTabs();

    await loadData();
    setInterval(tick, 1000);
    setInterval(syncCheck, 10000);
    setInterval(loadData, AppConfig.refreshDataMin * 60 * 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) syncCheck(true); });
    tick();
}

// ------------------------------------------------------------
// VERİ
// ------------------------------------------------------------
async function loadData() {
    try {
        const res = await fetch(AppConfig.dataUrl + '?t=' + Date.now(), { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const text = await res.text();
        if (text === State.rawJson) return;           // değişiklik yok
        const json = JSON.parse(text);
        const list = Array.isArray(json) ? json : (json.items || []);
        if (!Array.isArray(json) && json.settings) Object.assign(AppConfig, json.settings);

        State.items = list.map(normalizeItem).filter(Boolean);
        State.rawJson = text;
        State.dayKey = '';                            // yeniden hesaplat
        if (!State.items.length) showMessage('📭', 'Yayın listesi boş', 'data.json dosyasına program ekleyin.');
    } catch (e) {
        console.error('data.json yüklenemedi:', e);
        if (!State.items.length) {
            const local = location.protocol === 'file:';
            showMessage('⚠️', 'Yayın akışı yüklenemedi',
                local ? 'Siteyi bir web sunucusu üzerinden açın (ör. GitHub Pages veya VS Code Live Server).'
                      : 'Bağlantı kontrol ediliyor, tekrar denenecek...');
            setTimeout(loadData, 5000);
        }
    }
}

function normalizeItem(v, i) {
    if (!v || !v.url) return null;
    const dur = Number(v.durationSeconds);
    if (!(dur > 0)) return null;
    const type = (v.type || 'iframe').toLowerCase();
    let url = String(v.url).trim();
    if (type === 'youtube') url = parseYouTubeId(url);
    if (type === 'dailymotion') url = url.replace(/^.*\/video\//, '').replace(/[?#].*$/, '');
    return {
        key: i,
        title: String(v.title || 'İsimsiz program').trim(),
        description: String(v.description || '').trim(),
        type, url,
        duration: Math.round(dur),
        thumbnail: v.thumbnail || (type === 'youtube' ? `https://i.ytimg.com/vi/${url}/mqdefault.jpg` : '')
    };
}

function parseYouTubeId(s) {
    const m = s.match(/(?:youtu\.be\/|v=|\/embed\/|\/shorts\/|\/live\/)([\w-]{11})/);
    return m ? m[1] : s;
}

// ------------------------------------------------------------
// YAYIN AKIŞI HESAPLAMA
// ------------------------------------------------------------
function atTime(base, h, m) {
    return new Date(base.getFullYear(), base.getMonth(), base.getDate(), h, m, 0, 0);
}

function buildDay(now) {
    State.dayKey   = now.toDateString();
    State.dayStart = atTime(now, AppConfig.startHour, AppConfig.startMinute);
    State.dayEnd   = atTime(now, AppConfig.endHour, AppConfig.endMinute);
    State.slots    = [];

    const items = State.items, n = items.length;
    if (!n) return;
    let t = State.dayStart.getTime(), i = 0;
    const end = State.dayEnd.getTime();

    while (t < end && State.slots.length < AppConfig.maxSlots) {
        if (!AppConfig.loopSchedule && i >= n) break;
        const item = items[i % n];
        const s = t, e = Math.min(t + item.duration * 1000, end);
        State.slots.push({ item, start: new Date(s), end: new Date(e), index: State.slots.length, key: s + '|' + item.type + '|' + item.url });
        t += item.duration * 1000;
        i++;
    }

    // Veri yenilendiyse ve aynı program sürüyorsa yeniden başlatma
    if (State.current) {
        const same = State.slots.find(s => s.key === State.current.key);
        if (same) State.current = same;
    }
    renderSchedule(true);
}

function findSlot(now) {
    const t = now.getTime();
    const c = State.current;
    if (c && t >= c.start && t < c.end) return c;
    return State.slots.find(s => t >= s.start && t < s.end) || null;
}

// ------------------------------------------------------------
// ANA DÖNGÜ
// ------------------------------------------------------------
function tick() {
    const now = new Date();
    updateClock(now);
    if (!State.items.length) return;
    if (State.dayKey !== now.toDateString()) buildDay(now);

    if (now < State.dayStart || now >= State.dayEnd) return showOffline(now);

    const slot = findSlot(now);
    if (!slot) return showGap(now);

    if (slot !== State.current) startSlot(slot, now);

    if (State.mediaStatus === 'ended' || State.mediaStatus === 'error') {
        showBreak(slot, now);
    } else {
        showScreen('videoWrapper');
    }

    updateProgress(slot, now);
    updateUpNext(slot, now);
    if (now - State.lastListRender > 60000) renderSchedule();
}

function startSlot(slot, now) {
    State.current = slot;
    State.mediaStatus = 'playing';
    const offset = Math.max(0, Math.floor((now - slot.start) / 1000));
    playMedia(slot.item, offset);
    updateNowPlaying(slot);
    renderSchedule(true);
    document.title = slot.item.title + ' · DmnTV';
    setMediaSession(slot.item);
}

// ------------------------------------------------------------
// OYNATICI
// ------------------------------------------------------------
function stopMedia() {
    const native = $('nativePlayer'), ifr = $('iframePlayer');
    if (ytPlayer && ytPlayer.stopVideo) try { ytPlayer.stopVideo(); } catch (_) {}
    if (hls) { hls.destroy(); hls = null; }
    native.pause(); native.removeAttribute('src'); native.load();
    ifr.removeAttribute('src');
    document.querySelectorAll('.media-el').forEach(el => el.classList.remove('on'));
}

function playMedia(item, offset) {
    stopMedia();
    const native = $('nativePlayer');
    const shieldOff = item.type === 'iframe' || item.type === 'dailymotion';
    $('clickShield').classList.toggle('off', shieldOff);
    $('muteBtn').disabled = $('volumeSlider').disabled = shieldOff;
    updateMuteUI();

    switch (item.type) {
        case 'youtube':
            $('ytContainer').classList.add('on');
            playYouTube(item.url, offset);
            break;

        case 'mp4':
        case 'm3u8': {
            native.classList.add('on');
            applyNativeAudio();
            const begin = () => { native.currentTime = offset; native.play().catch(onAutoplayBlocked); };
            if (item.type === 'm3u8' && window.Hls && Hls.isSupported()) {
                hls = new Hls({ startPosition: offset });
                hls.loadSource(item.url);
                hls.attachMedia(native);
                hls.on(Hls.Events.MANIFEST_PARSED, () => native.play().catch(onAutoplayBlocked));
                hls.on(Hls.Events.ERROR, (_, d) => { if (d.fatal) mediaFailed(); });
            } else {
                native.src = item.url;
                native.addEventListener('loadedmetadata', begin, { once: true });
            }
            native.onerror = mediaFailed;
            native.onended = mediaEnded;
            break;
        }

        case 'dailymotion': {
            const ifr = $('iframePlayer');
            ifr.classList.add('on');
            ifr.src = `https://www.dailymotion.com/embed/video/${encodeURIComponent(item.url)}?autoplay=1&mute=1&start=${offset}&queue-enable=false&ui-logo=false`;
            break;
        }

        case 'iframe':
        default: {
            const ifr = $('iframePlayer');
            ifr.classList.add('on');
            ifr.src = item.url;
        }
    }
}

function loadYouTubeApi() {
    if (ytReady) return ytReady;
    ytReady = new Promise(resolve => {
        window.onYouTubeIframeAPIReady = resolve;
        const s = document.createElement('script');
        s.src = 'https://www.youtube.com/iframe_api';
        s.onerror = () => { ytReady = null; mediaFailed(); };
        document.head.appendChild(s);
    });
    return ytReady;
}

async function playYouTube(id, offset) {
    await loadYouTubeApi();
    // Bekleme sırasında program değiştiyse gecikmeyi telafi et
    if (!State.current || State.current.item.url !== id) return;
    const start = Math.floor((Date.now() - State.current.start) / 1000) || offset;

    if (ytPlayer && ytPlayer.loadVideoById) {
        ytPlayer.loadVideoById({ videoId: id, startSeconds: start });
        applyYTAudio();
        return;
    }
    ytPlayer = new YT.Player('ytPlayer', {
        videoId: id,
        playerVars: {
            autoplay: 1, start, controls: 0, disablekb: 1, fs: 0, rel: 0,
            modestbranding: 1, playsinline: 1, iv_load_policy: 3, mute: 1, cc_load_policy: 0, hl: 'tr',
            origin: location.origin.startsWith('http') ? location.origin : undefined
        },
        events: {
            onReady: () => { applyYTAudio(); ytPlayer.playVideo(); },
            onStateChange: e => {
                if (e.data === YT.PlayerState.ENDED) mediaEnded();
                if (e.data === YT.PlayerState.PLAYING) {
                    try { ytPlayer.unloadModule('captions'); } catch (_) {}   // otomatik altyazıyı kapat
                }
            },
            onError: mediaFailed
        }
    });
}

function mediaEnded() {
    // Video, ayrılan süreden önce bittiyse kalan süre boyunca ara ekranı göster
    if (State.current && Date.now() < State.current.end - 2000) State.mediaStatus = 'ended';
}
function mediaFailed() {
    if (!State.current) return;
    console.warn('Oynatma hatası:', State.current.item);
    State.mediaStatus = 'error';
    stopMedia();
}
function onAutoplayBlocked() {
    const native = $('nativePlayer');
    State.muted = true; applyNativeAudio(); updateMuteUI();
    native.play().catch(() => {});
}

// Canlı yayına göre sapmayı düzelt
function syncCheck(force) {
    const slot = State.current;
    if (!slot || State.mediaStatus !== 'playing') return;
    const expected = (Date.now() - slot.start) / 1000;
    const tol = force === true ? 2 : AppConfig.driftToleranceSec;

    if (slot.item.type === 'youtube' && ytPlayer && ytPlayer.getCurrentTime) {
        const st = ytPlayer.getPlayerState();
        if (st === YT.PlayerState.ENDED) return;
        const dur = ytPlayer.getDuration() || Infinity;
        if (expected >= dur) return;
        if (Math.abs(ytPlayer.getCurrentTime() - expected) > tol) ytPlayer.seekTo(expected, true);
        if (st === YT.PlayerState.PAUSED || st === YT.PlayerState.CUED) ytPlayer.playVideo();
    } else if (slot.item.type === 'mp4' || slot.item.type === 'm3u8') {
        const v = $('nativePlayer');
        if (!v.duration || expected >= v.duration || v.readyState < 1) return;
        if (Math.abs(v.currentTime - expected) > tol) v.currentTime = expected;
        if (v.paused) v.play().catch(() => {});
    }
}

// ------------------------------------------------------------
// SES
// ------------------------------------------------------------
function applyYTAudio() {
    if (!ytPlayer || !ytPlayer.setVolume) return;
    ytPlayer.setVolume(State.volume);
    State.muted ? ytPlayer.mute() : ytPlayer.unMute();
}
function applyNativeAudio() {
    const v = $('nativePlayer');
    v.muted = State.muted;
    v.volume = State.volume / 100;
}
function applyAudio() {
    applyYTAudio(); applyNativeAudio(); updateMuteUI();
}
function setMuted(m, remember = true) {
    State.muted = m;
    if (remember) { State.wantSound = !m; localStorage.setItem('dmn.sound', m ? '0' : '1'); }
    if (!m && State.volume === 0) setVolume(50);
    applyAudio();
}
function setVolume(v) {
    State.volume = Math.max(0, Math.min(100, Math.round(v)));
    localStorage.setItem('dmn.volume', State.volume);
    $('volumeSlider').value = State.volume;
    if (State.volume > 0 && State.muted && State.interacted) State.muted = false;
    applyAudio();
}
function updateMuteUI() {
    const muted = State.muted || State.volume === 0;
    $('muteBtn').classList.toggle('muted', muted);
    $('volumeSlider').value = State.volume;
    const t = State.current ? State.current.item.type : '';
    const canAudio = ['youtube', 'mp4', 'm3u8'].includes(t);
    $('unmuteBtn').classList.toggle('hidden', !(muted && canAudio && isVideoVisible()));
}
function isVideoVisible() { return !$('videoWrapper').classList.contains('hidden'); }

// ------------------------------------------------------------
// EKRANLAR
// ------------------------------------------------------------
function showScreen(id) {
    ['videoWrapper', 'offlineScreen', 'fallbackScreen', 'loadingScreen'].forEach(s =>
        $(s).classList.toggle('hidden', s !== id));
    $('playerContainer').classList.toggle('no-video', id !== 'videoWrapper');
    if (id !== 'videoWrapper') toggleBanner(false);
    updateMuteUI();
}

function showMessage(emoji, title, text) {
    $('fallbackScreen').querySelector('.screen-emoji').textContent = emoji;
    $('fallbackTitle').textContent = title;
    $('fallbackText').textContent = text;
    $('fallbackCountdown').classList.add('hidden');
    $('fallbackScreen').querySelector('.muted').classList.add('hidden');
    showScreen('fallbackScreen');
}

function showFallback(emoji, title, text, target, nextSlot) {
    $('fallbackScreen').querySelector('.screen-emoji').textContent = emoji;
    $('fallbackTitle').textContent = title;
    $('fallbackText').textContent = text;
    $('fallbackCountdown').classList.remove('hidden');
    $('fallbackCountdown').textContent = fmtDuration(Math.max(0, Math.ceil((target - Date.now()) / 1000)));
    const info = $('fallbackScreen').querySelector('.muted');
    info.classList.toggle('hidden', !nextSlot);
    if (nextSlot) {
        $('nextShowTitle').textContent = nextSlot.item.title;
        $('nextShowTime').textContent = fmtTime(nextSlot.start);
    }
    showScreen('fallbackScreen');
}

function leaveSlot() {
    if (State.current) { State.current = null; stopMedia(); State.mediaStatus = 'idle'; renderSchedule(true); }
    document.title = 'DmnTV - Çocuk Kanalı';
}

function showOffline(now) {
    leaveSlot();
    let next = new Date(State.dayStart);
    if (now >= State.dayEnd) next = atTime(new Date(now.getTime() + 86400000), AppConfig.startHour, AppConfig.startMinute);
    $('offlineNextTime').textContent = fmtTime(next);
    $('offlineCountdown').textContent = fmtDuration(Math.ceil((next - now) / 1000), true);
    resetNowPlaying(now < State.dayStart ? 'Yayın birazdan başlıyor' : 'Yayın sona erdi');
    showScreen('offlineScreen');
}

function showGap(now) {
    leaveSlot();
    const next = State.slots.find(s => s.start > now);
    const target = next ? next.start : atTime(new Date(now.getTime() + 86400000), AppConfig.startHour, AppConfig.startMinute);
    resetNowPlaying('Ara');
    showFallback('⏳', 'Birazdan buradayız...', 'Sıradaki program az sonra başlıyor.', target, next);
}

function showBreak(slot, now) {
    const next = State.slots[slot.index + 1];
    if (State.mediaStatus === 'error')
        showFallback('🛠️', 'Bu program şu an oynatılamıyor', 'Teknik bir sorun var, sıradaki programla devam edeceğiz.', slot.end, next);
    else
        showFallback('🎈', 'Kısa bir ara!', 'Sıradaki program birazdan başlıyor.', slot.end, next);
}

// ------------------------------------------------------------
// ARAYÜZ GÜNCELLEMELERİ
// ------------------------------------------------------------
function updateClock(d) {
    $('liveClock').textContent = d.toLocaleTimeString('tr-TR');
    $('liveDate').textContent = d.toLocaleDateString('tr-TR', { weekday: 'long', day: 'numeric', month: 'long' });
}

function updateNowPlaying(slot) {
    const it = slot.item;
    $('currentTitle').textContent = it.title;
    $('controlsTitle').textContent = it.title;
    $('currentRange').textContent = fmtTime(slot.start) + ' – ' + fmtTime(slot.end);
    setImg($('currentThumb'), it.thumbnail);
    const desc = $('currentDesc');
    desc.textContent = it.description;
    desc.classList.remove('open');
    $('descToggle').textContent = 'Devamını oku';
    requestAnimationFrame(() => $('descToggle').classList.toggle('hidden', desc.scrollHeight <= desc.clientHeight + 2));
}

function resetNowPlaying(text) {
    if ($('currentTitle').dataset.state === text) return;
    $('currentTitle').dataset.state = text;
    $('currentTitle').textContent = text;
    $('controlsTitle').textContent = '—';
    $('currentRange').textContent = '';
    $('currentRemaining').textContent = '';
    $('currentDesc').textContent = '';
    $('descToggle').classList.add('hidden');
    $('currentProgress').style.width = '0%';
    setImg($('currentThumb'), '');
}

function updateProgress(slot, now) {
    delete $('currentTitle').dataset.state;
    const total = (slot.end - slot.start) / 1000;
    const elapsed = Math.max(0, (now - slot.start) / 1000);
    const pct = Math.min(100, elapsed / total * 100) + '%';
    $('progressBar').style.width = pct;
    $('currentProgress').style.width = pct;
    $('progressElapsed').textContent = fmtDuration(Math.floor(elapsed));
    $('progressTotal').textContent = fmtDuration(Math.round(total));
    const remMin = Math.ceil((total - elapsed) / 60);
    $('currentRemaining').textContent = remMin + ' dk kaldı';
}

function updateUpNext(slot, now) {
    const rem = Math.ceil((slot.end - now) / 1000);
    const next = State.slots[slot.index + 1];
    if (next && rem <= AppConfig.upNextSec && rem > 0 && isVideoVisible()) {
        $('upNextTitle').textContent = next.item.title;
        $('upNextCountdown').textContent = rem + ' sn';
        setImg($('upNextThumb'), next.item.thumbnail || 'icon.png');
        toggleBanner(true);
    } else toggleBanner(false);
}
function toggleBanner(show) { $('upNextBanner').classList.toggle('show', show); }

function renderSchedule(force) {
    if (!force && Date.now() - State.lastListRender < 60000) return;
    State.lastListRender = Date.now();
    const list = $('scheduleList');
    const now = Date.now();
    list.textContent = '';

    let slots = State.slots;
    if (State.filter === 'upcoming') slots = slots.filter(s => s.end > now).slice(0, 25);
    else if (slots.length > 400) slots = slots.slice(0, 400);

    if (!slots.length) {
        const li = document.createElement('li');
        li.className = 'sch-empty';
        li.textContent = State.slots.length ? 'Bugünkü yayın tamamlandı. Yarın görüşürüz! 🌙' : 'Yayın akışı yükleniyor...';
        list.appendChild(li);
        return;
    }

    let activeEl = null, lastPart = '';
    slots.forEach(s => {
        const part = partOfDay(s.start);
        if (part !== lastPart) {
            const d = document.createElement('li');
            d.className = 'sch-divider';
            d.textContent = part;
            list.appendChild(d);
            lastPart = part;
        }
        const li = document.createElement('li');
        li.className = 'sch-item';
        const isActive = State.current && s === State.current;
        if (isActive) { li.classList.add('active'); activeEl = li; }
        else if (s.end <= now) li.classList.add('past');

        const time = document.createElement('span');
        time.className = 'sch-time';
        time.textContent = fmtTime(s.start);

        const img = document.createElement('img');
        img.className = 'sch-thumb';
        img.loading = 'lazy';
        img.alt = '';
        setImg(img, s.item.thumbnail);

        const info = document.createElement('div');
        info.className = 'sch-info';
        const title = document.createElement('div');
        title.className = 'sch-title';
        title.textContent = s.item.title;
        title.title = s.item.title;
        const sub = document.createElement('div');
        sub.className = 'sch-sub';
        const mins = Math.round((s.end - s.start) / 60000);
        if (isActive) sub.textContent = '● Şimdi yayında · ' + mins + ' dk';
        else if (s.start > now) sub.textContent = relTime(s.start - now) + ' · ' + mins + ' dk';
        else sub.textContent = 'Yayınlandı · ' + mins + ' dk';
        info.append(title, sub);

        li.append(time, img, info);
        list.appendChild(li);
    });

    if (activeEl) activeEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function setImg(img, src) {
    if (src) { img.src = src; img.onerror = () => { img.onerror = null; img.src = 'icon.png'; }; }
    else img.removeAttribute('src');
}

function setMediaSession(item) {
    if (!('mediaSession' in navigator) || !window.MediaMetadata) return;
    navigator.mediaSession.metadata = new MediaMetadata({
        title: item.title, artist: 'DmnTV',
        artwork: [{ src: item.thumbnail || 'icon-512.png', sizes: '320x180' }]
    });
}

// ------------------------------------------------------------
// KONTROLLER
// ------------------------------------------------------------
function setupControls() {
    $('volumeSlider').value = State.volume;
    $('muteBtn').addEventListener('click', () => setMuted(!(State.muted || State.volume === 0)));
    $('unmuteBtn').addEventListener('click', e => { e.stopPropagation(); setMuted(false); toast('🔊 Ses açıldı'); });
    $('volumeSlider').addEventListener('input', e => setVolume(e.target.value));
    $('fullscreenBtn').addEventListener('click', toggleFullscreen);
    $('syncBtn').addEventListener('click', () => { syncCheck(true); toast('📡 Canlı yayına dönüldü'); });
    $('clickShield').addEventListener('dblclick', toggleFullscreen);
    $('descToggle').addEventListener('click', () => {
        const open = $('currentDesc').classList.toggle('open');
        $('descToggle').textContent = open ? 'Daha az göster' : 'Devamını oku';
    });
    $('shortcutsBtn').addEventListener('click', () => $('shortcutsDialog').showModal());

    // İlk kullanıcı etkileşiminde, tercih edilmişse sesi otomatik aç
    const firstInteract = () => {
        State.interacted = true;
        if (State.wantSound && State.muted) setMuted(false, false);
        removeEventListener('pointerdown', firstInteract, true);
        removeEventListener('keydown', firstInteract, true);
    };
    addEventListener('pointerdown', firstInteract, true);
    addEventListener('keydown', firstInteract, true);
}

function toggleFullscreen() {
    const el = $('playerContainer');
    if (document.fullscreenElement || document.webkitFullscreenElement) {
        (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    } else if (el.requestFullscreen || el.webkitRequestFullscreen) {
        (el.requestFullscreen || el.webkitRequestFullscreen).call(el);
        if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(() => {});
    }
}

function setupKeyboard() {
    document.addEventListener('keydown', e => {
        if (e.target.matches('input, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
        const k = e.key.toLowerCase();
        if (k === 'f') toggleFullscreen();
        else if (k === 'm') { setMuted(!(State.muted || State.volume === 0)); toast(State.muted ? '🔇 Ses kapalı' : '🔊 Ses açık'); }
        else if (k === 'arrowup')   { e.preventDefault(); setVolume(State.volume + 5); setMuted(false); toast('🔊 Ses: ' + State.volume); }
        else if (k === 'arrowdown') { e.preventDefault(); setVolume(State.volume - 5); toast('🔉 Ses: ' + State.volume); }
        else if (k === 't') toggleTheater();
        else if (k === 'l') { syncCheck(true); toast('📡 Canlı yayına dönüldü'); }
        else if (k === '?') $('shortcutsDialog').showModal();
        else return;
        wake();
    });
}

function setupIdle() {
    const p = $('playerContainer');
    ['mousemove', 'pointerdown', 'touchstart'].forEach(ev => p.addEventListener(ev, wake, { passive: true }));
    p.addEventListener('mouseleave', () => { clearTimeout(idleTimer); p.classList.add('idle'); });
    wake();
}
function wake() {
    const p = $('playerContainer');
    p.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => p.classList.add('idle'), AppConfig.idleHideMs);
}

function setupTabs() {
    document.querySelectorAll('.tab').forEach(btn => btn.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b === btn));
        State.filter = btn.dataset.filter;
        renderSchedule(true);
    }));
}

// ------------------------------------------------------------
// TEMA & SİNEMA MODU
// ------------------------------------------------------------
function setupTheme() {
    const saved = localStorage.getItem('dmn.theme');
    const theme = saved || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    applyTheme(theme);
    $('themeBtn').addEventListener('click', () => {
        const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
        applyTheme(next);
        localStorage.setItem('dmn.theme', next);
    });
}
function applyTheme(t) {
    document.documentElement.dataset.theme = t;
    document.querySelector('meta[name="theme-color"]').content = t === 'dark' ? '#0b1020' : '#eef4ff';
}

function setupTheater() {
    if (localStorage.getItem('dmn.theater') === '1') toggleTheater(true);
    $('theaterBtn').addEventListener('click', () => toggleTheater());
}
function toggleTheater(force) {
    const on = document.body.classList.toggle('theater', force);
    $('theaterBtn').classList.toggle('active', on);
    localStorage.setItem('dmn.theater', on ? '1' : '0');
}

// ------------------------------------------------------------
// YARDIMCILAR
// ------------------------------------------------------------
function fmtTime(d) {
    return d.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
}
function fmtDuration(sec, forceHours) {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
    const p = n => String(n).padStart(2, '0');
    return (h || forceHours) ? `${p(h)}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}
function relTime(ms) {
    const min = Math.round(ms / 60000);
    if (min < 1) return 'Birazdan';
    if (min < 60) return min + ' dk sonra';
    const h = Math.floor(min / 60), m = min % 60;
    return h + ' sa' + (m ? ' ' + m + ' dk' : '') + ' sonra';
}
function partOfDay(d) {
    const h = d.getHours();
    if (h < 12) return '☀️ Sabah';
    if (h < 17) return '🌤️ Öğleden Sonra';
    if (h < 20) return '🌇 Akşam';
    return '🌙 Gece';
}
let toastTimer;
function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 1800);
}
