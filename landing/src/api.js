const SYNC_URL = import.meta.env.VITE_SYNC_URL || 'https://sync.stufapp.net';

export async function api(path, body) {
  let res;
  try {
    res = await fetch(`${SYNC_URL}/api${path}`, body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach the server. Check your connection and try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Something went wrong (${res.status}).`);
  return data;
}
