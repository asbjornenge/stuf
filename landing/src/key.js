import { api } from './api.js';

const message = document.getElementById('message');
const copy = document.getElementById('copy');

async function show() {
  const session = new URLSearchParams(window.location.search).get('session_id');
  if (!session) throw new Error('This page shows a key you have bought. Open the address you were sent to after paying.');
  const { token, redeemed } = await api(`/keys/${encodeURIComponent(session)}`);
  document.getElementById('line').textContent = `${token} · https://stufapp.net/agents`;
  document.getElementById('result').hidden = false;
  message.textContent = redeemed ? 'This key has been used.' : 'Thank you! Here is your key.';
}

copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(document.getElementById('line').textContent);
    copy.textContent = 'Copied';
  } catch {
    copy.textContent = 'Select the line and copy it';
  }
  setTimeout(() => { copy.textContent = 'Copy'; }, 2500);
});

show().catch(err => { message.textContent = err.message; });
