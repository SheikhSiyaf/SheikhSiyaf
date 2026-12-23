// Everything about the resort lives here. All names, prices and contacts are SAMPLES: replace before going live.
export const resort = {
  name: 'Bahjet Sedra Resort',
  currency: 'SAR',
  vatRate: 0.15, // Saudi VAT. Add any other local fees your accountant requires.
  maxNights: 30,
  // URL that receives booking requests as a JSON POST. Empty = demo mode: nothing is sent anywhere.
  bookingEndpoint: '',
  contact: { phone: '+000 000 0000', email: 'stay@example.com', address: 'Sample shoreline road, your town' },

  rooms: [
    { id: 'garden', name: 'Garden Suite', rate: 750, sleeps: 3, size: 48,
      text: 'A quiet ground-floor suite that opens onto the palm garden, a short walk from the pool.',
      features: ['King bed', 'Private terrace', 'Rain shower', 'Lounge corner'] },
    { id: 'villa', name: 'Overwater Villa', rate: 1650, sleeps: 2, size: 72,
      text: 'Built on stilts above the lagoon, with your own deck and steps straight into the water.',
      features: ['King bed', 'Lagoon deck', 'Plunge pool', 'Glass floor panel'] },
    { id: 'family', name: 'Family Residence', rate: 1980, sleeps: 6, size: 110,
      text: 'Two sleeping areas and a wide living space, made for families travelling together.',
      features: ['King and two singles', 'Living room', 'Kitchenette', 'Large terrace'] },
  ],

  // per: 'night' | 'guest-night' | 'guest' | 'stay'
  extras: [
    { id: 'breakfast', name: 'Breakfast by the sea', price: 90, per: 'guest-night' },
    { id: 'transfer', name: 'Airport transfer, both ways', price: 250, per: 'stay' },
    { id: 'dive', name: 'Reef snorkelling trip', price: 180, per: 'guest' },
  ],
};
