import { describe, it, expect, beforeEach } from 'vitest';
import * as Automerge from '@automerge/automerge';
import { rememberDevices, forgetDevices, getDeviceId, addedByName, completedByName, isKnownDevice } from '../devices.js';
import { toPlainTask } from '../task.js';
import { createDocFromState } from '../migration.js';

const info = { currentDeviceId: 1, devices: [{ id: 1, name: 'Laptop' }, { id: 2, name: 'Claude' }, { id: 3, name: null }] };

describe('who did what', () => {
  beforeEach(() => { forgetDevices(); rememberDevices(info); });

  it('names other devices, but not this one or unknown ones', () => {
    expect(getDeviceId()).toBe(1);
    expect(addedByName({ createdBy: 2 })).toBe('Claude');
    expect(addedByName({ createdBy: 3 })).toBe('Device 3');
    expect(addedByName({ createdBy: 1 })).toBe(null);
    expect(addedByName({ createdBy: 99 })).toBe(null);
    expect(addedByName({})).toBe(null);
    expect(isKnownDevice(99)).toBe(false);
  });

  it('keeps the name of a removed device', () => {
    rememberDevices({ currentDeviceId: 1, devices: [{ id: 1, name: 'Laptop' }] });
    expect(addedByName({ createdBy: 2 })).toBe('Claude');
  });

  it('ignores a completion mark left over from an earlier completion', () => {
    const task = { completed: true, completedAt: 100, completedBy: { device: 2, at: 100 } };
    expect(completedByName(task)).toBe('Claude');
    expect(completedByName({ ...task, completedAt: 200 })).toBe(null); // completed again by an old client
    expect(completedByName({ ...task, completed: false })).toBe(null);
  });

  it('survives Compact History', () => {
    const state = { todos: [{ id: 5, name: 'x', completed: true, completedAt: 9, createdBy: 2, completedBy: { device: 2, at: 9 } }] };
    const doc = Automerge.load(Automerge.save(createDocFromState(state)));
    const task = toPlainTask(doc.todos[0]);
    expect(addedByName(task)).toBe('Claude');
    expect(completedByName(task)).toBe('Claude');
  });
});
