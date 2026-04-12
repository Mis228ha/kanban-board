/**
 * Flow Kanban — app.js v4
 *
 * What's new vs v3 (full audit implementation):
 *  ✓ Tags / labels (create, filter, colour-coded)
 *  ✓ Inline editing (double-click on card title)
 *  ✓ List view with column sort
 *  ✓ Keyboard navigation on cards (arrows, Enter, Space)
 *  ✓ Filter + search state persisted to localStorage
 *  ✓ Deadline warning banner
 *  ✓ Confirm dialog for destructive actions
 *  ✓ Sprint data editable (name, dates, goal)
 *  ✓ Velocity metrics (replaces duplicated stats)
 *  ✓ Custom drag ghost element
 *  ✓ Key-based DOM reconciliation (no full replaceChildren)
 *  ✓ WCAG-fixed contrast tokens (CSS)
 *  ✓ Progressive sprint bar colour (amber → blue → green)
 *  ✓ URL sync (?filter=high&q=search&view=list)
 *  ✓ PWA manifest + Service Worker registration
 */

'use strict';

const KanbanApp = (() => {

  /* ════════════════════════════════════════
     CONFIG
  ════════════════════════════════════════ */
  const C = Object.freeze({
    STORAGE_TASKS:  'flow_v4_tasks',
    STORAGE_UI:     'flow_v4_ui',
    STORAGE_SPRINT: 'flow_v4_sprint',
    STORAGE_THEME:  'flow_v4_theme',
    UNDO_LIMIT: 50,
    SEARCH_DELAY: 220,
    COLS: ['todo', 'doing', 'done'],
    COL_LABELS: { todo: 'To Do', doing: 'In Progress', done: 'Done' },
    COL_COLORS: { todo: 'var(--col-todo)', doing: 'var(--col-doing)', done: 'var(--col-done)' },
    PRIORITIES: ['low', 'medium', 'high'],
    P_LABELS:   { low: 'Низкий', medium: 'Средний', high: 'Высокий' },
    TAG_COLORS: {
      bug:     { color: 'var(--tag-bug)',     bg: 'var(--tag-bug-bg)' },
      feature: { color: 'var(--tag-feature)', bg: 'var(--tag-feature-bg)' },
      review:  { color: 'var(--tag-review)',  bg: 'var(--tag-review-bg)' },
      blocked: { color: 'var(--tag-blocked)', bg: 'var(--tag-blocked-bg)' },
      design:  { color: 'var(--tag-design)',  bg: 'var(--tag-design-bg)' },
    },
    TITLE_MAX: 80, TITLE_MIN: 2, DESC_MAX: 300,
  });

  /* ════════════════════════════════════════
     STATE
  ════════════════════════════════════════ */
  const state = {
    tasks: [],
    undoStack: [],
    redoStack: [],
    ui: {
      activeCol:    'todo',
      filter:       'all',      // priority | 'overdue' | tag:xxx
      tagFilter:    null,
      search:       '',
      view:         'board',    // 'board' | 'list'
      listSort:     { key: 'title', dir: 1 },
      editingId:    null,
      dragId:       null,
      sidebarCollapsed: false,
      deadlineBannerClosed: false,
    },
    sprint: {
      name:  'Sprint 12',
      start: '14 апр',
      end:   '28 апр · 2025',
      goal:  'Релиз MVP',
    },
  };

  /* ════════════════════════════════════════
     UTILS
  ════════════════════════════════════════ */
  const uid = () =>
    (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;

  const esc = str => {
    const d = document.createElement('div');
    d.textContent = String(str ?? '');
    return d.innerHTML;
  };

  const $ = id => document.getElementById(id);
  const $$ = sel => document.querySelectorAll(sel);

  const debounce = (fn, ms) => {
    let t;
    return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  };

  const pluralTasks = n => {
    const m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return 'задача';
    if ([2,3,4].includes(m10) && ![12,13,14].includes(m100)) return 'задачи';
    return 'задач';
  };

  const fmtDate = iso => iso
    ? new Date(iso).toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' })
    : '';

  const dueStatus = str => {
    if (!str) return null;
    const today = new Date(); today.setHours(0,0,0,0);
    const due = new Date(str);
    const d = Math.ceil((due - today) / 86_400_000);
    if (d < 0)   return { label: 'Просрочено', cls: 'overdue' };
    if (d === 0) return { label: 'Сегодня',    cls: 'soon' };
    if (d === 1) return { label: 'Завтра',     cls: 'soon' };
    if (d <= 3)  return { label: `${d} дня`,   cls: 'soon' };
    return { label: due.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }), cls: '' };
  };

  const tagStyle = name => {
    const t = C.TAG_COLORS[name];
    return t
      ? `color:${t.color};background:${t.bg}`
      : 'color:var(--tag-default);background:var(--tag-default-bg)';
  };

  /* ════════════════════════════════════════
     STORAGE
  ════════════════════════════════════════ */
  const Storage = {
    loadTasks() {
      try {
        const raw = localStorage.getItem(C.STORAGE_TASKS);
        return raw ? this._migrate(JSON.parse(raw)) : null;
      } catch { return null; }
    },
    saveTasks() {
      try {
        localStorage.setItem(C.STORAGE_TASKS, JSON.stringify(state.tasks));
      } catch (e) {
        if (e instanceof DOMException && e.name === 'QuotaExceededError') {
          Toast.show('⚠', 'Хранилище заполнено. Экспортируйте данные и очистите Done.');
        }
      }
    },
    loadUI() {
      try {
        const raw = localStorage.getItem(C.STORAGE_UI);
        if (raw) Object.assign(state.ui, JSON.parse(raw));
      } catch {}
    },
    saveUI() {
      const { filter, tagFilter, search, view, listSort } = state.ui;
      try {
        localStorage.setItem(C.STORAGE_UI, JSON.stringify({ filter, tagFilter, search, view, listSort }));
      } catch {}
    },
    loadSprint() {
      try {
        const raw = localStorage.getItem(C.STORAGE_SPRINT);
        if (raw) Object.assign(state.sprint, JSON.parse(raw));
      } catch {}
    },
    saveSprint() {
      try { localStorage.setItem(C.STORAGE_SPRINT, JSON.stringify(state.sprint)); } catch {}
    },
    _migrate(data) {
      if (!Array.isArray(data)) return null;
      return data.map((r, i) => ({
        id:        typeof r.id === 'string' ? r.id : uid(),
        title:     String(r.title  ?? 'Без названия').slice(0, C.TITLE_MAX),
        desc:      String(r.desc   ?? '').slice(0, C.DESC_MAX),
        priority:  C.PRIORITIES.includes(r.priority) ? r.priority : 'low',
        column:    C.COLS.includes(r.column) ? r.column : 'todo',
        tags:      Array.isArray(r.tags) ? r.tags.map(String).slice(0, 5) : [],
        createdAt: r.createdAt ?? new Date().toISOString(),
        updatedAt: r.updatedAt ?? null,
        due:       typeof r.due === 'string' ? r.due : null,
        order:     typeof r.order === 'number' ? r.order : i,
      }));
    },
    exportJSON() {
      const blob = new Blob(
        [JSON.stringify({ version: 4, exported: new Date().toISOString(), tasks: state.tasks }, null, 2)],
        { type: 'application/json;charset=utf-8' }
      );
      const url = URL.createObjectURL(blob);
      const a = Object.assign(document.createElement('a'), {
        href: url, download: `kanban-${new Date().toISOString().slice(0,10)}.json`
      });
      document.body.appendChild(a); a.click();
      document.body.removeChild(a); URL.revokeObjectURL(url);
      Toast.show('↓', 'Данные экспортированы');
    },
    async importJSON(file) {
      if (!file || file.type !== 'application/json') throw new Error('Только .json файлы');
      return new Promise((res, rej) => {
        const r = new FileReader();
        r.onload = ({ target }) => {
          try {
            const json = JSON.parse(target.result);
            const raw  = Array.isArray(json) ? json : json.tasks;
            const m = this._migrate(raw);
            if (!m) throw new Error('Неверный формат');
            res(m);
          } catch (e) { rej(e); }
        };
        r.onerror = () => rej(new Error('Ошибка чтения'));
        r.readAsText(file, 'utf-8');
      });
    },
  };

  /* ════════════════════════════════════════
     COMMAND PATTERN
  ════════════════════════════════════════ */
  function exec(cmd) {
    cmd.execute();
    state.undoStack.push(cmd);
    state.redoStack = [];
    if (state.undoStack.length > C.UNDO_LIMIT) state.undoStack.shift();
    _syncUndoUI();
  }

  const undo = () => {
    const cmd = state.undoStack.pop();
    if (!cmd) return;
    cmd.undo();
    state.redoStack.push(cmd);
    _syncUndoUI();
    Toast.show('↩', `Отменено: ${cmd.label}`);
  };

  const redo = () => {
    const cmd = state.redoStack.pop();
    if (!cmd) return;
    cmd.execute();
    state.undoStack.push(cmd);
    _syncUndoUI();
    Toast.show('↪', `Повторено: ${cmd.label}`);
  };

  const _syncUndoUI = () => {
    const u = $('undoBtn'), r = $('redoBtn');
    if (u) {
      u.disabled = !state.undoStack.length;
      u.title = state.undoStack.length
        ? `Отменить: ${state.undoStack.at(-1).label} (Ctrl+Z)`
        : 'Нечего отменять';
    }
    if (r) {
      r.disabled = !state.redoStack.length;
      r.title = state.redoStack.length ? `Повторить (Ctrl+Y)` : 'Нечего повторять';
    }
  };

  /* Commands */
  const cmdAdd = task => ({
    label: `Добавить «${task.title}»`,
    execute() { state.tasks.push(task); Storage.saveTasks(); render(); },
    undo()    { state.tasks = state.tasks.filter(t => t.id !== task.id); Storage.saveTasks(); render(); },
  });

  const cmdDelete = snapshot => ({
    label: `Удалить «${snapshot.title}»`,
    execute() { state.tasks = state.tasks.filter(t => t.id !== snapshot.id); Storage.saveTasks(); render(); },
    undo()    { state.tasks.push(snapshot); Storage.saveTasks(); render(); },
  });

  const cmdMove = (id, from, to) => {
    const get = () => state.tasks.find(t => t.id === id);
    return {
      label: `→ ${C.COL_LABELS[to]}`,
      execute() { const t = get(); if (t) { t.column = to; t.updatedAt = new Date().toISOString(); } Storage.saveTasks(); render(); },
      undo()    { const t = get(); if (t) { t.column = from; t.updatedAt = new Date().toISOString(); } Storage.saveTasks(); render(); },
    };
  };

  const cmdEdit = (id, old_, new_) => {
    const get = () => state.tasks.find(t => t.id === id);
    return {
      label: `Изменить «${new_.title}»`,
      execute() { const t = get(); if (t) Object.assign(t, new_, { updatedAt: new Date().toISOString() }); Storage.saveTasks(); render(); },
      undo()    { const t = get(); if (t) Object.assign(t, old_, { updatedAt: new Date().toISOString() }); Storage.saveTasks(); render(); },
    };
  };

  const cmdBulkDelete = snapshots => {
    const ids = new Set(snapshots.map(t => t.id));
    return {
      label: `Очистить Done (${snapshots.length})`,
      execute() { state.tasks = state.tasks.filter(t => !ids.has(t.id)); Storage.saveTasks(); render(); },
      undo()    { state.tasks.push(...snapshots); Storage.saveTasks(); render(); },
    };
  };

  /* ════════════════════════════════════════
     FILTER & VISIBLE TASKS
  ════════════════════════════════════════ */
  const getVisible = () => {
    const { filter, tagFilter, search } = state.ui;
    const q = search.toLowerCase().trim();
    return state.tasks.filter(t => {
      if (filter === 'overdue') {
        const s = dueStatus(t.due);
        if (!s || s.cls !== 'overdue') return false;
      } else if (filter !== 'all' && C.PRIORITIES.includes(filter)) {
        if (t.priority !== filter) return false;
      }
      if (tagFilter && !t.tags.includes(tagFilter)) return false;
      if (q && !t.title.toLowerCase().includes(q) && !t.desc.toLowerCase().includes(q)) return false;
      return true;
    });
  };

  /* ════════════════════════════════════════
     RENDER — key-based reconciliation
  ════════════════════════════════════════ */
  function render() {
    const visible = getVisible();

    // Meta
    const n = state.tasks.length;
    const metaEl = $('totalTasks');
    if (metaEl) metaEl.textContent = `${n} ${pluralTasks(n)}`;

    if (state.ui.view === 'board') {
      renderBoard(visible);
    } else {
      renderList(visible);
    }

    renderVelocity();
    renderProgressBars();
    renderDeadlineBanner();
    renderTagFilters();
    renderSprintProgress();
    _syncUndoUI();
  }

  /* Board */
  function renderBoard(visible) {
    C.COLS.forEach(col => {
      const zone  = $(`cards-${col}`);
      if (!zone) return;

      const badge   = $(`badge-${col}`);
      const allInCol = state.tasks.filter(t => t.column === col);
      const show     = visible.filter(t => t.column === col);

      if (badge) {
        badge.textContent = allInCol.length;
        badge.style.color      = allInCol.length ? 'var(--text-primary)' : '';
        badge.style.background = allInCol.length ? 'var(--bg-active)' : '';
      }

      // Key-based reconciliation
      const existing = new Map([...zone.children].map(el => [el.dataset.id, el]));
      const newIds   = new Set(show.map(t => t.id));

      // Remove stale
      existing.forEach((el, id) => { if (!newIds.has(id)) el.remove(); });

      if (show.length === 0) {
        zone.replaceChildren(_buildEmptyState(state.ui.filter !== 'all' || !!state.ui.search));
        return;
      }

      // Insert / reorder
      show.forEach((task, i) => {
        const el = existing.get(task.id);
        if (!el) {
          const card = _buildCard(task);
          card.style.animationDelay = `${i * 30}ms`;
          zone.appendChild(card);
        } else {
          _patchCard(el, task);
          zone.appendChild(el); // reorder (append = move to end)
        }
      });
    });
  }

  /* List */
  function renderList(visible) {
    const body = $('listBody');
    if (!body) return;

    const { key, dir } = state.ui.listSort;
    const sorted = [...visible].sort((a, b) => {
      let va = a[key] ?? '', vb = b[key] ?? '';
      if (key === 'priority') {
        const rank = { high: 3, medium: 2, low: 1 };
        va = rank[va] ?? 0; vb = rank[vb] ?? 0;
      }
      if (key === 'column') {
        const rank = { todo: 0, doing: 1, done: 2 };
        va = rank[va] ?? 0; vb = rank[vb] ?? 0;
      }
      if (va < vb) return -1 * dir;
      if (va > vb) return  1 * dir;
      return 0;
    });

    const existing = new Map([...body.children].map(el => [el.dataset.id, el]));
    const newIds   = new Set(sorted.map(t => t.id));
    existing.forEach((el, id) => { if (!newIds.has(id)) el.remove(); });

    sorted.forEach((task, i) => {
      const el = existing.get(task.id);
      if (!el) {
        const row = _buildListRow(task);
        row.style.animationDelay = `${i * 20}ms`;
        body.appendChild(row);
      } else {
        _patchListRow(el, task);
        body.appendChild(el);
      }
    });

    if (sorted.length === 0) {
      body.replaceChildren(_buildEmptyState(state.ui.filter !== 'all' || !!state.ui.search));
    }

    // Update sort arrows
    $$('.list-sort-btn').forEach(btn => {
      const isActive = btn.dataset.sort === key;
      btn.classList.toggle('active', isActive);
      const arrow = btn.querySelector('.sort-arrow');
      if (arrow) arrow.textContent = isActive ? (dir === 1 ? '↑' : '↓') : '';
    });
  }

  /* ── Card builder ─────────────────────────────── */
  function _buildCard(task) {
    const card = document.createElement('article');
    _fillCard(card, task);
    card.addEventListener('dragstart', _onDragStart);
    card.addEventListener('dragend',   _onDragEnd);
    return card;
  }

  function _fillCard(card, task) {
    const due   = dueStatus(task.due);
    const isOvr = due?.cls === 'overdue';
    const isDone = task.column === 'done';

    card.className = [
      'card',
      isDone  ? 'card--done'    : '',
      isOvr   ? 'card--overdue' : '',
    ].filter(Boolean).join(' ');

    card.dataset.id  = task.id;
    card.dataset.col = task.column;
    card.draggable   = true;
    card.tabIndex    = 0;
    card.setAttribute('role', 'listitem');
    card.setAttribute('aria-label', task.title);

    const tagsHtml = task.tags.length
      ? `<div class="card__tags">${task.tags.map(t =>
          `<span class="card__tag" style="${tagStyle(t)}">${esc(t)}</span>`).join('')}</div>`
      : '';

    const dueHtml = due
      ? `<span class="card__due card__due--${due.cls}">${esc(due.label)}</span>`
      : '';

    card.innerHTML = `
      <div class="card__top">
        <span class="card__chip card__chip--${task.priority}">${esc(C.P_LABELS[task.priority])}</span>
        <span class="card__handle" aria-hidden="true">⋮⋮</span>
      </div>
      <p class="card__title">${esc(task.title)}</p>
      ${task.desc ? `<p class="card__desc">${esc(task.desc)}</p>` : ''}
      ${tagsHtml}
      <div class="card__foot">
        <div class="card__meta">
          <span class="card__date">
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <rect x="1" y="1.5" width="8" height="7.5" rx="1.5" stroke="currentColor" stroke-width="1"/>
              <path d="M3 1v1.5M7 1v1.5M1 4h8" stroke="currentColor" stroke-width="1" stroke-linecap="round"/>
            </svg>
            ${fmtDate(task.createdAt)}
          </span>
          ${dueHtml}
        </div>
        <div class="card__actions" role="group" aria-label="Действия">
          <button class="card__btn card__btn--move" data-action="move" data-id="${task.id}" data-col="${task.column}"
            title="В следующую колонку" aria-label="Переместить">
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="M1.5 6h9M7 2.5l3.5 3.5L7 9.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </button>
          <button class="card__btn card__btn--edit" data-action="edit" data-id="${task.id}"
            title="Редактировать" aria-label="Редактировать">
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="M1.5 9l5.5-5.5 1.5 1.5L3 10.5H1.5V9z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/>
              <path d="M6.5 4l1.5 1.5" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/>
            </svg>
          </button>
          <button class="card__btn card__btn--delete" data-action="delete" data-id="${task.id}"
            title="Удалить" aria-label="Удалить">
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
            </svg>
          </button>
        </div>
      </div>`;
  }

  function _patchCard(el, task) {
    // Only re-fill if data changed (compare key fields)
    const old = el._taskCache;
    const changed = !old ||
      old.title !== task.title || old.desc !== task.desc ||
      old.priority !== task.priority || old.column !== task.column ||
      old.due !== task.due || old.updatedAt !== task.updatedAt ||
      JSON.stringify(old.tags) !== JSON.stringify(task.tags);

    if (changed) {
      _fillCard(el, task);
      // Re-attach drag listeners (innerHTML wipes them)
      el.addEventListener('dragstart', _onDragStart);
      el.addEventListener('dragend',   _onDragEnd);
    }
    el._taskCache = { ...task };
  }

  /* ── List row builder ─────────────────── */
  function _buildListRow(task) {
    const row = document.createElement('div');
    _fillListRow(row, task);
    return row;
  }

  function _fillListRow(row, task) {
    const due = dueStatus(task.due);
    row.className = 'list-row';
    row.dataset.id = task.id;
    row.setAttribute('role', 'listitem');
    row.innerHTML = `
      <div class="list-row__title ${task.column === 'done' ? 'done' : ''}">
        <span class="column__dot column__dot--${task.column}" aria-hidden="true" style="flex-shrink:0"></span>
        ${esc(task.title)}
      </div>
      <div class="list-row__status">
        <span style="font-size:12px;color:var(--text-secondary)">${esc(C.COL_LABELS[task.column])}</span>
      </div>
      <div class="list-row__priority">
        <span class="card__chip card__chip--${task.priority}" style="font-size:10px">${esc(C.P_LABELS[task.priority])}</span>
      </div>
      <div class="list-row__due">
        ${due ? `<span class="card__due card__due--${due.cls}">${esc(due.label)}</span>` : '<span style="color:var(--text-muted)">—</span>'}
      </div>
      <div class="list-row__actions">
        <button class="card__btn card__btn--edit" data-action="edit" data-id="${task.id}" aria-label="Редактировать">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M1.5 9l5.5-5.5 1.5 1.5L3 10.5H1.5V9z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/><path d="M6.5 4l1.5 1.5" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>
        </button>
        <button class="card__btn card__btn--delete" data-action="delete" data-id="${task.id}" aria-label="Удалить">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
        </button>
      </div>`;
  }

  function _patchListRow(el, task) {
    const old = el._taskCache;
    if (!old || old.title !== task.title || old.column !== task.column ||
        old.priority !== task.priority || old.due !== task.due) {
      _fillListRow(el, task);
    }
    el._taskCache = { ...task };
  }

  function _buildEmptyState(filtered) {
    const d = document.createElement('div');
    d.className = 'empty-state';
    d.innerHTML = `
      <div class="empty-state__icon" aria-hidden="true">
        <svg width="15" height="15" viewBox="0 0 15 15" fill="none">
          <rect x="2" y="2" width="11" height="11" rx="2.5" stroke="currentColor" stroke-width="1.2"/>
          <path d="M4.5 7.5h6M4.5 5h4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>
        </svg>
      </div>
      <p class="empty-state__title">${filtered ? 'Ничего не найдено' : 'Нет задач'}</p>
      <p class="empty-state__sub">${filtered ? 'Измените фильтр или поисковый запрос' : 'Нажмите + чтобы добавить'}</p>`;
    return d;
  }

  /* ── Sidebar metrics ──────────────────── */
  function renderVelocity() {
    const today = new Date().toISOString().slice(0, 10);
    const todayDone = state.tasks.filter(t =>
      t.column === 'done' && t.updatedAt && t.updatedAt.slice(0, 10) === today
    ).length;
    const sprintDone = state.tasks.filter(t => t.column === 'done').length;
    const overdue = state.tasks.filter(t => {
      const s = dueStatus(t.due);
      return s?.cls === 'overdue' && t.column !== 'done';
    }).length;

    const vel = $('velToday'); if (vel) vel.textContent = todayDone;
    const vs  = $('velSprint'); if (vs)  vs.textContent  = sprintDone;
    const vo  = $('velOverdue'); if (vo) vo.textContent  = overdue;
  }

  function renderProgressBars() {
    const total = state.tasks.length || 1;
    C.COLS.forEach(col => {
      const n  = state.tasks.filter(t => t.column === col).length;
      const el = $(`bar-${col}`);
      if (el) el.style.width = `${Math.round((n / total) * 100)}%`;
    });
  }

  function renderSprintProgress() {
    const total = state.tasks.length;
    const done  = state.tasks.filter(t => t.column === 'done').length;
    const pct   = total ? Math.round((done / total) * 100) : 0;
    const fill  = $('sprintProgress');
    const label = $('sprintPct');
    if (fill) {
      fill.style.width = `${pct}%`;
      // Dynamic colour: red→amber→blue→green
      const color = pct < 30 ? 'var(--p-high)'
        : pct < 60 ? 'var(--p-med)'
        : pct < 90 ? 'var(--accent)'
        : 'var(--col-done)';
      fill.style.background = color;
    }
    if (label) {
      label.textContent = `${pct}%`;
      label.style.color = pct === 100 ? 'var(--col-done)' : '';
    }
  }

  function renderDeadlineBanner() {
    const overdue = state.tasks.filter(t => {
      const s = dueStatus(t.due);
      return s?.cls === 'overdue' && t.column !== 'done';
    });
    const banner  = $('deadlineBanner');
    const textEl  = $('deadlineBannerText');
    if (!banner || !textEl) return;

    if (overdue.length > 0 && !state.ui.deadlineBannerClosed) {
      textEl.textContent = `${overdue.length} ${pluralTasks(overdue.length)} просрочено`;
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }
  }

  function renderTagFilters() {
    // Collect all tags in use
    const allTags = [...new Set(state.tasks.flatMap(t => t.tags))].sort();
    const list = $('tagFilterList');
    if (!list) return;

    if (allTags.length === 0) {
      list.innerHTML = '<span style="font-size:12px;color:var(--text-muted)">Нет тегов</span>';
      return;
    }

    list.innerHTML = allTags.map(tag => `
      <button class="tag-filter-btn ${state.ui.tagFilter === tag ? 'active' : ''}"
        style="${tagStyle(tag)}" data-tag="${esc(tag)}" aria-pressed="${state.ui.tagFilter === tag}">
        ${esc(tag)}
      </button>`).join('');
  }

  /* ════════════════════════════════════════
     DRAG & DROP
  ════════════════════════════════════════ */
  function _onDragStart(e) {
    const card = e.currentTarget;
    state.ui.dragId = card.dataset.id;
    card.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', state.ui.dragId);

    // Custom ghost
    const ghost = $('dragGhost');
    const task  = state.tasks.find(t => t.id === state.ui.dragId);
    if (ghost && task) {
      ghost.textContent = task.title;
      ghost.classList.add('visible');
      e.dataTransfer.setDragImage(ghost, 20, 20);
    }
  }

  function _onDragEnd(e) {
    e.currentTarget.classList.remove('dragging');
    state.ui.dragId = null;
    const ghost = $('dragGhost');
    if (ghost) ghost.classList.remove('visible');
    $$('.column__cards').forEach(z => z.classList.remove('drag-over'));
    $$('.column').forEach(c => c.classList.remove('drag-target'));
  }

  const handleDragOver = e => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    e.currentTarget.classList.add('drag-over');
    e.currentTarget.closest('.column')?.classList.add('drag-target');
  };

  const handleDragLeave = e => {
    if (!e.currentTarget.contains(e.relatedTarget)) {
      e.currentTarget.classList.remove('drag-over');
      e.currentTarget.closest('.column')?.classList.remove('drag-target');
    }
  };

  const handleDrop = (e, col) => {
    e.preventDefault();
    e.currentTarget.classList.remove('drag-over');
    e.currentTarget.closest('.column')?.classList.remove('drag-target');
    const { dragId } = state.ui;
    if (!dragId) return;
    const task = state.tasks.find(t => t.id === dragId);
    if (task && task.column !== col) {
      exec(cmdMove(dragId, task.column, col));
    }
  };

  /* Expose for HTML ondragover etc */
  const _bindDragZones = () => {
    C.COLS.forEach(col => {
      const zone = $(`cards-${col}`);
      if (!zone) return;
      zone.addEventListener('dragover',   e => handleDragOver(e));
      zone.addEventListener('dragleave',  e => handleDragLeave(e));
      zone.addEventListener('drop',       e => handleDrop(e, col));
    });
  };

  /* ════════════════════════════════════════
     EVENT DELEGATION
  ════════════════════════════════════════ */
  function _setupDelegation() {
    // Board + list shared actions
    document.getElementById('boardView')?.addEventListener('click', _handleBoardClick);
    document.getElementById('listView')?.addEventListener('click', _handleBoardClick);

    // Filter sidebar
    $('filterList')?.addEventListener('click', e => {
      const btn = e.target.closest('.filter-item');
      if (!btn) return;
      state.ui.filter   = btn.dataset.filter;
      state.ui.tagFilter = null;
      $$('.filter-item').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      Storage.saveUI();
      _syncURL();
      render();
    });

    // Tag filters
    $('tagFilterList')?.addEventListener('click', e => {
      const btn = e.target.closest('.tag-filter-btn');
      if (!btn) return;
      const tag = btn.dataset.tag;
      state.ui.tagFilter = state.ui.tagFilter === tag ? null : tag;
      Storage.saveUI();
      render();
    });

    // List sort
    document.getElementById('listView')?.addEventListener('click', e => {
      const btn = e.target.closest('.list-sort-btn');
      if (!btn) return;
      const key = btn.dataset.sort;
      if (state.ui.listSort.key === key) {
        state.ui.listSort.dir *= -1;
      } else {
        state.ui.listSort = { key, dir: 1 };
      }
      render();
    });

    // View toggle
    $$('.view-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const view = btn.dataset.view;
        state.ui.view = view;
        $$('.view-btn').forEach(b => {
          b.classList.toggle('active', b.dataset.view === view);
          b.setAttribute('aria-pressed', b.dataset.view === view);
        });
        $('boardView').hidden = view !== 'board';
        $('listView').hidden  = view !== 'list';
        Storage.saveUI();
        _syncURL();
        render();
      });
    });

    // Column + headers
    $$('.column__add').forEach(btn => {
      btn.addEventListener('click', () => openModal(btn.dataset.column));
    });

    // Deadline banner
    $('deadlineBannerClose')?.addEventListener('click', () => {
      state.ui.deadlineBannerClosed = true;
      $('deadlineBanner').hidden = true;
    });
    $('deadlineFilterBtn')?.addEventListener('click', () => {
      state.ui.filter = 'overdue';
      state.ui.deadlineBannerClosed = true;
      $$('.filter-item').forEach(b => b.classList.toggle('active', b.dataset.filter === 'overdue'));
      $('deadlineBanner').hidden = true;
      render();
    });
  }

  function _handleBoardClick(e) {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const { action, id, col } = btn.dataset;
    if (action === 'delete') _confirmDelete(id);
    if (action === 'edit')   openModal(null, id);
    if (action === 'move')   _cycleMove(id, col);
  }

  const _cycleMove = (id, curCol) => {
    const next = C.COLS[(C.COLS.indexOf(curCol) + 1) % C.COLS.length];
    exec(cmdMove(id, curCol, next));
    Toast.show('→', `Перемещено: ${C.COL_LABELS[next]}`);
    announce(`Задача перемещена в ${C.COL_LABELS[next]}`);
  };

  /* ════════════════════════════════════════
     INLINE EDITING (double-click on title)
  ════════════════════════════════════════ */
  function _setupInlineEdit() {
    document.addEventListener('dblclick', e => {
      const title = e.target.closest('.card__title');
      if (!title) return;
      const card  = title.closest('.card');
      if (!card) return;
      const id    = card.dataset.id;
      const task  = state.tasks.find(t => t.id === id);
      if (!task) return;

      title.contentEditable = 'true';
      title.focus();
      // Place cursor at end
      const range = document.createRange();
      range.selectNodeContents(title);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);

      const finish = (save) => {
        title.contentEditable = 'false';
        const newTitle = title.textContent.trim();
        if (save && newTitle && newTitle !== task.title && newTitle.length >= C.TITLE_MIN) {
          const snapshot = { ...task };
          exec(cmdEdit(id, snapshot, { ...snapshot, title: newTitle }));
        } else {
          title.textContent = task.title; // revert
        }
        title.removeEventListener('blur',    onBlur);
        title.removeEventListener('keydown', onKey);
      };

      const onBlur = () => finish(true);
      const onKey  = e => {
        if (e.key === 'Enter') { e.preventDefault(); finish(true); }
        if (e.key === 'Escape') finish(false);
      };

      title.addEventListener('blur',    onBlur,  { once: true });
      title.addEventListener('keydown', onKey);
    });
  }

  /* ════════════════════════════════════════
     KEYBOARD NAVIGATION ON CARDS
  ════════════════════════════════════════ */
  function _setupKeyNav() {
    document.addEventListener('keydown', e => {
      const card = document.activeElement?.closest?.('.card');
      if (!card) return;

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const cards = [...card.closest('.column__cards').querySelectorAll('.card')];
        const idx   = cards.indexOf(card);
        const next  = cards[idx + (e.key === 'ArrowDown' ? 1 : -1)];
        next?.focus();
      }
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const cols  = C.COLS;
        const curCol = card.dataset.col;
        const ci    = cols.indexOf(curCol) + (e.key === 'ArrowRight' ? 1 : -1);
        if (ci < 0 || ci >= cols.length) return;
        const zone  = $(`cards-${cols[ci]}`);
        const first = zone?.querySelector('.card');
        first?.focus();
      }
      if (e.key === ' ') {
        e.preventDefault();
        const id = card.dataset.id;
        const col = card.dataset.col;
        _cycleMove(id, col);
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (e.key === 'Backspace') e.preventDefault();
        _confirmDelete(card.dataset.id);
      }
    });
  }

  /* ════════════════════════════════════════
     MODAL
  ════════════════════════════════════════ */
  const COL_COL = { todo: 'var(--col-todo)', doing: 'var(--col-doing)', done: 'var(--col-done)' };
  let _modalTags = [];

  function openModal(column, editId = null) {
    state.ui.editingId = editId;
    _modalTags = [];
    _clearErrors();

    const task = editId ? state.tasks.find(t => t.id === editId) : null;
    const col  = task?.column ?? column ?? 'todo';

    // Set column indicator
    $('modalColDot').style.background = COL_COL[col] ?? COL_COL.todo;
    $('modalTitle').textContent = task ? 'Редактировать задачу' : `Новая задача · ${C.COL_LABELS[col]}`;
    $('modalSubmit').textContent = task ? 'Сохранить' : 'Создать';

    // Populate form
    $('taskTitle').value = task?.title  ?? '';
    $('taskDesc').value  = task?.desc   ?? '';
    $('taskDue').value   = task?.due    ?? '';
    _updateCharCount();

    // Priority
    $$('.prio-btn').forEach(b => {
      const active = b.dataset.priority === (task?.priority ?? 'low');
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', active);
    });

    // Tags
    _modalTags = [...(task?.tags ?? [])];
    _renderTagChips();

    state.ui.activeCol = col;
    $('modalOverlay').classList.add('open');
    $('modalOverlay').setAttribute('aria-hidden', 'false');
    setTimeout(() => $('taskTitle')?.focus(), 200);
    document.addEventListener('keydown', _onModalKey);
  }

  const closeModal = () => {
    $('modalOverlay').classList.remove('open');
    $('modalOverlay').setAttribute('aria-hidden', 'true');
    state.ui.editingId = null;
    _modalTags = [];
    _clearErrors();
    document.removeEventListener('keydown', _onModalKey);
  };

  const _onModalKey = e => {
    if (e.key === 'Escape') closeModal();
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) _submitModal();
  };

  function _submitModal() {
    const title = $('taskTitle').value.trim();
    const desc  = $('taskDesc').value.trim();
    _clearErrors();

    let ok = true;
    if (!title || title.length < C.TITLE_MIN) {
      _showError('taskTitle', title.length === 0 ? 'Название обязательно' : `Минимум ${C.TITLE_MIN} символа`);
      ok = false;
    }
    if (!ok) return;

    const priority = document.querySelector('.prio-btn.active')?.dataset.priority ?? 'low';
    const due      = $('taskDue').value || null;

    if (state.ui.editingId) {
      const task = state.tasks.find(t => t.id === state.ui.editingId);
      if (!task) return;
      exec(cmdEdit(state.ui.editingId, { ...task }, { ...task, title, desc, priority, due, tags: [..._modalTags] }));
      Toast.show('✎', 'Задача обновлена');
    } else {
      exec(cmdAdd({
        id: uid(), title, desc, priority, tags: [..._modalTags],
        column: state.ui.activeCol,
        createdAt: new Date().toISOString(), updatedAt: null, due, order: state.tasks.length,
      }));
      Toast.show('✦', 'Задача создана');
      announce(`Задача «${title}» добавлена`);
    }
    closeModal();
  }

  const _showError = (inputId, msg) => {
    const input = $(inputId);
    if (!input) return;
    input.classList.add('error');
    const err = document.createElement('p');
    err.className = 'field-error';
    err.id = `${inputId}-err`;
    err.textContent = msg;
    input.setAttribute('aria-describedby', err.id);
    input.insertAdjacentElement('afterend', err);
    input.focus();
  };

  const _clearErrors = () => {
    $$('.field-error').forEach(e => e.remove());
    $$('.error').forEach(e => { e.classList.remove('error'); e.removeAttribute('aria-describedby'); });
  };

  /* Tag editor in modal */
  const _renderTagChips = () => {
    const chips = $('tagChips');
    if (!chips) return;
    chips.innerHTML = _modalTags.map(t => `
      <span class="tag-chip" style="${tagStyle(t)}">
        ${esc(t)}
        <button class="tag-chip__remove" data-tag="${esc(t)}" aria-label="Убрать тег ${esc(t)}">×</button>
      </span>`).join('');
  };

  const _setupTagEditor = () => {
    const input = $('tagInput');
    if (!input) return;

    input.addEventListener('keydown', e => {
      if ((e.key === 'Enter' || e.key === ',') && input.value.trim()) {
        e.preventDefault();
        _addModalTag(input.value.trim());
        input.value = '';
      }
      if (e.key === 'Backspace' && !input.value && _modalTags.length) {
        _modalTags.pop();
        _renderTagChips();
      }
    });

    $('tagChips')?.addEventListener('click', e => {
      const btn = e.target.closest('.tag-chip__remove');
      if (!btn) return;
      _modalTags = _modalTags.filter(t => t !== btn.dataset.tag);
      _renderTagChips();
    });

    $('tagSuggestions')?.addEventListener('click', e => {
      const btn = e.target.closest('.tag-suggestion');
      if (!btn) return;
      _addModalTag(btn.dataset.tag);
    });
  };

  const _addModalTag = tag => {
    const clean = tag.toLowerCase().replace(/[^a-zа-яёa-z0-9-]/gi, '').slice(0, 20);
    if (!clean || _modalTags.includes(clean) || _modalTags.length >= 5) return;
    _modalTags.push(clean);
    _renderTagChips();
  };

  /* Char counter */
  const _updateCharCount = () => {
    const ta  = $('taskDesc');
    const cnt = $('charCount');
    if (!ta || !cnt) return;
    const len = ta.value.length;
    cnt.textContent = len > 0 ? `${len}/${C.DESC_MAX}` : '';
    cnt.className   = `char-count${len > C.DESC_MAX * 0.85 ? ' warn' : ''}${len >= C.DESC_MAX ? ' over' : ''}`;
  };

  /* Priority selection */
  const _setupPrioGroup = () => {
    $$('.prio-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        $$('.prio-btn').forEach(b => { b.classList.remove('active'); b.setAttribute('aria-pressed', 'false'); });
        btn.classList.add('active');
        btn.setAttribute('aria-pressed', 'true');
      });
    });
  };

  /* ════════════════════════════════════════
     CONFIRM DIALOG
  ════════════════════════════════════════ */
  let _confirmCallback = null;

  const _confirmDelete = id => {
    const task = state.tasks.find(t => t.id === id);
    if (!task) return;
    $('confirmMsg').textContent = `Удалить задачу «${task.title}»? Это действие можно отменить через Ctrl+Z.`;
    $('confirmOverlay').classList.add('open');
    $('confirmOverlay').setAttribute('aria-hidden', 'false');
    $('confirmOk').focus();
    _confirmCallback = () => {
      exec(cmdDelete({ ...task }));
      Toast.show('✕', 'Задача удалена · Ctrl+Z отменяет');
    };
  };

  const _setupConfirm = () => {
    $('confirmCancel')?.addEventListener('click', _closeConfirm);
    $('confirmOk')?.addEventListener('click', () => {
      _confirmCallback?.();
      _closeConfirm();
    });
    $('confirmOverlay')?.addEventListener('click', e => {
      if (e.target === $('confirmOverlay')) _closeConfirm();
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && $('confirmOverlay')?.classList.contains('open')) _closeConfirm();
    });
  };

  const _closeConfirm = () => {
    $('confirmOverlay').classList.remove('open');
    $('confirmOverlay').setAttribute('aria-hidden', 'true');
    _confirmCallback = null;
  };

  /* ════════════════════════════════════════
     CLEAR DONE
  ════════════════════════════════════════ */
  const _clearDone = () => {
    const done = state.tasks.filter(t => t.column === 'done');
    if (!done.length) { Toast.show('○', 'Done уже пуст'); return; }
    $('confirmMsg').textContent = `Удалить ${done.length} ${pluralTasks(done.length)} из Done? Это действие можно отменить через Ctrl+Z.`;
    $('confirmOverlay').classList.add('open');
    $('confirmOverlay').setAttribute('aria-hidden', 'false');
    $('confirmOk').focus();
    _confirmCallback = () => {
      exec(cmdBulkDelete(done.map(t => ({ ...t }))));
      Toast.show('✓', `Удалено ${done.length} ${pluralTasks(done.length)}`);
    };
  };

  /* ════════════════════════════════════════
     SEARCH
  ════════════════════════════════════════ */
  const _debouncedSearch = debounce(() => {
    state.ui.search = $('searchInput')?.value ?? '';
    const clear = $('searchClear');
    if (clear) clear.hidden = !state.ui.search;
    Storage.saveUI();
    _syncURL();
    render();
  }, C.SEARCH_DELAY);

  const _setupSearch = () => {
    $('searchInput')?.addEventListener('input', _debouncedSearch);
    $('searchClear')?.addEventListener('click', () => {
      $('searchInput').value = '';
      state.ui.search = '';
      $('searchClear').hidden = true;
      render();
    });
  };

  /* ════════════════════════════════════════
     SIDEBAR
  ════════════════════════════════════════ */
  const toggleSidebar = () => {
    const sb = $('sidebar'), ov = $('sidebarOverlay');
    if (window.innerWidth <= 768) {
      sb.classList.toggle('mobile-open');
      ov?.classList.toggle('visible');
    } else {
      state.ui.sidebarCollapsed = !state.ui.sidebarCollapsed;
      sb.classList.toggle('collapsed', state.ui.sidebarCollapsed);
      $('sidebarToggle')?.setAttribute('aria-expanded', String(!state.ui.sidebarCollapsed));
    }
  };

  /* ════════════════════════════════════════
     SPRINT EDITING
  ════════════════════════════════════════ */
  const _setupSprintEdit = () => {
    const fields = ['sprintName', 'sprintStart', 'sprintEnd', 'sprintGoal'];
    const keys   = ['name', 'start', 'end', 'goal'];
    fields.forEach((id, i) => {
      const el = $(id);
      if (!el) return;
      el.textContent = state.sprint[keys[i]];
      el.addEventListener('blur', () => {
        state.sprint[keys[i]] = el.textContent.trim() || state.sprint[keys[i]];
        el.textContent = state.sprint[keys[i]];
        Storage.saveSprint();
      });
      el.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); el.blur(); }
        if (e.key === 'Escape') { el.textContent = state.sprint[keys[i]]; el.blur(); }
      });
    });
  };

  /* ════════════════════════════════════════
     THEME
  ════════════════════════════════════════ */
  const _applyTheme = theme => {
    document.documentElement.dataset.theme = theme;
    const icon  = $('themeIcon'), label = $('themeLabel');
    if (icon)  icon.textContent  = theme === 'dark' ? '☀' : '☾';
    if (label) label.textContent = theme === 'dark' ? 'Светлая тема' : 'Тёмная тема';
    try { localStorage.setItem(C.STORAGE_THEME, theme); } catch {}
  };

  const _loadTheme = () => {
    const saved  = localStorage.getItem(C.STORAGE_THEME);
    const prefer = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    _applyTheme(saved ?? prefer);
  };

  const toggleTheme = () => {
    _applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  };

  /* ════════════════════════════════════════
     URL SYNC
  ════════════════════════════════════════ */
  const _syncURL = () => {
    const p = new URLSearchParams();
    if (state.ui.filter !== 'all') p.set('filter', state.ui.filter);
    if (state.ui.search)           p.set('q', state.ui.search);
    if (state.ui.view !== 'board') p.set('view', state.ui.view);
    const s = p.toString();
    history.replaceState(null, '', s ? `?${s}` : location.pathname);
  };

  const _loadURL = () => {
    const p = new URLSearchParams(location.search);
    if (p.has('filter')) state.ui.filter = p.get('filter');
    if (p.has('q'))      state.ui.search = p.get('q');
    if (p.has('view'))   state.ui.view   = p.get('view');
  };

  /* ════════════════════════════════════════
     TOAST
  ════════════════════════════════════════ */
  const Toast = (() => {
    let t;
    return {
      show(icon, text) {
        const el = $('toast');
        if (!el) return;
        $('toastIcon').textContent = icon;
        el.querySelector('#toastText').textContent = text;
        el.classList.add('show');
        clearTimeout(t);
        t = setTimeout(() => el.classList.remove('show'), 2800);
      },
    };
  })();

  /* ════════════════════════════════════════
     A11Y
  ════════════════════════════════════════ */
  const announce = msg => {
    const el = $('a11y-live');
    if (!el) return;
    el.textContent = '';
    requestAnimationFrame(() => requestAnimationFrame(() => { el.textContent = msg; }));
  };

  /* ════════════════════════════════════════
     KEYBOARD SHORTCUTS
  ════════════════════════════════════════ */
  const _setupShortcuts = () => {
    document.addEventListener('keydown', e => {
      const inInput = ['INPUT','TEXTAREA'].includes(document.activeElement.tagName)
        || document.activeElement.isContentEditable;

      if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || (e.key === 'z' && e.shiftKey))) { e.preventDefault(); redo(); }
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') { e.preventDefault(); $('searchInput')?.focus(); }
      if (e.key === 'n' && !inInput && !$('modalOverlay')?.classList.contains('open')) openModal('todo');
      if (e.key === 'Escape' && document.activeElement === $('searchInput')) {
        $('searchInput').value = ''; state.ui.search = ''; $('searchClear').hidden = true; render();
        $('searchInput').blur();
      }
    });
  };

  /* ════════════════════════════════════════
     SKELETON
  ════════════════════════════════════════ */
  const _showSkeleton = () => {
    C.COLS.forEach(col => {
      const zone = $(`cards-${col}`);
      if (!zone) return;
      zone.innerHTML = [1,2].map(() => `
        <div class="skeleton-card">
          <div class="skeleton-line" style="width:60px;height:16px;margin-bottom:8px"></div>
          <div class="skeleton-line" style="width:85%;height:14px;margin-bottom:5px"></div>
          <div class="skeleton-line" style="width:60%;height:12px"></div>
        </div>`).join('');
    });
  };

  /* ════════════════════════════════════════
     DEFAULT DATA
  ════════════════════════════════════════ */
  const _defaults = () => {
    const off = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0,10); };
    const now = new Date().toISOString();
    return [
      { id:uid(), title:'Спроектировать систему компонентов', desc:'Figma tokens → CSS variables → документация', priority:'high',   column:'todo',  tags:['design','feature'], createdAt:now, updatedAt:null, due:off(5),  order:0 },
      { id:uid(), title:'Настроить CI/CD pipeline',           desc:'GitHub Actions + деплой на Vercel',              priority:'medium', column:'todo',  tags:['feature'],          createdAt:now, updatedAt:null, due:off(8),  order:1 },
      { id:uid(), title:'Написать unit-тесты',                desc:'Jest + React Testing Library, coverage > 80%',   priority:'high',   column:'todo',  tags:['bug'],              createdAt:now, updatedAt:null, due:off(-1), order:2 },
      { id:uid(), title:'Рефакторинг модуля авторизации',     desc:'Переход на zustand, разделение на атомы',        priority:'low',    column:'doing', tags:['review'],           createdAt:now, updatedAt:null, due:off(3),  order:0 },
      { id:uid(), title:'Оптимизация изображений',            desc:'WebP + lazy load + srcset',                      priority:'medium', column:'doing', tags:['feature'],          createdAt:now, updatedAt:null, due:off(2),  order:1 },
      { id:uid(), title:'Дизайн-аудит мобильной версии',      desc:'Lighthouse performance > 90',                    priority:'high',   column:'done',  tags:['design'],           createdAt:now, updatedAt:null, due:null,    order:0 },
      { id:uid(), title:'Интеграция аналитики',               desc:'Posthog + custom events',                        priority:'low',    column:'done',  tags:['feature'],          createdAt:now, updatedAt:null, due:null,    order:1 },
    ];
  };

  /* ════════════════════════════════════════
     PWA
  ════════════════════════════════════════ */
  const _registerSW = () => {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  };

  /* ════════════════════════════════════════
     INIT
  ════════════════════════════════════════ */
  document.addEventListener('DOMContentLoaded', () => {
    _showSkeleton();

    // Load persisted state
    Storage.loadUI();
    _loadURL();
    Storage.loadSprint();
    _loadTheme();

    // Tasks
    state.tasks = Storage.loadTasks() ?? _defaults();
    if (!Storage.loadTasks()) Storage.saveTasks();

    // Restore search input
    if (state.ui.search) {
      const si = $('searchInput');
      if (si) { si.value = state.ui.search; }
      const sc = $('searchClear');
      if (sc) sc.hidden = false;
    }

    // Restore filter UI
    $$('.filter-item').forEach(b => b.classList.toggle('active', b.dataset.filter === state.ui.filter));

    // Restore view
    const bv = $('boardView'), lv = $('listView');
    if (bv) bv.hidden = state.ui.view !== 'board';
    if (lv) lv.hidden = state.ui.view !== 'list';
    $$('.view-btn').forEach(b => {
      const a = b.dataset.view === state.ui.view;
      b.classList.toggle('active', a);
      b.setAttribute('aria-pressed', a);
    });

    // Set today date
    const hd = $('headerDate');
    if (hd) hd.textContent = new Date().toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });

    // Set min due date
    $('taskDue')?.setAttribute('min', new Date().toISOString().slice(0, 10));

    // Wire up everything
    _setupDelegation();
    _setupSearch();
    _setupShortcuts();
    _setupKeyNav();
    _setupInlineEdit();
    _setupTagEditor();
    _setupPrioGroup();
    _setupConfirm();
    _setupSprintEdit();
    _bindDragZones();
    _syncUndoUI();

    // Sidebar
    $('sidebarToggle')?.addEventListener('click', toggleSidebar);
    $('mobileMenuBtn')?.addEventListener('click', toggleSidebar);
    $('sidebarOverlay')?.addEventListener('click', toggleSidebar);

    // Topbar buttons
    $('undoBtn')?.addEventListener('click', undo);
    $('redoBtn')?.addEventListener('click', redo);
    $('themeBtn')?.addEventListener('click', toggleTheme);
    $('newTaskBtn')?.addEventListener('click', () => openModal('todo'));
    $('clearDoneBtn')?.addEventListener('click', _clearDone);
    $('exportBtn')?.addEventListener('click', () => Storage.exportJSON());
    $('importBtn')?.addEventListener('click', () => {
      const input = Object.assign(document.createElement('input'), { type: 'file', accept: '.json,application/json' });
      input.addEventListener('change', async () => {
        try {
          const imported = await Storage.importJSON(input.files[0]);
          state.tasks = imported;
          state.undoStack = []; state.redoStack = [];
          Storage.saveTasks(); render(); _syncUndoUI();
          Toast.show('↑', `Импортировано ${imported.length} ${pluralTasks(imported.length)}`);
        } catch (err) { Toast.show('✕', err.message); }
      });
      input.click();
    });

    // Modal close
    $('modalClose')?.addEventListener('click', closeModal);
    $('modalCancel')?.addEventListener('click', closeModal);
    $('modalSubmit')?.addEventListener('click', _submitModal);
    $('modalOverlay')?.addEventListener('click', e => { if (e.target === $('modalOverlay')) closeModal(); });
    $('taskDesc')?.addEventListener('input', _updateCharCount);

    // PWA
    _registerSW();

    render();
  });

  /* PUBLIC API */
  return { openModal, closeModal };

})();