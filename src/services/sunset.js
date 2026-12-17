'use strict';
/**
 * Sunset (Maghrib) for a place and date, using the standard almanac sunrise/sunset equation
 * (accurate to about a minute at these latitudes). Times are local minutes after midnight, in IST.
 * A restaurant's own coordinates win; otherwise its city is looked up below. Cities that aren't listed
 * fall back to DEFAULT_CITY (Hyderabad), which can be off by up to an hour in the far east or west of
 * India, so the restaurant dashboard asks for coordinates when the city isn't recognised.
 */
const CITIES = {
  // South
  hyderabad: [17.385, 78.4867], secunderabad: [17.4399, 78.4983], bengaluru: [12.9716, 77.5946], bangalore: [12.9716, 77.5946],
  chennai: [13.0827, 80.2707], madras: [13.0827, 80.2707], kochi: [9.9312, 76.2673], cochin: [9.9312, 76.2673], ernakulam: [9.9816, 76.2999],
  kozhikode: [11.2588, 75.7804], calicut: [11.2588, 75.7804], malappuram: [11.051, 76.0711], kannur: [11.8745, 75.3704], thrissur: [10.5276, 76.2144],
  thiruvananthapuram: [8.5241, 76.9366], trivandrum: [8.5241, 76.9366], kollam: [8.8932, 76.6141], kasaragod: [12.4996, 74.9869],
  mysuru: [12.2958, 76.6394], mysore: [12.2958, 76.6394], mangaluru: [12.9141, 74.856], mangalore: [12.9141, 74.856],
  hubballi: [15.3647, 75.124], hubli: [15.3647, 75.124], belagavi: [15.8497, 74.4977], belgaum: [15.8497, 74.4977],
  kalaburagi: [17.3297, 76.8343], gulbarga: [17.3297, 76.8343], bidar: [17.9104, 77.5199], bijapur: [16.8302, 75.71], vijayapura: [16.8302, 75.71],
  coimbatore: [11.0168, 76.9558], madurai: [9.9252, 78.1198], tiruchirappalli: [10.7905, 78.7047], trichy: [10.7905, 78.7047],
  vellore: [12.9165, 79.1325], ambur: [12.7904, 78.7166], salem: [11.6643, 78.146], puducherry: [11.9416, 79.8083], pondicherry: [11.9416, 79.8083],
  visakhapatnam: [17.6868, 83.2185], vizag: [17.6868, 83.2185], vijayawada: [16.5062, 80.648], guntur: [16.3067, 80.4365], nellore: [14.4426, 79.9865],
  kurnool: [15.8281, 78.0373], kadapa: [14.4673, 78.8242], tirupati: [13.6288, 79.4192], anantapur: [14.6819, 77.6006],
  warangal: [17.9689, 79.5941], karimnagar: [18.4386, 79.1288], nizamabad: [18.6725, 78.094], 'mahbubnagar': [16.7488, 78.0035],
  goa: [15.4909, 73.8278], panaji: [15.4909, 73.8278], margao: [15.2832, 73.9862],
  // West
  mumbai: [19.076, 72.8777], bombay: [19.076, 72.8777], thane: [19.2183, 72.9781], 'navi mumbai': [19.033, 73.0297], bhiwandi: [19.2813, 73.0483],
  'mira road': [19.2813, 72.8697], pune: [18.5204, 73.8567], nashik: [19.9975, 73.7898], malegaon: [20.5579, 74.5287],
  aurangabad: [19.8762, 75.3433], 'chhatrapati sambhajinagar': [19.8762, 75.3433], solapur: [17.6599, 75.9064], kolhapur: [16.705, 74.2433],
  nagpur: [21.1458, 79.0882], amravati: [20.9374, 77.7796], akola: [20.7002, 77.0082], nanded: [19.1383, 77.321], jalgaon: [21.0077, 75.5626],
  ahmedabad: [23.0225, 72.5714], surat: [21.1702, 72.8311], vadodara: [22.3072, 73.1812], baroda: [22.3072, 73.1812], rajkot: [22.3039, 70.8022],
  bhavnagar: [21.7645, 72.1519], jamnagar: [22.4707, 70.0577], junagadh: [21.5222, 70.4579], bharuch: [21.7051, 72.9959], godhra: [22.7788, 73.6143],
  jaipur: [26.9124, 75.7873], jodhpur: [26.2389, 73.0243], udaipur: [24.5854, 73.7125], ajmer: [26.4499, 74.6399], kota: [25.2138, 75.8648],
  tonk: [26.1664, 75.7885], bikaner: [28.0229, 73.3119],
  // North
  delhi: [28.6139, 77.209], 'new delhi': [28.6139, 77.209], noida: [28.5355, 77.391], 'greater noida': [28.4744, 77.504], ghaziabad: [28.6692, 77.4538],
  gurugram: [28.4595, 77.0266], gurgaon: [28.4595, 77.0266], faridabad: [28.4089, 77.3178], chandigarh: [30.7333, 76.7794], mohali: [30.7046, 76.7179],
  ludhiana: [30.901, 75.8573], amritsar: [31.634, 74.8723], jalandhar: [31.326, 75.5762], malerkotla: [30.5309, 75.8792],
  srinagar: [34.0837, 74.7973], jammu: [32.7266, 74.857], anantnag: [33.7311, 75.1487], baramulla: [34.198, 74.3636], leh: [34.1526, 77.5771],
  dehradun: [30.3165, 78.0322], haridwar: [29.9457, 78.1642], roorkee: [29.8543, 77.888], shimla: [31.1048, 77.1734],
  lucknow: [26.8467, 80.9462], kanpur: [26.4499, 80.3319], agra: [27.1767, 78.0081], aligarh: [27.8974, 78.088], meerut: [28.9845, 77.7064],
  moradabad: [28.8386, 78.7733], bareilly: [28.367, 79.4304], rampur: [28.8095, 79.0261], saharanpur: [29.968, 77.546], muzaffarnagar: [29.4727, 77.7085],
  deoband: [29.6936, 77.6795], 'bijnor': [29.3724, 78.1358], sambhal: [28.5904, 78.5718], amroha: [28.9031, 78.4698],
  varanasi: [25.3176, 82.9739], banaras: [25.3176, 82.9739], prayagraj: [25.4358, 81.8463], allahabad: [25.4358, 81.8463], gorakhpur: [26.7606, 83.3732],
  azamgarh: [26.0739, 83.1859], mau: [25.9417, 83.5611], ayodhya: [26.7922, 82.1998], faizabad: [26.7732, 82.1442], jhansi: [25.4484, 78.5685],
  // Central
  bhopal: [23.2599, 77.4126], indore: [22.7196, 75.8577], ujjain: [23.1765, 75.7885], burhanpur: [21.3101, 76.23], gwalior: [26.2183, 78.1828],
  jabalpur: [23.1815, 79.9864], raipur: [21.2514, 81.6296], bilaspur: [22.0797, 82.1409],
  // East and North-east
  kolkata: [22.5726, 88.3639], calcutta: [22.5726, 88.3639], howrah: [22.5958, 88.2636], asansol: [23.6739, 86.9524], durgapur: [23.5204, 87.3119],
  siliguri: [26.7271, 88.3953], murshidabad: [24.1759, 88.2802], malda: [25.0108, 88.1411],
  patna: [25.5941, 85.1376], gaya: [24.7914, 85.0002], darbhanga: [26.1542, 85.8918], bhagalpur: [25.2425, 86.9842], kishanganj: [26.1025, 87.9506],
  purnia: [25.7771, 87.4753], muzaffarpur: [26.1209, 85.3647],
  ranchi: [23.3441, 85.3096], jamshedpur: [22.8046, 86.2029], dhanbad: [23.7957, 86.4304],
  bhubaneswar: [20.2961, 85.8245], cuttack: [20.4625, 85.8828], rourkela: [22.2604, 84.8536],
  guwahati: [26.1445, 91.7362], dispur: [26.1433, 91.7898], silchar: [24.8333, 92.7789], dhubri: [26.0207, 89.9743],
  shillong: [25.5788, 91.8933], imphal: [24.817, 93.9368], agartala: [23.8315, 91.2868], aizawl: [23.7271, 92.7176],
  kohima: [25.6751, 94.1086], itanagar: [27.0844, 93.6053], gangtok: [27.3389, 88.6065],
};
const IST = 330;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;
const mod = (a, n) => ((a % n) + n) % n;

const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z\s,]/g, ' ').replace(/\b(city|district|dist)\b/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Coordinates for a city name, or null. Accepts "Hyderabad", "Banjara Hills, Hyderabad", "Hyderabad, Telangana"
 * and "New Delhi 110001": each comma-separated part is tried, then its leading words (longest first).
 */
function lookupCity(city) {
  for (const part of norm(city).split(',').map((p) => p.trim()).filter(Boolean)) {
    const words = part.split(' ');
    for (let n = words.length; n > 0; n--) {
      const hit = CITIES[words.slice(0, n).join(' ')];
      if (hit) return hit;
    }
  }
  return null;
}

const isKnownCity = (city) => Boolean(lookupCity(city));

/** Valid { latitude, longitude } from a restaurant row, or null. */
function placeCoords(place) {
  const lat = place?.latitude;
  const lon = place?.longitude;
  return lat != null && lon != null && Number.isFinite(Number(lat)) && Number.isFinite(Number(lon))
    && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [Number(lat), Number(lon)] : null;
}

/** Coordinates to use: the restaurant's own, else its city's, else DEFAULT_CITY's. */
function coordsFor(city, place) {
  return placeCoords(place) || lookupCity(city) || lookupCity(process.env.DEFAULT_CITY || 'hyderabad') || CITIES.hyderabad;
}

/** Sunset in local minutes after midnight for an ISO date (YYYY-MM-DD) at lat/lon, UTC offset in minutes. */
function sunsetMinutes(dateISO, lat, lon, tzMinutes = IST) {
  const d = new Date(`${dateISO}T00:00:00Z`);
  const N = Math.floor((d - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86_400_000);
  const lngHour = lon / 15;
  const t = N + (18 - lngHour) / 24;
  const M = 0.9856 * t - 3.289;
  const L = mod(M + 1.916 * Math.sin(rad(M)) + 0.02 * Math.sin(rad(2 * M)) + 282.634, 360);
  let RA = mod(deg(Math.atan(0.91764 * Math.tan(rad(L)))), 360);
  RA = (RA + Math.floor(L / 90) * 90 - Math.floor(RA / 90) * 90) / 15;
  const sinDec = 0.39782 * Math.sin(rad(L));
  const cosDec = Math.cos(Math.asin(sinDec));
  const cosH = (Math.cos(rad(90.833)) - sinDec * Math.sin(rad(lat))) / (cosDec * Math.cos(rad(lat)));
  const H = deg(Math.acos(Math.min(1, Math.max(-1, cosH)))) / 15;
  const T = H + RA - 0.06571 * t - 6.622;
  const UT = mod(T - lngHour, 24);
  return Math.round(mod(UT * 60 + tzMinutes, 1440));
}

/** Maghrib (sunset) on a date, in IST minutes after midnight. `place` may carry the restaurant's latitude/longitude. */
function maghrib(dateISO, city, place) {
  const [lat, lon] = coordsFor(city, place);
  return sunsetMinutes(dateISO, lat, lon, IST);
}

module.exports = { sunsetMinutes, maghrib, coordsFor, isKnownCity, placeCoords, CITIES };
