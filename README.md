# ◈ Kanban Board

Минималистичная Kanban-доска в стиле Trello — чистый HTML, CSS и JavaScript без зависимостей.

![preview](https://img.shields.io/badge/vanilla-JS-f7df1e?style=flat-square&logo=javascript)
![license](https://img.shields.io/badge/license-MIT-green?style=flat-square)

---

## Возможности

| Функция | Описание |
|---|---|
| **3 колонки** | To Do → Doing → Done |
| **Добавление задач** | Название, описание и приоритет (низкий / средний / высокий) |
| **Удаление задач** | Кнопка × на каждой карточке |
| **Drag & Drop** | Перетаскивание карточек между колонками (HTML5 DnD API) |
| **localStorage** | Автосохранение — данные не теряются при перезагрузке |
| **Адаптивность** | Корректное отображение на мобильных устройствах |

---

## Запуск

Никаких зависимостей, сборки или сервера не нужно:

```bash
git clone https://github.com/Mis228ha/kanban-board.git
cd kanban-board
# Просто откройте index.html в браузере:
open index.html          # macOS
xdg-open index.html      # Linux
start index.html         # Windows
```

---

## Архитектура кода

### Хранение данных

```js
// Массив задач — единственный источник истины
let tasks = loadTasks(); // из localStorage или дефолтные данные

// Структура задачи
{
  id:        'abc12',           // уникальный ID (timestamp + random)
  title:     'Написать тесты',
  desc:      'Jest + RTL',
  priority:  'high',            // 'low' | 'medium' | 'high'
  column:    'todo',            // 'todo' | 'doing' | 'done'
  createdAt: '2024-01-15T...',  // ISO строка
}
```

### Жизненный цикл

```
addTask() ──► tasks.push() ──► saveTasks() ──► render()
deleteTask()─► tasks.filter()─► saveTasks() ──► render()
moveTask() ──► task.column= ──► saveTasks() ──► render()
```

### Drag & Drop API

```
dragstart ──► сохраняем draggedId, добавляем класс .dragging
dragover  ──► e.preventDefault(), подсвечиваем зону
dragleave ──► убираем подсветку (с проверкой дочерних элементов)
drop      ──► moveTask(draggedId, targetColumn)
dragend   ──► очищаем все состояния
```

---

## Дизайн-решения

- **Тёмная тема** — единственная, не требует переключателя
- **Акцент** — золотисто-янтарный `#c9a84c` для интерактивных элементов
- **Типографика** — Syne (display/заголовки) + DM Sans (UI/текст)
- **Анимации** — только CSS-transitions и @keyframes, без JS-анимаций
- **Цвета приоритетов** — зелёный / янтарный / красный с полупрозрачным фоном

---

## Горячие клавиши

| Клавиша | Действие |
|---|---|
| `Ctrl + Enter` | Сохранить задачу в модальном окне |
| `Escape` | Закрыть модальное окно |

---

## Браузерная поддержка

Chrome 90+, Firefox 88+, Safari 14+, Edge 90+

---

## Лицензия

MIT — используй свободно.
