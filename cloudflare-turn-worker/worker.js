function buildCorsHeaders(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Room-Pin',
    'Access-Control-Max-Age': '86400'
  };
}

function jsonResponse(data, status, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...buildCorsHeaders(env)
    }
  });
}

function sanitizeCustomIdentifier(value) {
  if (!value || typeof value !== 'string') return '';
  return value.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
}

async function verifyRoomPin(pin, env) {
  const providedPin = String(pin || '').trim();

  if (env.REQUIRED_PIN) {
    return providedPin === String(env.REQUIRED_PIN).trim();
  }

  if (env.FIREBASE_DB_URL) {
    const dbBase = String(env.FIREBASE_DB_URL).replace(/\/+$/, '');
    try {
      const fbRes = await fetch(`${dbBase}/config/room_pin.json`);
      if (fbRes.ok) {
        const fbPin = await fbRes.json();
        const expectedPin = fbPin !== null && fbPin !== undefined ? String(fbPin) : '1234';
        return providedPin === expectedPin;
      }
    } catch (e) {
      // Si Firebase no responde, no bloquear innecesariamente el fallback de validación
      return true;
    }
  }

  return true;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: buildCorsHeaders(env)
      });
    }

    if (url.pathname === '/health' && request.method === 'GET') {
      return jsonResponse(
        {
          ok: true,
          service: 'peloton-turn-credentials',
          configured: Boolean(env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN)
        },
        200,
        env
      );
    }

    if (url.pathname !== '/turn-credentials') {
      return jsonResponse({ error: 'Not found' }, 404, env);
    }

    if (request.method !== 'GET' && request.method !== 'POST') {
      return jsonResponse({ error: 'Method not allowed' }, 405, env);
    }

    if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) {
      return jsonResponse(
        { error: 'Faltan TURN_KEY_ID o TURN_KEY_API_TOKEN en el entorno del Worker.' },
        500,
        env
      );
    }

    let body = {};
    if (request.method === 'POST') {
      try {
        const text = await request.text();
        if (text) body = JSON.parse(text);
      } catch (e) {
        return jsonResponse({ error: 'JSON inválido en la petición.' }, 400, env);
      }
    }

    const pin = body.pin || request.headers.get('X-Room-Pin') || '';
    const isPinValid = await verifyRoomPin(pin, env);
    if (!isPinValid) {
      return jsonResponse({ error: 'Clave de grupo inválida.' }, 401, env);
    }

    const parsedTtl = Number(env.TURN_TTL) || 43200;
    const ttl = Math.max(60, Math.min(86400, parsedTtl));
    const customIdentifier = sanitizeCustomIdentifier(body.riderId);

    const payload = { ttl };
    if (customIdentifier) {
      payload.customIdentifier = customIdentifier;
    }

    const cfEndpoint = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`;

    let cfResponse;
    try {
      cfResponse = await fetch(cfEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      });
    } catch (e) {
      return jsonResponse({ error: 'Error de red contactando con Cloudflare TURN.' }, 502, env);
    }

    if (!cfResponse.ok) {
      return jsonResponse(
        { error: 'Cloudflare TURN rechazó la generación de credenciales.', status: cfResponse.status },
        502,
        env
      );
    }

    const cfData = await cfResponse.json();
    return jsonResponse(
      {
        iceServers: cfData.iceServers || [],
        ttl
      },
      200,
      env
    );
  }
};
