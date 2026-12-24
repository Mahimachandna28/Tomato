/**
 * Cities and localities served by the TOMATO demo catalogue.
 *
 * Coordinates are locality centres checked against OpenStreetMap (Nominatim,
 * © OpenStreetMap contributors) in December 2026 and rounded to 4 decimals
 * (about 10 m). Restaurants are placed within ~600 m of their locality centre.
 *
 * To add a city: append an entry here and a line to CITY_PLAN in plan.ts.
 * Existing slugs must never change: they are part of restaurant ids and slugs.
 */
export interface Locality {
  slug: string;
  name: string;
  lat: number;
  lng: number;
  pin: string | null;
}

export interface City {
  slug: string;
  name: string;
  state: string;
  /** Delivery radius for restaurants in this city, km (dense metros use smaller radii). */
  radius_km: number;
  /** 1 = metro, 2 = large city, 3 = other: scales menu prices and delivery fees. */
  tier: 1 | 2 | 3;
  localities: Locality[];
}

const L = (slug: string, name: string, lat: number, lng: number, pin: string | null = null): Locality => ({
  slug,
  name,
  lat,
  lng,
  pin,
});

export const CITIES: City[] = [
  {
    slug: 'delhi-ncr',
    name: 'Delhi NCR',
    state: 'Delhi',
    radius_km: 7,
    tier: 1,
    localities: [
      L('connaught-place', 'Connaught Place', 28.6318, 77.2194, '110001'),
      L('karol-bagh', 'Karol Bagh', 28.653, 77.189, '110005'),
      L('saket', 'Saket', 28.5235, 77.2096, '110017'),
      L('dwarka', 'Dwarka Sector 10', 28.5793, 77.056, '110075'),
      L('rohini', 'Rohini Sector 7', 28.7364, 77.1092, '110085'),
      L('hauz-khas', 'Hauz Khas', 28.5476, 77.2013, '110016'),
      L('lajpat-nagar', 'Lajpat Nagar', 28.5722, 77.2466, '110024'),
      L('rajouri-garden', 'Rajouri Garden', 28.6473, 77.1195, '110027'),
      L('cyber-city', 'Cyber City, Gurugram', 28.4981, 77.0893, '122002'),
      L('noida-18', 'Sector 18, Noida', 28.5705, 77.3229, '201301'),
    ],
  },
  {
    slug: 'mumbai',
    name: 'Mumbai',
    state: 'Maharashtra',
    radius_km: 6,
    tier: 1,
    localities: [
      L('bandra', 'Bandra West', 19.0583, 72.8303, '400050'),
      L('andheri', 'Andheri West', 19.1172, 72.834, '400053'),
      L('powai', 'Powai', 19.1187, 72.9073, '400076'),
      L('colaba', 'Colaba', 18.9151, 72.826, '400005'),
      L('dadar', 'Dadar', 19.0192, 72.8428, '400014'),
      L('lower-parel', 'Lower Parel', 18.9957, 72.8303, '400013'),
      L('juhu', 'Juhu', 19.107, 72.8275, '400049'),
      L('malad', 'Malad West', 19.1853, 72.8359, '400064'),
    ],
  },
  {
    slug: 'bengaluru',
    name: 'Bengaluru',
    state: 'Karnataka',
    radius_km: 6,
    tier: 1,
    localities: [
      L('indiranagar', 'Indiranagar', 12.9733, 77.6405, '560038'),
      L('koramangala', 'Koramangala', 12.9357, 77.6241, '560034'),
      L('whitefield', 'Whitefield', 12.9696, 77.7497, '560066'),
      L('hsr-layout', 'HSR Layout', 12.9116, 77.6389, '560102'),
      L('jayanagar', 'Jayanagar', 12.9293, 77.5824, '560041'),
      L('malleshwaram', 'Malleshwaram', 13.0027, 77.5703, '560003'),
      L('electronic-city', 'Electronic City', 12.8488, 77.6483, '560100'),
    ],
  },
  {
    slug: 'hyderabad',
    name: 'Hyderabad',
    state: 'Telangana',
    radius_km: 7,
    tier: 1,
    localities: [
      L('madhapur', 'Madhapur', 17.4409, 78.3916, '500081'),
      L('gachibowli', 'Gachibowli', 17.4436, 78.352, '500032'),
      L('banjara-hills', 'Banjara Hills', 17.4177, 78.4399, '500034'),
      L('jubilee-hills', 'Jubilee Hills', 17.4308, 78.4103, '500033'),
      L('secunderabad', 'Secunderabad', 17.4337, 78.5007, '500003'),
      L('kukatpally', 'Kukatpally', 17.4931, 78.4054, '500072'),
    ],
  },
  {
    slug: 'chennai',
    name: 'Chennai',
    state: 'Tamil Nadu',
    radius_km: 7,
    tier: 1,
    localities: [
      L('t-nagar', 'T. Nagar', 13.0386, 80.2336, '600017'),
      L('adyar', 'Adyar', 13.0064, 80.2578, '600020'),
      L('anna-nagar', 'Anna Nagar', 13.0882, 80.2073, '600040'),
      L('velachery', 'Velachery', 12.9773, 80.2209, '600042'),
      L('mylapore', 'Mylapore', 13.0316, 80.27, '600004'),
      L('nungambakkam', 'Nungambakkam', 13.0621, 80.2405, '600034'),
    ],
  },
  {
    slug: 'kolkata',
    name: 'Kolkata',
    state: 'West Bengal',
    radius_km: 7,
    tier: 1,
    localities: [
      L('park-street', 'Park Street', 22.5552, 88.3501, '700016'),
      L('salt-lake', 'Salt Lake Sector V', 22.5809, 88.4291, '700091'),
      L('gariahat', 'Gariahat', 22.5198, 88.3654, '700029'),
      L('new-town', 'New Town', 22.5883, 88.4734, '700156'),
      L('ballygunge', 'Ballygunge', 22.528, 88.3659, '700019'),
      L('behala', 'Behala', 22.5016, 88.3209, '700034'),
    ],
  },
  {
    slug: 'pune',
    name: 'Pune',
    state: 'Maharashtra',
    radius_km: 7,
    tier: 2,
    localities: [
      L('koregaon-park', 'Koregaon Park', 18.5366, 73.8933, '411001'),
      L('baner', 'Baner', 18.559, 73.7845, '411069'),
      L('hinjewadi', 'Hinjewadi', 18.5919, 73.755, '411057'),
      L('kothrud', 'Kothrud', 18.5073, 73.8057, '411038'),
      L('viman-nagar', 'Viman Nagar', 18.5704, 73.9133, '411014'),
      L('shivajinagar', 'Shivajinagar', 18.5326, 73.8513, '411005'),
    ],
  },
  {
    slug: 'jaipur',
    name: 'Jaipur',
    state: 'Rajasthan',
    radius_km: 8,
    tier: 2,
    localities: [
      L('c-scheme', 'C Scheme', 26.9129, 75.8086, '302001'),
      L('malviya-nagar', 'Malviya Nagar', 26.8543, 75.818, '302017'),
      L('vaishali-nagar', 'Vaishali Nagar', 26.9096, 75.7392, '302021'),
      L('raja-park', 'Raja Park', 26.8966, 75.8271, '302004'),
      L('mansarovar', 'Mansarovar', 26.8756, 75.7509, '302020'),
    ],
  },
  {
    slug: 'lucknow',
    name: 'Lucknow',
    state: 'Uttar Pradesh',
    radius_km: 8,
    tier: 2,
    localities: [
      L('hazratganj', 'Hazratganj', 26.8475, 80.9432, '226001'),
      L('gomti-nagar', 'Gomti Nagar', 26.8612, 81.0039, '226010'),
      L('aminabad', 'Aminabad', 26.8487, 80.927, '226018'),
      L('indira-nagar', 'Indira Nagar', 26.8823, 80.99, '226016'),
      L('aliganj', 'Aliganj', 26.9051, 80.948, '226024'),
    ],
  },
  {
    slug: 'ahmedabad',
    name: 'Ahmedabad',
    state: 'Gujarat',
    radius_km: 8,
    tier: 2,
    localities: [
      L('navrangpura', 'Navrangpura', 23.036, 72.5643, '380009'),
      L('satellite', 'Satellite', 23.0231, 72.5365, '380015'),
      L('bodakdev', 'Bodakdev', 23.0446, 72.5173, '380054'),
      L('maninagar', 'Maninagar', 22.9987, 72.6114, '380008'),
      L('prahlad-nagar', 'Prahlad Nagar', 22.9999, 72.505, '380015'),
    ],
  },
  {
    slug: 'chandigarh',
    name: 'Chandigarh',
    state: 'Chandigarh',
    radius_km: 8,
    tier: 2,
    localities: [
      L('sector-17', 'Sector 17', 30.7401, 76.7826, '160017'),
      L('sector-35', 'Sector 35', 30.7261, 76.7599, '160022'),
      L('sector-8', 'Sector 8', 30.7417, 76.7995, '160009'),
      L('sector-22', 'Sector 22', 30.7334, 76.7713, '160022'),
    ],
  },
  {
    slug: 'indore',
    name: 'Indore',
    state: 'Madhya Pradesh',
    radius_km: 8,
    tier: 2,
    localities: [
      L('vijay-nagar', 'Vijay Nagar', 22.7513, 75.8955, '452010'),
      L('palasia', 'Palasia', 22.7247, 75.8872, '452001'),
      L('rajwada', 'Rajwada', 22.718, 75.8548, '452004'),
      L('sapna-sangeeta', 'Sapna Sangeeta Road', 22.7007, 75.8691, '452001'),
    ],
  },
  {
    slug: 'kochi',
    name: 'Kochi',
    state: 'Kerala',
    radius_km: 8,
    tier: 2,
    localities: [
      L('fort-kochi', 'Fort Kochi', 9.9676, 76.2422, '682001'),
      L('kakkanad', 'Kakkanad', 10.0077, 76.364, '682030'),
      L('edappally', 'Edappally', 10.0326, 76.2924, '682024'),
      L('panampilly-nagar', 'Panampilly Nagar', 9.9648, 76.2954, '682036'),
      L('mg-road-ernakulam', 'MG Road, Ernakulam', 9.9544, 76.2927, '682016'),
    ],
  },
  {
    slug: 'bhopal',
    name: 'Bhopal',
    state: 'Madhya Pradesh',
    radius_km: 8,
    tier: 3,
    localities: [
      L('mp-nagar', 'Maharana Pratap Nagar', 23.2384, 77.4331, '462011'),
      L('arera-colony', 'Arera Colony', 23.2119, 77.434, '462016'),
      L('new-market', 'New Market', 23.2352, 77.4003, '462003'),
      L('kolar-road', 'Kolar Road', 23.1741, 77.4174, '462042'),
    ],
  },
  {
    slug: 'patna',
    name: 'Patna',
    state: 'Bihar',
    radius_km: 8,
    tier: 3,
    localities: [
      L('boring-road', 'Boring Road', 25.611, 85.1208, '800001'),
      L('fraser-road', 'Fraser Road', 25.6088, 85.1377, '800001'),
      L('kankarbagh', 'Kankarbagh', 25.6019, 85.1667, '800020'),
      L('bailey-road', 'Bailey Road', 25.604, 85.1021, '800014'),
    ],
  },
  {
    slug: 'bhubaneswar',
    name: 'Bhubaneswar',
    state: 'Odisha',
    radius_km: 8,
    tier: 3,
    localities: [
      L('saheed-nagar', 'Saheed Nagar', 20.2887, 85.8488, '751007'),
      L('patia', 'Patia', 20.3605, 85.8248, '751024'),
      L('jaydev-vihar', 'Jaydev Vihar', 20.2945, 85.8234, '751013'),
      L('old-town', 'Old Town', 20.2383, 85.8317, '751002'),
    ],
  },
  {
    slug: 'guwahati',
    name: 'Guwahati',
    state: 'Assam',
    radius_km: 8,
    tier: 3,
    localities: [
      L('paltan-bazaar', 'Paltan Bazaar', 26.1824, 91.7501, '781008'),
      L('zoo-road', 'Zoo Road', 26.1735, 91.7773, '781005'),
      L('dispur', 'Dispur', 26.143, 91.79, '781006'),
      L('fancy-bazaar', 'Fancy Bazaar', 26.1799, 91.7362, '781001'),
    ],
  },
  {
    slug: 'nagpur',
    name: 'Nagpur',
    state: 'Maharashtra',
    radius_km: 8,
    tier: 3,
    localities: [
      L('sitabuldi', 'Sitabuldi', 21.1484, 79.084, '440012'),
      L('dharampeth', 'Dharampeth', 21.141, 79.0624, '440010'),
      L('sadar', 'Sadar', 21.1817, 79.079, '440001'),
      L('manish-nagar', 'Manish Nagar', 21.0921, 79.0726, '440015'),
    ],
  },
  {
    slug: 'surat',
    name: 'Surat',
    state: 'Gujarat',
    radius_km: 8,
    tier: 3,
    localities: [
      L('athwa', 'Athwa', 21.1779, 72.8037, '395001'),
      L('adajan', 'Adajan', 21.193, 72.795, '395009'),
      L('vesu', 'Vesu', 21.1371, 72.7887, '395007'),
      L('varachha', 'Varachha', 21.213, 72.8573, '395006'),
    ],
  },
  {
    slug: 'dehradun',
    name: 'Dehradun',
    state: 'Uttarakhand',
    radius_km: 8,
    tier: 3,
    localities: [
      L('rajpur-road', 'Rajpur Road', 30.358, 78.0666, '248001'),
      L('clock-tower', 'Ghanta Ghar', 30.3243, 78.0419, '248001'),
      L('dalanwala', 'Dalanwala', 30.3135, 78.0592, '248001'),
      L('clement-town', 'Clement Town', 30.2613, 78.012, '248002'),
    ],
  },
];

export const cityBySlug = new Map(CITIES.map((c) => [c.slug, c]));
