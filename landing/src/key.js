import { api } from './api.js';

const message = document.getElementById('message');
const copy = document.getElementById('copy');

const session = new URLSearchParams(window.location.search).get('session_id');
const $ = (id) => document.getElementById(id);

async function show() {
  if (!session) throw new Error('This page shows a key you have bought. Open the address you were sent to after paying.');
  const { token, redeemed, withdrawUntil } = await api(`/keys/${encodeURIComponent(session)}`);
  document.getElementById('line').textContent = `${token} · https://stufapp.net/agents`;
  document.getElementById('result').hidden = false;
  if (withdrawUntil) {
    $('until').textContent = new Date(withdrawUntil).toLocaleDateString(undefined, { dateStyle: 'long' });
    $('withdraw').hidden = false;
  }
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

const confirming = (on) => { $('withdraw-confirm').hidden = !on; $('withdraw-start').hidden = on; };
$('withdraw-start').addEventListener('click', () => confirming(true));
$('withdraw-no').addEventListener('click', () => confirming(false));
$('withdraw-confirm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('withdraw-yes').disabled = true;
  $('withdraw-error').textContent = '';
  try {
    const { receivedAt, email } = await api(`/keys/${encodeURIComponent(session)}/withdraw`, {
      name: $('withdraw-name').value,
      email: $('withdraw-email').value,
    });
    $('result').hidden = true;
    message.textContent = `We received your withdrawal ${new Date(receivedAt).toLocaleString()}, and are sending a confirmation to ${email}. All your money goes back to the card or account you paid with, within 14 days.`;
    message.scrollIntoView({ block: 'center' });
  } catch (err) {
    $('withdraw-yes').disabled = false;
    $('withdraw-error').textContent = err.message;
  }
});

show().catch(err => { message.textContent = err.message; });
