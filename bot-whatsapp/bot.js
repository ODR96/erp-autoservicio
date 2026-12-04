/**
 * Puente WhatsApp (PM2 en Contabo).
 * Salida: POST 127.0.0.1:3000/enviar  { destino, mensaje }
 * Entrada: foto/PDF → POST 127.0.0.1:8000/proveedores/borradores/desde_whatsapp
 * NUNCA carga stock. La sesión (.wwebjs_auth) vive en el cwd de PM2, no en git.
 */
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');

// Python lee el .env del proyecto. PM2 no. Si el proceso se reinicia sin esas variables,
// el bot manda otro token (o ninguno) y el ERP responde 401.
function cargarEnvBot() {
    const ruta = path.join(__dirname, '..', '.env');
    let texto;
    try {
        texto = fs.readFileSync(ruta, 'utf8');
    } catch (e) {
        console.error('Bot sin .env del proyecto:', e.message);
        return;
    }
    const claves = new Set([
        'PUENTE_PORT', 'PUENTE_TOKEN', 'WHATSAPP_BRIDGE_TOKEN',
        'ERP_INTERNAL_URL', 'WHATSAPP_FACTURA_CHATS', 'WWEBJS_AUTH',
    ]);
    const leidas = {};
    for (const linea of texto.split(/\r?\n/)) {
        const limpia = linea.trim();
        if (!limpia || limpia.startsWith('#')) continue;
        const eq = limpia.indexOf('=');
        if (eq <= 0) continue;
        const clave = limpia.slice(0, eq).trim();
        if (!claves.has(clave)) continue;
        let valor = limpia.slice(eq + 1).trim();
        if ((valor.startsWith('"') && valor.endsWith('"')) || (valor.startsWith("'") && valor.endsWith("'"))) {
            valor = valor.slice(1, -1);
        }
        if (valor) leidas[clave] = valor;
    }
    for (const [clave, valor] of Object.entries(leidas)) process.env[clave] = valor;
    console.log(
        `Entorno del bot: token=${(leidas.PUENTE_TOKEN || leidas.WHATSAPP_BRIDGE_TOKEN) ? 'SI' : 'NO'} ` +
        `chats=${leidas.WHATSAPP_FACTURA_CHATS ? 'SI' : 'NO'}`
    );
}
cargarEnvBot();

const PUERTO = Number(process.env.PUENTE_PORT || 3000);
const TOKEN = (process.env.PUENTE_TOKEN || process.env.WHATSAPP_BRIDGE_TOKEN || '').trim();
const ERP_URL = (process.env.ERP_INTERNAL_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
const CHATS_FACTURA = (process.env.WHATSAPP_FACTURA_CHATS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const app = express();
app.use(express.json());

let listo = false;
let pidioQr = false;
let fallasEnvio = 0;
const gruposVistos = new Map();
const CONTROL_MS = 10 * 60 * 1000;
const ARRANQUE_MS = 5 * 60 * 1000;
const FALLAS_PARA_SALIR = 2;
let fallasSeguidas = 0;
let controlTimer = null;

function salir(motivo) {
    console.error(`Bot sale para que PM2 lo reinicie: ${motivo}`);
    setTimeout(() => process.exit(1), 400);
}

async function estadoConTimeout() {
    let timer;
    const pendiente = client.getState();
    pendiente.catch(() => {});
    try {
        return await Promise.race([
            pendiente,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('getState no respondió')), 20000);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

function empezarControl() {
    if (controlTimer) return;
    controlTimer = setInterval(async () => {
        if (!listo && pidioQr) {
            fallasSeguidas = 0;
            return;
        }
        try {
            const estado = await estadoConTimeout();
            if (estado === 'CONNECTED') {
                fallasSeguidas = 0;
                return;
            }
            fallasSeguidas += 1;
            console.log(`Control: estado ${estado || 'vacío'} (${fallasSeguidas}/${FALLAS_PARA_SALIR})`);
        } catch (e) {
            fallasSeguidas += 1;
            console.log(`Control: ${(e && e.message) || e} (${fallasSeguidas}/${FALLAS_PARA_SALIR})`);
        }
        if (fallasSeguidas >= FALLAS_PARA_SALIR) salir('control de conexión');
    }, CONTROL_MS);
    if (controlTimer.unref) controlTimer.unref();
}

const client = new Client({
    authStrategy: new LocalAuth({ dataPath: process.env.WWEBJS_AUTH || '.wwebjs_auth' }),
    puppeteer: { args: ['--no-sandbox', '--disable-setuid-sandbox'] }
});

client.on('qr', (qr) => {
    pidioQr = true;
    console.log('\n=========================================');
    console.log('¡ATENCIÓN! ESCANEÁ ESTE QR CON TU WHATSAPP');
    console.log('=========================================\n');
    qrcode.generate(qr, { small: true });
});

client.on('ready', () => {
    listo = true;
    pidioQr = false;
    fallasSeguidas = 0;
    fallasEnvio = 0;
    console.log('BOT CONECTADO EXITOSAMENTE A WHATSAPP');
    empezarControl();
});

client.on('disconnected', (razon) => {
    listo = false;
    console.log('WhatsApp desconectado:', razon);
    if (String(razon) === 'LOGOUT') {
        console.log('SESIÓN CERRADA. Al reiniciar va a pedir el QR: hay que escanearlo.');
    }
    salir(razon || 'disconnected');
});

client.on('auth_failure', (msg) => {
    listo = false;
    console.error('Fallo de autenticación:', msg);
    salir('auth_failure');
});

function normalizarDestino(raw) {
    const texto = String(raw || '').trim();
    if (!texto) return '';
    if (texto.includes('@')) return texto;
    const digitos = texto.replace(/\D/g, '');
    if (!digitos) return '';
    const conPais = digitos.startsWith('54') ? digitos : `54${digitos}`;
    return `${conPais}@c.us`;
}

function exigirToken(req, res, next) {
    if (!TOKEN) return next();
    if (req.headers['x-erp-token'] !== TOKEN) {
        return res.status(401).send({ error: 'No autorizado' });
    }
    next();
}

function esChatDirecto(id) {
    const s = String(id || '');
    return s.endsWith('@c.us') || s.endsWith('@lid');
}

function chatFacturaPermitido(message) {
    const from = message.from || '';
    if (from === 'status@broadcast' || from.endsWith('@g.us')) return false;
    const peer = message.fromMe ? (message.to || from) : from;
    if (peer === 'status@broadcast' || String(peer).endsWith('@g.us')) return false;
    if (CHATS_FACTURA.length) {
        return CHATS_FACTURA.includes(from) || CHATS_FACTURA.includes(peer);
    }
    return esChatDirecto(peer);
}

function esMediaFactura(message) {
    if (!message) return false;
    const t = message.type || '';
    if (t === 'sticker' || t === 'ptt' || t === 'audio' || t === 'vcard' || t === 'location') return false;
    if (t === 'image' || t === 'document') return true;
    return !!message.hasMedia;
}

function postJson(url, payload) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const data = JSON.stringify(payload);
        const headers = {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(data)
        };
        if (TOKEN) headers['X-ERP-Token'] = TOKEN;
        const req = http.request({
            hostname: u.hostname,
            port: u.port || 80,
            path: u.pathname,
            method: 'POST',
            headers
        }, (res) => {
            let buf = '';
            res.on('data', (c) => { buf += c; });
            res.on('end', () => {
                let json = {};
                try { json = JSON.parse(buf); } catch (e) { /* */ }
                resolve({ status: res.statusCode, json });
            });
        });
        req.on('error', reject);
        req.setTimeout(120000, () => {
            req.destroy(new Error('timeout ERP'));
        });
        req.write(data);
        req.end();
    });
}

function detalleErp(json) {
    const d = json && json.detail;
    if (typeof d === 'string') return d;
    if (Array.isArray(d) && d[0] && d[0].msg) return d[0].msg;
    return (json && json.error) || 'ERP rechazó la foto';
}

function serialIdMensaje(id) {
    if (!id) return '';
    if (typeof id === 'string') return id;
    return id._serialized || id.$1 || '';
}

function parcheIdWhatsapp(message) {
    if (!message || !message.id || typeof message.id !== 'object') return;
    const id = message.id;
    if (!id._serialized) {
        if (id.$1) id._serialized = id.$1;
        else if (id.remote && id.id != null) {
            id._serialized = `${id.fromMe ? 'true' : 'false'}_${id.remote}_${id.id}`;
        }
    }
    if (!id.$1 && id._serialized) id.$1 = id._serialized;
}

function esperar(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function bajarMediaViaPagina(message) {
    const page = client.pupPage;
    if (!page) throw new Error('WhatsApp sin página interna');
    parcheIdWhatsapp(message);
    const payload = {
        serialized: serialIdMensaje(message.id),
        fromMe: !!message.id.fromMe,
        remote: message.id.remote || message.from,
        id: message.id.id
    };
    if (!payload.serialized) throw new Error('mensaje sin id serializado');
    return await page.evaluate(async (p) => {
        const collections = window.require ? window.require('WAWebCollections') : null;
        const Msg = (window.Store && window.Store.Msg) || (collections && collections.Msg);
        if (!Msg) throw new Error('Store.Msg no disponible');
        const candidatos = [p.serialized];
        let msg = null;
        for (const c of candidatos) {
            try { msg = Msg.get(c); } catch (e) { /* */ }
            if (msg) break;
        }
        if (!msg && Msg.getMessagesById) {
            try {
                const packed = await Msg.getMessagesById([p.serialized]);
                msg = packed && (packed.messages && packed.messages[0] || packed[0]);
            } catch (e) { /* */ }
        }
        if (!msg && typeof Msg.getModelsArray === 'function') {
            const arr = Msg.getModelsArray();
            msg = arr.find((m) => {
                const sid = m.id && (m.id._serialized || m.id.$1);
                return sid === p.serialized || (m.id && m.id.id === p.id);
            });
        }
        if (!msg) throw new Error('mensaje no está en Store');
        // Misma descarga que usa whatsapp-web.js 1.34.x, pero con un objeto de seguimiento (QPL) que acepta
        // cualquier método que WhatsApp Web le pida, y con el error completo si falla.
        const dm = window.require ? window.require('WAWebDownloadManager') : null;
        if (!dm || !dm.downloadManager || typeof dm.downloadManager.downloadAndMaybeDecrypt !== 'function') {
            throw new Error('WAWebDownloadManager no disponible');
        }
        const qpl = new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : () => qpl) });
        let decrypted;
        try {
            decrypted = await dm.downloadManager.downloadAndMaybeDecrypt({
                directPath: msg.directPath,
                encFilehash: msg.encFilehash,
                filehash: msg.filehash,
                mediaKey: msg.mediaKey,
                mediaKeyTimestamp: msg.mediaKeyTimestamp,
                type: msg.type,
                // WhatsApp Web valida el tipo del archivo contra el tipo de medio: sin esto llega como
                // application/octet-stream y rechaza las imágenes (los documentos lo aceptan).
                mimetype: msg.mimetype,
                mimeType: msg.mimetype,
                signal: new AbortController().signal,
                downloadQpl: qpl
            });
        } catch (e) {
            const detalle = {
                tipo: typeof e,
                nombre: e && e.name,
                mensaje: e && e.message,
                status: e && e.status,
                mediaType: e && e.mediaType,
                mimeType: e && e.mimeType,
                claves: (e && typeof e === 'object') ? Object.getOwnPropertyNames(e).slice(0, 12) : [],
                texto: String(e).slice(0, 200),
                pila: (e && e.stack) ? String(e.stack).slice(0, 300) : ''
            };
            throw new Error('descarga interna: ' + JSON.stringify(detalle));
        }
        if (!decrypted) throw new Error('descarga interna vacía');
        const bytes = decrypted instanceof ArrayBuffer ? new Uint8Array(decrypted) : new Uint8Array(decrypted);
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return {
            mimetype: msg.mimetype || 'image/jpeg',
            data: btoa(binary),
            filename: msg.filename || 'whatsapp.jpg'
        };
    }, payload);
}

// Solo diagnóstico: cuando no se puede bajar la foto, deja en el log en qué estado quedó el mensaje
// dentro de WhatsApp Web (tipo, etapa de la descarga, claves). No cambia lo que hace el bot.
async function diagnosticarMedia(message) {
    try {
        const page = client.pupPage;
        if (!page) return;
        const serial = serialIdMensaje(message.id);
        const info = await page.evaluate(async (serialized) => {
            const collections = window.require ? window.require('WAWebCollections') : null;
            const Msg = (window.Store && window.Store.Msg) || (collections && collections.Msg);
            const out = { hayMsg: !!Msg, hayWWebJS: !!window.WWebJS };
            if (window.WWebJS) out.wwebjsFns = Object.keys(window.WWebJS).filter((k) => /download|media/i.test(k));
            if (window.Store) out.storeMedia = Object.keys(window.Store).filter((k) => /download|media/i.test(k));
            if (Msg) {
                let m = null;
                try { m = Msg.get(serialized); } catch (e) { /* */ }
                out.enStore = !!m;
                if (m) {
                    out.tipo = m.type;
                    out.mimetype = m.mimetype;
                    out.tamano = m.size;
                    out.mediaStage = m.mediaData && m.mediaData.mediaStage;
                    out.tieneDirectPath = !!m.directPath;
                    out.tieneMediaKey = !!m.mediaKey;
                    out.esViewOnce = !!m.isViewOnce;
                }
            }
            return out;
        }, serial);
        console.log('Diag media:', JSON.stringify(info));
    } catch (e) {
        console.error('Diag media falló:', (e && e.message) ? e.message : e);
    }
}

async function bajarMedia(message) {
    parcheIdWhatsapp(message);
    console.log(`msg.id serial=${serialIdMensaje(message.id) || '-'} $1=${(message.id && message.id.$1) || '-'} remote=${(message.id && message.id.remote) || '-'}`);
    let ultimo = null;
    for (let i = 1; i <= 3; i++) {
        try {
            console.log(`Bajando foto intento ${i}...`);
            const media = await message.downloadMedia();
            if (media && media.data) {
                console.log(`Foto bajada mime=${media.mimetype || '-'} bytes_b64=${String(media.data).length}`);
                return media;
            }
            console.log(`downloadMedia vacío (intento ${i}) type=${message.type || '-'}`);
            ultimo = new Error('downloadMedia vacío');
        } catch (e) {
            ultimo = e;
            console.error(`downloadMedia intento ${i}:`, (e && e.message) ? e.message : e);
        }
        await esperar(800 * i);
    }
    try {
        console.log('Bajando foto vía Store interno...');
        const media = await bajarMediaViaPagina(message);
        if (media && media.data) {
            console.log(`Foto bajada (Store) mime=${media.mimetype || '-'} bytes_b64=${String(media.data).length}`);
            return media;
        }
    } catch (e) {
        console.error('Store interno:', (e && e.message) ? e.message : e);
        ultimo = e;
    }
    await diagnosticarMedia(message);
    throw ultimo || new Error('No se pudo bajar la foto de WhatsApp');
}

async function mandarFotoAlErp(message) {
    if (!esMediaFactura(message)) return;
    if (!chatFacturaPermitido(message)) {
        console.log(`Foto ignorada chat=${message.from} type=${message.type}`);
        return;
    }
    const media = await bajarMedia(message);
    const mime = (media.mimetype || 'image/jpeg').split(';')[0].trim().toLowerCase();
    if (!mime.startsWith('image/') && mime !== 'application/pdf') {
        console.log(`Foto ignorada mime=${mime}`);
        return;
    }
    const chatId = message.fromMe ? (message.to || message.from) : message.from;
    const url = `${ERP_URL}/proveedores/borradores/desde_whatsapp`;
    console.log(`POST ERP ${url} chat=${chatId}`);
    const { status, json } = await postJson(url, {
        chat_id: chatId,
        caption: String(message.body || '').slice(0, 500),
        foto_b64: media.data,
        mime,
        filename: media.filename || 'whatsapp.jpg'
    });
    if (status >= 400) {
        throw new Error(`ERP ${status}: ${detalleErp(json)}`);
    }
    const id = json.borrador_id;
    const n = json.n_fotos || 1;
    const ocr = json.ocr || {};
    let txt = n === 1
        ? `Borrador #${id} en el ERP. 1 foto.`
        : `Borrador #${id}: ${n} fotos.`;
    if (ocr.estado === 'ok') {
        if (ocr.n_ya_estaban) {
            txt += ` OCR: ${ocr.n_nuevos || 0} ítems nuevos. ${ocr.n_ya_estaban} ya estaban en la lista.`;
        } else {
            txt += ` OCR: ${ocr.n_items || 0} ítems`;
            if (ocr.n_huerfanos) txt += `, ${ocr.n_huerfanos} sin catálogo`;
            txt += '.';
        }
    } else if (ocr.estado === 'mano') {
        txt += ' Parece manuscrita: cargá los ítems a mano.';
    } else if (ocr.estado === 'sin_clave') {
        txt += ' Foto guardada (OCR no configurado).';
    } else if (ocr.estado === 'omitido_edicion') {
        txt += ' Hay ítems cargados a mano; no pisé la grilla.';
    }
    txt += ' No se tocó el stock.';
    if (json.separado && json.borrador_anterior) {
        txt += ` Es otro comprobante, quedó en este borrador. Si era otra hoja del #${json.borrador_anterior}, reenviá la foto con #${json.borrador_anterior} en el texto.`;
    }
    await message.reply(txt);
    console.log(`Foto factura → borrador #${id} (${n} fotos) ocr=${ocr.estado || '-'} chat=${chatId}`);
}

async function onMensajeEntrante(message) {
    parcheIdWhatsapp(message);
    if (message.fromMe && (message.type || '') === 'chat') return;
    const from = message.from || '';
    console.log(`MSG from=${from} type=${message.type || '-'} media=${!!message.hasMedia} author=${message.author || '-'} body=${String(message.body || '').slice(0, 80)}`);
    if (from.endsWith('@g.us')) {
        gruposVistos.set(from, { nombre: '', id: from });
    }
    try {
        await mandarFotoAlErp(message);
    } catch (error) {
        console.error('Foto factura:', error.message || error);
        try {
            await message.reply('Recibí la foto pero el ERP no la guardó. No se tocó stock.');
        } catch (e) { /* */ }
    }
}

client.on('message_create', (message) => {
    onMensajeEntrante(message).catch((e) => console.error(e));
});

app.get('/salud', (_req, res) => {
    res.status(listo ? 200 : 503).send({ listo });
});

app.get('/grupos', (_req, res) => {
    if (!listo) return res.status(503).send({ error: 'WhatsApp no conectado' });
    const grupos = Array.from(gruposVistos.values());
    res.send({
        cantidad: grupos.length,
        grupos,
        nota: grupos.length
            ? 'IDs vistos desde que arrancó el bot.'
            : 'Que alguien (no el celular del bot) escriba en el grupo y repetí este curl.'
    });
});

app.post('/enviar', exigirToken, (req, res) => {
    const destino = normalizarDestino(req.body.destino || req.body.numero);
    const mensaje = (req.body.mensaje || '').trim();
    if (!destino || !mensaje) {
        return res.status(400).send({ error: 'Faltan datos' });
    }
    if (!listo) {
        return res.status(503).send({ error: 'WhatsApp no conectado' });
    }
    res.status(202).send({ status: 'Aceptado' });
    client.sendMessage(destino, mensaje)
        .then(() => {
            fallasEnvio = 0;
            console.log(`Mensaje enviado a ${destino}`);
        })
        .catch((error) => {
            fallasEnvio += 1;
            console.error('Error enviando mensaje:', error);
            if (fallasEnvio >= FALLAS_PARA_SALIR) salir('no puede enviar');
        });
});

client.initialize().catch((e) => {
    console.error('No arrancó WhatsApp:', (e && e.message) || e);
    salir('initialize');
});
setTimeout(() => {
    if (!listo && !pidioQr) salir('llevaba 5 min sin conectar');
}, ARRANQUE_MS);
empezarControl();
app.listen(PUERTO, '127.0.0.1', () => {
    console.log(`Puente API solo en 127.0.0.1:${PUERTO}`);
    console.log(`Fotos de factura → ${ERP_URL}/proveedores/borradores/desde_whatsapp`);
});
