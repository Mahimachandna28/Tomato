// Demo menu catalogue. The API has no menu table: orders carry their own
// items (name, unit_price, quantity), so the web app supplies a menu per
// restaurant, chosen deterministically from the restaurant id.

const DISHES = [
  {
    name: 'Butter Chicken',
    price: 340,
    veg: false,
    emoji: '🍛',
    desc: 'Tandoori chicken in a silky tomato-butter gravy.',
    tags: ['North Indian'],
  },
  {
    name: 'Paneer Tikka',
    price: 260,
    veg: true,
    emoji: '🧀',
    desc: 'Char-grilled cottage cheese, peppers and onion.',
    tags: ['North Indian', 'Starters'],
  },
  {
    name: 'Dal Makhani',
    price: 220,
    veg: true,
    emoji: '🥘',
    desc: 'Black lentils slow-cooked overnight with cream.',
    tags: ['North Indian'],
  },
  {
    name: 'Hyderabadi Chicken Biryani',
    price: 320,
    veg: false,
    emoji: '🍚',
    desc: 'Dum-cooked basmati, saffron, fried onions.',
    tags: ['Biryani'],
  },
  {
    name: 'Veg Dum Biryani',
    price: 250,
    veg: true,
    emoji: '🍚',
    desc: 'Seasonal vegetables layered with fragrant rice.',
    tags: ['Biryani'],
  },
  {
    name: 'Mutton Rogan Josh',
    price: 420,
    veg: false,
    emoji: '🍖',
    desc: 'Kashmiri-style lamb curry with whole spices.',
    tags: ['North Indian'],
  },
  {
    name: 'Masala Dosa',
    price: 160,
    veg: true,
    emoji: '🥞',
    desc: 'Crisp rice crêpe, spiced potato, sambar and chutney.',
    tags: ['South Indian'],
  },
  {
    name: 'Idli Sambar (4 pcs)',
    price: 120,
    veg: true,
    emoji: '🍥',
    desc: 'Steamed rice cakes with lentil stew.',
    tags: ['South Indian'],
  },
  {
    name: 'Chole Bhature',
    price: 180,
    veg: true,
    emoji: '🫓',
    desc: 'Spiced chickpeas with fluffy fried bread.',
    tags: ['North Indian', 'Street Food'],
  },
  {
    name: 'Pav Bhaji',
    price: 150,
    veg: true,
    emoji: '🍞',
    desc: 'Buttery mashed-vegetable curry with toasted buns.',
    tags: ['Street Food'],
  },
  {
    name: 'Chicken Kathi Roll',
    price: 170,
    veg: false,
    emoji: '🌯',
    desc: 'Egg-washed paratha rolled with chicken tikka.',
    tags: ['Street Food', 'Rolls'],
  },
  {
    name: 'Tandoori Chicken (Half)',
    price: 300,
    veg: false,
    emoji: '🍗',
    desc: 'Yoghurt-marinated chicken from the clay oven.',
    tags: ['North Indian', 'Starters'],
  },
  {
    name: 'Garlic Naan',
    price: 70,
    veg: true,
    emoji: '🫓',
    desc: 'Leavened flatbread with garlic and coriander.',
    tags: ['Breads'],
  },
  {
    name: 'Jeera Rice',
    price: 140,
    veg: true,
    emoji: '🍚',
    desc: 'Basmati tempered with cumin and ghee.',
    tags: ['Rice'],
  },
  {
    name: 'Gulab Jamun (2 pcs)',
    price: 90,
    veg: true,
    emoji: '🍡',
    desc: 'Warm milk dumplings in rose-cardamom syrup.',
    tags: ['Desserts'],
  },
  {
    name: 'Mango Lassi',
    price: 110,
    veg: true,
    emoji: '🥭',
    desc: 'Thick yoghurt shake with Alphonso mango.',
    tags: ['Beverages'],
  },
  {
    name: 'Masala Chai',
    price: 50,
    veg: true,
    emoji: '☕',
    desc: 'Ginger-cardamom tea brewed with milk.',
    tags: ['Beverages'],
  },
  {
    name: 'Veg Hakka Noodles',
    price: 190,
    veg: true,
    emoji: '🍜',
    desc: 'Wok-tossed noodles with crunchy vegetables.',
    tags: ['Chinese'],
  },
  {
    name: 'Chilli Chicken',
    price: 260,
    veg: false,
    emoji: '🌶️',
    desc: 'Indo-Chinese crispy chicken with peppers.',
    tags: ['Chinese', 'Starters'],
  },
  {
    name: 'Margherita Pizza',
    price: 280,
    veg: true,
    emoji: '🍕',
    desc: 'Tomato, mozzarella and basil on a thin crust.',
    tags: ['Pizza'],
  },
];

const CUISINE_EMOJI = ['🍛', '🍲', '🍚', '🥘', '🍜', '🍕'];

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function restaurantLook(r) {
  const n = hash(r.id);
  const name = r.name.toLowerCase();
  const emoji = name.includes('biryani')
    ? '🍚'
    : name.includes('tandoor')
      ? '🍗'
      : name.includes('spice')
        ? '🍛'
        : name.includes('dosa')
          ? '🥞'
          : CUISINE_EMOJI[n % CUISINE_EMOJI.length];
  return { emoji, coverClass: `cover-${n % 6}` };
}

export function menuFor(r) {
  const n = hash(r.id);
  const name = r.name.toLowerCase();
  const prefer = name.includes('biryani') ? 'Biryani' : name.includes('tandoor') ? 'North Indian' : null;
  const ranked = DISHES.map((d, i) => ({ d, score: hash(`${r.id}:${i}`) % 1000 }))
    .map(({ d, score }) => ({ d, score: prefer && d.tags.includes(prefer) ? score - 2000 : score }))
    .sort((a, b) => a.score - b.score)
    .map(({ d }) => d);
  const count = 8 + (n % 3);
  const course = (d) =>
    d.tags.includes('Beverages')
      ? 3
      : d.tags.includes('Desserts')
        ? 2
        : d.tags.includes('Breads') || d.tags.includes('Rice')
          ? 1
          : 0;
  return ranked.slice(0, count).sort((a, b) => course(a) - course(b) || b.price - a.price);
}

export function cuisinesFor(r) {
  return [...new Set(menuFor(r).flatMap((d) => d.tags))].slice(0, 3);
}

export const CATEGORIES = ['All', 'North Indian', 'Biryani', 'South Indian', 'Street Food', 'Chinese', 'Desserts'];
