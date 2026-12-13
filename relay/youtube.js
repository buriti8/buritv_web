/**
 * BuriTV · YouTube en vivo por HLS, a la máxima calidad
 *
 * El reproductor embebido de YouTube elige la calidad solo (según el tamaño
 * del iframe y la conexión) y no deja forzarla, así que se veía borroso.
 * Aquí se pide la señal HLS del directo, como lo hace la app de Android
 * (cliente ANDROID de la API interna; si se niega, el de visionOS) y la web
 * la reproduce con hls.js arrancando en la calidad más alta (hasta 1080p).
 *
 * Las direcciones de YouTube van atadas a la IP de quien las pidió (la del
 * contenedor) y no permiten CORS, así que las listas y los segmentos pasan
 * por aquí: se reescriben a /yt/p/… (listas) y /yt/s/… (segmentos).
 *
 * GET /youtube.m3u8?src=<url de la M3U> → lista principal
 *     404: el canal no está en vivo · 502: no se pudo obtener la señal
 * GET /yt/p/<url en base64url>.m3u8      → lista de una calidad (reescrita)
 * GET /yt/s/<url en base64url>.ts        → segmento (pasa tal cual)
 */
import https from 'node:https';
import { requestJson, requestText } from './http.js';
import { parseStreamUrl, youtubeLive } from './streams.js';

const PLAYER_API = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
const ANDROID_UA = 'com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip';
const VISION_UA =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
// Clientes de la API, en orden de preferencia. ANDROID da las calidades con
// audio y video juntos (lo más simple de reproducir); visionOS los da por
// separado y necesita el visitor id de la página.
const CLIENTS = [
    {
        name: 'android',
        id: 3,
        ua: ANDROID_UA,
        client: {
            clientName: 'ANDROID',
            clientVersion: '21.26.364',
            androidSdkVersion: 30,
            userAgent: ANDROID_UA,
            osName: 'Android',
            osVersion: '11',
        },
    },
    {
        name: 'visionos',
        id: 101,
        ua: VISION_UA,
        needsVisitor: true,
        client: {
            clientName: 'VISIONOS',
            clientVersion: '1.02',
            deviceMake: 'Apple',
            deviceModel: 'RealityDevice17,1',
            userAgent: VISION_UA,
            osName: 'visionOS',
            osVersion: '26.5.23O471',
        },
    },
];

// Las listas de YouTube duran ~6 h; se renuevan bastante antes
const MASTER_TTL_MS = 60 * 60 * 1000;
const masters = new Map(); // videoId → { at, url }

const ALLOWED_HOST = /(^|\.)(googlevideo\.com|youtube\.com)$/;

const b64 = (s) => Buffer.from(s).toString('base64url');
const unb64 = (s) => Buffer.from(s, 'base64url').toString('utf8');

function allowed(raw) {
    try {
        const u = new URL(raw);
        return u.protocol === 'https:' && ALLOWED_HOST.test(u.hostname);
    } catch {
        return false;
    }
}

async function visitorData(videoId) {
    const html = await requestText(`https://www.youtube.com/watch?v=${videoId}`, {
        headers: { Cookie: 'SOCS=CAI', 'Accept-Language': 'es-419,es;q=0.9' },
        timeout: 20000,
    });
    return (/"VISITOR_DATA":"([^"]+)"/.exec(html) || [])[1] || null;
}

async function playerHls(videoId, c, visitor) {
    const res = await requestJson(PLAYER_API, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'User-Agent': c.ua,
            'X-Youtube-Client-Name': String(c.id),
            'X-Youtube-Client-Version': c.client.clientVersion,
            Origin: 'https://www.youtube.com',
            Cookie: 'SOCS=CAI',
            ...(visitor ? { 'X-Goog-Visitor-Id': visitor } : {}),
        },
        body: JSON.stringify({
            videoId,
            context: { client: { ...c.client, hl: 'es', timeZone: 'UTC', utcOffsetMinutes: 0 } },
            playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
            contentCheckOk: true,
            racyCheckOk: true,
        }),
        timeout: 15000,
    });
    const st = res?.playabilityStatus;
    const url = res?.streamingData?.hlsManifestUrl;
    if (!url) throw new Error(`${c.name}: ${st?.status || 'sin respuesta'} ${st?.reason || ''}`.trim());
    return url;
}

/** Dirección de la lista principal de un video en vivo. */
async function masterUrl(videoId, force = false) {
    const c = masters.get(videoId);
    if (!force && c && Date.now() - c.at < MASTER_TTL_MS) return c.url;
    let visitor;
    const errors = [];
    for (const client of CLIENTS) {
        try {
            if (client.needsVisitor && visitor === undefined) visitor = await visitorData(videoId).catch(() => null);
            const url = await playerHls(videoId, client, visitor);
            masters.set(videoId, { at: Date.now(), url });
            return url;
        } catch (e) {
            errors.push(e.message);
        }
    }
    throw new Error(errors.join(' · '));
}

/** Reescribe las direcciones de una lista HLS para que pasen por el relay. */
function rewrite(text, base) {
    const proxied = (uri) => {
        const abs = new URL(uri, base).toString();
        const isList = /\.m3u8(\?|$)|\/api\/manifest\//.test(abs);
        return isList ? `/yt/p/${b64(abs)}.m3u8` : `/yt/s/${b64(abs)}.ts`;
    };
    return text
        .split('\n')
        .map((line) => {
            const l = line.trim();
            if (!l) return line;
            if (l.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${proxied(u)}"`);
            return proxied(l);
        })
        .join('\n');
}

/**
 * Lista principal de la opción de la M3U (canal /@x/live o video).
 * Devuelve el texto, o null si no está en vivo. Falla si YouTube no la da.
 */
export async function getYouTubeMaster(src) {
    const s = parseStreamUrl(src);
    if (s?.platform !== 'youtube') return null;
    const videoId = s.handle.startsWith('v:') ? s.handle.slice(2) : await youtubeLive(s.handle);
    if (!videoId || !/^[\w-]{11}$/.test(videoId)) return null;
    for (const force of [false, true]) {
        const url = await masterUrl(videoId, force);
        try {
            const text = await requestText(url, { timeout: 15000 });
            if (text.includes('#EXTM3U')) return rewrite(text, url);
        } catch (e) {
            // Lista vencida o el directo terminó: se pide de nuevo una vez
            masters.delete(videoId);
            if (force) throw e;
        }
    }
    return null;
}

/** Lista de una calidad (se pide cada pocos segundos, como cualquier directo). */
export async function getYouTubePlaylist(encoded) {
    const url = unb64(encoded);
    if (!allowed(url)) return null;
    const text = await requestText(url, { timeout: 15000 });
    return text.includes('#EXTM3U') ? rewrite(text, url) : null;
}

/** Segmento: se pasa al navegador a medida que llega. */
export function pipeYouTubeSegment(encoded, req, res, hops = 0) {
    const url = hops ? encoded : unb64(encoded);
    if (!allowed(url)) {
        res.writeHead(404);
        return res.end();
    }
    const up = https.get(url, { headers: { 'User-Agent': ANDROID_UA }, timeout: 20000 }, (r) => {
        if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && hops < 5) {
            r.resume();
            return pipeYouTubeSegment(new URL(r.headers.location, url).toString(), req, res, hops + 1);
        }
        res.writeHead(r.statusCode, {
            'Content-Type': r.statusCode === 200 ? 'video/mp2t' : 'text/plain',
            ...(r.headers['content-length'] ? { 'Content-Length': r.headers['content-length'] } : {}),
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store',
        });
        r.pipe(res);
    });
    up.on('timeout', () => up.destroy(new Error('timeout')));
    up.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
    });
    req.on('close', () => up.destroy());
}
