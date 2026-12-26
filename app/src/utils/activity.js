/**
 * Activity: what was added, changed, completed and deleted, by whom and when,
 * read from the document's own history. Nothing extra is stored.
 *
 * History can be long and rebuilding old versions of the document is slow, so
 * it is read from the newest change backwards, and only as far as needed to
 * fill the rows asked for. For most changes it is enough to look at which
 * tasks and fields they touched; a row's content (names, old and new values)
 * is read from the versions just before and after it.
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

// Rows never change once history has moved past them, so they are kept.
let _rows = new Map();     // entry signature -> described row (or null)
let _versions = new Map(); // heads -> document at that point

export function resetActivity() {
  _rows = new Map();
  _versions = new Map();
}

export function parseMessage(message) {
  try {
    const parsed = JSON.parse(message);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch { /* from before messages were structured */ }
  return { op: message || null };
}

function versionAt(doc, heads) {
  if (heads.length === 0) return {};
  const key = heads.join();
  let version = _versions.get(key);
  if (!version) {
    version = Automerge.view(doc, heads);
    _versions.set(key, version);
    // Neighbouring rows share versions; older ones are not needed again.
    if (_versions.size > 4) _versions.delete(_versions.keys().next().value);
  }
  return version;
}

// --- Reading backwards ---

class HistoryReader {
  constructor(doc) {
    this.doc = doc;
    this.metas = Automerge.getChangesMetaSince(doc, []);
    this.position = this.metas.length;
    this.lists = new Set();    // object ids of the todos list
    this.tasks = new Map();    // object id of a task -> its id
    this.owners = new Map();   // object id of a nested value -> { task: object id, field }
    this.entries = [];         // newest first
    this.newest = new Map();   // task id -> its newest entry
    this.oldest = new Map();   // task id -> the entry an older change may join
    this.learn(doc);
  }

  // Note the object ids in a version of the document.
  learn(version) {
    if (!version.todos) return;
    this.lists.add(Automerge.getObjectId(version.todos));
    for (const task of version.todos) {
      const object = Automerge.getObjectId(task);
      this.tasks.set(object, task.id);
      if (!task.checklist) continue;
      const owner = { task: object, field: 'checklist' };
      this.owners.set(Automerge.getObjectId(task.checklist), owner);
      for (const item of task.checklist) this.owners.set(Automerge.getObjectId(item), owner);
    }
  }

  // Which tasks a change touched: Map(task object id -> { added, deleted, fields }).
  touched(change) {
    const created = new Set();
    let unknown = false;
    change.ops.forEach((op, i) => {
      if (!op.action.startsWith('make')) return;
      const id = `${change.startOp + i}@${change.actor}`;
      created.add(id);
      if (op.obj === '_root' && op.key === 'todos') this.lists.add(id);
      else if (this.lists.has(op.obj)) { if (!this.tasks.has(id)) this.tasks.set(id, null); }
      else if (this.tasks.has(op.obj)) this.owners.set(id, { task: op.obj, field: op.key });
      else if (this.owners.has(op.obj)) this.owners.set(id, this.owners.get(op.obj));
    });
    for (const op of change.ops) {
      const known = op.obj === '_root' || created.has(op.obj)
        || this.lists.has(op.obj) || this.tasks.has(op.obj) || this.owners.has(op.obj);
      if (!known || (op.action === 'del' && this.lists.has(op.obj) && op.pred.some(p => !this.tasks.has(p)))) unknown = true;
    }
    // Something that no longer exists, like a deleted task: look at the
    // document as it was, once. Older changes then find it too.
    if (unknown) this.learn(versionAt(this.doc, change.deps));

    const touched = new Map();
    const touch = (task) => {
      if (!touched.has(task)) touched.set(task, { added: false, deleted: false, fields: new Set() });
      return touched.get(task);
    };
    change.ops.forEach((op, i) => {
      if (this.lists.has(op.obj)) {
        if (op.action === 'makeMap') touch(`${change.startOp + i}@${change.actor}`).added = true;
        else if (op.action === 'del') op.pred.filter(p => this.tasks.has(p)).forEach(p => { touch(p).deleted = true; });
      } else if (this.tasks.has(op.obj)) {
        if (op.key === 'id' && op.value !== undefined) this.tasks.set(op.obj, op.value);
        touch(op.obj).fields.add(op.key);
      } else if (this.owners.has(op.obj)) {
        const { task, field } = this.owners.get(op.obj);
        touch(task).fields.add(field);
      }
    });
    return touched;
  }

  get done() { return this.position === 0; }

  // Read one change further back.
  step() {
    const meta = this.metas[--this.position];
    this.time = meta.time;
    const { op, device = null, undoes = null } = parseMessage(meta.message);
    if (WHOLE_DOCUMENT.includes(op)) return;
    const change = Automerge.inspectChange(this.doc, meta.hash);
    for (const [object, { added, deleted, fields }] of this.touched(change)) {
      const task = this.tasks.get(object);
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
        next.kind = kind;
        next.before = meta.deps;
        next.start = meta.time;
        next.hashes.add(meta.hash);
        next.autosave = kind === 'edited';
        fields.forEach(f => next.fields.add(f));
        continue;
      }
      const entry = {
        task, kind, device, undoes, fields,
        time: meta.time, start: meta.time, before: meta.deps, after: [meta.hash],
        hashes: new Set([meta.hash]),
        autosave: kind === 'edited' && op === AUTOSAVE && !undoes,
      };
      this.entries.push(entry);
      if (!this.newest.has(task)) this.newest.set(task, entry);
      this.oldest.set(task, entry);
    }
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
function describe(doc, entry) {
  const key = `${entry.after[0]}:${entry.task}`;
  const signature = `${key}:${entry.hashes.size}`;
  if (_rows.has(signature)) return _rows.get(signature);
  const after = taskIn(versionAt(doc, entry.after), entry.task);
  const before = taskIn(versionAt(doc, entry.before), entry.task);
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
  const reader = new HistoryReader(doc);
  const messages = reader.metas.map(m => parseMessage(m.message));
  const compacted = messages.findLastIndex(m => m.op === COMPACTED);
  // Most recently active first.
  const devices = [...new Set(messages.map(m => m.device).reverse())].filter(d => d != null);

  const { entries } = reader;
  const undone = (entry) => entries.some(u => u.undoes?.task === entry.task && entry.hashes.has(u.undoes.change) && !undone(u));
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
      const row = describe(doc, entry);
      if (row) {
        found.push([entry, row]);
        onRows?.(rows(limit));
      }
    } else if (!reader.done) reader.step();
    else break;
    await breathe();
  }

  // What an undo undid was done earlier, possibly further back than this page.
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
