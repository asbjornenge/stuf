import { describe, it, expect, beforeEach } from 'vitest';
import 'fake-indexeddb/auto';
import * as Automerge from '@automerge/automerge';
import {
  initCRDT, resetCRDT, addTask, updateTask, deleteTask, updateTaskOrder, getDocument,
  applyRemoteChanges, undoActivity, buildFreshDoc, replaceDocument, getPlainState,
} from '../crdt.js';
import { readActivity, planUndo, resetActivity } from '../activity.js';
import { rememberDevices, forgetDevices } from '../devices.js';

const ME = 1;
const AGENT = 2;
const read = (options) => readActivity(getDocument(), options);
const summary = async (options) => (await read(options)).rows.map(r => `${r.kind} ${r.name}`);
const todo = (id) => getPlainState().todos.find(t => t.id === id);

// A change made on another device that has everything we have.
async function remotely(device, op, fn, { time } = {}) {
  const theirs = Automerge.clone(getDocument());
  const next = Automerge.change(theirs, { message: JSON.stringify({ op, device }), ...(time && { time }) }, fn);
  await applyRemoteChanges(Automerge.getChanges(theirs, next));
}
const find = (d, id) => d.todos.find(t => t.id === id);

beforeEach(async () => {
  await initCRDT();
  await resetCRDT();
  resetActivity();
  forgetDevices();
  rememberDevices({ currentDeviceId: ME, devices: [{ id: ME, name: 'Laptop' }, { id: AGENT, name: 'Claude' }] });
});

describe('reading activity', () => {
  it('lists what was done and by whom, newest first', async () => {
    await addTask({ id: 10, name: 'Mine', completed: false });
    await remotely(AGENT, 'add_task', d => { d.todos.push({ id: 20, name: 'Theirs', completed: false }); });
    await remotely(AGENT, 'complete_task', d => { find(d, 10).completed = true; find(d, 10).completedAt = 5; });
    await remotely(AGENT, 'delete_task', d => { d.todos.splice(1, 1); });
    const { rows, devices } = await read();
    expect(rows.map(r => [r.kind, r.name, r.device])).toEqual([
      ['deleted', 'Theirs', AGENT], ['completed', 'Mine', AGENT], ['added', 'Theirs', AGENT], ['added', 'Mine', ME],
    ]);
    expect(devices).toEqual([AGENT, ME]); // most recently active first
    expect(await summary({ device: ME })).toEqual(['added Mine']);
  });

  it('shows typing as one line, and a new task under its final name', async () => {
    await addTask({ id: 10, name: '', completed: false });
    for (const name of ['B', 'Bu', 'Buy', 'Buy milk']) await updateTask(10, { name });
    expect(await summary()).toEqual(['added Buy milk']);
  });

  it('shows each thing an agent does, even right after each other', async () => {
    await remotely(AGENT, 'add_task', d => { d.todos = [{ id: 10, name: 'A', completed: false }]; });
    await remotely(AGENT, 'update_task', d => { find(d, 10).notes = 'one'; });
    await remotely(AGENT, 'update_task', d => { find(d, 10).notes = 'two'; });
    await remotely(AGENT, 'complete_task', d => { find(d, 10).completed = true; });
    expect(await summary()).toEqual(['completed A', 'edited A', 'edited A', 'added A']);
  });

  it('does not join typing that is far apart', async () => {
    const now = Math.floor(Date.now() / 1000);
    await addTask({ id: 10, name: 'A', completed: false });
    for (const [notes, time] of [['a', now + 1000], ['ab', now + 1010], ['abc', now + 9000]]) {
      await remotely(AGENT, 'Update Task', d => { find(d, 10).notes = notes; }, { time });
    }
    const { rows } = await read();
    expect(rows.map(r => r.after.notes)).toEqual(['abc', 'ab', undefined]);
  });

  it('keeps ticking off apart from typing, though both are saved the same way', async () => {
    await addTask({ id: 10, name: 'A', completed: false, updated: 1 });
    await updateTask(10, { notes: 'a', updated: 2 });
    await updateTask(10, { completed: true, updated: 3 });
    await updateTask(10, { notes: 'ab', updated: 4 });
    await updateTask(10, { notes: 'abc', updated: 5 });
    const { rows } = await read();
    expect(rows.map(r => r.kind)).toEqual(['edited', 'completed', 'added']);
    expect(rows[0].before.notes).toBe('a');
    expect(rows[0].after.notes).toBe('abc');
  });

  it('does not join edits across another device when showing only one', async () => {
    await addTask({ id: 10, name: 'A', completed: false, updated: 1 });
    await remotely(AGENT, 'x', d => { find(d, 10).tags = ['t']; });
    await updateTask(10, { notes: 'mine', updated: 2 });
    await remotely(AGENT, 'update_task', d => { find(d, 10).notes = 'theirs'; });
    await updateTask(10, { notes: 'mine again', updated: 3 });
    const { rows } = await read({ device: ME });
    expect(rows.map(r => [r.kind, r.before?.notes, r.after.notes])).toEqual([
      ['edited', 'theirs', 'mine again'], ['edited', undefined, 'mine'], ['added', undefined, undefined],
    ]);
    expect((await read({ device: 99 })).rows).toEqual([]);
  });

  it('follows a deleted task and a replaced checklist back in time', async () => {
    await addTask({ id: 10, name: 'A', completed: false, checklist: [{ id: 1, text: 'i', completed: false }] });
    await remotely(AGENT, 'check_item', d => { find(d, 10).checklist[0].completed = true; });
    await remotely(AGENT, 'update_task', d => { find(d, 10).checklist = [{ id: 2, text: 'j', completed: false }]; });
    await remotely(AGENT, 'delete_task', d => { d.todos.splice(0, 1); });
    expect(await summary()).toEqual(['deleted A', 'edited A', 'edited A', 'added A']);
  });

  it('keeps edits from different devices apart', async () => {
    await addTask({ id: 10, name: 'A', completed: false });
    await remotely(AGENT, 'update_task', d => { find(d, 10).notes = 'theirs'; });
    await updateTask(10, { notes: 'mine' });
    const { rows } = await read();
    expect(rows.map(r => [r.kind, r.device, r.fields.join()])).toEqual([['edited', ME, 'notes'], ['edited', AGENT, 'notes'], ['added', ME, '']]);
  });

  it('leaves out ordering, snoozing, saves without changes, and unnamed tasks', async () => {
    await addTask({ id: 10, name: 'A', completed: false, tags: ['x'] });
    await remotely(AGENT, 'x', d => { find(d, 10).notes = 'n'; });
    await updateTaskOrder([{ id: 10, order: 3 }]);
    await updateTask(10, { snoozeUntil: 99 });
    await updateTask(10, { name: 'A', completed: false, tags: ['x'], notes: 'n' });
    await addTask({ id: 11, name: '', completed: false });
    expect(await summary()).toEqual(['edited A', 'added A']);
  });

  it('notices a ticked checklist item', async () => {
    await addTask({ id: 10, name: 'A', completed: false, checklist: [{ id: 1, text: 'i', completed: false }] });
    await remotely(AGENT, 'check_item', d => { find(d, 10).checklist[0].completed = true; });
    expect((await read()).rows[0]).toMatchObject({ kind: 'edited', fields: ['checklist'], device: AGENT });
  });

  it('pages, and picks up new changes', async () => {
    for (let i = 1; i <= 25; i++) await addTask({ id: i, name: `T${i}`, completed: false });
    let page = await read({ limit: 10 });
    expect(page.rows.length).toBe(10);
    expect(page.more).toBe(true);
    expect(page.rows[0].name).toBe('T25');
    page = await read({ limit: 30 });
    expect(page.rows.length).toBe(25);
    expect(page.more).toBe(false);
    await addTask({ id: 26, name: 'T26', completed: false });
    expect((await read()).rows[0].name).toBe('T26');
  });

  it('starts over when history is compacted', async () => {
    await addTask({ id: 10, name: 'Old', completed: false });
    await read();
    await replaceDocument(buildFreshDoc(getPlainState()));
    expect((await read()).rows).toEqual([]);
    expect((await read()).startsAt).toBeGreaterThan(0);
    await updateTask(10, { name: 'New' });
    expect(await summary()).toEqual(['edited New']);
  });

  it('understands changes from before devices were recorded', async () => {
    await addTask({ id: 10, name: 'A', completed: false });
    const theirs = Automerge.clone(getDocument());
    const next = Automerge.change(theirs, { message: 'Update Task' }, d => { find(d, 10).name = 'B'; });
    await applyRemoteChanges(Automerge.getChanges(theirs, next));
    expect((await read()).rows[0]).toMatchObject({ kind: 'edited', name: 'B', device: null });
  });
});

describe('undo', () => {
  const undoNewest = async () => { await undoActivity((await read()).rows[0]); };

  it('takes back each kind of change, and can itself be undone', async () => {
    await addTask({ id: 10, name: 'A', completed: false, notes: 'old', tags: ['x'], order: 4 });
    const start = todo(10);
    const without = ({ updated, ...rest }) => rest; // eslint-disable-line no-unused-vars

    await remotely(AGENT, 'update_task', d => { find(d, 10).notes = 'new'; delete find(d, 10).tags; });
    const edited = todo(10);
    await undoNewest();
    expect(without(todo(10))).toEqual(without(start));
    await undoNewest();
    expect(without(todo(10))).toEqual(without(edited));

    await remotely(AGENT, 'complete_task', d => { Object.assign(find(d, 10), { completed: true, completedAt: 7, completedBy: { device: AGENT, at: 7 } }); });
    await undoNewest();
    expect(without(todo(10))).toEqual(without(edited));

    await remotely(AGENT, 'delete_task', d => { d.todos.splice(0, 1); });
    expect(todo(10)).toBeUndefined();
    await undoNewest();
    expect(without(todo(10))).toEqual(without(edited));

    await remotely(AGENT, 'add_task', d => { d.todos.push({ id: 11, name: 'Extra', completed: false }); });
    await undoNewest();
    expect(todo(11)).toBeUndefined();
    await undoNewest();
    expect(todo(11).name).toBe('Extra');
  });

  it('marks the line as undone, and as done again after a redo', async () => {
    await addTask({ id: 10, name: 'A', completed: false });
    await remotely(AGENT, 'complete_task', d => { find(d, 10).completed = true; });
    await undoNewest();
    let { rows } = await read();
    expect(rows.map(r => [r.kind, r.undone, r.undid])).toEqual([['reopened', false, 'completed'], ['completed', true, undefined], ['added', false, undefined]]);
    await undoNewest();
    ({ rows } = await read());
    expect(rows.map(r => r.undone)).toEqual([false, true, false, false]);
  });

  it('only touches the fields that were changed', async () => {
    await addTask({ id: 10, name: 'A', completed: false, notes: 'old' });
    await remotely(AGENT, 'update_task', d => { find(d, 10).notes = 'new'; });
    await updateTask(10, { name: 'Renamed later' });
    const row = (await read()).rows.find(r => r.device === AGENT);
    expect(planUndo(getDocument(), row)).toEqual({ possible: true });
    await undoActivity(row);
    expect(todo(10)).toMatchObject({ name: 'Renamed later', notes: 'old' });
  });

  it('warns when the same field was changed afterwards', async () => {
    await addTask({ id: 10, name: 'A', completed: false, notes: 'old' });
    await remotely(AGENT, 'update_task', d => { find(d, 10).notes = 'agent'; });
    await updateTask(10, { notes: 'mine' });
    const { rows } = await read();
    expect(planUndo(getDocument(), rows[1])).toEqual({ possible: true, conflict: true });
    expect(planUndo(getDocument(), rows[0])).toEqual({ possible: true });
    expect(planUndo(getDocument(), rows[2]).conflict).toBe(true); // the task it added has changed
  });

  it('offers nothing when there is nothing to undo', async () => {
    await addTask({ id: 10, name: 'A', completed: false });
    await remotely(AGENT, 'complete_task', d => { find(d, 10).completed = true; });
    const [completed] = (await read()).rows;
    await updateTask(10, { completed: false });
    expect(planUndo(getDocument(), completed)).toEqual({ possible: false });
    await deleteTask(10);
    const { rows } = await read();
    expect(planUndo(getDocument(), rows.at(-1))).toEqual({ possible: false });
  });

  it('undoes a whole stretch of typing at once', async () => {
    await addTask({ id: 10, name: 'A', completed: false, notes: 'old' });
    await remotely(AGENT, 'x', d => { find(d, 10).tags = ['t']; });
    for (const notes of ['n', 'ne', 'new']) await updateTask(10, { notes });
    await undoNewest();
    expect(todo(10).notes).toBe('old');
    expect((await read()).rows.map(r => r.undone)).toEqual([false, true, false, false]);
  });

  it('gives the same result on a device that syncs the undo', async () => {
    await addTask({ id: 10, name: 'A', completed: false });
    await remotely(AGENT, 'delete_task', d => { d.todos.splice(0, 1); });
    await undoNewest();
    const mine = await read();
    const other = Automerge.load(Automerge.save(getDocument()));
    resetActivity();
    const theirs = await readActivity(other);
    expect(theirs.rows.map(r => [r.kind, r.name, r.undone])).toEqual(mine.rows.map(r => [r.kind, r.name, r.undone]));
  });
});
