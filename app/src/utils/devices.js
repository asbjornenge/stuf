/**
 * Who did what: every device marks its own changes with its device id, and
 * names are looked up here. Names come from the server's device list and are
 * kept locally, so they work offline and survive a device being removed.
 */
const KEY = 'stuf-devices';

let _state = null; // { self: id, names: { [id]: name } }
let _onChange = null;

function load() {
  if (_state) return _state;
  try {
    _state = JSON.parse(localStorage.getItem(KEY));
  } catch { /* corrupt, start over */ }
  if (!_state?.names) _state = { self: null, names: {} };
  return _state;
}

export function setOnDevicesChange(fn) { _onChange = fn; }

// Called with every space-info response.
export function rememberDevices({ currentDeviceId, devices }) {
  const before = load();
  const names = { ...before.names };
  devices.forEach((d, i) => { names[d.id] = d.name || `Device ${i + 1}`; });
  const next = { self: currentDeviceId, names };
  if (JSON.stringify(next) === JSON.stringify(before)) return;
  _state = next;
  localStorage.setItem(KEY, JSON.stringify(next));
  _onChange?.();
}

export function forgetDevices() {
  _state = null;
  localStorage.removeItem(KEY);
}

// null until this device has synced once.
export const getDeviceId = () => load().self;

export const isKnownDevice = (id) => id in load().names;

// Name of any device, or null if it is not known.
export const deviceLabel = (id) => (id == null ? null : load().names[id] || null);

// Name of another device. null for this device and for unknown ones: what you
// did yourself, here, needs no label.
function otherDeviceName(id) {
  const { self, names } = load();
  if (id == null || id === self) return null;
  return names[id] || null;
}

// The mark carries the completion time. Clients that do not know about it
// complete tasks without updating it, and it must not be believed then.
const completionMark = (task) =>
  task.completed && task.completedBy && task.completedBy.at === task.completedAt ? task.completedBy.device : null;

export const addedByName = (task) => otherDeviceName(task.createdBy);
export const completedByName = (task) => otherDeviceName(completionMark(task));

// Device ids mentioned by a task, for spotting devices we have no name for.
export const devicesInTask = (task) =>
  [task.createdBy, completionMark(task)].filter(id => id != null);
