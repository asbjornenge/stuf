#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { configure, initialize, getDoc, applyAndPush, connectWebSocket, disconnect, identify, getDeviceId, getServerUrl, getDeviceToken } from './sync.js';
import { setEncryptionKey, encryptTitle } from './crypto.js';
import { startPairingServer } from './pair.js';
import { redeemToken, extendSpace, HOSTED_SERVER_URL } from './redeem.js';
import { loadConfig, getConfigPath } from './config.js';

let synced = false;
let credentials = null;

// What to call this device in the app, e.g. "Claude Code". Unknown until
// the client has introduced itself.
function clientName() {
  const client = server.server.getClientVersion();
  return client && (client.title || client.name);
}

async function connect(config) {
  credentials = config;
  await setEncryptionKey(config.encryptionKey);
  configure(config.serverUrl, config.deviceToken);
  await initialize();
  await identify(clientName());
  connectWebSocket(() => {});
  synced = true;
}

const server = new McpServer({
  name: 'stuf',
  version: '2.4.0',
  description: 'MCP server for stuf task management'
});

// --- Pair tool ---

let pairingPromise = null;

server.tool('pair', 'Pair with a stuf space by scanning QR code from the stuf app', {}, async () => {
  if (synced) {
    return { content: [{ type: 'text', text: 'Already paired and synced.' }] };
  }

  try {
    const { url, paired } = await startPairingServer();
    pairingPromise = paired;
    return { content: [{ type: 'text', text: `QR scanner opened at ${url}\n\nOpen stuf on your phone → Settings → Add Device → scan the QR code in the browser.\n\nThen call the "pair_complete" tool to finish.` }] };
  } catch (err) {
    return { content: [{ type: 'text', text: `Pairing failed: ${err.message}` }] };
  }
});

server.tool('pair_complete', 'Complete pairing after scanning QR code', {}, async () => {
  if (synced) {
    return { content: [{ type: 'text', text: 'Already paired and synced.' }] };
  }
  if (!pairingPromise) {
    return { content: [{ type: 'text', text: 'No pairing in progress. Call "pair" first.' }] };
  }

  try {
    const config = await pairingPromise;
    await connect(config);
    pairingPromise = null;
    return { content: [{ type: 'text', text: 'Paired successfully! You can now manage tasks.' }] };
  } catch (err) {
    return { content: [{ type: 'text', text: `Pairing failed: ${err.message}` }] };
  }
});

// --- Prepaid access ---

server.tool('redeem', 'Redeem a prepaid stuf token. If this agent has no task space, it creates a new, empty one with the agent as its first device. If the agent already has a prepaid space, the token extends it, also after it has expired. No browser needed. Each token works once.', {
  token: z.string().describe('The token you received, or the whole delivery line'),
  server_url: z.string().url().optional().describe(`Sync server for a new space (default ${HOSTED_SERVER_URL})`)
}, async ({ token, server_url }) => {
  // Never replace existing credentials: they may be the only copy of a key.
  if (credentials) {
    try {
      const until = await extendSpace(token, credentials);
      return { content: [{ type: 'text', text: `Your existing task space is extended and now lasts until ${until.toISOString().slice(0, 10)}.` }] };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `This agent already has a stuf space, and extending it failed: ${err.message}. If the connection was lost, calling redeem again with the same token is safe.` }] };
    }
  }
  let config;
  try {
    config = await redeemToken(token, server_url);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Redeem failed: ${err.message}` }] };
  }
  try {
    await connect(config);
    // Create the shared lists once, so two devices never create them separately.
    if (!getDoc().todos) {
      await applyAndPush('redeem', d => {
        d.todos = [];
        d.tags = [];
        d.projects = [];
      });
    }
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `The token is redeemed and the credentials are saved, but the first sync failed: ${err.message} Do not redeem again; just use the task tools.` }] };
  }
  return { content: [{ type: 'text', text: `Token redeemed. You can now manage tasks.\n\nThe encryption key is stored only in ${getConfigPath()}. Back it up or connect the owner with the "invite" tool: if every copy is lost, the tasks cannot be recovered.` }] };
});

server.tool('invite', 'Create an invitation that lets the owner open this task space in the stuf app. The result contains the encryption key: give it only to the owner, over a private channel.', {}, async () => {
  await requireSync();
  const res = await fetch(`${getServerUrl()}/api/invite`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${getDeviceToken()}` }
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    return { isError: true, content: [{ type: 'text', text: `Invite failed: ${body.error || `HTTP ${res.status}`}` }] };
  }
  const { inviteToken } = await res.json();
  const invite = JSON.stringify({ url: getServerUrl(), encryptionKey: credentials.encryptionKey, inviteToken });
  return { content: [
    { type: 'text', text: invite },
    { type: 'text', text: 'Works once. The owner opens https://app.stufapp.net → Settings → Sync → Join via Invite → Paste manually, and pastes the JSON above.\n\nWARNING: joining REPLACES all tasks already stored in that app. Tell the owner before they join.\n\nThe invitation contains the encryption key. Never post it publicly or send it through a marketplace.' }
  ] };
});

// --- Task tools ---

async function requireSync() {
  if (synced) return;
  // Paired, but the server could not be reached (or refused) earlier.
  if (credentials) return connect(credentials);
  throw new Error('Not connected. Use "redeem" if you have a prepaid token, or "pair" to join an existing space.');
}

server.tool('list_tasks', 'List all tasks, optionally filtered by status or tag', {
  status: z.enum(['all', 'active', 'done']).optional().default('active').describe('Filter by status'),
  tag: z.string().optional().describe('Filter by tag'),
  project: z.string().optional().describe('Filter by project name')
}, async ({ status, tag, project }) => {
  await requireSync();
  const doc = getDoc();
  let tasks = doc.todos || [];

  if (status === 'active') tasks = tasks.filter(t => !t.completed && !(t.snoozeUntil && t.snoozeUntil > Date.now()));
  if (status === 'done') tasks = tasks.filter(t => t.completed);
  if (tag) tasks = tasks.filter(t => t.tags && t.tags.includes(tag));
  if (project) {
    const proj = (doc.projects || []).find(p => p.name === project);
    if (proj) tasks = tasks.filter(t => t.projectId === proj.id);
  }

  const formatted = tasks.map(t => {
    const tags = t.tags?.length ? ` [${t.tags.join(', ')}]` : '';
    const done = t.completed ? '✓' : '○';
    const proj = t.projectId ? ` (${(doc.projects || []).find(p => p.id === t.projectId)?.name || ''})` : '';
    let line = `${done} ${t.name}${tags}${proj}`;
    if (t.notes) line += `\n  📝 ${t.notes.split('\n')[0]}${t.notes.includes('\n') ? '...' : ''}`;
    if (t.checklist?.length) {
      const items = t.checklist.map(c => `  ${c.completed ? '☑' : '☐'} ${c.text}`).join('\n');
      line += '\n' + items;
    }
    return line;
  }).join('\n');

  return { content: [{ type: 'text', text: formatted || 'No tasks found.' }] };
});

server.tool('add_task', 'Add a new task', {
  text: z.string().describe('Task name/title'),
  notes: z.string().optional().describe('Notes/description (supports markdown)'),
  checklist: z.array(z.string()).optional().describe('Checklist items'),
  tags: z.array(z.string()).optional().describe('Tags for the task'),
  project: z.string().optional().describe('Project name')
}, async ({ text, notes, checklist, tags, project }) => {
  await requireSync();
  const doc = getDoc();
  let projectId = undefined;
  if (project) {
    const proj = (doc.projects || []).find(p => p.name === project);
    if (proj) projectId = proj.id;
  }

  const now = Date.now();
  const maxOrder = (doc.todos || []).reduce((max, t) => Math.max(max, t.order || 0), 0);

  await applyAndPush('add_task', d => {
    // Auto-create missing tags
    if (tags?.length) {
      if (!d.tags) d.tags = [];
      for (const tag of tags) {
        if (!d.tags.find(t => t === tag)) d.tags.push(tag);
      }
    }
    if (!d.todos) d.todos = [];
    const task = { id: now, name: text, completed: false, created: now, updated: now, order: maxOrder + 1 };
    if (getDeviceId() != null) task.createdBy = getDeviceId();
    if (notes) task.notes = notes;
    if (tags?.length) task.tags = tags;
    if (checklist?.length) {
      task.checklist = checklist.map((item, i) => ({ id: now + i + 1, text: item, completed: false }));
    }
    if (projectId) task.projectId = projectId;
    d.todos.push(task);
  });

  return { content: [{ type: 'text', text: `Added task: ${text}` }] };
});

server.tool('complete_task', 'Mark a task as done', {
  text: z.string().describe('Task text (partial match)')
}, async ({ text }) => {
  await requireSync();
  const doc = getDoc();
  const task = (doc.todos || []).find(t => !t.completed && t.name.toLowerCase().includes(text.toLowerCase()));
  if (!task) return { content: [{ type: 'text', text: `No active task matching "${text}" found.` }] };

  await applyAndPush('complete_task', d => {
    const t = d.todos.find(t => t.id === task.id);
    if (!t) return;
    const now = Date.now();
    t.completed = true;
    t.completedAt = now;
    t.updated = now;
    // Same mark as the app: who completed it, valid only for this completion.
    if (getDeviceId() != null) t.completedBy = { device: getDeviceId(), at: now };
    else delete t.completedBy;
  });

  return { content: [{ type: 'text', text: `Completed: ${task.name}` }] };
});

server.tool('delete_task', 'Delete a task', {
  text: z.string().describe('Task text (partial match)')
}, async ({ text }) => {
  await requireSync();
  const doc = getDoc();
  const idx = (doc.todos || []).findIndex(t => t.name.toLowerCase().includes(text.toLowerCase()));
  if (idx === -1) return { content: [{ type: 'text', text: `No task matching "${text}" found.` }] };

  const taskName = doc.todos[idx].name;
  await applyAndPush('delete_task', d => {
    d.todos.splice(idx, 1);
  });

  return { content: [{ type: 'text', text: `Deleted: ${taskName}` }] };
});

server.tool('update_task', 'Update a task', {
  search: z.string().describe('Task text to find (partial match)'),
  text: z.string().optional().describe('New task name/title'),
  notes: z.string().optional().describe('New notes/description (supports markdown)'),
  checklist: z.array(z.string()).optional().describe('New checklist items (replaces existing)'),
  tags: z.array(z.string()).optional().describe('New tags (replaces existing)')
}, async ({ search, text, notes, checklist, tags }) => {
  await requireSync();
  const doc = getDoc();
  const task = (doc.todos || []).find(t => t.name.toLowerCase().includes(search.toLowerCase()));
  if (!task) return { content: [{ type: 'text', text: `No task matching "${search}" found.` }] };

  const now = Date.now();
  await applyAndPush('update_task', d => {
    // Auto-create missing tags
    if (tags?.length) {
      if (!d.tags) d.tags = [];
      for (const tag of tags) {
        if (!d.tags.find(t => t === tag)) d.tags.push(tag);
      }
    }
    const t = d.todos.find(t => t.id === task.id);
    if (t) {
      if (text) t.name = text;
      if (notes !== undefined) t.notes = notes || null;
      if (tags) t.tags = tags;
      if (checklist) {
        t.checklist = checklist.map((item, i) => ({ id: now + i, text: item, completed: false }));
      }
      t.updated = now;
    }
  });

  return { content: [{ type: 'text', text: `Updated: ${text || task.name}` }] };
});

server.tool('check_item', 'Toggle a checklist item as completed/uncompleted', {
  task: z.string().describe('Task text (partial match)'),
  item: z.string().describe('Checklist item text (partial match)')
}, async ({ task: taskSearch, item: itemSearch }) => {
  await requireSync();
  const doc = getDoc();
  const task = (doc.todos || []).find(t => t.name.toLowerCase().includes(taskSearch.toLowerCase()));
  if (!task) return { content: [{ type: 'text', text: `No task matching "${taskSearch}" found.` }] };
  if (!task.checklist?.length) return { content: [{ type: 'text', text: `Task "${task.name}" has no checklist.` }] };

  const checkItem = task.checklist.find(c => c.text.toLowerCase().includes(itemSearch.toLowerCase()));
  if (!checkItem) return { content: [{ type: 'text', text: `No checklist item matching "${itemSearch}" found.` }] };

  const newState = !checkItem.completed;
  await applyAndPush('check_item', d => {
    const t = d.todos.find(t => t.id === task.id);
    if (t?.checklist) {
      const c = t.checklist.find(c => c.id === checkItem.id);
      if (c) c.completed = newState;
      t.updated = Date.now();
    }
  });

  return { content: [{ type: 'text', text: `${newState ? '☑' : '☐'} ${checkItem.text}` }] };
});

server.tool('reorder_tasks', 'Move a task to a new position in the list', {
  search: z.string().describe('Task text to find (partial match)'),
  position: z.number().describe('New position (1-based, 1 = top)')
}, async ({ search, position }) => {
  await requireSync();
  const doc = getDoc();
  const tasks = (doc.todos || []).filter(t => !t.completed);
  const sorted = [...tasks].sort((a, b) => (a.order || 0) - (b.order || 0));
  const task = sorted.find(t => t.name.toLowerCase().includes(search.toLowerCase()));
  if (!task) return { content: [{ type: 'text', text: `No active task matching "${search}" found.` }] };

  const targetIdx = Math.max(0, Math.min(position - 1, sorted.length - 1));

  // Recompute order for all active tasks with the moved task in its new position
  const filtered = sorted.filter(t => t.id !== task.id);
  filtered.splice(targetIdx, 0, task);
  const updates = filtered.map((t, i) => ({ id: t.id, order: i + 1 }));

  await applyAndPush('reorder_tasks', d => {
    for (const { id, order } of updates) {
      const t = d.todos.find(t => t.id === id);
      if (t) t.order = order;
    }
  });

  return { content: [{ type: 'text', text: `Moved "${task.name}" to position ${position}` }] };
});

server.tool('snooze_task', 'Snooze a task until a specific date/time', {
  search: z.string().describe('Task text (partial match)'),
  until: z.string().describe('ISO date/time string (e.g. "2026-03-26", "2026-03-26T09:00")')
}, async ({ search, until }) => {
  await requireSync();
  const doc = getDoc();
  const task = (doc.todos || []).find(t => !t.completed && t.name.toLowerCase().includes(search.toLowerCase()));
  if (!task) return { content: [{ type: 'text', text: `No active task matching "${search}" found.` }] };

  const snoozeUntil = new Date(until).getTime();
  if (isNaN(snoozeUntil)) return { content: [{ type: 'text', text: `Invalid date: ${until}` }] };

  await applyAndPush('snooze_task', d => {
    const t = d.todos.find(t => t.id === task.id);
    if (t) {
      t.snoozeUntil = snoozeUntil;
      t.updated = Date.now();
    }
  });

  return { content: [{ type: 'text', text: `Snoozed "${task.name}" until ${new Date(snoozeUntil).toLocaleString()}` }] };
});

server.tool('set_reminder', 'Set a reminder for a task at a specific date/time', {
  search: z.string().describe('Task text (partial match)'),
  at: z.string().describe('ISO date/time string for reminder (e.g. "2026-03-26T09:00")')
}, async ({ search, at }) => {
  await requireSync();
  const doc = getDoc();
  const task = (doc.todos || []).find(t => !t.completed && t.name.toLowerCase().includes(search.toLowerCase()));
  if (!task) return { content: [{ type: 'text', text: `No active task matching "${search}" found.` }] };

  const reminder = new Date(at).getTime();
  if (isNaN(reminder)) return { content: [{ type: 'text', text: `Invalid date: ${at}` }] };

  await applyAndPush('set_reminder', d => {
    const t = d.todos.find(t => t.id === task.id);
    if (t) {
      t.reminder = reminder;
      t.updated = Date.now();
    }
  });

  // Register with server for push notification
  try {
    await fetch(`${getServerUrl()}/api/push/reminder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${getDeviceToken()}` },
      body: JSON.stringify({ taskId: String(task.id), titleEncrypted: await encryptTitle(task.name), notifyAt: reminder })
    });
  } catch (err) {
    // Push registration failed, but CRDT reminder is set
  }

  return { content: [{ type: 'text', text: `Reminder set for "${task.name}" at ${new Date(reminder).toLocaleString()}` }] };
});

server.tool('add_tag', 'Create a new global tag', {
  name: z.string().describe('Tag name')
}, async ({ name }) => {
  await requireSync();
  const doc = getDoc();
  const exists = (doc.tags || []).find(t => t === name);
  if (exists) return { content: [{ type: 'text', text: `Tag "${name}" already exists.` }] };

  await applyAndPush('add_tag', d => {
    if (!d.tags) d.tags = [];
    d.tags.push(name);
  });

  return { content: [{ type: 'text', text: `Created tag: ${name}` }] };
});

server.tool('delete_tag', 'Delete a global tag', {
  name: z.string().describe('Tag name')
}, async ({ name }) => {
  await requireSync();
  const doc = getDoc();
  const idx = (doc.tags || []).findIndex(t => t === name);
  if (idx === -1) return { content: [{ type: 'text', text: `Tag "${name}" not found.` }] };

  await applyAndPush('delete_tag', d => {
    if (d.tags) d.tags.splice(idx, 1);
  });

  return { content: [{ type: 'text', text: `Deleted tag: ${name}` }] };
});

server.tool('unsnooze_task', 'Remove snooze from a task', {
  search: z.string().describe('Task text (partial match)')
}, async ({ search }) => {
  await requireSync();
  const doc = getDoc();
  const task = (doc.todos || []).find(t => t.name.toLowerCase().includes(search.toLowerCase()));
  if (!task) return { content: [{ type: 'text', text: `No task matching "${search}" found.` }] };

  await applyAndPush('unsnooze_task', d => {
    const t = d.todos.find(t => t.id === task.id);
    if (t) {
      delete t.snoozeUntil;
      t.updated = Date.now();
    }
  });

  return { content: [{ type: 'text', text: `Unsnooze: ${task.name}` }] };
});

server.tool('clear_reminder', 'Remove reminder from a task', {
  search: z.string().describe('Task text (partial match)')
}, async ({ search }) => {
  await requireSync();
  const doc = getDoc();
  const task = (doc.todos || []).find(t => t.name.toLowerCase().includes(search.toLowerCase()));
  if (!task) return { content: [{ type: 'text', text: `No task matching "${search}" found.` }] };

  await applyAndPush('clear_reminder', d => {
    const t = d.todos.find(t => t.id === task.id);
    if (t) {
      delete t.reminder;
      t.updated = Date.now();
    }
  });

  // Cancel on server
  try {
    await fetch(`${getServerUrl()}/api/push/reminder`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${getDeviceToken()}` },
      body: JSON.stringify({ taskId: String(task.id) })
    });
  } catch (err) {
    // Cancel failed, but CRDT reminder is cleared
  }

  return { content: [{ type: 'text', text: `Reminder cleared: ${task.name}` }] };
});

server.tool('add_project', 'Create a new project', {
  name: z.string().describe('Project name')
}, async ({ name }) => {
  await requireSync();
  const doc = getDoc();
  const exists = (doc.projects || []).find(p => p.name === name);
  if (exists) return { content: [{ type: 'text', text: `Project "${name}" already exists.` }] };

  await applyAndPush('add_project', d => {
    if (!d.projects) d.projects = [];
    d.projects.push({ id: Date.now(), name });
  });

  return { content: [{ type: 'text', text: `Created project: ${name}` }] };
});

server.tool('delete_project', 'Delete a project', {
  name: z.string().describe('Project name')
}, async ({ name }) => {
  await requireSync();
  const doc = getDoc();
  const idx = (doc.projects || []).findIndex(p => p.name === name);
  if (idx === -1) return { content: [{ type: 'text', text: `Project "${name}" not found.` }] };

  await applyAndPush('delete_project', d => {
    if (d.projects) d.projects.splice(idx, 1);
  });

  return { content: [{ type: 'text', text: `Deleted project: ${name}` }] };
});

server.tool('move_to_project', 'Move a task to a project (or out of a project)', {
  search: z.string().describe('Task text (partial match)'),
  project: z.string().optional().describe('Project name (omit to remove from project)')
}, async ({ search, project }) => {
  await requireSync();
  const doc = getDoc();
  const task = (doc.todos || []).find(t => t.name.toLowerCase().includes(search.toLowerCase()));
  if (!task) return { content: [{ type: 'text', text: `No task matching "${search}" found.` }] };

  let projectId = null;
  if (project) {
    const proj = (doc.projects || []).find(p => p.name === project);
    if (!proj) return { content: [{ type: 'text', text: `Project "${project}" not found. Create it first with add_project.` }] };
    projectId = proj.id;
  }

  await applyAndPush('move_to_project', d => {
    const t = d.todos.find(t => t.id === task.id);
    if (t) {
      if (projectId) {
        t.projectId = projectId;
      } else {
        delete t.projectId;
      }
      t.updated = Date.now();
    }
  });

  return { content: [{ type: 'text', text: project ? `Moved "${task.name}" to project "${project}"` : `Removed "${task.name}" from project` }] };
});

server.tool('upcoming', 'Show upcoming tasks (snoozed tasks with future dates)', {}, async () => {
  await requireSync();
  const doc = getDoc();
  const now = Date.now();
  const tasks = (doc.todos || [])
    .filter(t => !t.completed && t.snoozeUntil && t.snoozeUntil > now)
    .sort((a, b) => a.snoozeUntil - b.snoozeUntil);

  if (tasks.length === 0) return { content: [{ type: 'text', text: 'No upcoming snoozed tasks.' }] };

  const formatted = tasks.map(t => {
    const date = new Date(t.snoozeUntil).toLocaleDateString();
    const reminder = t.reminder ? ` 🔔 ${new Date(t.reminder).toLocaleString()}` : '';
    return `○ ${t.name} — snoozed until ${date}${reminder}`;
  }).join('\n');

  return { content: [{ type: 'text', text: formatted }] };
});

server.tool('list_projects', 'List all projects', {}, async () => {
  await requireSync();
  const doc = getDoc();
  const projects = (doc.projects || []).map(p => p.name).join('\n');
  return { content: [{ type: 'text', text: projects || 'No projects.' }] };
});

server.tool('list_tags', 'List all tags', {}, async () => {
  await requireSync();
  const doc = getDoc();
  const tags = (doc.tags || []).join(', ');
  return { content: [{ type: 'text', text: tags || 'No tags.' }] };
});

// --- Start ---

async function main() {
  // The client is gone: let the process end instead of lingering.
  process.stdin.on('end', disconnect);
  process.stdin.on('close', disconnect);

  // Env vars take precedence over the saved config
  const config = loadConfig();
  if (config) {
    try {
      await connect(config);
    } catch (err) {
      // Start anyway; the next tool call retries and reports the reason.
      console.error('Initial sync failed:', err.message);
    }
  }
  // Otherwise: not connected, use "redeem" or "pair"

  // Connected before the client introduced itself: give the device a name now.
  server.server.oninitialized = () => { if (synced) identify(clientName()); };

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
