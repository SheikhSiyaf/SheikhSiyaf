// Everything about the resort lives here. All names, prices and contacts are SAMPLES: replace before going live.
export const resort = {
  name: 'Bahjet Sedra Resort',
  currency: 'SAR',
  vatRate: 0.15, // Saudi VAT. Add any other local fees your accountant requires.
  maxNights: 30,
  // URL that receives booking requests as a JSON POST. Empty = demo mode: nothing is sent anywhere.
  bookingEndpoint: '',
  contact: { phone: '+000 000 0000', email: 'stay@example.com', address: 'Sample shoreline road, your town' },

  // Where guests can stay. Rates and sizes are SAMPLES.
  rooms: [
    { id: 'villa', name: 'Deluxe Villa', rate: 1200, sleeps: 6 },
    { id: 'homestay', name: 'Homestay', rate: 500, sleeps: 4 },
  ],

  // Added to a stay. per: 'night' | 'guest-night' | 'guest' | 'stay'
  extras: [
    { id: 'breakfast', name: 'Breakfast', price: 60, per: 'guest-night' },
    { id: 'waterpark', name: 'Water park pass', price: 90, per: 'guest' },
    { id: 'riding', name: 'Horse ride', price: 120, per: 'guest' },
    { id: 'spa', name: 'Spa and massage session', price: 200, per: 'guest' },
  ],

  // Put your photo files in a "photos" folder and list them here, e.g. villas: ['photos/villa-1.jpg']
  photos: { waterpark: [], villas: [], homestays: [], riding: [], spa: [], dining: [] },
};
