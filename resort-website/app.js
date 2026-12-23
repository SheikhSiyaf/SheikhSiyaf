// Page behaviour: room cards, booking form, and loading the 3D views.
import { resort } from './config.js';
import { validate, quote, nightsBetween } from './booking.js';

const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids);
  return node;
};
const money = (cents) => `${resort.currency} ${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const rate = (n) => `${resort.currency} ${n.toLocaleString('en-US')}`;
const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (s, n) => { const d = new Date(`${s}T12:00:00`); d.setDate(d.getDate() + n); return iso(d); };
const today = iso(new Date());

document.querySelectorAll('[data-name]').forEach((n) => { n.textContent = resort.name; });
$('#phone').textContent = resort.contact.phone;
$('#email').textContent = resort.contact.email;
$('#address').textContent = resort.contact.address;
$('#year').textContent = new Date().getFullYear();
$('#demo-note').hidden = Boolean(resort.bookingEndpoint);

// ---------- Galleries ----------
document.querySelectorAll('[data-gallery]').forEach((box) => {
  const files = resort.photos[box.dataset.gallery];
  box.replaceChildren(...(files.length
    ? files.map((src) => el('img', { src, alt: '', loading: 'lazy' }))
    : [1, 2, 3].map(() => el('div', { textContent: 'Photo coming soon' }))));
});
for (const room of resort.rooms) {
  $('#room').append(el('option', { value: room.id, textContent: `${room.name} · ${rate(room.rate)} a night (sample)` }));
}

// ---------- Booking ----------
const PER = { night: 'a night', 'guest-night': 'per guest a night', guest: 'per guest', stay: 'per stay' };
for (const x of resort.extras) {
  $('#extras').append(el('label', { className: 'check' },
    el('input', { type: 'checkbox', id: `extra-${x.id}`, name: 'extras', value: x.id }),
    el('span', { textContent: x.name }),
    el('small', { textContent: `${rate(x.price)} ${PER[x.per]}` })));
}
const form = $('#booking');
const read = () => ({
  room: $('#room').value,
  checkIn: $('#checkin').value,
  checkOut: $('#checkout').value,
  guests: Number($('#guests').value),
  extras: [...form.querySelectorAll('input[name=extras]:checked')].map((i) => i.value),
});

$('#checkin').min = today;
$('#checkin').value = addDays(today, 14);
$('#checkout').value = addDays(today, 17);

function update() {
  const b = read();
  if (b.checkIn) {
    $('#checkout').min = addDays(b.checkIn, 1);
    if (nightsBetween(b.checkIn, b.checkOut) < 1) $('#checkout').value = b.checkOut = addDays(b.checkIn, 1);
  }
  const error = validate(b, resort, today);
  $('#error').textContent = error;
  $('#submit').disabled = Boolean(error);
  if (error) {
    $('#lines').replaceChildren();
    $('#total').textContent = '—';
    return;
  }
  const q = quote(b, resort);
  const row = (label, amount) => el('div', {}, el('span', { textContent: label }), el('span', { textContent: money(amount) }));
  $('#lines').replaceChildren(...q.lines.map((l) => row(l.label, l.amount)), row(`VAT ${resort.vatRate * 100}%`, q.vat));
  $('#total').textContent = money(q.total);
}
form.addEventListener('input', () => { $('#result').textContent = ''; update(); });

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const b = read();
  if (validate(b, resort, today) || !form.reportValidity()) return;
  const request = { ...b, name: $('#name').value.trim(), email: $('#mail').value.trim(), phone: $('#tel').value.trim(), notes: $('#notes').value.trim(), quotedTotal: quote(b, resort).total / 100 };
  if (!resort.bookingEndpoint) {
    $('#result').textContent = 'Demo only: your details were checked but nothing was sent and no room is held.';
    return;
  }
  $('#submit').disabled = true;
  $('#result').textContent = 'Sending…';
  try {
    const res = await fetch(resort.bookingEndpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
    if (!res.ok) throw new Error(res.status);
    $('#result').textContent = 'Request received. We will confirm availability by email. Your room is not held until then.';
  } catch {
    $('#result').textContent = `We could not send your request. Please call ${resort.contact.phone} or write to ${resort.contact.email}.`;
  }
  $('#submit').disabled = false;
});
update();

// ---------- Pages ----------
// "Book a villa" picks the villa; "Add a spa session" ticks that extra.
document.querySelectorAll('[data-pick]').forEach((link) => link.addEventListener('click', () => {
  const id = link.dataset.pick;
  if (resort.rooms.some((r) => r.id === id)) $('#room').value = id;
  else $(`#extra-${id}`).checked = true;
  update();
}));
const menu = (open) => { $('header').classList.toggle('open', open); $('#menu').setAttribute('aria-expanded', open); };
$('#menu').onclick = () => menu(!$('header').classList.contains('open'));
function route(event) {
  const id = location.hash.slice(1) || 'home';
  const page = document.getElementById(`page-${id}`) || $('#page-home');
  document.querySelectorAll('.page').forEach((p) => { p.hidden = p !== page; });
  document.querySelectorAll('#nav a').forEach((a) => a.toggleAttribute('aria-current', a.hash === `#${page.id.slice(5)}`));
  document.title = page.dataset.title ? `${page.dataset.title} · ${resort.name}` : resort.name;
  menu(false);
  window.scrollTo({ top: 0, behavior: 'instant' });
  if (event) page.querySelector('h1')?.focus({ preventScroll: true });
}
addEventListener('hashchange', route);
route();

// ---------- 3D, home page only ---------- (loaded last: the rest works if it fails)
import('./scene.js').then(({ scene }) => {
  const world = scene($('#hero3d'));
  const setLook = (name) => {
    world.look(name);
    document.querySelectorAll('[data-look-btn]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.lookBtn === name));
  };
  document.querySelectorAll('[data-look-btn]').forEach((b) => { b.onclick = () => setLook(b.dataset.lookBtn); });
  $('#reset').onclick = () => world.reset();
  $('#zoom-in').onclick = () => world.zoom(0.8);
  $('#zoom-out').onclick = () => world.zoom(1.25);
  setLook('day');
}).catch((e) => { console.error(e); $('#hero3d').classList.add('no3d'); });
