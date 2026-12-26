/**
 * Activity: what was added, changed, completed and deleted, by whom and when,
 * read from the document's own history. Nothing extra is stored.
 *
 * History can be long and tasks can hold long notes, so as little as possible
 * is read: from the newest change backwards, only as far as needed to fill the
 * rows asked for, skipping changes that cannot matter. Old versions are read
 * one task at a time, never as whole documents, which would take a tenth of a
 * second each. That goes through Automerge's backend, since the public API can
 * only show a whole document at an earlier point.
 */
import * as Automerge from '@automerge/automerge';
import { toPlainTask } from './task.js';

// The app saves while you type, so one edit is many changes. Such saves of the
// same task are one row when no more than this apart.
const AUTOSAVE = 'Update Task';
const MERGE_SECONDS = 5 * 60;
// Fields worth showing. Order, snoozing and reminders are left out on purpose.
const FIELDS = ['name', 'notes', 'checklist', 'tags', 'projectId'];
// Changes that write the whole document rather than do something to a task.
const COMPACTED = 'Compact history';
const WHOLE_DOCUMENT = [COMPACTED, 'Migration from v1'];

const MAX_BLOCK_MS = 12;

// History never changes, so what has been read from it is kept.
let _rows = new Map();    // entry signature -> described row (or null)
let _touches = new Map(); // change hash -> what it did, see HistoryReader.read

export function resetActivity() {
  _rows = new Map();
  _touches = new Map();
}

export function parseMessage(message) {
  try {
    const parsed = JSON.parse(message);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch { /* from before messages were structured */ }
  return { op: message || null };
}

// --- One task at an earlier point ---

function taskAt(backend, object, heads) {
  if (heads.length === 0) return null;
  try {
    const task = backend.materialize(object, heads);
    return task && task.id !== undefined ? toPlainTask(task) : null;
  } catch {
    return null; // did not exist yet
  }
}

function valueAt(backend, object, key, heads) {
  try {
    return backend.getWithType(object, key, heads) || null; // [type, value or object id]
  } catch {
    return null;
  }
}

// --- Reading backwards ---

class HistoryReader {
  // With `device`, only entries by that device are complete; others are read
  // just enough to tell its edits apart.
  constructor(doc, device) {
    this.doc = doc;
    this.device = device;
    this.backend = Automerge.getBackend(doc);
    this.metas = Automerge.getChangesMetaSince(doc, []);
    this.messages = this.metas.map(m => parseMessage(m.message));
    this.position = this.metas.length;
    // Nothing older than the device's first change is of interest.
    this.end = device === undefined ? 0 : Math.max(0, this.messages.findIndex(m => (m.device ?? null) === device));
    if (device !== undefined && !this.messages.some(m => (m.device ?? null) === device)) this.end = this.position;
    this.lists = new Set();    // object ids of the todos list
    this.tasks = new Map();    // object id of a task -> its id
    this.owners = new Map();   // object id of a nested value -> { task: object id, field }
    this.entries = [];         // newest first
    this.oldest = new Map();   // task id -> the entry an older change may join
    this.typing = null;        // the entry the last read autosave belongs to
    if (doc.todos) {
      this.lists.add(Automerge.getObjectId(doc.todos));
      for (const task of doc.todos) {
        const object = Automerge.getObjectId(task);
        this.tasks.set(object, task.id);
        if (!task.checklist) continue;
        const owner = { task: object, field: 'checklist' };
        this.owners.set(Automerge.getObjectId(task.checklist), owner);
        for (const item of task.checklist) this.owners.set(Automerge.getObjectId(item), owner);
      }
    }
  }

  learnChecklist(list, task, heads) {
    const owner = { task, field: 'checklist' };
    this.owners.set(list, owner);
    let length = 0;
    try { length = this.backend.length(list, heads); } catch { /* not a list at that point */ }
    for (let i = 0; i < length; i++) {
      const item = valueAt(this.backend, list, i, heads);
      if (item?.[0] === 'map') this.owners.set(item[1], owner);
    }
  }

  // Learn about a task that no longer exists. False if it is not a task.
  learnTask(object, heads) {
    const id = valueAt(this.backend, object, 'id', heads);
    if (!id || !valueAt(this.backend, object, 'name', heads)) return false;
    this.tasks.set(object, id[1]);
    const list = valueAt(this.backend, object, 'checklist', heads);
    if (list?.[0] === 'list') this.learnChecklist(list[1], object, heads);
    return true;
  }

  // Look through the whole document as it was. Slow, and hardly ever needed.
  learnAll(heads) {
    for (const task of (heads.length && Automerge.view(this.doc, heads).todos) || []) {
      this.learnTask(Automerge.getObjectId(task), heads);
    }
  }

  // What a change did: [{ object, task: id, added, deleted, fields }]
  read(meta) {
    const known = _touches.get(meta.hash);
    if (known) {
      for (const t of known) this.tasks.set(t.object, t.task);
      return known;
    }
    const { ops, startOp, actor, deps } = Automerge.inspectChange(this.doc, meta.hash);
    const idOf = i => `${startOp + i}@${actor}`;
    const created = new Set();
    ops.forEach((op, i) => {
      if (!op.action.startsWith('make')) return;
      const id = idOf(i);
      created.add(id);
      if (op.obj === '_root') { if (op.key === 'todos') this.lists.add(id); }
      else if (this.lists.has(op.obj)) { if (!this.tasks.has(id)) this.tasks.set(id, null); }
      else if (!this.tasks.has(op.obj) && !this.owners.has(op.obj) && !created.has(op.obj)) this.learnTask(op.obj, deps);
      if (this.tasks.has(op.obj)) {
        this.owners.set(id, { task: op.obj, field: op.key });
        if (op.key === 'checklist') op.pred.forEach(p => this.learnChecklist(p, op.obj, deps));
      } else if (this.owners.has(op.obj)) this.owners.set(id, this.owners.get(op.obj));
    });

    const isKnown = obj => obj === '_root' || created.has(obj) || this.lists.has(obj) || this.tasks.has(obj) || this.owners.has(obj);
    let searched = false;
    const touched = new Map();
    const touch = (object) => {
      if (!touched.has(object)) touched.set(object, { object, task: null, added: false, deleted: false, fields: new Set() });
      return touched.get(object);
    };
    ops.forEach((op, i) => {
      if (!isKnown(op.obj) && !this.learnTask(op.obj, deps) && !searched) {
        searched = true;
        this.learnAll(deps);
      }
      if (this.lists.has(op.obj)) {
        if (op.action === 'makeMap') touch(idOf(i)).added = true;
        else if (op.action === 'del') {
          for (const p of op.pred) if (this.tasks.has(p) || this.learnTask(p, deps)) touch(p).deleted = true;
        }
      } else if (this.tasks.has(op.obj)) {
        if (op.key === 'id' && op.value !== undefined) this.tasks.set(op.obj, op.value);
        touch(op.obj).fields.add(op.key);
      } else if (this.owners.has(op.obj)) {
        const { task, field } = this.owners.get(op.obj);
        touch(task).fields.add(field);
      }
    });
    const result = [...touched.values()];
    for (const t of result) t.task = this.tasks.get(t.object);
    _touches.set(meta.hash, result);
    return result;
  }

  // Whether `meta` is one more autosave of the task being typed in. Reading
  // the change itself would mean going through every character of its notes.
  continuesTyping(meta, message, device) {
    const entry = this.typing;
    if (!entry || message.op !== AUTOSAVE || message.undoes || entry.device !== device || !entry.autosave
      || this.oldest.get(entry.task) !== entry || entry.start - meta.time > MERGE_SECONDS) return false;
    if (_touches.has(meta.hash)) return false; // already read, which is quicker still
    const at = (key, heads) => valueAt(this.backend, entry.object, key, heads)?.[1];
    const before = at('updated', meta.deps);
    return before !== undefined && before !== at('updated', [meta.hash])
      // Ticking off a task is saved the same way, but is its own row.
      && at('completed', meta.deps) === at('completed', [meta.hash]);
  }

  get done() { return this.position <= this.end; }

  // Read one change further back.
  step() {
    const meta = this.metas[--this.position];
    const message = this.messages[this.position];
    const { op, device = null, undoes = null } = message;
    this.time = meta.time;
    if (WHOLE_DOCUMENT.includes(op)) return;

    if (this.continuesTyping(meta, message, device)) {
      const entry = this.typing;
      this.extend(entry, meta, 'edited', FIELDS);
      return;
    }
    // Someone else's change only matters if it can split up an edit.
    if (this.device !== undefined && device !== this.device && !this.entries.some(e => this.isOpen(e))) return;

    this.typing = null;
    for (const { object, task, added, deleted, fields } of this.read(meta)) {
      if (task == null) continue;
      const kind = added ? 'added'
        : deleted ? 'deleted'
          : fields.has('completed') ? 'completed'
            : FIELDS.some(f => fields.has(f)) ? 'edited' : null;
      if (!kind) continue;

      const next = this.oldest.get(task);
      if (next && next.autosave && next.device === device && !undoes
        && (kind === 'added' || (kind === 'edited' && op === AUTOSAVE))
        && next.start - meta.time <= MERGE_SECONDS) {
        this.extend(next, meta, kind, fields);
        this.typing = next;
        continue;
      }
      const entry = {
        object, task, kind, device, undoes, fields: new Set(fields),
        start: meta.time, before: meta.deps, after: [meta.hash],
        hashes: new Set([meta.hash]),
        autosave: kind === 'edited' && op === AUTOSAVE && !undoes,
      };
      this.entries.push(entry);
      this.oldest.set(task, entry);
      if (entry.autosave) this.typing = entry;
    }
  }

  extend(entry, meta, kind, fields) {
    entry.kind = kind;
    entry.before = meta.deps;
    entry.start = meta.time;
    entry.hashes.add(meta.hash);
    entry.autosave = kind === 'edited';
    fields.forEach(f => entry.fields.add(f));
  }

  // Whether older changes can still become part of this entry.
  isOpen(entry) {
    return entry.autosave && !this.done && this.oldest.get(entry.task) === entry
      && entry.start - this.time <= MERGE_SECONDS;
  }
}

// --- Rows ---

const taskIn = (doc, id) => {
  const task = (doc.todos || []).find(t => t.id === id);
  return task ? toPlainTask(task) : null;
};

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// null for entries that are not worth a row.
function describe(backend, entry) {
  const key = `${entry.after[0]}:${entry.task}`;
  const signature = `${key}:${entry.hashes.size}`;
  if (_rows.has(signature)) return _rows.get(signature);
  const after = entry.kind === 'deleted' ? null : taskAt(backend, entry.object, entry.after);
  const before = entry.kind === 'added' ? null : taskAt(backend, entry.object, entry.before);
  let { kind } = entry;
  let fields = [];
  if (kind === 'completed') {
    if (!before || !after || before.completed === after.completed) kind = null;
    else if (!after.completed) kind = 'reopened';
  } else if (kind === 'edited') {
    // Saving writes every field, changed or not.
    fields = before && after ? FIELDS.filter(f => entry.fields.has(f) && !same(before[f], after[f])) : [];
    if (fields.length === 0) kind = null;
  } else if (!(kind === 'added' ? after : before)) kind = null;

  const name = (after || before)?.name;
  const row = kind && name // a task that never got a name is not worth a row
    ? { key, task: entry.task, change: entry.after[0], kind, fields, name, before, after, device: entry.device, time: entry.start * 1000 }
    : null;
  _rows.set(signature, row);
  return row;
}

const pause = () => new Promise(resolve => setTimeout(resolve, 0));

// The newest `limit` rows, optionally for one device only. `onRows` gets the
// rows found so far, so they can be shown while the rest is read.
export async function readActivity(doc, { limit = 10, device, onRows } = {}) {
  const reader = new HistoryReader(doc, device);
  const { entries, messages } = reader;
  const compacted = messages.findLastIndex(m => m.op === COMPACTED);
  // Most recently active first.
  const devices = [...new Set(messages.map(m => m.device).reverse())].filter(d => d != null);

  // An undo names the change it undid, so no other reading is needed.
  const undos = [];
  messages.forEach(({ undoes }, i) => { if (undoes) undos.push({ ...undoes, by: reader.metas[i].hash }); });
  const isUndone = (task, has) => undos.some(u => u.task === task && has(u.change) && !isUndone(task, h => h === u.by));
  const undone = (entry) => isUndone(entry.task, h => entry.hashes.has(h));
  const found = []; // [entry, row]
  const rows = (count) => found.slice(0, count)
    .sort(([, a], [, b]) => b.time - a.time) // a device that was offline delivers late
    .map(([entry, row]) => ({ ...row, undone: undone(entry) }));

  let started = performance.now();
  const breathe = async () => {
    if (performance.now() - started <= MAX_BLOCK_MS) return;
    await pause();
    started = performance.now();
  };

  let next = 0;
  // One more than asked for, to know whether there is more.
  while (found.length <= limit) {
    const entry = entries[next];
    if (entry && !reader.isOpen(entry)) {
      next++;
      if (device !== undefined && entry.device !== device) continue;
      const row = describe(reader.backend, entry);
      if (row) {
        found.push([entry, row]);
        onRows?.(rows(limit));
      }
    } else if (!reader.done) reader.step();
    else break;
    await breathe();
  }

  const result = rows(limit);
  const undoes = new Map(entries.filter(e => e.undoes).map(e => [`${e.after[0]}:${e.task}`, e.undoes.kind]));
  for (const row of result) row.undid = undoes.get(row.key);
  return {
    rows: result,
    more: found.length > limit,
    devices,
    startsAt: compacted === -1 ? null : reader.metas[compacted].time * 1000,
  };
}

// --- Undo ---

// What undoing a row means for the document as it is now:
//   possible   whether there is anything to undo
//   conflict   the task was changed after this row
export function planUndo(doc, row) {
  const { kind, before, after, fields, task } = row;
  const current = taskIn(doc, task);
  if (kind === 'deleted') return { possible: !current };
  if (!current) return { possible: false };

  const compare = kind === 'added' ? [...FIELDS, 'completed']
    : kind === 'edited' ? fields : ['completed', 'completedAt'];
  if (kind !== 'added' && compare.every(f => same(current[f], before[f]))) return { possible: false };
  if (compare.every(f => same(current[f], after[f]))) return { possible: true };
  return { possible: true, conflict: true };
}

const assign = (task, field, value) => {
  if (value === undefined || value === null) delete task[field];
  else task[field] = JSON.parse(JSON.stringify(value));
};

// Applies the undo to a mutable document (inside Automerge.change).
export function applyUndo(d, row, now = Date.now()) {
  const { kind, before, fields } = row;
  const index = (d.todos || []).findIndex(t => t.id === row.task);
  if (kind === 'deleted') {
    if (index !== -1) return;
    if (!d.todos) d.todos = [];
    d.todos.push({ ...JSON.parse(JSON.stringify(before)), updated: now });
    return;
  }
  if (index === -1) return;
  if (kind === 'added') {
    d.todos.splice(index, 1);
    return;
  }
  const task = d.todos[index];
  for (const field of kind === 'edited' ? fields : ['completed', 'completedAt', 'completedBy']) {
    assign(task, field, before[field]);
  }
  task.updated = now;
}

// Stored in the undoing change, so every device can show what was undone.
export const undoReference = (row) => ({ change: row.change, task: row.task, kind: row.kind });
