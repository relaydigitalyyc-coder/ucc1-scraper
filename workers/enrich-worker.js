/**
 * UCC Lead Enricher — Cloudflare Worker
 * Strategy: Google Places API (New), then public-directory fallbacks.
 *
 * Required Cloudflare secrets:
 *   npx wrangler secret put WORKER_SECRET
 *   npx wrangler secret put GOOGLE_PLACES_API_KEY
 */

const PHONE_CLEAN = /[^\d]/g;
const GOOGLE_PLACES_URL = 'https://places.googleapis.com/v1/places:searchText';
const GOOGLE_FIELD_MASK = [
  'places.id',
  'places.displayName',
  'places.formattedAddress',
  'places.nationalPhoneNumber',
  'places.internationalPhoneNumber',
].join(',');

function cleanPhone(raw) {
  if (!raw) return null;
  const digits = raw.replace(PHONE_CLEAN, '');
  if (digits.length === 10) return `(${digits.slice(0,3)}) ${digits.slice(3,6)}-${digits.slice(6)}`;
  if (digits.length === 11 && digits[0] === '1') return `(${digits.slice(1,4)}) ${digits.slice(4,7)}-${digits.slice(7)}`;
  return null;
}

async function fetchWithTimeout(url, opts = {}) {
  const { timeout = 8000, ...fetchOptions } = opts;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, { ...fetchOptions, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function extractPhone(html) {
  const phones = new Set();
  const patterns = [
    /"phone":"([^"]+)"/g,
    /"phoneNumber":"([^"]+)"/g,
    /"formatted_phone_number":"([^"]+)"/g,
    /href="tel:(\+?\d+)/g,
    /"international_phone_number":"([^"]+)"/g,
    /(\d{3}[\s.-]\d{3}[\s.-]\d{4})/g,
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(html)) !== null) {
      const phone = cleanPhone(match[1]);
      if (
        phone &&
        !phone.startsWith('(800)') &&
        !phone.startsWith('(888)') &&
        !phone.startsWith('(844)') &&
        !phone.startsWith('(855)') &&
        !phone.startsWith('(866)') &&
        !phone.startsWith('(877)')
      ) {
        phones.add(phone);
      }
    }
  }
  return [...phones][0] || null;
}

async function lookupGooglePlacesPhone(businessName, city, state, apiKey) {
  const textQuery = [businessName, city, state].filter(Boolean).join(' ');
  const response = await fetchWithTimeout(GOOGLE_PLACES_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': GOOGLE_FIELD_MASK,
    },
    body: JSON.stringify({
      textQuery,
      pageSize: 1,
      regionCode: 'US',
      includePureServiceAreaBusinesses: true,
    }),
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 200);
    console.error('Google Places error:', response.status, detail);
    return null;
  }

  const body = await response.json();
  const place = body?.places?.[0];
  const rawPhone = place?.nationalPhoneNumber || place?.internationalPhoneNumber;
  const phone = cleanPhone(rawPhone);

  return phone ? { phone, placeId: place.id || null } : null;
}

export default {
  async fetch(request, env) {
    const secret = env?.WORKER_SECRET;
    if (!secret) {
      console.error('WORKER_SECRET is not configured');
      return new Response('Worker is not configured', { status: 503 });
    }
    if (request.headers.get('X-Worker-Secret') !== secret) {
      return new Response('Unauthorized', { status: 401 });
    }
    if (request.method !== 'POST') return new Response('POST only', { status: 405 });

    let leads;
    try {
      leads = await request.json();
    } catch {
      return new Response('Invalid JSON', { status: 400 });
    }
    if (!Array.isArray(leads)) return new Response('Expected array', { status: 400 });

    const results = [];
    let found = 0;

    for (const lead of leads) {
      const biz = (lead.business_name || '').trim();
      const city = (lead.business_city || '').trim();
      const state = (lead.business_state || '').trim();
      let phone = null;
      let source = null;
      let googlePlaceId = null;

      if (!biz) {
        results.push({ ...lead, phone_number: null, source: 'skip' });
        continue;
      }

      // Strategy 1: Google Places API (New), when configured.
      if (env?.GOOGLE_PLACES_API_KEY) {
        try {
          const match = await lookupGooglePlacesPhone(
            biz,
            city,
            state,
            env.GOOGLE_PLACES_API_KEY,
          );
          if (match) {
            phone = match.phone;
            googlePlaceId = match.placeId;
            source = 'google_places';
          }
        } catch (error) {
          console.error('Google Places request failed:', biz, error.message);
        }
      }

      // Strategy 2: YellowPages.
      if (!phone) {
        try {
          const query = encodeURIComponent(`${biz} ${city} ${state}`);
          const response = await fetchWithTimeout(
            `https://www.yellowpages.com/search?search_terms=${query}`,
            {
              headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
              },
            },
          );
          if (response.ok) phone = await extractPhone(await response.text());
          if (phone) source = 'yp';
        } catch (error) {
          console.error('YP error:', biz, error.message);
        }
      }

      // Strategy 3: WhitePages.
      if (!phone) {
        try {
          const slug = biz
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/-+/g, '-')
            .replace(/^-|-$/g, '');
          const citySlug = city.toLowerCase().replace(/[^a-z]+/g, '-');
          if (slug && citySlug && state) {
            const response = await fetchWithTimeout(
              `https://www.whitepages.com/business/${slug}/${citySlug}-${state.toLowerCase()}`,
              {
                headers: {
                  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
                },
              },
            );
            if (response.ok) phone = await extractPhone(await response.text());
            if (phone) source = 'wp';
          }
        } catch (error) {
          console.error('WP error:', biz, error.message);
        }
      }

      // Strategy 4: MerchantCircle.
      if (!phone) {
        try {
          const query = encodeURIComponent(`${biz} ${city} ${state}`);
          const response = await fetchWithTimeout(
            `https://www.merchantcircle.com/search?q=${query}`,
            { headers: { 'User-Agent': 'Mozilla/5.0' } },
          );
          if (response.ok) phone = await extractPhone(await response.text());
          if (phone) source = 'mc';
        } catch (error) {
          console.error('MC error:', biz, error.message);
        }
      }

      if (phone) found++;
      results.push({
        ...lead,
        phone_number: phone,
        source,
        google_place_id: googlePlaceId,
      });
    }

    return new Response(
      JSON.stringify({
        stats: {
          total: leads.length,
          found,
          hit_rate: leads.length ? Math.round((found / leads.length) * 100) : 0,
        },
        results,
      }),
      {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        },
      },
    );
  },
};
