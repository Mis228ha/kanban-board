'use strict';

const KanbanApp = (() => {

  /* ════════════════════════════════════════════════════════════
     CONSTANTS — immutable, single source of truth
  ════════════════════════════════════════════════════════════ */

  const CONFIG = Object.freeze({
    STORAGE_KEY:   'flow_kanban_v3',
    THEME_KEY:     'flow_kanban_theme',
    SCHEMA_VER:    3,
    UNDO_LIMIT:    50,
    SEARCH_DELAY:  250,   // ms debounce
    COLUMNS:       ['todo', 'doing', 'done'],
    COLUMN_LABELS: { todo: 'To Do', doing: 'In Progress', done: 'Done' },
    COLUMN_COLORS: {
      todo:  'var(--col-todo)',
      doing: 'var(--col-doing)',
      done:  'var(--col-done)',
    },
    PRIORITIES:    ['low', 'medium', 'high'],
    PRIORITY_LABELS: { low: 'Низкий', medium: 'Средний', high: 'Высокий' },
    TITLE_MAX:  80,
    TITLE_MIN:  2,
    DESC_MAX:   300,
  });

  /* ════════════════════════════════════════════════════════════
     STATE — single mutable state object, never reassigned
  ════════════════════════════════════════════════════════════ */

  const state = {
    tasks:        [],
    undoStack:    [],
    redoStack:    [],
    ui: {
      activeColumn:     'todo',
      activeFilter:     'all',
      searchQuery:      '',
      draggedId:        null,
      editingTaskId:    null,
      sidebarCollapsed: false,
    },
  };

  /* ════════════════════════════════════════════════════════════
     UTILITIES
  ════════════════════════════════════════════════════════════ */

  /** Cryptographically-safe UID (falls back to timestamp+random) */
  function uid() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      return crypto.randomUUID();
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
  }

  /** Prevent XSS: sanitise any string before inserting into DOM */
  function sanitise(str) {
    const el = document.createElement('div');
    el.textContent = String(str ?? '');
    return el.innerHTML;
  }

  /** Generic debounce */
  function debounce(fn, ms) {
    let timer;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), ms);
    };
  }

  /** Russian plural for "задача" */
  function pluralTasks(n) {
    const mod10  = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11)                           return 'задача';
    if ([2, 3, 4].includes(mod10) && ![12, 13, 14].includes(mod100)) return 'задачи';
    return 'задач';
  }

  /** Format ISO string to short locale date */
  function formatDate(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' });
  }

  /**
   * Classify deadline urgency
   * @returns {{ label: string, cls: 'overdue'|'soon'|'' } | null}
   */
  function getDueStatus(dueStr) {
    if (!dueStr) return null;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const due  = new Date(dueStr);
    const diff = Math.ceil((due - today) / 86_400_000);
    if (diff < 0)  return { label: 'Просрочено', cls: 'overdue' };
    if (diff === 0) return { label: 'Сегодня',   cls: 'soon' };
    if (diff === 1) return { label: 'Завтра',    cls: 'soon' };
    if (diff <= 3)  return { label: `${diff} дня`, cls: 'soon' };
    return { label: due.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }), cls: '' };
  }

  /* ════════════════════════════════════════════════════════════
     VALIDATION — pure functions, no side-effects
  ════════════════════════════════════════════════════════════ */

  const Validator = {
    /** @type {Record<string, Array<{test: (v:string)=>boolean, message:string}>>} */
    RULES: {
      title: [
        { test: v => v.length > 0,              message: 'Название обязательно' },
        { test: v => v.length >= CONFIG.TITLE_MIN, message: `Минимум ${CONFIG.TITLE_MIN} символа` },
        { test: v => v.length <= CONFIG.TITLE_MAX, message: `Максимум ${CONFIG.TITLE_MAX} символов` },
      ],
      desc: [
        { test: v => v.length <= CONFIG.DESC_MAX,  message: `Максимум ${CONFIG.DESC_MAX} символов` },
      ],
    },

    /**
     * Validate a single field
     * @returns {{ valid: boolean, message: string }}
     */
    field(name, value) {
      for (const rule of this.RULES[name] ?? []) {
        if (!rule.test(value.trim())) return { valid: false, message: rule.message };
      }
      return { valid: true, message: '' };
    },

    /**
     * Validate full task data object
     * @returns {{ valid: boolean, errors: Record<string, string> }}
     */
    task(data) {
      const errors = {};
      for (const [field, value] of Object.entries(data)) {
        if (this.RULES[field]) {
          const result = this.field(field, String(value ?? ''));
          if (!result.valid) errors[field] = result.message;
        }
      }
      return { valid: Object.keys(errors).length === 0, errors };
    },
  };

  /* ════════════════════════════════════════════════════════════
     STORAGE — isolated I/O layer with error handling
  ════════════════════════════════════════════════════════════ */

  const Storage = {
    load() {
      try {
        const raw = localStorage.getItem(CONFIG.STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return this._migrate(parsed);
      } catch (err) {
        console.error('[KanbanApp] Storage.load failed:', err);
        return null;
      }
    },

    save(tasks) {
      try {
        localStorage.setItem(CONFIG.STORAGE_KEY, JSON.stringify(tasks));
        return true;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'QuotaExceededError') {
          UI.showToast('⚠', 'Хранилище заполнено. Очистите Done или экспортируйте данные.', 'warn');
        } else {
          console.error('[KanbanApp] Storage.save failed:', err);
        }
        return false;
      }
    },

    /**
     * Migrate data from older schema versions.
     * Ensures all fields exist and have valid types.
     */
    _migrate(data) {
      if (!Array.isArray(data)) {
        console.warn('[KanbanApp] Invalid storage shape, resetting');
        return null;
      }
      return data.map((raw, idx) => ({
        id:        typeof raw.id === 'string' ? raw.id : uid(),
        title:     typeof raw.title === 'string' ? raw.title.slice(0, CONFIG.TITLE_MAX) : 'Без названия',
        desc:      typeof raw.desc === 'string'  ? raw.desc.slice(0, CONFIG.DESC_MAX)   : '',
        priority:  CONFIG.PRIORITIES.includes(raw.priority) ? raw.priority : 'low',
        column:    CONFIG.COLUMNS.includes(raw.column)      ? raw.column   : 'todo',
        createdAt: raw.createdAt ? raw.createdAt : new Date().toISOString(),
        updatedAt: raw.updatedAt ?? null,
        due:       typeof raw.due === 'string' ? raw.due : null,
        order:     typeof raw.order === 'number' ? raw.order : idx,
      }));
    },

    exportJSON() {
      const payload = JSON.stringify({ version: CONFIG.SCHEMA_VER, tasks: state.tasks }, null, 2);
      const blob    = new Blob([payload], { type: 'application/json;charset=utf-8' });
      const url     = URL.createObjectURL(blob);
      const anchor  = document.createElement('a');
      anchor.href     = url;
      anchor.download = `kanban-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
      UI.showToast('↓', 'Данные экспортированы');
    },

    async importJSON(file) {
      if (!file || file.type !== 'application/json') {
        throw new Error('Только JSON файлы поддерживаются');
      }
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = ({ target }) => {
          try {
            const json = JSON.parse(target.result);
            // Support both wrapped {version, tasks} and raw [] formats
            const rawTasks = Array.isArray(json) ? json : json.tasks;
            const migrated = this._migrate(rawTasks);
            if (!migrated) throw new Error('Неверный формат данных');
            resolve(migrated);
          } catch (err) {
            reject(new Error(`Ошибка импорта: ${err.message}`));
          }
        };
        reader.onerror = () => reject(new Error('Ошибка чтения файла'));
        reader.readAsText(file, 'utf-8');
      });
    },
  };

  /* ════════════════════════════════════════════════════════════
     COMMAND PATTERN — undo / redo
  ════════════════════════════════════════════════════════════ */

  /**
   * Execute a command and push it to the undo stack.
   * Clears redo stack (new action invalidates forward history).
   * @param {{ execute: () => void, undo: () => void, label: string }} cmd
   */
  function execCmd(cmd) {
    cmd.execute();
    state.undoStack.push(cmd);
    state.redoStack = [];
    if (state.undoStack.length > CONFIG.UNDO_LIMIT) state.undoStack.shift();
    _syncUndoButtons();
  }

  function undoCmd() {
    const cmd = state.undoStack.pop();
    if (!cmd) return;
    cmd.undo();
    state.redoStack.push(cmd);
    _syncUndoButtons();
    UI.showToast('↩', `Отменено: ${cmd.label}`);
  }

  function redoCmd() {
    const cmd = state.redoStack.pop();
    if (!cmd) return;
    cmd.execute();
    state.undoStack.push(cmd);
    _syncUndoButtons();
    UI.showToast('↪', `Повторено: ${cmd.label}`);
  }

  function _syncUndoButtons() {
    const undo = document.getElementById('undoBtn');
    const redo = document.getElementById('redoBtn');
    if (undo) undo.disabled = state.undoStack.length === 0;
    if (redo) redo.disabled = state.redoStack.length === 0;
    if (undo) undo.title = state.undoStack.length
      ? `Отмена: ${state.undoStack.at(-1).label} (Ctrl+Z)` : 'Нечего отменять';
  }

  /* ── Command factories ───────────────────────────────────── */

  function cmdAdd(task) {
    return {
      label: `Добавить "${task.title}"`,
      execute() {
        state.tasks.push(task);
        Storage.save(state.tasks);
        render();
      },
      undo() {
        state.tasks = state.tasks.filter(t => t.id !== task.id);
        Storage.save(state.tasks);
        render();
      },
    };
  }

  function cmdDelete(task) {
    return {
      label: `Удалить "${task.title}"`,
      execute() {
        state.tasks = state.tasks.filter(t => t.id !== task.id);
        Storage.save(state.tasks);
        render();
      },
      undo() {
        state.tasks.push(task);
        Storage.save(state.tasks);
        render();
      },
    };
  }

  function cmdMove(taskId, fromCol, toCol) {
    const task = () => state.tasks.find(t => t.id === taskId);
    return {
      label: `Переместить в ${CONFIG.COLUMN_LABELS[toCol]}`,
      execute() {
        const t = task();
        if (t) { t.column = toCol; t.updatedAt = new Date().toISOString(); }
        Storage.save(state.tasks);
        render();
      },
      undo() {
        const t = task();
        if (t) { t.column = fromCol; t.updatedAt = new Date().toISOString(); }
        Storage.save(state.tasks);
        render();
      },
    };
  }

  function cmdEdit(taskId, oldData, newData) {
    const task = () => state.tasks.find(t => t.id === taskId);
    return {
      label: `Изменить "${newData.title}"`,
      execute() {
        const t = task();
        if (t) Object.assign(t, newData, { updatedAt: new Date().toISOString() });
        Storage.save(state.tasks);
        render();
      },
      undo() {
        const t = task();
        if (t) Object.assign(t, oldData, { updatedAt: new Date().toISOString() });
        Storage.save(state.tasks);
        render();
      },
    };
  }

  function cmdBulkDelete(tasks) {
    const ids = new Set(tasks.map(t => t.id));
    return {
      label: `Очистить Done (${tasks.length})`,
      execute() {
        state.tasks = state.tasks.filter(t => !ids.has(t.id));
        Storage.save(state.tasks);
        render();
      },
      undo() {
        state.tasks.push(...tasks);
        Storage.save(state.tasks);
        render();
      },
    };
  }

  /* ════════════════════════════════════════════════════════════
     RENDER — pure DOM construction, no state mutations
  ════════════════════════════════════════════════════════════ */

  function render() {
    const { searchQuery, activeFilter } = state.ui;

    // Compute visible tasks (filter + search)
    const visible = state.tasks.filter(t => {
      const matchFilter = activeFilter === 'all' || t.priority === activeFilter;
      const q = searchQuery.toLowerCase();
      const matchSearch = !q ||
        t.title.toLowerCase().includes(q) ||
        t.desc.toLowerCase().includes(q);
      return matchFilter && matchSearch;
    });

    // Update page-level counters
    const totalEl = document.getElementById('totalTasks');
    if (totalEl) {
      const n = state.tasks.length;
      totalEl.textContent = `${n} ${pluralTasks(n)}`;
    }

    const fragment = document.createDocumentFragment();

    CONFIG.COLUMNS.forEach(col => {
      const container = document.getElementById(`cards-${col}`);
      if (!container) return;

      const allInCol  = state.tasks.filter(t => t.column === col);
      const showCards = visible.filter(t => t.column === col);
      const isFiltered = searchQuery || activeFilter !== 'all';

      // Badges & sidebar stats
      _updateBadge(col, allInCol.length);
      _updateSidebarStat(col, allInCol.length);

      // Build cards via DocumentFragment for performance
      const colFragment = document.createDocumentFragment();

      if (showCards.length === 0) {
        colFragment.appendChild(_buildEmptyState(isFiltered));
      } else {
        showCards.forEach((task, i) => {
          const el = _buildCard(task);
          el.style.animationDelay = `${i * 35}ms`;
          colFragment.appendChild(el);
        });
      }

      container.replaceChildren(colFragment);
    });

    _updateProgressBars();
    _updateSprintProgress();
    _updatePageDate();
  }

  function _updateBadge(col, count) {
    const badge = document.getElementById(`badge-${col}`);
    if (!badge) return;
    badge.textContent    = count;
    badge.style.color      = count ? 'var(--text-primary)' : '';
    badge.style.background = count ? 'var(--bg-active)'    : '';
  }

  function _updateSidebarStat(col, count) {
    const el = document.getElementById(`stat-${col}`);
    if (el) el.textContent = count;
  }

  function _updateProgressBars() {
    const total = state.tasks.length || 1;
    CONFIG.COLUMNS.forEach(col => {
      const n    = state.tasks.filter(t => t.column === col).length;
      const fill = document.getElementById(`progress-${col}`);
      if (fill) fill.style.width = `${Math.round((n / total) * 100)}%`;
    });
  }

  function _updateSprintProgress() {
    const total = state.tasks.length;
    const done  = state.tasks.filter(t => t.column === 'done').length;
    const pct   = total ? Math.round((done / total) * 100) : 0;
    const bar   = document.getElementById('sprintProgress');
    const label = document.getElementById('sprintPct');
    if (bar)   bar.style.width   = `${pct}%`;
    if (label) label.textContent = `${pct}%`;
  }

  function _updatePageDate() {
    const el = document.getElementById('headerDate');
    if (el && !el.dataset.set) {
      el.textContent  = new Date().toLocaleDateString('ru-RU', {
        weekday: 'long', day: 'numeric', month: 'long',
      });
      el.dataset.set = '1';
    }
  }

  /* ── Card builder ───────────────────────────────────────── */

  function _buildCard(task) {
    const card = document.createElement('article');
    card.className   = `card${task.column === 'done' ? ' done-card' : ''}`;
    card.dataset.id  = task.id;
    card.dataset.col = task.column;
    card.draggable   = true;
    card.setAttribute('role', 'listitem');
    card.setAttribute('aria-label', task.title);

    const due     = getDueStatus(task.due);
    const dueHtml = due
      ? `<span class="card__due card__due--${due.cls}" aria-label="Срок: ${due.label}">${sanitise(due.label)}</span>`
      : '';

    const editedHtml = task.updatedAt
      ? `<span class="card__edited" title="Изменено ${formatDate(task.updatedAt)}">✎</span>`
      : '';

    // NOTE: data-action attributes are used by event delegation — NO inline onclick
    card.innerHTML = `
      <div class="card__top">
        <span class="card__priority-chip card__priority-chip--${task.priority}">
          ${sanitise(CONFIG.PRIORITY_LABELS[task.priority])}
        </span>
        <div style="display:flex;gap:4px;align-items:center">
          ${editedHtml}
          <span class="card__handle" aria-hidden="true">⋮⋮</span>
        </div>
      </div>
      <p class="card__title">${sanitise(task.title)}</p>
      ${task.desc ? `<p class="card__desc">${sanitise(task.desc)}</p>` : ''}
      <div class="card__footer">
        <div class="card__meta">
          <span class="card__date">
            <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
              <rect x="1" y="1.5" width="9" height="8.5" rx="2" stroke="currentColor" stroke-width="1"/>
              <path d="M3.5 1v1.5M7.5 1v1.5M1 4.5h9" stroke="currentColor" stroke-width="1" stroke-linecap="round"/>
            </svg>
            ${formatDate(task.createdAt)}
          </span>
          ${dueHtml}
        </div>
        <div class="card__actions" role="group" aria-label="Действия с задачей">
          <button class="card__btn" data-action="move" data-id="${task.id}" data-col="${task.column}"
            title="Переместить в следующую колонку" aria-label="Переместить задачу">
            <svg width="13" height="13" viewBox="0 0 13 13" fill="none" aria-hidden="true">
              <path d="M2 6.5h9M7 3l3.5 3.5L7 10" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </button>
          <button class="card__btn card__btn--edit" data-action="edit" data-id="${task.id}"
            title="Редактировать задачу" aria-label="Редактировать">
            <svg width="13" height="13" viewBox="0 0 13 13" fill="none" aria-hidden="true">
              <path d="M2 9.5L8.5 3l1.5 1.5L3.5 11H2V9.5z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>
              <path d="M7 4.5l1.5 1.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>
            </svg>
          </button>
          <button class="card__btn card__btn--delete" data-action="delete" data-id="${task.id}"
            title="Удалить задачу" aria-label="Удалить">
            <svg width="13" height="13" viewBox="0 0 13 13" fill="none" aria-hidden="true">
              <path d="M3 3l7 7M10 3l-7 7" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
            </svg>
          </button>
        </div>
      </div>
    `;

    card.addEventListener('dragstart', _onDragStart);
    card.addEventListener('dragend',   _onDragEnd);

    return card;
  }

  function _buildEmptyState(isFiltered) {
    const div = document.createElement('div');
    div.className = 'empty-state';
    div.setAttribute('aria-live', 'polite');
    div.innerHTML = `
      <div class="empty-state__icon" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <rect x="2" y="2" width="12" height="12" rx="3" stroke="currentColor" stroke-width="1.2"/>
          <path d="M5 8h6M5 5.5h3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>
        </svg>
      </div>
      <p class="empty-state__title">${isFiltered ? 'Ничего не найдено' : 'Нет задач'}</p>
      <p class="empty-state__sub">${isFiltered ? 'Попробуйте другой фильтр или запрос' : 'Нажмите + чтобы добавить'}</p>
    `;
    return div;
  }

  /* ════════════════════════════════════════════════════════════
     EVENT DELEGATION — one listener on the board
  ════════════════════════════════════════════════════════════ */

  function _setupBoardDelegation() {
    const board = document.getElementById('board');
    if (!board) return;

    board.addEventListener('click', e => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;

      const { action, id, col } = btn.dataset;

      switch (action) {
        case 'delete': _handleDelete(id);       break;
        case 'edit':   _openEditModal(id);       break;
        case 'move':   _handleCycleMove(id, col); break;
      }
    });
  }

  /* ════════════════════════════════════════════════════════════
     TASK OPERATIONS
  ════════════════════════════════════════════════════════════ */

  function _handleDelete(id) {
    const task = state.tasks.find(t => t.id === id);
    if (!task) return;
    execCmd(cmdDelete({ ...task })); // spread: preserve snapshot for undo
    UI.showToast('✕', 'Задача удалена · Ctrl+Z отменяет');
  }

  function _handleCycleMove(id, currentCol) {
    const order = CONFIG.COLUMNS;
    const next  = order[(order.indexOf(currentCol) + 1) % order.length];
    execCmd(cmdMove(id, currentCol, next));
    UI.showToast('→', `Перемещено в ${CONFIG.COLUMN_LABELS[next]}`);
  }

  /* ── Add task ───────────────────────────────────────────── */

  function addTask() {
    const title = _el('taskTitle').value.trim();
    const desc  = _el('taskDesc').value.trim();

    const { valid, errors } = Validator.task({ title, desc });

    if (!valid) {
      _showFieldErrors(errors);
      return;
    }

    const priority = document.querySelector('.prio-chip.active')?.dataset.priority ?? 'low';
    const due      = _el('taskDue').value || null;

    const task = {
      id:        uid(),
      title,
      desc,
      priority,
      column:    state.ui.activeColumn,
      createdAt: new Date().toISOString(),
      updatedAt: null,
      due,
      order:     state.tasks.length,
    };

    execCmd(cmdAdd(task));
    closeModal();
    _announce(`Задача "${task.title}" добавлена`);
    UI.showToast('✦', 'Задача создана');
  }

  /* ── Edit task ──────────────────────────────────────────── */

  function _openEditModal(id) {
    const task = state.tasks.find(t => t.id === id);
    if (!task) return;

    state.ui.editingTaskId = id;

    // Re-use the same modal, switch to edit mode
    _el('taskTitle').value = task.title;
    _el('taskDesc').value  = task.desc;
    _el('taskDue').value   = task.due ?? '';

    document.querySelectorAll('.prio-chip').forEach(b => {
      b.classList.toggle('active', b.dataset.priority === task.priority);
    });

    _el('modalColIndicator').style.background = CONFIG.COLUMN_COLORS[task.column];
    _el('modalTitle').textContent = `Редактировать задачу`;
    _el('modalSubmitBtn').textContent = 'Сохранить';

    _openModalOverlay(task.column);
  }

  function _saveEdit() {
    const id    = state.ui.editingTaskId;
    const task  = state.tasks.find(t => t.id === id);
    if (!task) return;

    const title = _el('taskTitle').value.trim();
    const desc  = _el('taskDesc').value.trim();

    const { valid, errors } = Validator.task({ title, desc });
    if (!valid) { _showFieldErrors(errors); return; }

    const priority = document.querySelector('.prio-chip.active')?.dataset.priority ?? task.priority;
    const due      = _el('taskDue').value || null;

    const oldData = { title: task.title, desc: task.desc, priority: task.priority, due: task.due };
    const newData = { title, desc, priority, due };

    execCmd(cmdEdit(id, oldData, newData));
    closeModal();
    UI.showToast('✎', 'Задача обновлена');
  }

  /* ── Clear Done ─────────────────────────────────────────── */

  function clearDone() {
    const doneTasks = state.tasks.filter(t => t.column === 'done');
    if (doneTasks.length === 0) { UI.showToast('○', 'Done уже пуст'); return; }
    execCmd(cmdBulkDelete(doneTasks.map(t => ({ ...t })))); // snapshots for undo
    UI.showToast('✓', `Удалено ${doneTasks.length} ${pluralTasks(doneTasks.length)} · Ctrl+Z отменяет`);
  }

  /* ── Validation UI ──────────────────────────────────────── */

  function _showFieldErrors(errors) {
    _clearFieldErrors();
    for (const [field, message] of Object.entries(errors)) {
      const input = _el(`task${field.charAt(0).toUpperCase() + field.slice(1)}`);
      if (!input) continue;
      input.classList.add('input--error');
      input.setAttribute('aria-invalid', 'true');
      const errEl = document.createElement('p');
      errEl.className = 'field-error';
      errEl.textContent = message;
      errEl.id = `${field}-error`;
      input.setAttribute('aria-describedby', errEl.id);
      input.insertAdjacentElement('afterend', errEl);
      if (Object.keys(errors)[0] === field) input.focus();
    }
  }

  function _clearFieldErrors() {
    document.querySelectorAll('.field-error').forEach(el => el.remove());
    document.querySelectorAll('.input--error').forEach(el => {
      el.classList.remove('input--error');
      el.removeAttribute('aria-invalid');
      el.removeAttribute('aria-describedby');
    });
  }

  /* ════════════════════════════════════════════════════════════
     DRAG & DROP
  ════════════════════════════════════════════════════════════ */

  function _onDragStart(e) {
    state.ui.draggedId = e.currentTarget.dataset.id;
    e.currentTarget.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', state.ui.draggedId);
  }

  function _onDragEnd(e) {
    e.currentTarget.classList.remove('dragging');
    state.ui.draggedId = null;
    document.querySelectorAll('.column__cards').forEach(z => z.classList.remove('drag-over-zone'));
    document.querySelectorAll('.column').forEach(c => c.classList.remove('drag-over'));
  }

  function handleDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    e.currentTarget.classList.add('drag-over-zone');
    e.currentTarget.closest('.column')?.classList.add('drag-over');
  }

  function handleDragLeave(e) {
    if (!e.currentTarget.contains(e.relatedTarget)) {
      e.currentTarget.classList.remove('drag-over-zone');
      e.currentTarget.closest('.column')?.classList.remove('drag-over');
    }
  }

  function handleDrop(e, targetCol) {
    e.preventDefault();
    e.currentTarget.classList.remove('drag-over-zone');
    e.currentTarget.closest('.column')?.classList.remove('drag-over');

    const { draggedId } = state.ui;
    if (!draggedId) return;

    const task = state.tasks.find(t => t.id === draggedId);
    if (task && task.column !== targetCol) {
      execCmd(cmdMove(draggedId, task.column, targetCol));
    }
  }

  /* ════════════════════════════════════════════════════════════
     MODAL
  ════════════════════════════════════════════════════════════ */

  function openModal(column) {
    state.ui.editingTaskId = null; // ensure add mode

    _el('taskTitle').value = '';
    _el('taskDesc').value  = '';
    _el('taskDue').value   = '';
    _clearFieldErrors();

    document.querySelectorAll('.prio-chip').forEach(b => b.classList.remove('active'));
    document.querySelector('.prio-chip--low')?.classList.add('active');

    _el('modalColIndicator').style.background = CONFIG.COLUMN_COLORS[column];
    _el('modalTitle').textContent = `Новая задача · ${CONFIG.COLUMN_LABELS[column]}`;
    _el('modalSubmitBtn').textContent = 'Создать задачу';

    state.ui.activeColumn = column;
    _openModalOverlay(column);
  }

  function _openModalOverlay(column) {
    _el('modalOverlay').classList.add('open');
    _el('modalOverlay').setAttribute('aria-hidden', 'false');
    setTimeout(() => _el('taskTitle')?.focus(), 220);
    document.addEventListener('keydown', _onModalKey);
  }

  function closeModal() {
    _el('modalOverlay').classList.remove('open');
    _el('modalOverlay').setAttribute('aria-hidden', 'true');
    state.ui.editingTaskId = null;
    _clearFieldErrors();
    document.removeEventListener('keydown', _onModalKey);
  }

  function closeModalOnOverlay(e) {
    if (e.target === _el('modalOverlay')) closeModal();
  }

  function _onModalKey(e) {
    if (e.key === 'Escape') closeModal();
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) _handleModalSubmit();
  }

  function _handleModalSubmit() {
    if (state.ui.editingTaskId) {
      _saveEdit();
    } else {
      addTask();
    }
  }

  function selectPriority(btn) {
    document.querySelectorAll('.prio-chip').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  }

  /* ════════════════════════════════════════════════════════════
     SEARCH & FILTER
  ════════════════════════════════════════════════════════════ */

  const _debouncedSearch = debounce(() => {
    state.ui.searchQuery = _el('searchInput').value.trim();
    render();
  }, CONFIG.SEARCH_DELAY);

  function handleSearch() {
    _debouncedSearch();
  }

  function setFilter(btn, filter) {
    state.ui.activeFilter = filter;
    document.querySelectorAll('.filter-item').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    render();
  }

  /* ════════════════════════════════════════════════════════════
     SIDEBAR & THEME
  ════════════════════════════════════════════════════════════ */

  function toggleSidebar() {
    const sidebar = _el('sidebar');
    const overlay = _el('sidebarOverlay');
    if (!sidebar) return;

    if (window.innerWidth <= 768) {
      sidebar.classList.toggle('mobile-open');
      overlay?.classList.toggle('visible');
    } else {
      state.ui.sidebarCollapsed = !state.ui.sidebarCollapsed;
      sidebar.classList.toggle('collapsed', state.ui.sidebarCollapsed);
    }
  }

  function toggleTheme() {
    const html  = document.documentElement;
    const next  = html.dataset.theme === 'dark' ? 'light' : 'dark';
    html.dataset.theme = next;
    localStorage.setItem(CONFIG.THEME_KEY, next);
    _syncThemeUI(next);
  }

  function _loadTheme() {
    const saved  = localStorage.getItem(CONFIG.THEME_KEY);
    const prefer = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    const theme  = saved ?? prefer;
    document.documentElement.dataset.theme = theme;
    _syncThemeUI(theme);
  }

  function _syncThemeUI(theme) {
    const icon  = _el('themeIcon');
    const label = _el('themeLabel');
    if (icon)  icon.textContent  = theme === 'dark' ? '☀' : '☾';
    if (label) label.textContent = theme === 'dark' ? 'Светлая тема' : 'Тёмная тема';
  }

  /* ════════════════════════════════════════════════════════════
     EXPORT / IMPORT
  ════════════════════════════════════════════════════════════ */

  function exportData() {
    Storage.exportJSON();
  }

  function triggerImport() {
    const input = document.createElement('input');
    input.type   = 'file';
    input.accept = '.json,application/json';
    input.addEventListener('change', async () => {
      const file = input.files[0];
      if (!file) return;
      try {
        const imported = await Storage.importJSON(file);
        state.tasks = imported;
        state.undoStack = [];
        state.redoStack = [];
        Storage.save(state.tasks);
        render();
        _syncUndoButtons();
        UI.showToast('↑', `Импортировано ${imported.length} ${pluralTasks(imported.length)}`);
      } catch (err) {
        UI.showToast('✕', err.message, 'error');
      }
    });
    input.click();
  }

  /* ════════════════════════════════════════════════════════════
     UI MODULE — toast, announcements, shared UI helpers
  ════════════════════════════════════════════════════════════ */

  const UI = (() => {
    let toastTimer;

    function showToast(icon, text, type = 'info') {
      const toast   = _el('toast');
      const iconEl  = _el('toastIcon');
      const textEl  = _el('toastText');
      if (!toast) return;
      if (iconEl) iconEl.textContent = icon;
      if (textEl) textEl.textContent = text;
      toast.dataset.type = type;
      toast.classList.add('show');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => toast.classList.remove('show'), 2800);
    }

    return { showToast };
  })();

  /* ════════════════════════════════════════════════════════════
     ACCESSIBILITY
  ════════════════════════════════════════════════════════════ */

  /** Announce changes to screen readers */
  function _announce(message) {
    let region = document.getElementById('a11y-announce');
    if (!region) {
      region = document.createElement('div');
      region.id = 'a11y-announce';
      region.setAttribute('aria-live', 'assertive');
      region.setAttribute('aria-atomic', 'true');
      region.className = 'visually-hidden';
      document.body.appendChild(region);
    }
    region.textContent = '';
    // Double rAF ensures the DOM update is flushed before setting text
    requestAnimationFrame(() => requestAnimationFrame(() => {
      region.textContent = message;
    }));
  }

  /* ════════════════════════════════════════════════════════════
     KEYBOARD SHORTCUTS
  ════════════════════════════════════════════════════════════ */

  function _setupKeyboardShortcuts() {
    document.addEventListener('keydown', e => {
      const inInput = ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName);

      // Ctrl/⌘+Z — undo
      if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
        e.preventDefault();
        undoCmd();
      }
      // Ctrl/⌘+Shift+Z or Ctrl+Y — redo
      if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || (e.key === 'z' && e.shiftKey))) {
        e.preventDefault();
        redoCmd();
      }
      // Ctrl/⌘+K — focus search
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        _el('searchInput')?.focus();
      }
      // N — new task (when not in input)
      if (e.key === 'n' && !inInput && !_el('modalOverlay')?.classList.contains('open')) {
        openModal('todo');
      }
      // Escape in search — clear search
      if (e.key === 'Escape' && document.activeElement === _el('searchInput')) {
        _el('searchInput').value = '';
        state.ui.searchQuery = '';
        render();
        _el('searchInput').blur();
      }
    });
  }

  /* ════════════════════════════════════════════════════════════
     DOM HELPERS
  ════════════════════════════════════════════════════════════ */

  /** Shorthand for getElementById */
  function _el(id) {
    return document.getElementById(id);
  }

  /* ════════════════════════════════════════════════════════════
     DEFAULT DATA
  ════════════════════════════════════════════════════════════ */

  function _defaultTasks() {
    const offsetDate = (n) => {
      const d = new Date();
      d.setDate(d.getDate() + n);
      return d.toISOString().slice(0, 10);
    };
    const now = new Date().toISOString();
    return [
      { id: uid(), title: 'Спроектировать систему компонентов', desc: 'Figma tokens → CSS variables → документация', priority: 'high',   column: 'todo',  createdAt: now, updatedAt: null, due: offsetDate(5),  order: 0 },
      { id: uid(), title: 'Настроить CI/CD pipeline',           desc: 'GitHub Actions + деплой на Vercel',              priority: 'medium', column: 'todo',  createdAt: now, updatedAt: null, due: offsetDate(8),  order: 1 },
      { id: uid(), title: 'Написать unit-тесты',                desc: 'Jest + React Testing Library, coverage > 80%',   priority: 'high',   column: 'todo',  createdAt: now, updatedAt: null, due: offsetDate(-1), order: 2 },
      { id: uid(), title: 'Рефакторинг модуля авторизации',     desc: 'Переход на zustand + разделение на атомы',       priority: 'low',    column: 'doing', createdAt: now, updatedAt: null, due: offsetDate(3),  order: 0 },
      { id: uid(), title: 'Оптимизация изображений',            desc: 'WebP + lazy load + srcset',                      priority: 'medium', column: 'doing', createdAt: now, updatedAt: null, due: offsetDate(2),  order: 1 },
      { id: uid(), title: 'Дизайн-аудит мобильной версии',      desc: 'Lighthouse performance > 90',                   priority: 'high',   column: 'done',  createdAt: now, updatedAt: null, due: null,            order: 0 },
      { id: uid(), title: 'Интеграция аналитики',               desc: 'Posthog + custom events',                        priority: 'low',    column: 'done',  createdAt: now, updatedAt: null, due: null,            order: 1 },
    ];
  }

  /* ════════════════════════════════════════════════════════════
     INIT
  ════════════════════════════════════════════════════════════ */

  function _init() {
    // Load data
    const saved = Storage.load();
    state.tasks = saved ?? _defaultTasks();
    if (!saved) Storage.save(state.tasks);

    // Theme (respects OS preference if not set)
    _loadTheme();

    // Event delegation for card actions
    _setupBoardDelegation();

    // Keyboard shortcuts
    _setupKeyboardShortcuts();

    // Sidebar & menu buttons
    _el('sidebarToggle')?.addEventListener('click', toggleSidebar);
    _el('mobileMenuBtn')?.addEventListener('click', toggleSidebar);

    // Modal submit
    _el('modalSubmitBtn')?.addEventListener('click', _handleModalSubmit);

    // Set min date for due input
    _el('taskDue')?.setAttribute('min', new Date().toISOString().slice(0, 10));

    // Initial undo button state
    _syncUndoButtons();

    // Render
    render();
  }

  // Start on DOM ready
  document.addEventListener('DOMContentLoaded', _init);

  /* ════════════════════════════════════════════════════════════
     PUBLIC API — only expose what HTML templates need
  ════════════════════════════════════════════════════════════ */
  return {
    openModal,
    closeModal,
    closeModalOnOverlay,
    addTask,
    clearDone,
    handleSearch,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    selectPriority,
    setFilter,
    toggleSidebar,
    toggleTheme,
    exportData,
    triggerImport,
    undo: undoCmd,
    redo: redoCmd,
  };

})();