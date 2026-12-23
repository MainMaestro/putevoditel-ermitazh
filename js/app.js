/* =========================================================
   Интерактивный путеводитель по Государственному Эрмитажу
   Логика приложения: хранилище, аудиогид, карта, маршруты, викторина
   ========================================================= */
(() => {
  'use strict';

  const D = window.HERMITAGE;
  const app = document.getElementById('app');
  if (!D) { app.textContent = 'Файл данных js/data.js не загружен.'; return; }

  /* ---------- Утилиты ---------- */
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const stopById = id => D.stops.find(s => s.id === id) || null;
  const stopIndex = id => D.stops.findIndex(s => s.id === id);
  const buildingName = key => D.buildings[key] || key;
  const placeLabel = s => s.hall === buildingName(s.building) ? s.hall : `${s.hall} · ${buildingName(s.building)}`;
  const routeById = id => D.routes.find(r => r.id === id) || null;
  const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const estimateMinutes = stop => Math.max(1, Math.round(stop.text.join(' ').length / 520));

  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('is-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('is-show'), 2200);
  }

  /* ---------- Хранилище (localStorage) ---------- */
  const Store = {
    KEY: 'hermitage-guide.v1',
    state: { version: 1, visited: [], quizBest: null, lastStop: null },
    available: true,
    load() {
      try {
        const raw = localStorage.getItem(this.KEY);
        if (raw) {
          const p = JSON.parse(raw);
          if (p && Array.isArray(p.visited)) this.state = { ...this.state, ...p };
        }
      } catch (e) { this.available = false; }
    },
    save() {
      try { localStorage.setItem(this.KEY, JSON.stringify(this.state)); }
      catch (e) { this.available = false; }
    },
    isVisited(id) { return this.state.visited.includes(id); },
    toggle(id) {
      const i = this.state.visited.indexOf(id);
      if (i >= 0) this.state.visited.splice(i, 1); else this.state.visited.push(id);
      this.save();
      return i < 0;
    },
    count() { return this.state.visited.filter(id => stopById(id)).length; },
    setQuizBest(score) {
      const b = this.state.quizBest;
      if (!b || score.correct > b.correct) {
        this.state.quizBest = { ...score, date: new Date().toISOString().slice(0, 10) };
        this.save();
        return true;
      }
      return false;
    },
    reset() { this.state = { version: 1, visited: [], quizBest: null, lastStop: null }; this.save(); }
  };

  /* ---------- Аудиогид: готовые записи MP3, резерв — синтез речи (Web Speech API) ---------- */
  const fmtTime = sec => {
    if (!isFinite(sec) || sec < 0) return '0:00';
    sec = Math.round(sec);
    return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
  };

  const fmtDur = sec => {
    sec = Math.round(sec);
    if (sec < 60) return sec + ' с';
    const m = Math.floor(sec / 60), s = sec % 60;
    return m + ' мин' + (s ? ' ' + s + ' с' : '');
  };

  const Audio = {
    supported: 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window,
    voices: [],
    voice: null,
    rate: 1,
    session: null,       // { stopId, title, paragraphs, index, state: 'playing' | 'paused', mode: 'file' | 'tts', el }
    keepAlive: null,
    noFile: new Set(),   // остановки, для которых звукозапись не найдена
    _last: null,         // последний подсвеченный абзац (чтобы не прокручивать повторно)

    src(stopId, i) { return 'audio/' + stopId + '-' + (i + 1) + '.mp3'; },
    hasFiles(stopId) { return !this.noFile.has(stopId); },

    init() {
      if (!this.supported) return;
      const pick = () => {
        this.voices = speechSynthesis.getVoices().filter(v => /^ru/i.test(v.lang));
        // Приоритет голосов синтеза речи: «натуральные» голосы Edge, Google, затем системные
        const prefs = ['Natural', 'Google русский', 'Milena', 'Svetlana', 'Irina', 'Dmitry', 'Yuri', 'Russian'];
        this.voice = null;
        for (const p of prefs) {
          this.voice = this.voices.find(v => v.name.includes(p));
          if (this.voice) break;
        }
        if (!this.voice) this.voice = this.voices[0] || null;
      };
      pick();
      speechSynthesis.addEventListener('voiceschanged', pick);
    },

    start(stop, fromIndex = 0) {
      if (!this.supported) { toast('Браузер не поддерживает воспроизведение речи'); return; }
      this.stop();
      this.session = {
        stopId: stop.id, title: stop.title, paragraphs: stop.text.slice(), index: fromIndex, state: 'playing',
        mode: this.hasFiles(stop.id) ? 'file' : 'tts', el: null
      };
      this.play(fromIndex);
    },

    play(i) {
      const s = this.session;
      if (!s) return;
      s.index = i;
      if (s.mode === 'file') this.playFile(i); else this.speak(i);
    },

    // Готовая запись: один файл на абзац, поэтому подсветка и переходы те же, что при синтезе речи
    playFile(i) {
      const s = this.session;
      let el;
      try { el = new window.Audio(this.src(s.stopId, i)); }   // window.Audio — конструктор браузера, не этот модуль
      catch (e) { return this.useSpeech(i); }
      el.preload = 'auto';
      el.playbackRate = this.rate;
      s.el = el;
      el.addEventListener('loadedmetadata', () => this.emit());
      el.addEventListener('timeupdate', () => this.emit());
      el.addEventListener('ended', () => {
        if (this.session !== s || s.state !== 'playing') return;
        if (i + 1 < s.paragraphs.length) this.play(i + 1); else this.finish();
      });
      el.addEventListener('error', () => { if (this.session === s) this.useSpeech(i); });
      try { el.play().catch(err => { if (!err || err.name !== 'AbortError') { if (this.session === s) this.useSpeech(i); } }); }
      catch (e) { return this.useSpeech(i); }
      this.emit();
    },

    // Записи нет — ту же остановку озвучивает браузер
    useSpeech(i) {
      const s = this.session;
      if (!s) return;
      if (s.el) { try { s.el.pause(); s.el.removeAttribute('src'); s.el.load(); } catch (e) { /* элемент уже освобождён */ } }
      this.noFile.add(s.stopId);
      s.mode = 'tts';
      s.el = null;
      if (s.state === 'playing') this.speak(i); else this.emit();
    },

    speak(i) {
      const s = this.session;
      if (!s) return;
      s.index = i;
      const u = new SpeechSynthesisUtterance(s.paragraphs[i]);
      u.lang = 'ru-RU';
      if (this.voice) u.voice = this.voice;
      u.rate = this.rate;
      u.onend = () => {
        if (this.session !== s || s.state !== 'playing') return;
        if (i + 1 < s.paragraphs.length) this.play(i + 1); else this.finish();
      };
      u.onerror = e => {
        if (e.error === 'interrupted' || e.error === 'canceled') return;
        if (this.session === s) this.finish();
      };
      speechSynthesis.speak(u);
      this.emit();
      // Обходное решение: Chrome обрывает длинные фразы через ~15 с без pause/resume
      clearInterval(this.keepAlive);
      this.keepAlive = setInterval(() => {
        if (speechSynthesis.speaking) { speechSynthesis.pause(); speechSynthesis.resume(); }
      }, 12000);
    },

    pause() {
      const s = this.session;
      if (!s || s.state !== 'playing') return;
      s.state = 'paused';
      clearInterval(this.keepAlive);
      if (s.el) s.el.pause(); else speechSynthesis.cancel();
      this.emit();
    },

    resume() {
      const s = this.session;
      if (!s || s.state !== 'paused') return;
      s.state = 'playing';
      if (s.mode === 'file' && s.el) s.el.play().catch(() => this.speak(s.index));
      else this.speak(s.index);
    },

    toggle() {
      const s = this.session;
      if (!s) return;
      s.state === 'playing' ? this.pause() : this.resume();
    },

    stop() {
      clearInterval(this.keepAlive);
      const s = this.session;
      if (s && s.el) { try { s.el.pause(); s.el.removeAttribute('src'); s.el.load(); } catch (e) { /* элемент уже освобождён */ } }
      if (this.supported) speechSynthesis.cancel();
      this.session = null;
      this.emit();
    },

    finish() {
      clearInterval(this.keepAlive);
      this.session = null;
      this.emit();
      toast('Аудиогид завершён');
    },

    // Синхронизация плеера, подсветки абзаца и панели аудиогида с текущим состоянием
    emit() {
      const player = $('#player');
      if (!player) return;
      const s = this.session;
      if (!s) {
        if (!player.hidden) {
          player.hidden = true;
          $$('.stop-text p').forEach(p => p.classList.remove('is-speaking'));
        }
        this.renderPanel();
        return;
      }
      player.hidden = false;
      const play = $('#audio-play');
      const n = s.paragraphs.length;
      const onPage = !!play && play.dataset.id === s.stopId;
      const file = s.mode === 'file' && !!s.el;
      const known = file && isFinite(s.el.duration) && s.el.duration > 0;
      $('#player-title').textContent = s.title;
      $('#player-sub').textContent = 'Фрагмент ' + (s.index + 1) + ' из ' + n +
        (known ? ' · ' + fmtTime(s.el.currentTime) + ' / ' + fmtTime(s.el.duration) : s.mode === 'tts' ? ' · синтез речи' : '');
      $('#player-fill').style.width = known
        ? (100 * s.el.currentTime / s.el.duration).toFixed(1) + '%'
        : (100 * s.index / n) + '%';
      $('#player-toggle').textContent = s.state === 'playing' ? '❚❚' : '▶';
      $('#player-toggle').setAttribute('aria-label', s.state === 'playing' ? 'Пауза' : 'Продолжить');
      if (onPage) {
        play.textContent = s.state === 'paused' ? '▶ Продолжить' : '▶ Слушать';
        $('#voice-field').hidden = s.mode === 'file';
        $('#audio-note').textContent = s.mode === 'file'
          ? 'Идёт записанный аудиогид (нейроголос).'
          : 'Запись недоступна — текст озвучивает браузер.';
        const status = $('#audio-status');
        status.textContent = s.state !== 'playing'
          ? 'Пауза · фрагмент ' + (s.index + 1) + ' из ' + n
          : known ? 'Идёт воспроизведение · ' + fmtTime(s.el.currentTime) + ' / ' + fmtTime(s.el.duration)
                  : 'Идёт воспроизведение · фрагмент ' + (s.index + 1) + ' из ' + n;
      }
      $$('.stop-text p').forEach((p, k) => p.classList.toggle('is-speaking', onPage && k === s.index && s.state === 'playing'));
      const cur = onPage ? $('.stop-text .is-speaking') : null;
      if (cur && cur !== this._last) cur.scrollIntoView({ block: 'center', behavior: reduceMotion() ? 'auto' : 'smooth' });
      this._last = cur;
    },

    // Панель аудиогида на странице остановки в спокойном состоянии
    renderPanel() {
      const play = $('#audio-play');
      if (!play || (this.session && this.session.stopId === play.dataset.id)) return;
      const s = stopById(play.dataset.id);
      play.textContent = '▶ Слушать';
      if (this.hasFiles(s.id)) {
        // Записи читают около 770 знаков в минуту (измерено по готовым файлам)
        $('#audio-status').textContent = 'Запись · ≈ ' + fmtDur(s.text.join(' ').length * 60 / 770) + ' · ' + s.text.length + ' фрагмента';
        $('#voice-field').hidden = true;
        $('#audio-note').textContent = 'Профессиональная запись голоса. Если файл недоступен, включится синтез речи браузера.';
      } else {
        $('#audio-status').textContent = 'Синтез речи браузера · ≈ ' + estimateMinutes(s) + ' мин';
        $('#voice-field').hidden = false;
        $('#audio-note').textContent = 'Запись для этой остановки не найдена — текст озвучивает браузер.';
      }
    },

    populateVoices() {
      const sel = $('#voice-select');
      if (!sel) return;
      if (!this.supported) { sel.innerHTML = '<option>Недоступно</option>'; return; }
      if (!this.voices.length) { sel.innerHTML = '<option>Русский голос не найден</option>'; return; }
      sel.innerHTML = this.voices.map((v, i) => `<option value="${i}" ${v === this.voice ? 'selected' : ''}>${esc(v.name)}</option>`).join('');
    }
  };

  /* ---------- Карта-схема (SVG) ---------- */
  const Plan = {
    lengths: [],
    stopLen: {},
    total: 0,
    prepare() {
      const w = D.plan.waypoints;
      let L = 0;
      this.lengths = [0];
      this.stopLen = {};
      w.forEach((p, i) => {
        if (i) L += Math.hypot(p[0] - w[i - 1][0], p[1] - w[i - 1][1]);
        this.lengths.push(L);
        if (p[2]) this.stopLen[p[2]] = L;
      });
      this.total = L;
    },
    d() { return 'M' + D.plan.waypoints.map(p => `${p[0]} ${p[1]}`).join(' L'); },
    pos(id) {
      const p = D.plan.waypoints.find(w => w[2] === id);
      return p ? [p[0], p[1]] : [0, 0];
    },
    area(a) {
      if (a.type === 'room') {
        const s = stopById(a.stopId);
        const cls = ['room', Store.isVisited(a.stopId) && 'is-visited'].filter(Boolean).join(' ');
        const lines = a.name.split('|').map((t, k) => `<text class="room__label" x="${a.x + 10}" y="${a.y + a.h - 24 + k * 15}">${esc(t)}</text>`).join('');
        return `<g data-action="open-stop" data-id="${a.stopId}">
          <rect class="${cls}" x="${a.x}" y="${a.y}" width="${a.w}" height="${a.h}" rx="8"/>
          <text class="room__num" x="${a.x + 10}" y="${a.y + 22}">${esc(s.hall.split(',')[0])}</text>${lines}</g>`;
      }
      if (a.type === 'arch') {
        return `<path class="arch" d="M${a.x - 28} ${a.y} v42 a28 28 0 0 1 56 0 v-42" fill="var(--bg)" stroke="#c9b482" stroke-width="2"/>`;
      }
      const label = a.label ? `<text class="area-label" x="${a.lx ?? a.x + 10}" y="${a.ly ?? a.y - 6}">${esc(a.label)}</text>` : '';
      return `<g><rect class="${a.cls || a.type}" x="${a.x}" y="${a.y}" width="${a.w}" height="${a.h}" rx="10"/>${label}</g>`;
    },
    render({ currentId = null, routeId = null, walkerAt = null } = {}) {
      const p = D.plan;
      const routeStops = routeId ? (routeById(routeId)?.stops || []) : null;
      const areas = p.areas.map(a => this.area(a)).join('');
      const d = this.d();
      const markers = D.stops.map(s => {
        const [x, y] = this.pos(s.id);
        const dim = routeStops && !routeStops.includes(s.id);
        const cls = ['marker', Store.isVisited(s.id) && 'is-visited', s.id === currentId && 'is-current', dim && 'is-dim'].filter(Boolean).join(' ');
        return `<g class="${cls}" data-action="open-stop" data-id="${s.id}" transform="translate(${x} ${y})" tabindex="0" role="button" aria-label="Остановка ${s.num}: ${esc(s.title)}">
          <title>${esc(s.title)}</title>${s.id === currentId ? '<circle class="ring" r="16"/>' : ''}<circle class="dot" r="14"/><text>${s.num}</text></g>`;
      }).join('');
      const [wx, wy] = walkerAt ? this.pos(walkerAt) : [-50, -50];
      return `<svg class="plan" viewBox="0 0 ${p.width} ${p.height}" role="img" aria-label="Схема маршрута по Государственному Эрмитажу">
        <rect width="${p.width}" height="${p.height}" fill="var(--bg-elev)"/>
        ${areas}
        <path class="route--glow" d="${d}"/><path class="route" d="${d}"/>
        <circle class="walker" id="walker" r="7" cx="${wx}" cy="${wy}" ${walkerAt ? '' : 'visibility="hidden"'}/>
        ${markers}</svg>`;
    },
    // Плавное перемещение «пешехода» по маршруту от одной остановки до другой
    animateWalker(fromId, toId, root) {
      const svg = root.querySelector('svg.plan');
      if (!svg) return;
      const path = svg.querySelector('path.route');
      const walker = svg.querySelector('#walker');
      if (!path || !walker) return;
      const L0 = this.stopLen[fromId] ?? 0, L1 = this.stopLen[toId] ?? 0;
      walker.setAttribute('visibility', 'visible');
      if (reduceMotion() || L0 === L1) {
        const pt = path.getPointAtLength(L1);
        walker.setAttribute('cx', pt.x); walker.setAttribute('cy', pt.y);
        return;
      }
      const dur = Math.min(1600, 300 + Math.abs(L1 - L0) * 2);
      const t0 = performance.now();
      const step = now => {
        if (!walker.isConnected) return;
        const t = Math.min(1, (now - t0) / dur);
        const e = t < .5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
        const pt = path.getPointAtLength(L0 + (L1 - L0) * e);
        walker.setAttribute('cx', pt.x); walker.setAttribute('cy', pt.y);
        if (t < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }
  };

  /* ---------- Общие фрагменты ---------- */
  function tagsHtml(tags, gold) {
    return `<div class="tags">${tags.map(t => `<span class="tag ${gold ? 'tag--gold' : ''}">${esc(t)}</span>`).join('')}</div>`;
  }
  function stopCard(s, level) {
    const H = level || 'h3';
    const visited = Store.isVisited(s.id);
    return `<article class="card">
      <a class="card__media" href="#/stop/${s.id}"><img src="${s.image}" alt="${esc(s.imageAlt)}" loading="lazy"></a>
      <div class="card__body">
        <div class="card__kicker">Остановка ${s.num} · ${esc(s.hall)}</div>
        <${H} class="card__title"><a href="#/stop/${s.id}">${esc(s.title)}</a></${H}>
        <p class="card__text">${esc(s.lead)}</p>
        <div class="card__foot"><span>${esc(buildingName(s.building))}</span>${visited ? '<span class="tick">Изучено</span>' : `<span>≈ ${s.minutes} мин</span>`}</div>
      </div></article>`;
  }
  function routeCard(r) {
    return `<article class="card card--route">
      <div class="card__body">
        <div class="card__num">${r.stops.length}</div>
        <div class="card__kicker">${esc(r.kicker)}</div>
        <h3 class="card__title">${esc(r.name)}</h3>
        <p class="card__text">${esc(r.description)}</p>
        <div class="card__foot"><span>≈ ${r.minutes} мин</span><a class="btn btn--ghost btn--sm" href="#/map/${r.id}">Показать на карте</a></div>
      </div></article>`;
  }
  function stopListItems(currentId, routeId) {
    const routeStops = routeId ? (routeById(routeId)?.stops || []) : null;
    return D.stops.map(s => {
      const dim = routeStops && !routeStops.includes(s.id);
      return `<li class="${Store.isVisited(s.id) ? 'is-visited' : ''} ${dim ? 'is-dim' : ''}">
        <a href="#/stop/${s.id}" class="${s.id === currentId ? 'is-current' : ''}">
          <span class="stop-list__num">${s.num}</span>
          <span><span class="stop-list__title">${esc(s.title)}</span><br><span class="stop-list__hall">${esc(placeLabel(s))}</span></span>
          <span class="stop-list__mins">${s.minutes} мин</span></a></li>`;
    }).join('');
  }

  /* ---------- Экраны ---------- */
  const filter = { tag: null, building: null, q: '' };
  let Q = null; // состояние викторины

  const Views = {
    home() {
      const m = D.meta;
      const totalMinutes = D.stops.reduce((a, s) => a + s.minutes, 0);
      const last = Store.state.lastStop && stopById(Store.state.lastStop);
      const features = [
        ['Карта-схема', 'Десять остановок на одной схеме: маршрут подсвечен, изученные места отмечены, «пешеход» движется по пути.', 'map'],
        ['Аудиогид', 'Текст каждой остановки озвучивается синтезом речи. Управляйте темпом, голосом и паузой — глаза свободны, чтобы смотреть вокруг.', 'audio'],
        ['Викторина и прогресс', 'Проверьте, что запомнили. Отметки и лучший результат сохраняются в браузере между визитами.', 'quiz']
      ];
      const icons = {
        map: '<svg viewBox="0 0 24 24"><path d="M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2zM9 4v14M15 6v14"/></svg>',
        audio: '<svg viewBox="0 0 24 24"><path d="M4 10v4h4l5 4V6L8 10zM16 9a4 4 0 0 1 0 6M18.5 6.5a7.5 7.5 0 0 1 0 11"/></svg>',
        quiz: '<svg viewBox="0 0 24 24"><path d="M9 11l3 3 8-8M20 12v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9"/></svg>'
      };
      return { html: `
        <section class="hero"><div class="hero__inner">
          <div>
            <div class="hero__eyebrow">${esc(m.city)} · ${esc(m.eyebrow)}</div>
            <h1>${esc(m.heroTitle)}</h1>
            <p class="hero__lead">${esc(m.heroLead)}</p>
            <div class="hero__actions">
              <a class="btn btn--primary" href="#/map">Открыть карту маршрута</a>
              <a class="btn btn--ghost" href="#/stop/${D.stops[0].id}">Начать с первой остановки</a>
              <a class="btn btn--ghost" href="#/quiz">Викторина</a>
            </div>
          </div>
          <div>
            <figure class="hero__art" style="margin:0"><img src="${m.hero}" alt="${esc(m.heroAlt)}"></figure>
            <p class="hero__caption">${D.stops.length} остановок · ≈ ${totalMinutes} минут · ${D.routes.length} готовых маршрута${last ? ` · <a href="#/stop/${last.id}" style="color:#fff">продолжить с «${esc(last.title)}»</a>` : ''}</p>
          </div>
        </div></section>

        <div class="wrap"><div class="facts">${m.facts.map(f => `<div class="fact"><div class="fact__num">${esc(f.num)}</div><div class="fact__label">${esc(f.label)}</div></div>`).join('')}</div></div>

        <section class="section wrap">
          <div class="section__head">
            <div><h2>Маршруты</h2><p class="section__lead">Один и тот же маршрут можно пройти по-разному: выберите глубину осмотра — карта покажет только нужные остановки.</p></div>
            <a class="btn btn--soft btn--sm" href="#/stops">Все остановки</a>
          </div>
          <div class="grid grid--3">${D.routes.map(routeCard).join('')}</div>
        </section>

        <section class="section wrap" style="padding-top:0">
          <div class="section__head"><h2>Главные остановки</h2><a class="btn btn--soft btn--sm" href="#/map">На карту</a></div>
          <div class="grid grid--4">${D.stops.filter(s => s.featured).map(s => stopCard(s)).join('')}</div>
        </section>

        <section class="section wrap" style="padding-top:0">
          <h2>Как устроен путеводитель</h2>
          <div class="grid grid--3">${features.map(([t, d, k]) => `<div class="card card--feature"><div class="ico">${icons[k]}</div><h3>${t}</h3><p class="card__text" style="font-size:15px">${d}</p></div>`).join('')}</div>
        </section>` };
    },

    map(rest) {
      const routeId = rest[0] && routeById(rest[0]) ? rest[0] : null;
      const currentId = Store.state.lastStop;
      const route = routeId ? routeById(routeId) : null;
      const shown = route ? route.stops.length : D.stops.length;
      return {
        html: `
        <section class="section wrap">
          <div class="section__head">
            <div><h1 class="page-title">Карта маршрута</h1>
            <p class="section__lead">Нажмите на остановку или зал на схеме, чтобы открыть описание и аудиогид. ${route ? `Показан маршрут «${esc(route.name)}»: ${shown} остановок, ≈ ${route.minutes} мин.` : `Показаны все ${shown} остановок.`}</p></div>
          </div>
          <div class="toolbar">
            <button class="chip ${!routeId ? 'is-active' : ''}" data-action="filter-route">Все остановки</button>
            ${D.routes.map(r => `<button class="chip ${routeId === r.id ? 'is-active' : ''}" data-action="filter-route" data-route="${r.id}">${esc(r.name)} · ${r.minutes} мин</button>`).join('')}
          </div>
          <div class="map-layout">
            <div>
              <div class="plan-wrap" id="plan-wrap">${Plan.render({ currentId, routeId, walkerAt: currentId })}</div>
              <p class="plan-note">Схема условная: показан порядок осмотра, а не реальные расстояния.</p>
            </div>
            <ol class="stop-list">${stopListItems(currentId, routeId)}</ol>
          </div>
        </section>`,
        after() { if (currentId) Plan.animateWalker(currentId, currentId, $('#plan-wrap')); }
      };
    },

    stops() {
      const tags = [...new Set(D.stops.flatMap(s => s.tags))].sort();
      return {
        html: `
        <section class="section wrap">
          <div class="section__head"><div><h1 class="page-title">Остановки маршрута</h1><p class="section__lead">${D.stops.length} остановок — от Дворцовой площади до здания Главного штаба. Отфильтруйте по теме или зданию.</p></div></div>
          <div class="toolbar">
            <button class="chip ${!filter.tag ? 'is-active' : ''}" data-action="filter-tag">Все темы</button>
            ${tags.map(t => `<button class="chip ${filter.tag === t ? 'is-active' : ''}" data-action="filter-tag" data-tag="${esc(t)}">${esc(t)}</button>`).join('')}
            ${Object.entries(D.buildings).map(([k, v]) => `<button class="chip ${filter.building === k ? 'is-active' : ''}" data-action="filter-building" data-building="${k}">${esc(v)}</button>`).join('')}
            <input class="toolbar__search" id="stop-search" type="search" placeholder="Поиск по названию и тексту" value="${esc(filter.q)}" aria-label="Поиск по остановкам">
          </div>
          <div class="grid grid--3" id="stops-grid"></div>
        </section>`,
        after() { renderStopsGrid(); }
      };
    },

    stop(rest) {
      const s = stopById(rest[0]);
      if (!s) return Views.notFound();
      const i = stopIndex(s.id), prev = D.stops[i - 1], next = D.stops[i + 1];
      Store.state.lastStop = s.id;
      Store.save();
      const visited = Store.isVisited(s.id);
      return {
        html: `
        <article class="wrap" style="padding-top:20px">
          <nav class="crumbs" aria-label="Хлебные крошки"><a href="#/">Главная</a><span><a href="#/stops">Остановки</a></span><span>${esc(s.title)}</span></nav>
          <header class="stop-head">
            <figure class="stop-hero" style="margin:0"><img src="${s.image}" alt="${esc(s.imageAlt)}"><div class="stop-hero__badge">Остановка ${s.num} из ${D.stops.length}</div></figure>
            <div class="stop-head__text">
              <div class="card__kicker">${esc(s.kicker)}</div>
              <h1>${esc(s.title)}</h1>
              <p class="stop-head__sub">${esc(s.lead)}</p>
              <p class="stop-head__place">${esc(buildingName(s.building))} · ${esc(s.hall)}</p>
              ${tagsHtml(s.tags, true)}
            </div>
          </header>
          <div class="stop-layout">
            <aside class="stop-side">
              <div class="panel audio">
                <h2 class="panel__title">Аудиогид</h2>
                <div class="audio__row">
                  <button class="btn btn--primary" data-action="audio-play" data-id="${s.id}" id="audio-play">▶ Слушать</button>
                  <button class="btn btn--icon" data-action="audio-pause" aria-label="Пауза">❚❚</button>
                  <button class="btn btn--icon" data-action="audio-stop" aria-label="Остановить">■</button>
                </div>
                <span class="audio__status" id="audio-status"></span>
                <label id="voice-field">Голос<select id="voice-select"></select></label>
                <p class="audio__note" id="audio-note"></p>
                ${Audio.supported ? '' : '<p class="audio__warn">Браузер не поддерживает воспроизведение речи — текст доступен для чтения.</p>'}
              </div>
              <div class="panel">
                <h2 class="panel__title">Остановка</h2>
                <dl class="meta">
                  <dt>Здание</dt><dd>${esc(buildingName(s.building))}</dd>
                  <dt>Зал</dt><dd>${esc(s.hall)}</dd>
                  <dt>Эпоха</dt><dd>${esc(s.era)}</dd>
                  <dt>Осмотр</dt><dd>≈ ${s.minutes} мин</dd>
                </dl>
              </div>
              <div class="panel"><h2 class="panel__title">Где я</h2><div id="mini-plan">${Plan.render({ currentId: s.id, walkerAt: s.id })}</div></div>
              <button class="btn ${visited ? 'is-done' : 'btn--gold'}" data-action="visit" data-id="${s.id}" id="visit-btn">${visited ? '✓ Изучено' : 'Отметить изученным'}</button>
            </aside>
            <div>
              <div class="stop-text" id="stop-text">${s.text.map((p, k) => `<p data-p="${k}">${esc(p)}</p>`).join('')}</div>
              ${s.fact ? `<details class="fact-box"><summary>Интересный факт</summary><p>${esc(s.fact)}</p></details>` : ''}
              <nav class="pager" aria-label="Соседние остановки">
                ${prev ? `<a class="btn btn--soft" href="#/stop/${prev.id}">← <span><small>Предыдущая</small>${esc(prev.title)}</span></a>` : '<span></span>'}
                ${next ? `<a class="btn btn--soft" href="#/stop/${next.id}"><span style="text-align:right"><small>Следующая</small>${esc(next.title)}</span> →</a>` : '<a class="btn btn--gold" href="#/quiz">Пройти викторину →</a>'}
              </nav>
            </div>
          </div>
        </article>`,
        after() {
          Audio.emit();
          Audio.populateVoices();
          Audio.renderPanel();
          if (prev) Plan.animateWalker(prev.id, s.id, $('#mini-plan'));
        }
      };
    },

    quiz() {
      if (!Q) Q = newQuiz();
      return { html: `<section class="section wrap">
        <div class="section__head"><div><h1 class="page-title">Викторина</h1><p class="section__lead">Десять вопросов по остановкам маршрута. Выберите ответ — сразу появится пояснение.</p></div></div>
        <div class="quiz" id="quiz">${quizHtml()}</div></section>` };
    },

    info() {
      const m = D.meta;
      const best = Store.state.quizBest;
      return {
        html: `
        <section class="section wrap">
          <h1>Информация</h1>
          <div class="info-grid">
            <div class="panel"><h2 class="panel__title">Как добраться</h2>
              <dl class="kv">
                <dt>Адрес</dt><dd>${esc(m.address)}</dd>
                <dt>Метро</dt><dd>${esc(m.metro)}</dd>
                <dt>Сайт</dt><dd><a href="${m.site}" target="_blank" rel="noopener">${esc(m.site.replace(/^https?:\/\//, ''))}</a></dd>
                <dt>Кассы</dt><dd>${esc(m.tickets)}</dd>
              </dl>
            </div>
            <div class="panel"><h2 class="panel__title">Перед визитом</h2><ul style="margin:0;padding-left:18px">${m.tips.map(t => `<li style="margin-bottom:6px">${esc(t)}</li>`).join('')}</ul></div>
            <div class="panel"><h2 class="panel__title">Настройки</h2>
              <div class="settings"><div><strong>Тёмная тема</strong><div style="color:var(--ink-soft);font-size:14px">Для чтения в затемнённых залах</div></div><button class="btn btn--soft btn--sm" data-action="toggle-theme">Переключить</button></div>
              <div class="settings"><div><strong>Прогресс</strong><div style="color:var(--ink-soft);font-size:14px">Изучено ${Store.count()} из ${D.stops.length}${best ? ` · лучший результат викторины ${best.correct} из ${best.total} (${best.date})` : ''}</div></div><button class="btn btn--soft btn--sm" data-action="reset-progress">Сбросить</button></div>
              <p style="font-size:13px;color:var(--ink-soft);margin:12px 0 0">${Store.available ? 'Данные хранятся только в этом браузере (localStorage).' : 'Хранилище браузера недоступно — прогресс не сохраняется.'}</p>
            </div>
            <div class="panel"><h2 class="panel__title">О проекте</h2><p style="margin:0">${m.about}</p></div>
          </div>
        </section>`
      };
    },

    notFound() {
      return { html: `<section class="section wrap"><h1>Страница не найдена</h1><p>Такой остановки нет в маршруте.</p><p><a class="btn btn--primary" href="#/">На главную</a> <a class="btn btn--ghost" href="#/map">К карте</a></p></section>` };
    }
  };

  /* ---------- Список остановок с фильтрами ---------- */
  function renderStopsGrid() {
    const grid = $('#stops-grid');
    if (!grid) return;
    const q = filter.q.trim().toLowerCase();
    const list = D.stops.filter(s =>
      (!filter.tag || s.tags.includes(filter.tag)) &&
      (!filter.building || s.building === filter.building) &&
      (!q || (s.title + ' ' + s.lead + ' ' + s.text.join(' ')).toLowerCase().includes(q)));
    grid.innerHTML = list.length ? list.map(s => stopCard(s, 'h2')).join('') : '<div class="empty" style="grid-column:1/-1">По запросу ничего не найдено. Измените фильтры.</div>';
    $$('.toolbar .chip').forEach(c => {
      c.classList.toggle('is-active', (c.dataset.tag || null) === filter.tag && (c.dataset.building || null) === filter.building);
    });
  }

  /* ---------- Викторина ---------- */
  function newQuiz() { return { i: 0, answers: [], answered: false }; }
  function quizHtml() {
    const total = D.quiz.length;
    const score = Q.answers.filter(a => a.correct).length;
    if (Q.i >= total) {
      const isBest = Store.setQuizBest({ correct: score, total });
      const pct = score / total;
      const msg = pct === 1 ? 'Идеально! Вы готовы к экскурсии.' : pct >= .7 ? 'Отличный результат — большинство секретов Эрмитажа вы разгадали.' : pct >= .4 ? 'Неплохо. Пройдите маршрут ещё раз и возвращайтесь.' : 'Самое время открыть карту и послушать остановки.';
      return `<div class="card result"><div class="result__score">${score} / ${total}</div><p class="result__msg">${msg}</p><p class="result__best">${isBest ? 'Новый лучший результат сохранён.' : Store.state.quizBest ? `Лучший результат: ${Store.state.quizBest.correct} из ${Store.state.quizBest.total}.` : ''}</p>
        <div style="display:flex;gap:12px;justify-content:center;flex-wrap:wrap"><button class="btn btn--primary" data-action="quiz-restart">Пройти ещё раз</button><a class="btn btn--ghost" href="#/map">К карте</a></div></div>`;
    }
    const q = D.quiz[Q.i];
    const s = q.stop ? stopById(q.stop) : null;
    return `<div class="quiz__head"><span>Вопрос ${Q.i + 1} из ${total}</span><span>Баллы: ${score}</span></div>
      <div class="quiz__bar"><div style="width:${100 * Q.i / total}%"></div></div>
      ${s ? `<div class="quiz__img"><img src="${s.image}" alt="${esc(s.imageAlt)}"></div>` : ''}
      <h2 class="quiz__q">${esc(q.q)}</h2>
      <div class="quiz__opts">${q.options.map((o, k) => {
        const chosen = Q.answered && Q.answers[Q.i].picked === k;
        const right = Q.answered && k === q.correct;
        return `<button class="opt ${right ? 'is-correct' : ''} ${chosen && !right ? 'is-wrong' : ''}" data-action="quiz-answer" data-i="${k}" ${Q.answered ? 'disabled' : ''}>${esc(o)}${right ? '<span class="mark">✓</span>' : chosen ? '<span class="mark">✗</span>' : ''}</button>`;
      }).join('')}</div>
      ${Q.answered ? `<div class="quiz__explain"><strong>${Q.answers[Q.i].correct ? 'Верно.' : 'Неверно.'}</strong> ${esc(q.explain)}</div>
        <div class="quiz__actions"><span style="color:var(--ink-soft)">${s ? `Тема: ${esc(s.title)}` : ''}</span><button class="btn btn--primary" data-action="quiz-next">${Q.i + 1 < total ? 'Следующий вопрос →' : 'Показать результат'}</button></div>` : ''}`;
  }
  function renderQuiz() { const box = $('#quiz'); if (box) box.innerHTML = quizHtml(); }
  function quizAnswer(k) {
    if (!Q || Q.answered) return;
    const q = D.quiz[Q.i];
    Q.answers[Q.i] = { picked: k, correct: k === q.correct };
    Q.answered = true;
    renderQuiz();
  }
  function quizNext() {
    Q.i += 1; Q.answered = false;
    renderQuiz();
    if (Q.i >= D.quiz.length) updateProgress();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /* ---------- Маршрутизатор ---------- */
  function parseHash() {
    const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
    return { view: parts[0] || 'home', rest: parts.slice(1) };
  }
  const titles = { home: 'Главная', map: 'Карта маршрута', stops: 'Остановки', stop: 'Остановка', quiz: 'Викторина', info: 'Информация' };
  function render() {
    const { view, rest } = parseHash();
    const v = Views[view] ? view : 'home';
    if (v !== 'quiz') Q = null;
    const r = Views[v](rest);
    app.innerHTML = r.html;
    if (r.after) r.after();
    const navKey = v === 'stop' ? 'stops' : v;
    $$('.nav a').forEach(a => a.classList.toggle('is-active', a.dataset.nav === navKey));
    document.title = `${titles[v]} — Государственный Эрмитаж, путеводитель`;
    closeMenu();
    updateProgress();
    window.scrollTo(0, 0);
    app.focus({ preventScroll: true });
  }
  function closeMenu() {
    const nav = $('#nav'), t = $('#nav-toggle');
    nav.classList.remove('is-open');
    t.setAttribute('aria-expanded', 'false');
  }
  function updateProgress() {
    const n = Store.count(), total = D.stops.length, pct = n / total, c = 2 * Math.PI * 12;
    $('#progress-label').textContent = `${n} / ${total}`;
    $('#progress-ring').innerHTML = `<svg viewBox="0 0 28 28" width="28" height="28" aria-hidden="true">
      <circle cx="14" cy="14" r="12" fill="none" stroke="var(--line)" stroke-width="3"/>
      <circle cx="14" cy="14" r="12" fill="none" stroke="var(--gold)" stroke-width="3" stroke-linecap="round" stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${(c * (1 - pct)).toFixed(1)}" transform="rotate(-90 14 14)"/></svg>`;
  }
  function updateVisitUI(id) {
    const btn = $('#visit-btn');
    if (btn && btn.dataset.id === id) {
      const on = Store.isVisited(id);
      btn.className = `btn ${on ? 'is-done' : 'btn--gold'}`;
      btn.textContent = on ? '✓ Изучено' : 'Отметить изученным';
    }
    const mini = $('#mini-plan');
    if (mini) mini.innerHTML = Plan.render({ currentId: id, walkerAt: id });
  }

  /* ---------- Действия (делегирование событий) ---------- */
  const actions = {
    'open-stop': el => { location.hash = '#/stop/' + el.dataset.id; },
    'filter-route': el => { location.hash = el.dataset.route ? '#/map/' + el.dataset.route : '#/map'; },
    'filter-tag': el => { filter.tag = el.dataset.tag || null; filter.building = null; renderStopsGrid(); },
    'filter-building': el => { filter.building = el.dataset.building || null; filter.tag = null; renderStopsGrid(); },
    'visit': el => {
      const on = Store.toggle(el.dataset.id);
      updateVisitUI(el.dataset.id);
      updateProgress();
      toast(on ? 'Отметка «изучено» поставлена' : 'Отметка «изучено» снята');
    },
    'audio-play': el => {
      const s = stopById(el.dataset.id);
      if (Audio.session && Audio.session.stopId === s.id && Audio.session.state === 'paused') Audio.resume();
      else Audio.start(s);
    },
    'audio-pause': () => Audio.pause(),
    'audio-stop': () => Audio.stop(),
    'audio-toggle': () => Audio.toggle(),
    'quiz-answer': el => quizAnswer(+el.dataset.i),
    'quiz-next': () => quizNext(),
    'quiz-restart': () => { Q = newQuiz(); renderQuiz(); window.scrollTo(0, 0); },
    'toggle-theme': () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('hermitage-guide.theme', next); } catch (e) { /* нет доступа */ }
    },
    'reset-progress': () => { Store.reset(); Audio.stop(); updateProgress(); toast('Прогресс сброшен'); render(); }
  };

  document.addEventListener('click', e => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const fn = actions[el.dataset.action];
    if (fn) { e.preventDefault(); fn(el, e); }
  });
  document.addEventListener('keydown', e => {
    const t = e.target;
    if ((e.key === 'Enter' || e.key === ' ') && t.dataset && t.dataset.action && !/^(BUTTON|A)$/.test(t.tagName)) {
      e.preventDefault();
      actions[t.dataset.action] && actions[t.dataset.action](t, e);
    }
    // Стрелки ← → листают остановки, если фокус не в поле ввода
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) {
      const { view, rest } = parseHash();
      if (view !== 'stop') return;
      const i = stopIndex(rest[0]);
      const nb = D.stops[e.key === 'ArrowLeft' ? i - 1 : i + 1];
      if (nb) location.hash = '#/stop/' + nb.id;
    }
  });
  document.addEventListener('input', e => {
    if (e.target.id === 'stop-search') { filter.q = e.target.value; renderStopsGrid(); }
  });
  document.addEventListener('change', e => {
    if (e.target.id === 'player-rate') {
      Audio.rate = +e.target.value;
      const s = Audio.session;
      if (s && s.mode === 'file' && s.el) s.el.playbackRate = Audio.rate;   // запись: темп меняется на месте
      else if (s && s.state === 'playing') { speechSynthesis.cancel(); Audio.speak(s.index); }
    }
    if (e.target.id === 'voice-select') {
      Audio.voice = Audio.voices[+e.target.value] || null;
      const s = Audio.session;
      if (s && s.mode === 'tts' && s.state === 'playing') { speechSynthesis.cancel(); Audio.speak(s.index); }
    }
  });
  document.getElementById('nav-toggle').addEventListener('click', () => {
    const nav = $('#nav'), t = $('#nav-toggle');
    const open = nav.classList.toggle('is-open');
    t.setAttribute('aria-expanded', String(open));
    t.setAttribute('aria-label', open ? 'Закрыть меню' : 'Открыть меню');
  });
  window.addEventListener('hashchange', render);

  /* ---------- Запуск ---------- */
  Store.load();
  D.stops.forEach((s, i) => { s.num = i + 1; });
  try { const th = localStorage.getItem('hermitage-guide.theme'); if (th) document.documentElement.dataset.theme = th; } catch (e) { /* нет доступа */ }
  Plan.prepare();
  Audio.init();
  render();
})();
