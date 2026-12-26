import { api } from './api.js';

const form = document.getElementById('buy');
const select = document.getElementById('country');
const button = form.querySelector('button');
const message = document.getElementById('message');

const ready = (on) => { select.disabled = button.disabled = !on; };

async function load() {
  const { countries } = await api('/checkout/countries');
  if (!countries) { // no need to ask
    select.required = false;
    select.hidden = form.querySelector('label').hidden = true;
    return;
  }
  const names = new Intl.DisplayNames(['en'], { type: 'region' });
  const options = countries.map(code => [code, names.of(code)]).sort((a, b) => a[1].localeCompare(b[1]));
  select.replaceChildren(new Option('Choose...', ''), ...options.map(([code, name]) => new Option(name, code)));
  const guess = navigator.language.split('-')[1]?.toUpperCase();
  if (countries.includes(guess)) select.value = guess;
  message.textContent = 'Is your country missing? We cannot sell there yet.';
}

// Norwegian consumers must get this in Norwegian too.
const localize = () => { document.getElementById('norsk').hidden = select.value !== 'NO'; };
select.addEventListener('change', localize);

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  ready(false);
  message.textContent = 'Opening the payment page...';
  try {
    window.location.href = (await api('/keys/checkout', { country: select.value, startNow: document.getElementById('start-now').checked })).sessionUrl;
  } catch (err) {
    message.textContent = err.message;
    ready(true);
  }
});

// Coming back from the payment page may show this page as it was left.
window.addEventListener('pageshow', (e) => { if (e.persisted) { ready(true); message.textContent = ''; } });

load().then(() => { ready(true); localize(); }).catch(err => { message.textContent = err.message; });
