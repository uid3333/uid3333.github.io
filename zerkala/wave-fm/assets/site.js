/* Wave FM — плеер, эфир и история воспроизведения.
   Станция: myradio24, короткое имя wavefm (страница https://myradio24.com/wavefm).
   - эфир: audio-элемент с потоком https://myradio24.org/wavefm — адрес станция отдаёт
     сама в status.json (streams[0].url), 128 kbps mp3
   - «сейчас играет», «далее» и плейлист (последние треки эфира): status.json станции
     wavefm, CORS открыт; поля artist, songtitle, song, nextsongs, songs
   - превью треков чарта — 30-секундные файлы Apple Music, играют здесь же, с сайта не уходим */

(function () {
  'use strict';

  var STREAM = 'https://myradio24.org/wavefm';
  var STATUS = 'https://myradio24.com/users/wavefm/status.json';
  var POLL_MS = 20000;
  var DAY_MS = 24 * 60 * 60 * 1000;
  var LS_HISTORY = 'wavefm.history.v3';
  var POLL_BG_MS = 60000;
  var MAX_GAP_MS = 25 * 60 * 1000; // разрыв больше — это пропуск, показывать его нельзя
  var MAX_ITEMS = 100; // столько последних треков держим в списке
  var LS_VOLUME = 'wavefm.volume.v1';

  var el = function (id) { return document.getElementById(id); };

  var audioStream = el('wf-stream');
  var audioPreview = el('wf-preview');
  if (!audioStream) return;

  /* ---------- громкость ---------- */
  var volume = parseFloat(localStorage.getItem(LS_VOLUME));
  if (isNaN(volume)) volume = 0.8;
  var lastVolume = volume > 0 ? volume : 0.8;

  function applyVolume(v) {
    volume = Math.min(1, Math.max(0, v));
    audioStream.volume = volume;
    if (audioPreview) audioPreview.volume = volume;
    localStorage.setItem(LS_VOLUME, String(volume));
    document.querySelectorAll('[data-volume]').forEach(function (input) {
      if (Number(input.value) !== Math.round(volume * 100)) input.value = Math.round(volume * 100);
    });
    document.querySelectorAll('[data-volume-icon]').forEach(function (icon) {
      icon.classList.toggle('opacity-40', volume === 0);
    });
  }

  document.querySelectorAll('[data-volume]').forEach(function (input) {
    input.addEventListener('input', function () { applyVolume(Number(input.value) / 100); });
  });
  document.querySelectorAll('[data-mute]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      if (volume > 0) { lastVolume = volume; applyVolume(0); } else { applyVolume(lastVolume || 0.8); }
    });
  });

  /* ---------- панель состояния ---------- */
  var bar = el('wf-bar');
  var barTitle = el('wf-bar-title');
  var barArtist = el('wf-bar-artist');
  var barCover = el('wf-bar-cover');
  var barLive = el('wf-bar-live');
  var progress = el('wf-bar-progress');
  var mode = 'idle'; // idle | stream | preview

  function setBarText(main, sub) {
    if (barTitle) barTitle.textContent = decodeEntities(main) || '';
    if (barArtist) barArtist.textContent = decodeEntities(sub) || '';
  }

  function setMode(next) {
    mode = next;
    if (bar) bar.dataset.mode = next;
    var isStream = next === 'stream';
    document.querySelectorAll('[data-play-toggle]').forEach(function (btn) {
      btn.classList.toggle('is-playing', isStream);
      btn.setAttribute('aria-pressed', isStream ? 'true' : 'false');
      var label = btn.querySelector('[data-play-label]');
      if (label) label.textContent = isStream ? 'Пауза' : 'Слушать эфир';
    });
    if (barLive) barLive.textContent = isStream ? 'в эфире' : (next === 'preview' ? 'превью 30 сек' : 'выключено');
    if (progress) progress.style.width = next === 'preview' ? '0%' : '0%';
  }

  /* ---------- эфир ---------- */
  var streamMeta = { song: '', artist: '' };

  function stopPreview() {
    if (!audioPreview) return;
    audioPreview.pause();
    audioPreview.removeAttribute('src');
    audioPreview.load();
    document.querySelectorAll('[data-preview-btn]').forEach(function (b) { b.classList.remove('is-playing'); });
  }

  var msgHold = 0;
  function setMessage(main, sub) {
    setBarText(main, sub);
    msgHold = Date.now() + 5000;
  }

  function toggleStream() {
    if (mode === 'stream') {
      audioStream.pause();
      setMode('idle');
      setBarText(streamMeta.artist || 'Wave FM', streamMeta.songtitle || streamMeta.song || '');
      return;
    }
    stopPreview();
    audioStream.src = STREAM;
    audioStream.load();
    setBarText('Подключаемся к эфиру…', 'идёт буферизация потока');
    var p = audioStream.play();
    if (p && p.catch) {
      p.catch(function () {
        // Браузер может отклонить автозапуск: режим ставим по факту, а не по промису.
        setTimeout(function () {
          if (audioStream.paused) {
            setMessage('Эфир не запустился', 'нажмите «Слушать эфир» ещё раз');
            setMode('idle');
          }
        }, 900);
      });
    }
  }

  document.querySelectorAll('[data-play-toggle]').forEach(function (btn) {
    btn.addEventListener('click', toggleStream);
  });

  audioStream.addEventListener('playing', function () {
    setMode('stream');
    msgHold = 0;
    poll();
  });
  audioStream.addEventListener('pause', function () { if (mode === 'stream') setMode('idle'); });
  audioStream.addEventListener('error', function () {
    if (mode === 'stream') setMessage('Эфир недоступен', 'попробуйте обновить страницу');
  });

  /* ---------- превью треков чарта ---------- */
  var pending = null; // какое превью сейчас запрошено

  function showPreviewState() {
    if (!pending) return;
    if (pending.btn) pending.btn.classList.add('is-playing');
    setBarText(pending.title, pending.artist + ' · превью 30 сек');
    if (barCover && pending.art) barCover.src = pending.art;
    setMode('preview');
  }

  document.querySelectorAll('[data-preview-btn]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      if (!audioPreview) return;
      var url = btn.getAttribute('data-preview');
      if (!url) return;
      var wasThis = btn.classList.contains('is-playing');
      stopPreview();
      if (wasThis) { setBarText(streamMeta.artist, streamMeta.song); setMode('idle'); return; }
      if (mode === 'stream') audioStream.pause();
      pending = {
        url: url,
        title: btn.getAttribute('data-title') || '',
        artist: btn.getAttribute('data-artist') || '',
        art: btn.getAttribute('data-art') || '',
        btn: btn
      };
      audioPreview.src = url;
      audioPreview.volume = volume;
      audioPreview.load();
      setBarText('Готовим превью…', pending.artist + ' — ' + pending.title);
      var p = audioPreview.play();
      if (p && p.catch) {
        p.catch(function () {
          // решение принимаем по факту воспроизведения, а не по промису
          setTimeout(function () {
            if (audioPreview.paused || audioPreview.readyState === 0) {
              setMessage('Превью не запустилось', 'откройте трек по ссылке на карточке');
              setMode('idle');
            } else {
              showPreviewState();
            }
          }, 700);
        });
      }
    });
  });

  if (audioPreview) {
    audioPreview.addEventListener('playing', function () { showPreviewState(); });
    audioPreview.addEventListener('timeupdate', function () {
      if (progress && audioPreview.duration) {
        progress.style.width = (audioPreview.currentTime / audioPreview.duration * 100).toFixed(1) + '%';
      }
    });
    audioPreview.addEventListener('ended', function () {
      stopPreview();
      setBarText(streamMeta.artist, streamMeta.song);
      setMode('idle');
    });
  }

  document.querySelectorAll('[data-stop-preview]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      stopPreview();
      setBarText(streamMeta.artist, streamMeta.song);
      setMode('idle');
    });
  });

  /* ---------- история: последние сутки ---------- */
  var historyBox = el('wf-history-list');
  var historyCount = el('wf-history-count');

  function loadStore() {
    try {
      var raw = JSON.parse(localStorage.getItem(LS_HISTORY) || '[]');
      return Array.isArray(raw) ? raw : [];
    } catch (e) { return []; }
  }
  function saveStore(list) {
    try { localStorage.setItem(LS_HISTORY, JSON.stringify(list.slice(0, 400))); } catch (e) {}
  }

  var jingle = /jingle|new hour|реклам|анонс|джингл/i;

  /* Часы станции и часы браузера могут расходиться (у станции, например, московское
     время). Поэтому дату не угадываем: берём порядок записей станции, последней ставим
     метку «сейчас», а остальным — их расстояния по часам станции, с переносом через полночь. */
  function clockMs(hms) {
    var m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(hms == null ? '' : hms).trim());
    if (!m) return null;
    return (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] || 0)) * 1000;
  }

  function stamp(items) {
    var last = items.length - 1;
    if (last < 0) return items;
    items[last].ts = Date.now();
    for (var i = last - 1; i >= 0; i--) {
      var a = clockMs(items[i].time), b = clockMs(items[i + 1].time);
      var delta = (a === null || b === null) ? 0 : (b - a + DAY_MS) % DAY_MS;
      items[i].ts = items[i + 1].ts - delta;
    }
    return items;
  }

  function mergeStore(items) {
    var store = loadStore();
    var byKey = {};
    store.forEach(function (x) { byKey[x.k] = x; });
    var fresh = [];
    items.forEach(function (x) {
      if (!x.song || jingle.test(x.song) || clockMs(x.time) === null) return;
      fresh.push(x);
    });
    stamp(fresh);
    fresh.forEach(function (x) {
      var known = byKey[x.k];
      if (known) { known.ts = x.ts; known.img = x.img || known.img; return; }
      var rec = { k: x.k, time: x.time, song: x.song, img: x.img || '', ts: x.ts };
      store.push(rec);
      byKey[x.k] = rec;
    });
    // регулярная чистка: всё, что старше сотого трека, из списка уходит
    store = store.sort(function (a, b) { return b.ts - a.ts; }).slice(0, MAX_ITEMS);
    saveStore(store);
    return store;
  }

  /* Показываем только непрерывный отрезок эфира: как только в записях появляется
     разрыв (страница была закрыта), всё, что было до него, не показываем —
     так в списке не остаётся «дырок» на пару часов. */
  function contiguous(list) {
    var sorted = list.slice().sort(function (a, b) { return b.ts - a.ts; });
    var out = [];
    for (var i = 0; i < sorted.length; i++) {
      if (!out.length) { out.push(sorted[i]); continue; }
      if (out[out.length - 1].ts - sorted[i].ts > MAX_GAP_MS) break;
      out.push(sorted[i]);
    }
    return out;
  }

  var lastSignature = '';

  function renderHistory(store) {
    if (!historyBox) return;
    var shown = contiguous(store);
    // если ничего не изменилось — не трогаем разметку (меньше работы браузеру)
    var signature = shown.slice(0, MAX_ITEMS).map(function (x) { return x.k; }).join(';') + '|' + shown.length;
    if (signature === lastSignature) return;
    // в скрытой вкладке только копим данные, разметку не трогаем
    if (document.visibilityState === 'hidden') return;
    lastSignature = signature;
    var html = '';
    shown.slice(0, MAX_ITEMS).forEach(function (x) {
      var cover = x.img && x.img.indexOf('nocover') === -1
        ? 'https://myradio24.com/' + x.img
        : '';
      var parts = x.song.split(' - ');
      var artist = parts.length > 1 ? parts.shift() : 'Wave FM';
      var title = parts.join(' - ') || x.song;
      html += '<li class="flex items-center gap-4 py-3 border-b border-white/5">' +
        '<time class="w-14 shrink-0 font-mono text-sm text-[var(--pusk-muted)]" datetime="' + x.k.slice(0, 5) + '">' + x.k.slice(0, 5) + '</time>' +
        (cover
          ? '<img src="' + cover + '" alt="Обложка: ' + esc(title) + '" loading="lazy" class="h-11 w-11 shrink-0 rounded-lg object-cover bg-white/5">'
          : '<span class="h-11 w-11 shrink-0 rounded-lg bg-white/5 border border-white/10"></span>') +
        '<span class="min-w-0">' +
          '<span class="block truncate font-semibold">' + esc(title) + '</span>' +
          '<span class="block truncate text-sm text-[var(--pusk-muted)]">' + esc(artist) + '</span>' +
        '</span>' +
      '</li>';
    });
    historyBox.innerHTML = html || '<li class="py-6 text-[var(--pusk-muted)]">История пока пуста — включите эфир и обновите страницу.</li>';
    if (historyCount) historyCount.textContent = shown.length;
  }

  /* Станция присылает названия с закодированными символами (например, «I Can&#039;t Wait»).
     Сначала превращаем их в обычные буквы, и только потом экранируем для HTML. */
  var named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»', mdash: '—', ndash: '–' };

  function decodeEntities(s) {
    return String(s == null ? '' : s)
      .replace(/&#x([0-9a-f]+);/gi, function (m, h) { return safeChar(parseInt(h, 16)); })
      .replace(/&#(\d+);/g, function (m, d) { return safeChar(parseInt(d, 10)); })
      .replace(/&([a-z]+);/gi, function (m, name) {
        var key = name.toLowerCase();
        return Object.prototype.hasOwnProperty.call(named, key) ? named[key] : m;
      });
  }

  function safeChar(code) {
    try { return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : ''; }
    catch (e) { return ''; }
  }

  function esc(s) {
    return decodeEntities(s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  /* ---------- статус станции ---------- */
  var fitted = false;

  function applyStatus(data) {
    if (!data) return;
    streamMeta.song = data.song || '';
    streamMeta.artist = data.artist || '';
    if ((mode === 'stream' || mode === 'idle') && Date.now() > msgHold) {
      setBarText(data.artist || data.title || 'Wave FM', data.songtitle ? data.songtitle : (data.song || ''));
    }
    var now = document.querySelectorAll('[data-now-song]');
    now.forEach(function (node) {
      node.innerHTML = esc(data.artist || '') + (data.songtitle ? ' — <span class="text-gradient">' + esc(data.songtitle) + '</span>' : '');
    });
    document.querySelectorAll('[data-listeners]').forEach(function (node) {
      node.textContent = (data.listeners || 0);
    });
    var next = (data.nextsongs && data.nextsongs[0]) ? data.nextsongs[0].song : '';
    document.querySelectorAll('[data-next-song]').forEach(function (node) { node.textContent = decodeEntities(next); });

    if (data.songs && data.songs.length && !fitted) {
      fitted = true;
      var items = data.songs.map(function (s) {
        return { k: (s.time || '').slice(0, 5) + '|' + s.song, time: s.time || '', song: s.song, img: s.img || '' };
      }).filter(function (x) { return !jingle.test(x.song); });
      renderHistory(mergeStore(items));
      return;
    }
    if (data.songs && data.songs.length) {
      var items2 = data.songs.map(function (s) {
        return { k: (s.time || '').slice(0, 5) + '|' + s.song, time: s.time || '', song: s.song, img: s.img || '' };
      });
      renderHistory(mergeStore(items2));
    }
  }

  /* Архив истории: файл assets/history.json готовит внешняя синхронизация
     (панель станции отдаёт полную историю только по ключу, поэтому ключ
     не в сайте — сайт просто читает готовый файл). */
  var archiveTimer = null;

  function hhmm(value) {
    var m = /(\d{1,2}):(\d{2})/.exec(String(value == null ? '' : value));
    return m ? (m[1].length < 2 ? '0' + m[1] : m[1]) + ':' + m[2] : '';
  }

  function applyArchive(payload) {
    if (!payload || !payload.items || !payload.items.length) return;
    var store = loadStore();
    var byKey = {};
    store.forEach(function (x) { byKey[x.k] = x; });
    payload.items.forEach(function (raw) {
      if (!raw || !raw.song || jingle.test(raw.song)) return;
      var clock = hhmm(raw.time);
      if (!clock) return;
      var ts = Date.parse(raw.time);
      var k = clock + '|' + raw.song;
      var known = byKey[k];
      if (known) { if (!isNaN(ts)) known.ts = ts; return; }
      var rec = { k: k, time: clock, song: raw.song, img: raw.img || '', ts: isNaN(ts) ? 0 : ts };
      store.push(rec);
      byKey[k] = rec;
    });
    store = store.sort(function (a, b) { return b.ts - a.ts; }).slice(0, MAX_ITEMS);
    saveStore(store);
    renderHistory(store);
  }

  function loadArchive() {
    fetch('assets/history.json', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(applyArchive)
      .catch(function () { /* архива ещё нет — работаем на данных станции */ });
  }

  loadArchive();
  archiveTimer = setInterval(loadArchive, 10 * 60 * 1000);

  function poll() {
    fetch(STATUS + '?_=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(applyStatus)
      .catch(function () { /* станция недоступна — оставляем то, что есть */ });
  }

  poll();
  var timer = null;

  function schedule() {
    if (timer) clearInterval(timer);
    timer = setInterval(poll, document.visibilityState === 'hidden' ? POLL_BG_MS : POLL_MS);
  }
  schedule();

  // в свёрнутой вкладке опрашиваем реже (раз в минуту), чтобы история не рвалась,
  // а при возврате — сразу обновляем и перерисовываем список
  document.addEventListener('visibilitychange', function () {
    schedule();
    if (document.visibilityState === 'visible') {
      poll();
      renderHistory(loadStore());
    }
  });
  window.addEventListener('pageshow', poll);
  window.addEventListener('online', poll);
  applyVolume(volume);

  /* ---------- мелочи интерфейса ---------- */
  var burger = el('wf-burger');
  var menu = el('wf-menu');
  if (burger && menu) {
    burger.addEventListener('click', function () { menu.classList.toggle('hidden'); });
  }

  var observer = new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      if (entry.isIntersecting) { entry.target.classList.add('is-visible'); observer.unobserve(entry.target); }
    });
  }, { rootMargin: '0px 0px -10% 0px' });
  document.querySelectorAll('.reveal').forEach(function (node) { observer.observe(node); });

  /* подсказка «нажмите на обложку, чтобы послушать» */
  document.querySelectorAll('[data-preview-btn]').forEach(function (btn) {
    btn.addEventListener('mouseenter', function () { document.body.classList.add('is-hover-track'); });
  });
})();
