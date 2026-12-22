// Price and validation rules, with no page code so they can be tested on their own.
// Money is kept in whole halalas/cents to avoid rounding drift.
const DAY = 86_400_000;

export function nightsBetween(checkIn, checkOut) {
  if (!checkIn || !checkOut) return 0;
  return Math.round((Date.parse(checkOut) - Date.parse(checkIn)) / DAY);
}

export function validate(b, resort, today) {
  const room = resort.rooms.find((r) => r.id === b.room);
  const nights = nightsBetween(b.checkIn, b.checkOut);
  if (!room) return 'Choose a room.';
  if (!b.checkIn || !b.checkOut) return 'Choose your check-in and check-out dates.';
  if (b.checkIn < today) return 'Check-in cannot be in the past.';
  if (nights < 1) return 'Check-out must be after check-in.';
  if (nights > resort.maxNights) return `Stays are limited to ${resort.maxNights} nights online. Contact us for longer.`;
  if (!Number.isInteger(b.guests) || b.guests < 1) return 'Enter the number of guests.';
  if (b.guests > room.sleeps) return `${room.name} sleeps up to ${room.sleeps}. Choose a larger room.`;
  return '';
}

export function quote(b, resort) {
  const room = resort.rooms.find((r) => r.id === b.room);
  const nights = nightsBetween(b.checkIn, b.checkOut);
  const cents = (n) => Math.round(n * 100);
  const lines = [{ label: `${room.name} × ${nights} night${nights === 1 ? '' : 's'}`, amount: cents(room.rate) * nights }];
  for (const x of resort.extras) {
    if (!b.extras.includes(x.id)) continue;
    const times = { night: nights, 'guest-night': nights * b.guests, guest: b.guests, stay: 1 }[x.per];
    lines.push({ label: x.name, amount: cents(x.price) * times });
  }
  const subtotal = lines.reduce((s, l) => s + l.amount, 0);
  const vat = Math.round(subtotal * resort.vatRate);
  return { nights, lines, subtotal, vat, total: subtotal + vat };
}
