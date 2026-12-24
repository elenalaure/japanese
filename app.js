(() => {
  'use strict';

  const STORAGE_KEY = 'japanese_app_state_v1';
  const WORDS_PER_DAY = 5;

  // --- DATE HELPERS (heure locale) ---
  function formatDateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function parseDateKey(key) {
    const [y, m, d] = key.split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  function addDays(key, days) {
    const dt = parseDateKey(key);
    dt.setDate(dt.getDate() + days);
    return formatDateKey(dt);
  }

  function diffDays(fromKey, toKey) {
    const a = parseDateKey(fromKey);
    const b = parseDateKey(toKey);
    return Math.round((b - a) / (1000 * 60 * 60 * 24));
  }

  function formatPrettyDate(key) {
    const dt = parseDateKey(key);
    return dt.toLocaleDateString('fr-FR', {
      weekday: 'long',
      day: 'numeric',
      month: 'long'
    });
  }

  // --- STATE MANAGEMENT ---
  function createInitialState() {
    return {
      lastAssignedDate: null,
      nextWordIndex: 0,
      todayWords: [],       // { wordId, originDate, isCarryOver, done }
      learnedIds: [],       // array of wordIds already learned
      completedDays: [],    // array of YYYY-MM-DD completed
      streak: 0,
      missedDaysNotice: 0,  // number of missed days added on latest sync
      settings: {
        reminderEnabled: true,
        reminderTime: '09:00',
        showRomaji: true,
        theme: 'light'
      },
      lastNotifiedDate: null,
      simulatedOffsetDays: 0
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return createInitialState();
      const parsed = JSON.parse(raw);
      const base = createInitialState();
      return {
        ...base,
        ...parsed,
        settings: { ...base.settings, ...(parsed.settings || {}) }
      };
    } catch {
      return createInitialState();
    }
  }

  let state = loadState();

  function saveState() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  function getActiveDateKey() {
    const now = new Date();
    if (state.simulatedOffsetDays) {
      now.setDate(now.getDate() + state.simulatedOffsetDays);
    }
    return formatDateKey(now);
  }

  function getWordById(id) {
    return JAPANESE_WORDS.find((w) => w.id === id);
  }

  function pickNextWords(count) {
    const picked = [];
    for (let i = 0; i < count; i++) {
      const idx = state.nextWordIndex % JAPANESE_WORDS.length;
      picked.push(JAPANESE_WORDS[idx]);
      state.nextWordIndex += 1;
    }
    return picked;
  }

  // --- LOGIQUE PRINCIPALE : 5 MOTS PAR JOUR + RATTRAPAGE DES JOURS LOUPÉS ---
  function syncDailyWords() {
    const today = getActiveDateKey();

    // Première ouverture de l'application
    if (!state.lastAssignedDate) {
      const words = pickNextWords(WORDS_PER_DAY);
      state.todayWords = words.map((w) => ({
        wordId: w.id,
        originDate: today,
        isCarryOver: false,
        done: false
      }));
      state.lastAssignedDate = today;
      state.missedDaysNotice = 0;
      saveState();
      return;
    }

    const elapsed = diffDays(state.lastAssignedDate, today);
    if (elapsed <= 0) {
      return; // Même journée
    }

    // Garder uniquement les mots non terminés des jours précédents en tant que rattrapage
    const unfinishedPrev = state.todayWords
      .filter((item) => !item.done)
      .map((item) => ({ ...item, isCarryOver: true }));

    // Vérifier la série (streak)
    const completedYesterday =
      elapsed === 1 &&
      unfinishedPrev.length === 0 &&
      state.completedDays.includes(state.lastAssignedDate);

    if (!completedYesterday) {
      state.streak = 0;
    }

    const newQueue = [...unfinishedPrev];
    let missedDaysCount = unfinishedPrev.length > 0 ? 1 : 0;

    // Pour chaque jour écoulé entre lastAssignedDate et aujourd'hui :
    // - Les jours strictement avant aujourd'hui sont des jours loupés -> +5 mots en rattrapage
    // - Aujourd'hui -> +5 mots du jour
    for (let d = 1; d <= elapsed; d++) {
      const dayDate = addDays(state.lastAssignedDate, d);
      const isMissedDay = d < elapsed;
      if (isMissedDay) missedDaysCount += 1;

      const batch = pickNextWords(WORDS_PER_DAY);
      batch.forEach((w) => {
        newQueue.push({
          wordId: w.id,
          originDate: dayDate,
          isCarryOver: isMissedDay,
          done: false
        });
      });
    }

    state.todayWords = newQueue;
    state.lastAssignedDate = today;
    state.missedDaysNotice = missedDaysCount;
    saveState();
  }

  // --- AUDIO (Web Speech API ja-JP) ---
  function speakJapanese(text) {
    if (!('speechSynthesis' in window)) {
      showToast('🔊 Synthèse vocale non disponible sur ce navigateur.');
      return;
    }
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'ja-JP';
    utter.rate = 0.9;
    const voices = window.speechSynthesis.getVoices();
    const jaVoice = voices.find((v) => v.lang && v.lang.toLowerCase().startsWith('ja'));
    if (jaVoice) utter.voice = jaVoice;
    window.speechSynthesis.speak(utter);
  }

  // --- NOTIFICATIONS & RAPPEL QUOTIDIEN ---
  function getRemainingCount() {
    return state.todayWords.filter((w) => !w.done).length;
  }

  async function sendSystemNotification(title, body) {
    // Essayer via Service Worker d'abord (meilleur support mobile/PWA)
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        const reg = navigator.serviceWorker && (await navigator.serviceWorker.getRegistration());
        if (reg && reg.showNotification) {
          await reg.showNotification(title, {
            body,
            icon: './icon.svg',
            badge: './icon.svg',
            tag: 'japanese-daily-reminder'
          });
          return true;
        }
        new Notification(title, { body, icon: './icon.svg' });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async function triggerDailyReminder({ force = false } = {}) {
    const today = getActiveDateKey();
    const remaining = getRemainingCount();
    const carryCount = state.todayWords.filter((w) => !w.done && w.isCarryOver).length;

    if (!force) {
      if (!state.settings.reminderEnabled) return;
      if (remaining === 0) return;
      if (state.lastNotifiedDate === today) return;

      const now = new Date();
      const [h, m] = state.settings.reminderTime.split(':').map(Number);
      const currentMinutes = now.getHours() * 60 + now.getMinutes();
      const targetMinutes = h * 60 + m;
      if (currentMinutes < targetMinutes) return;
    }

    const title = 'Japanese 🇯🇵 — Mots du jour';
    const body =
      remaining === 0
        ? "Bravo ! Tu as déjà fini tes mots du jour. Rendez-vous demain pour 5 nouveaux mots !"
        : carryCount > 0
          ? `Il faut faire tes ${remaining} mots japonais aujourd'hui (dont ${carryCount} de rattrapage) !`
          : `C'est l'heure de faire tes ${remaining} mots japonais du jour !`;

    const sent = await sendSystemNotification(title, body);
    showToast(`🔔 ${body}`);

    if (!force) {
      state.lastNotifiedDate = today;
      saveState();
    } else if (!sent && 'Notification' in window && Notification.permission !== 'granted') {
      showToast('💡 Astuce : clique sur « Activer les notifications » pour recevoir aussi une alerte système.');
    }
  }

  async function requestNotificationPermission() {
    if (!('Notification' in window)) {
      showToast('Les notifications système ne sont pas supportées sur ce navigateur.');
      return;
    }
    const perm = await Notification.requestPermission();
    updateNotificationStatusUI();
    if (perm === 'granted') {
      showToast('✅ Notifications quotidiennes activées !');
      await triggerDailyReminder({ force: true });
    } else if (perm === 'denied') {
      showToast('⚠️ Notifications bloquées dans les paramètres du navigateur.');
    }
  }

  function downloadDailyCalendarReminder() {
    const [h, m] = state.settings.reminderTime.split(':').map(Number);
    const now = new Date();
    const y = now.getFullYear();
    const mo = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    const hh = String(h).padStart(2, '0');
    const mm = String(m).padStart(2, '0');
    const endH = String((h + (m + 10 >= 60 ? 1 : 0)) % 24).padStart(2, '0');
    const endM = String((m + 10) % 60).padStart(2, '0');

    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Japanese App//Rappel Quotidien//FR',
      'BEGIN:VEVENT',
      `UID:japanese-daily-reminder-${Date.now()}@japanese.app`,
      `DTSTART:${y}${mo}${d}T${hh}${mm}00`,
      `DTEND:${y}${mo}${d}T${endH}${endM}00`,
      'RRULE:FREQ=DAILY',
      'SUMMARY:Japanese 🇯🇵 — Faire mes 5 mots du jour',
      'DESCRIPTION:Ouvre ton application Japanese pour apprendre tes 5 mots japonais du jour !',
      'BEGIN:VALARM',
      'TRIGGER:PT0M',
      'ACTION:DISPLAY',
      'DESCRIPTION:Il faut faire tes mots japonais du jour !',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n');

    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'japanese-rappel-quotidien.ics';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('📅 Rappel quotidien téléchargé (.ics) ! Ouvre-le pour l’ajouter à ton calendrier.');
  }

  // --- ACTIONS UTILISATEUR ---
  function toggleWordDone(wordId) {
    const item = state.todayWords.find((w) => w.wordId === wordId);
    if (!item) return;

    item.done = !item.done;

    if (item.done && !state.learnedIds.includes(wordId)) {
      state.learnedIds.push(wordId);
    }

    const today = getActiveDateKey();
    const allDone = state.todayWords.every((w) => w.done);

    if (allDone && !state.completedDays.includes(today)) {
      state.completedDays.push(today);
      state.streak += 1;
      showToast('🎉 Bravo ! Tous les mots du jour sont validés !');
    }

    saveState();
    renderAll();
  }

  function simulateDaysForward(daysToAdd) {
    state.simulatedOffsetDays = (state.simulatedOffsetDays || 0) + daysToAdd;
    syncDailyWords();
    renderAll();

    const remaining = getRemainingCount();
    const carry = state.todayWords.filter((w) => !w.done && w.isCarryOver).length;
    if (carry > 0) {
      showToast(`📆 +${daysToAdd} jour(s) : ${carry} mot(s) de rattrapage ajoutés ! (${remaining} mots au total)`);
    } else {
      showToast(`⏭️ Nouveau jour ! 5 nouveaux mots japonais t'attendent.`);
    }
  }

  function resetAllProgress() {
    if (!confirm('Réinitialiser toute ta progression et recommencer à zéro ?')) return;
    state = createInitialState();
    syncDailyWords();
    applyTheme();
    renderAll();
    showToast('🔄 Progression réinitialisée.');
  }

  // --- TOAST ---
  function showToast(message) {
    const container = document.getElementById('toast-container');
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(-6px)';
      el.style.transition = 'opacity 0.25s, transform 0.25s';
      setTimeout(() => el.remove(), 260);
    }, 4200);
  }

  // --- THEME ---
  function applyTheme() {
    document.documentElement.setAttribute('data-theme', state.settings.theme);
    const btn = document.getElementById('btn-theme');
    btn.textContent = state.settings.theme === 'dark' ? '☀️' : '🌙';
  }

  // --- RENDERING ---
  function renderHeader() {
    const today = getActiveDateKey();
    const dateLabel = formatPrettyDate(today);
    const simSuffix = state.simulatedOffsetDays > 0 ? ` (Simulé +${state.simulatedOffsetDays}j)` : '';
    document.getElementById('header-date').textContent = dateLabel + simSuffix;
    document.getElementById('streak-count').textContent = state.streak;

    const remaining = getRemainingCount();
    const badge = document.getElementById('nav-badge-remaining');
    if (remaining > 0) {
      badge.hidden = false;
      badge.textContent = remaining;
    } else {
      badge.hidden = true;
    }
  }

  function renderBanner() {
    const banner = document.getElementById('daily-banner');
    const icon = document.getElementById('banner-icon');
    const title = document.getElementById('banner-title');
    const text = document.getElementById('banner-text');
    const enableBtn = document.getElementById('btn-enable-notif-banner');

    const total = state.todayWords.length;
    const remaining = getRemainingCount();
    const carryRemaining = state.todayWords.filter((w) => !w.done && w.isCarryOver).length;

    banner.classList.remove('completed', 'carryover');

    if (remaining === 0 && total > 0) {
      banner.classList.add('completed');
      icon.textContent = '🎉';
      title.textContent = 'Objectif du jour atteint !';
      text.textContent = `Tu as appris tes ${total} mots aujourd'hui. Reviens demain pour 5 nouveaux mots japonais !`;
      enableBtn.hidden = true;
    } else if (carryRemaining > 0) {
      banner.classList.add('carryover');
      icon.textContent = '📌';
      title.textContent = 'Rappel du jour + Rattrapage';
      text.textContent = `Tu as ${remaining} mots à faire aujourd'hui : 5 mots du jour + ${carryRemaining} mot(s) ajoutés suite aux jours loupés.`;
      enableBtn.hidden = !('Notification' in window) || Notification.permission === 'granted';
    } else {
      icon.textContent = '🔔';
      title.textContent = 'Message du jour';
      text.textContent = `N'oublie pas de faire tes ${remaining} mots japonais aujourd'hui !`;
      enableBtn.hidden = !('Notification' in window) || Notification.permission === 'granted';
    }
  }

  function renderSummary() {
    const total = state.todayWords.length;
    const done = state.todayWords.filter((w) => w.done).length;
    const carryTotal = state.todayWords.filter((w) => w.isCarryOver).length;
    const todayNew = total - carryTotal;
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;

    document.getElementById('progress-badge').textContent = `${done} / ${total}`;
    const fill = document.getElementById('progress-fill');
    fill.style.width = `${pct}%`;
    fill.classList.toggle('done', done === total && total > 0);
    document.getElementById('progress-bar-wrap').setAttribute('aria-valuenow', pct);

    const breakdown = document.getElementById('summary-breakdown');
    if (carryTotal > 0) {
      breakdown.textContent = `${todayNew} mots d'aujourd'hui + ${carryTotal} mots de rattrapage`;
    } else {
      breakdown.textContent = `${todayNew} mots courants utilisés chaque jour au Japon`;
    }

    document.getElementById('btn-toggle-romaji').textContent =
      `Afficher rōmaji : ${state.settings.showRomaji ? 'Oui' : 'Non'}`;
  }

  function createWordCard(word, meta = {}) {
    const card = document.createElement('article');
    card.className = 'word-card';
    if (meta.done) card.classList.add('is-done');
    if (meta.isCarryOver && !meta.done) card.classList.add('is-carryover');

    const showRomaji = state.settings.showRomaji;
    const showKana = word.kana && word.kana !== word.jp;

    const tags = [`<span class="tag">${word.category}</span>`];
    if (meta.isCarryOver) {
      tags.push(`<span class="tag tag-carryover">Rattrapage</span>`);
    }
    if (meta.done) {
      tags.push(`<span class="tag tag-done">✓ Appris</span>`);
    }

    card.innerHTML = `
      <div class="word-meta">
        <div class="badge-row">${tags.join('')}</div>
      </div>
      <div class="word-main">
        <div>
          <div class="word-jp">${word.jp}</div>
          ${showKana ? `<div class="word-kana">${word.kana}</div>` : ''}
          ${showRomaji ? `<div class="word-romaji">${word.romaji}</div>` : ''}
          <div class="word-fr">${word.fr}</div>
        </div>
        <div class="word-controls">
          <button class="audio-btn" data-speak="${word.jp.replace(/"/g, '&quot;')}" title="Écouter la prononciation" aria-label="Écouter ${word.romaji}">
            🔊
          </button>
        </div>
      </div>
      <div class="word-example">
        <div class="example-jp-row">
          <span class="example-jp">${word.exampleJp}</span>
          <button class="btn btn-ghost btn-sm" data-speak="${word.exampleJp.replace(/"/g, '&quot;')}" title="Écouter la phrase">
            🔊
          </button>
        </div>
        ${showRomaji ? `<div class="example-romaji">${word.exampleRomaji}</div>` : ''}
        <div class="example-fr">${word.exampleFr}</div>
      </div>
      ${
        meta.interactive
          ? `<div class="word-footer">
              <button class="btn ${meta.done ? 'btn-matcha' : 'btn-primary'} btn-sm" data-toggle-done="${word.id}">
                ${meta.done ? '✓ Validé (annuler)' : '✓ Marquer comme appris'}
              </button>
            </div>`
          : ''
      }
    `;

    card.querySelectorAll('[data-speak]').forEach((btn) => {
      btn.addEventListener('click', () => speakJapanese(btn.getAttribute('data-speak')));
    });

    const toggleBtn = card.querySelector('[data-toggle-done]');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => toggleWordDone(word.id));
    }

    return card;
  }

  function renderTodayWords() {
    const list = document.getElementById('word-list');
    list.innerHTML = '';

    // Afficher d'abord les mots non faits (rattrapage puis aujourd'hui), puis ceux faits
    const sorted = [...state.todayWords].sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      if (a.isCarryOver !== b.isCarryOver) return a.isCarryOver ? -1 : 1;
      return 0;
    });

    sorted.forEach((item) => {
      const word = getWordById(item.wordId);
      if (!word) return;
      list.appendChild(
        createWordCard(word, {
          done: item.done,
          isCarryOver: item.isCarryOver,
          interactive: true
        })
      );
    });
  }

  function renderNotebook() {
    const search = document.getElementById('notebook-search').value.trim().toLowerCase();
    const category = document.getElementById('notebook-category').value;
    const list = document.getElementById('notebook-list');
    const countEl = document.getElementById('notebook-count');

    const learnedWords = state.learnedIds
      .map(getWordById)
      .filter(Boolean)
      .reverse();

    countEl.textContent =
      learnedWords.length <= 1
        ? `${learnedWords.length} mot appris`
        : `${learnedWords.length} mots appris`;

    const filtered = learnedWords.filter((w) => {
      if (category !== 'all' && w.category !== category) return false;
      if (!search) return true;
      return (
        w.jp.toLowerCase().includes(search) ||
        w.kana.toLowerCase().includes(search) ||
        w.romaji.toLowerCase().includes(search) ||
        w.fr.toLowerCase().includes(search)
      );
    });

    list.innerHTML = '';
    if (filtered.length === 0) {
      list.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">📖</div>
          <p>${
            learnedWords.length === 0
              ? 'Valide tes premiers mots dans l’onglet « Aujourd’hui » pour remplir ton carnet !'
              : 'Aucun mot ne correspond à ta recherche.'
          }</p>
        </div>
      `;
      return;
    }

    filtered.forEach((word) => {
      list.appendChild(createWordCard(word, { done: false, isCarryOver: false, interactive: false }));
    });
  }

  function updateNotificationStatusUI() {
    const pill = document.getElementById('notif-status-pill');
    if (!('Notification' in window)) {
      pill.textContent = 'Non supportées';
      pill.className = 'status-pill warn';
      return;
    }
    if (Notification.permission === 'granted') {
      pill.textContent = 'Activées ✓';
      pill.className = 'status-pill ok';
    } else if (Notification.permission === 'denied') {
      pill.textContent = 'Bloquées';
      pill.className = 'status-pill warn';
    } else {
      pill.textContent = 'En attente';
      pill.className = 'status-pill';
    }
  }

  function renderSettings() {
    document.getElementById('setting-reminder-enabled').checked = state.settings.reminderEnabled;
    document.getElementById('setting-reminder-time').value = state.settings.reminderTime;
    document.getElementById('sim-current-date').textContent = formatPrettyDate(getActiveDateKey());

    document.getElementById('stat-learned').textContent = state.learnedIds.length;
    document.getElementById('stat-days').textContent = state.completedDays.length;
    document.getElementById('stat-streak').textContent = state.streak;

    updateNotificationStatusUI();
  }

  function populateCategories() {
    const select = document.getElementById('notebook-category');
    const cats = [...new Set(JAPANESE_WORDS.map((w) => w.category))].sort();
    cats.forEach((cat) => {
      const opt = document.createElement('option');
      opt.value = cat;
      opt.textContent = cat;
      select.appendChild(opt);
    });
  }

  function renderAll() {
    renderHeader();
    renderBanner();
    renderSummary();
    renderTodayWords();
    renderNotebook();
    renderSettings();
  }

  // --- QUIZ RAPIDE ---
  let quizState = null;

  function openQuiz() {
    const words = state.todayWords.map((i) => getWordById(i.wordId)).filter(Boolean);
    if (words.length === 0) return;

    quizState = {
      words: [...words].sort(() => Math.random() - 0.5),
      index: 0,
      score: 0
    };
    document.getElementById('quiz-modal').hidden = false;
    renderQuizStep();
  }

  function closeQuiz() {
    document.getElementById('quiz-modal').hidden = true;
    quizState = null;
  }

  function renderQuizStep() {
    const body = document.getElementById('quiz-body');
    if (quizState.index >= quizState.words.length) {
      body.innerHTML = `
        <div class="quiz-question">
          <div style="font-size: 40px; margin-bottom: 8px;">🏆</div>
          <div style="font-size: 20px; font-weight: 800;">Quiz terminé !</div>
          <p class="muted-text" style="margin-top: 6px;">
            Score : <strong>${quizState.score} / ${quizState.words.length}</strong>
          </p>
        </div>
        <button class="btn btn-primary" style="width: 100%;" id="btn-finish-quiz">Fermer</button>
      `;
      document.getElementById('btn-finish-quiz').addEventListener('click', closeQuiz);
      return;
    }

    const current = quizState.words[quizState.index];
    const distractors = JAPANESE_WORDS.filter((w) => w.id !== current.id)
      .sort(() => Math.random() - 0.5)
      .slice(0, 3);
    const options = [current, ...distractors].sort(() => Math.random() - 0.5);

    body.innerHTML = `
      <div class="quiz-progress">
        <span>Question ${quizState.index + 1} / ${quizState.words.length}</span>
        <span>Score : ${quizState.score}</span>
      </div>
      <div class="quiz-question">
        <div class="quiz-jp">${current.jp}</div>
        <div class="quiz-sub">${state.settings.showRomaji ? current.romaji : current.kana}</div>
        <button class="btn btn-ghost btn-sm" style="margin-top: 10px;" id="quiz-audio">🔊 Écouter</button>
      </div>
      <div class="quiz-options">
        ${options
          .map(
            (opt) =>
              `<button class="quiz-option" data-opt-id="${opt.id}">${opt.fr}</button>`
          )
          .join('')}
      </div>
    `;

    document.getElementById('quiz-audio').addEventListener('click', () => speakJapanese(current.jp));

    body.querySelectorAll('.quiz-option').forEach((btn) => {
      btn.addEventListener('click', () => {
        const chosenId = Number(btn.getAttribute('data-opt-id'));
        const isRight = chosenId === current.id;
        if (isRight) quizState.score += 1;

        body.querySelectorAll('.quiz-option').forEach((b) => {
          b.disabled = true;
          const id = Number(b.getAttribute('data-opt-id'));
          if (id === current.id) b.classList.add('correct');
          else if (id === chosenId && !isRight) b.classList.add('wrong');
        });

        setTimeout(() => {
          quizState.index += 1;
          renderQuizStep();
        }, 900);
      });
    });
  }

  // --- NAVIGATION ---
  function switchTab(tabName) {
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    document.getElementById(`view-${tabName}`).classList.add('active');

    document.querySelectorAll('.nav-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tabName);
    });
  }

  // --- INITIALISATION & ÉVÉNEMENTS ---
  function initEvents() {
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    document.getElementById('btn-theme').addEventListener('click', () => {
      state.settings.theme = state.settings.theme === 'dark' ? 'light' : 'dark';
      saveState();
      applyTheme();
    });

    document.getElementById('btn-notify-quick').addEventListener('click', () => {
      if ('Notification' in window && Notification.permission !== 'granted') {
        requestNotificationPermission();
      } else {
        triggerDailyReminder({ force: true });
      }
    });

    document.getElementById('btn-enable-notif-banner').addEventListener('click', requestNotificationPermission);
    document.getElementById('btn-request-notif').addEventListener('click', requestNotificationPermission);
    document.getElementById('btn-test-notif').addEventListener('click', () => triggerDailyReminder({ force: true }));
    document.getElementById('btn-download-ics').addEventListener('click', downloadDailyCalendarReminder);

    document.getElementById('setting-reminder-enabled').addEventListener('change', (e) => {
      state.settings.reminderEnabled = e.target.checked;
      saveState();
      showToast(e.target.checked ? '🔔 Rappel quotidien activé' : '🔕 Rappel quotidien désactivé');
    });

    document.getElementById('setting-reminder-time').addEventListener('change', (e) => {
      state.settings.reminderTime = e.target.value || '09:00';
      saveState();
      showToast(`⏰ Heure du rappel mise à jour : ${state.settings.reminderTime}`);
    });

    document.getElementById('btn-toggle-romaji').addEventListener('click', () => {
      state.settings.showRomaji = !state.settings.showRomaji;
      saveState();
      renderSummary();
      renderTodayWords();
      renderNotebook();
    });

    document.getElementById('btn-start-quiz').addEventListener('click', openQuiz);
    document.getElementById('btn-close-quiz').addEventListener('click', closeQuiz);
    document.getElementById('quiz-modal').addEventListener('click', (e) => {
      if (e.target.id === 'quiz-modal') closeQuiz();
    });

    document.getElementById('notebook-search').addEventListener('input', renderNotebook);
    document.getElementById('notebook-category').addEventListener('change', renderNotebook);

    document.getElementById('btn-sim-next-day').addEventListener('click', () => simulateDaysForward(1));
    document.getElementById('btn-sim-missed-day').addEventListener('click', () => simulateDaysForward(2));
    document.getElementById('btn-reset-app').addEventListener('click', resetAllProgress);

    // Vérifier le changement de jour et le rappel toutes les 30 secondes + au retour sur l'onglet
    setInterval(() => {
      const prevDate = state.lastAssignedDate;
      syncDailyWords();
      if (prevDate !== state.lastAssignedDate) {
        renderAll();
      }
      triggerDailyReminder();
    }, 30000);

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        syncDailyWords();
        renderAll();
        triggerDailyReminder();
      }
    });
  }

  function registerServiceWorker() {
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  // Boot
  populateCategories();
  applyTheme();
  syncDailyWords();
  initEvents();
  renderAll();
  registerServiceWorker();

  // Envoyer le rappel du jour à l'ouverture si l'heure est déjà passée
  setTimeout(() => triggerDailyReminder(), 800);
})();
