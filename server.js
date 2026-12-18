// Kingdoms of Stone — servidor multijugador autoritativo.
// Sin dependencias externas: HTTP + Server-Sent Events (SSE) + POST.
// Estado en memoria con persistencia a archivo JSON.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const WORLD = { w: 1200, h: 900 };
const SHIELD_MS = 10 * 60 * 1000; // escudo inicial 10 min

const BUILDINGS = {
  castillo: { nombre: 'Castillo', base: 120, oro: 0, alimento: 0 },
  cuartel: { nombre: 'Cuartel', base: 80 },
  granja: { nombre: 'Granja', base: 50, alimento: 1.6 },
  casa: { nombre: 'Casa', base: 45, capacidad: 12 },
  hospital: { nombre: 'Hospital', base: 70, curacion: 2 },
  mina: { nombre: 'Mina de oro', base: 60, oro: 1.4 },
};
const TROOPS = {
  soldado: { nombre: 'Soldado', oro: 12, alimento: 8, poder: 10, tiempo: 4 },
  arquero: { nombre: 'Arquero', oro: 18, alimento: 10, poder: 14, tiempo: 6 },
  caballero: { nombre: 'Caballero', oro: 35, alimento: 20, poder: 30, tiempo: 10 },
  catapulta: { nombre: 'Catapulta', oro: 60, alimento: 25, poder: 55, tiempo: 16 },
};
const MISSIONS = [
  { id: 'granja1', texto: 'Construye o mejora una granja', meta: 1, tipo: 'edificio:granja', monedas: 5, articulo: 'Pergamino de obra' },
  { id: 'casa1', texto: 'Construye una casa', meta: 1, tipo: 'edificio:casa', monedas: 5, articulo: 'Madera noble' },
  { id: 'hospital1', texto: 'Construye un hospital', meta: 1, tipo: 'edificio:hospital', monedas: 8, articulo: 'Hierbas medicinales' },
  { id: 'tropas10', texto: 'Entrena 10 tropas', meta: 10, tipo: 'tropas', monedas: 6, articulo: 'Acero templado' },
  { id: 'tropas50', texto: 'Entrena 50 tropas', meta: 50, tipo: 'tropas', monedas: 15, articulo: 'Estandarte real' },
  { id: 'castillo3', texto: 'Sube el castillo a nivel 3', meta: 3, tipo: 'nivel:castillo', monedas: 10, articulo: 'Piedra tallada' },
  { id: 'castillo5', texto: 'Sube el castillo a nivel 5 y desbloquea mover tu fortaleza', meta: 5, tipo: 'nivel:castillo', monedas: 20, articulo: 'Corona menor' },
  { id: 'ataque1', texto: 'Lanza tu primer ataque', meta: 1, tipo: 'ataques', monedas: 8, articulo: 'Mapa de guerra' },
  { id: 'victoria1', texto: 'Gana una batalla', meta: 1, tipo: 'victorias', monedas: 15, articulo: 'Botín legendario' },
  { id: 'oro1000', texto: 'Acumula 1.000 de oro', meta: 1000, tipo: 'oro', monedas: 10, articulo: 'Cofre dorado' },
];

let state = { players: {}, marches: [] };
try {
  if (fs.existsSync(DATA_FILE)) state = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
} catch (e) { console.error('No se pudo leer data.json, empiezo limpio:', e.message); }
state.players = state.players || {}; state.marches = state.marches || [];

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(DATA_FILE, JSON.stringify(state)); } catch (e) { console.error('Error guardando:', e.message); }
  }, 300);
}

const sseClients = new Set();
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) { try { res.write(payload); } catch (_) {} }
}

const now = () => Date.now();
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function nivelAspecto(n) {
  if (n <= 5) return 'Humilde'; if (n <= 10) return 'Piedra'; if (n <= 15) return 'Reforzado';
  if (n <= 20) return 'Señorial'; if (n <= 25) return 'Imponente'; return 'Legendario';
}
function costoMejora(tipo, nivelActual) {
  return Math.round(BUILDINGS[tipo].base * Math.pow(1.55, nivelActual));
}
function capacidad(p) { return 25 + (p.edificios.casa || 0) * BUILDINGS.casa.capacidad; }
function totalTropas(p) { return Object.values(p.tropas).reduce((a, b) => a + b, 0); }
function poder(p) {
  let t = Object.entries(p.tropas).reduce((a, [k, v]) => a + v * TROOPS[k].poder, 0);
  let e = Object.values(p.edificios).reduce((a, v) => a + v * 25, 0);
  return Math.round(t + e + p.oro * 0.05);
}
function produccion(p) {
  return {
    oro: 0.6 + (p.edificios.mina || 0) * BUILDINGS.mina.oro,
    alimento: 0.5 + (p.edificios.granja || 0) * BUILDINGS.granja.alimento,
  };
}
// Recursos perezosos: se calculan por tiempo transcurrido (autoritativo).
function actualizarRecursos(p) {
  const t = now(); const dt = Math.min(8 * 3600, (t - p.ultimoTick) / 1000);
  if (dt > 0) { const pr = produccion(p); p.oro += pr.oro * dt; p.alimento += pr.alimento * dt; p.ultimoTick = t; }
  // Completar obras y entrenamientos vencidos
  p.cola = p.cola.filter(c => {
    if (c.fin <= t) {
      if (c.tipo === 'edificio') p.edificios[c.edificio] = Math.min(30, (p.edificios[c.edificio] || 0) + 1);
      if (c.tipo === 'tropa') p.tropas[c.tropa] += c.cantidad;
      return false;
    } return true;
  });
  // Curación en hospital
  if (p.heridos > 0 && p.edificios.hospital > 0) {
    const curados = Math.min(p.heridos, Math.floor(dt * p.edificios.hospital * BUILDINGS.hospital.curacion / 60));
    if (curados > 0) { p.heridos -= curados; p.tropas.soldado += curados; }
  }
}
function posicionLibre(x, y, exceptoId, distMin) {
  if (x < 60 || y < 60 || x > WORLD.w - 60 || y > WORLD.h - 60) return false;
  for (const p of Object.values(state.players)) {
    if (p.id === exceptoId) continue;
    if (Math.hypot(p.x - x, p.y - y) < distMin) return false;
  } return true;
}
function posicionAleatoria() {
  for (let i = 0; i < 200; i++) {
    const x = 80 + Math.random() * (WORLD.w - 160);
    const y = 80 + Math.random() * (WORLD.h - 160);
    if (posicionLibre(x, y, null, 150)) return { x: Math.round(x), y: Math.round(y) };
  }
  return { x: 600, y: 450 };
}
function vistaPublica(p) {
  return {
    id: p.id, nombre: p.nombre, alianza: p.alianza, x: p.x, y: p.y,
    castillo: p.edificios.castillo, aspecto: nivelAspecto(p.edificios.castillo),
    poder: poder(p), escudoHasta: p.escudoHasta, conectado: p.conectado,
    tropas: totalTropas(p),
  };
}
function vistaPropia(p) {
  actualizarRecursos(p);
  return {
    ...vistaPublica(p), oro: Math.floor(p.oro), alimento: Math.floor(p.alimento),
    monedas: p.monedas, articulos: p.articulos, edificios: p.edificios,
    tropasDetalle: p.tropas, heridos: p.heridos, capacidad: capacidad(p),
    cola: p.cola, misionesReclamadas: p.misionesReclamadas, stats: p.stats,
    produccion: produccion(p),
  };
}
function mundo() {
  return {
    mundo: WORLD,
    jugadores: Object.values(state.players).map(vistaPublica),
    marchas: state.marches.map(m => ({ id: m.id, de: m.de, para: m.para, inicio: m.inicio, llegada: m.llegada, tropas: totalTropas({ tropas: m.tropas }) })),
    servidorHora: now(),
  };
}
function progresoMision(p, m) {
  actualizarRecursos(p);
  if (m.tipo.startsWith('edificio:')) return p.edificios[m.tipo.split(':')[1]] || 0;
  if (m.tipo.startsWith('nivel:')) return p.edificios[m.tipo.split(':')[1]] || 0;
  if (m.tipo === 'tropas') return p.stats.tropasEntrenadas;
  if (m.tipo === 'ataques') return p.stats.ataques;
  if (m.tipo === 'victorias') return p.stats.victorias;
  if (m.tipo === 'oro') return Math.floor(p.oro);
  return 0;
}

function resolverMarchas() {
  const t = now();
  state.marches = state.marches.filter(m => {
    if (m.llegada > t) return true;
    const atk = state.players[m.de], def = state.players[m.para];
    if (!atk || !def) return false;
    actualizarRecursos(atk); actualizarRecursos(def);
    const poderAtk = Object.entries(m.tropas).reduce((a, [k, v]) => a + v * TROOPS[k].poder, 0);
    const poderDef = Object.entries(def.tropas).reduce((a, [k, v]) => a + v * TROOPS[k].poder, 0) * 1.15 + def.edificios.castillo * 40;
    const gana = poderAtk > poderDef;
    const bajasAtk = gana ? 0.25 : 0.6, bajasDef = gana ? 0.5 : 0.2;
    // Bajas del atacante (los heridos van al hospital si lo hay)
    let heridosAtk = 0;
    for (const [k, v] of Object.entries(m.tropas)) {
      const muertas = Math.floor(v * bajasAtk); heridosAtk += Math.floor(muertas * 0.5);
      atk.tropas[k] += v - muertas;
    }
    atk.heridos += heridosAtk;
    for (const k of Object.keys(def.tropas)) def.tropas[k] -= Math.floor(def.tropas[k] * bajasDef);
    def.heridos += Math.floor(totalTropas(def) * 0.1);
    let botin = { oro: 0, alimento: 0 };
    if (gana) {
      botin.oro = Math.floor(def.oro * 0.25); botin.alimento = Math.floor(def.alimento * 0.25);
      def.oro -= botin.oro; def.alimento -= botin.alimento;
      atk.oro += botin.oro; atk.alimento += botin.alimento;
      atk.stats.victorias++; def.escudoHasta = t + 30 * 60 * 1000; // escudo tras derrota
    }
    broadcast('batalla', { atacante: atk.nombre, defensor: def.nombre, gana, botin, hora: t });
    save(); broadcast('mundo', mundo());
    return false;
  });
}
setInterval(() => { resolverMarchas(); }, 1000);
setInterval(() => { broadcast('mundo', mundo()); }, 5000);

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function leerBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''; req.on('data', c => { data += c; if (data.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function auth(req, body) {
  const id = body.playerId || req.headers['x-player-id'];
  const token = body.token || req.headers['x-token'];
  const p = state.players[id];
  if (!p || !token || p.token !== token) return null;
  return p;
}
const limpio = (s, max) => String(s || '').replace(/[<>&"']/g, '').trim().slice(0, max);

async function api(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/mundo') return json(res, 200, mundo());
  if (req.method === 'GET' && url.pathname === '/api/eventos') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`event: mundo\ndata: ${JSON.stringify(mundo())}\n\n`);
    sseClients.add(res);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) {} }, 25000);
    req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
    return;
  }
  if (req.method !== 'POST') return json(res, 404, { error: 'No encontrado' });
  let body; try { body = await leerBody(req); } catch (_) { return json(res, 400, { error: 'JSON inválido' }); }

  if (url.pathname === '/api/entrar') {
    const nombre = limpio(body.nombre, 20);
    if (nombre.length < 2) return json(res, 400, { error: 'Escribe un nombre de al menos 2 letras' });
    // Reingreso con token guardado
    if (body.playerId && body.token) {
      const p = auth(req, body);
      if (p) { p.conectado = true; p.nombre = nombre; save(); broadcast('mundo', mundo()); return json(res, 200, { jugador: vistaPropia(p), mundo: mundo(), misiones: MISSIONS, edificios: BUILDINGS, tropas: TROOPS }); }
    }
    const pos = posicionAleatoria();
    const p = {
      id: crypto.randomUUID(), token: crypto.randomBytes(24).toString('hex'),
      nombre, alianza: limpio(body.alianza, 8) || 'REINO', x: pos.x, y: pos.y,
      oro: 400, alimento: 400, monedas: 0, articulos: [],
      edificios: { castillo: 1, cuartel: 1, granja: 1, casa: 0, hospital: 0, mina: 1 },
      tropas: { soldado: 10, arquero: 4, caballero: 0, catapulta: 0 },
      heridos: 0, cola: [], escudoHasta: now() + SHIELD_MS,
      misionesReclamadas: [], stats: { tropasEntrenadas: 0, ataques: 0, victorias: 0 },
      ultimoTick: now(), conectado: true, creado: now(),
    };
    state.players[p.id] = p; save(); broadcast('mundo', mundo());
    return json(res, 200, { playerId: p.id, token: p.token, jugador: vistaPropia(p), mundo: mundo(), misiones: MISSIONS, edificios: BUILDINGS, tropas: TROOPS });
  }

  const p = auth(req, body);
  if (!p) return json(res, 401, { error: 'Sesión inválida, vuelve a entrar' });
  actualizarRecursos(p);

  if (url.pathname === '/api/estado') return json(res, 200, { jugador: vistaPropia(p), mundo: mundo() });

  if (url.pathname === '/api/construir') {
    const tipo = body.edificio;
    if (!BUILDINGS[tipo]) return json(res, 400, { error: 'Edificio desconocido' });
    const nivel = p.edificios[tipo] || 0;
    if (nivel >= 30) return json(res, 400, { error: 'Ya está en nivel máximo 30' });
    if (tipo !== 'castillo' && nivel >= p.edificios.castillo + 4) return json(res, 400, { error: 'Sube primero tu castillo' });
    if (p.cola.some(c => c.tipo === 'edificio')) return json(res, 400, { error: 'Ya hay una obra en curso' });
    const costo = costoMejora(tipo, nivel);
    if (p.oro < costo) return json(res, 400, { error: `Necesitas ${costo} de oro` });
    p.oro -= costo;
    const segundos = Math.min(600, 8 * Math.pow(1.35, nivel));
    p.cola.push({ tipo: 'edificio', edificio: tipo, fin: now() + segundos * 1000 });
    save(); broadcast('mundo', mundo());
    return json(res, 200, { ok: true, mensaje: `${BUILDINGS[tipo].nombre} en obra (${Math.round(segundos)} s)`, jugador: vistaPropia(p) });
  }

  if (url.pathname === '/api/entrenar') {
    const tipo = body.tropa, cantidad = clamp(parseInt(body.cantidad) || 0, 1, 100);
    if (!TROOPS[tipo]) return json(res, 400, { error: 'Tropa desconocida' });
    if ((p.edificios.cuartel || 0) < 1) return json(res, 400, { error: 'Necesitas un cuartel' });
    const enCola = p.cola.filter(c => c.tipo === 'tropa').reduce((a, c) => a + c.cantidad, 0);
    if (totalTropas(p) + enCola + cantidad > capacidad(p)) return json(res, 400, { error: 'Sin espacio: construye o mejora casas' });
    const costoOro = TROOPS[tipo].oro * cantidad, costoAli = TROOPS[tipo].alimento * cantidad;
    if (p.oro < costoOro || p.alimento < costoAli) return json(res, 400, { error: `Necesitas ${costoOro} oro y ${costoAli} alimento` });
    p.oro -= costoOro; p.alimento -= costoAli; p.stats.tropasEntrenadas += cantidad;
    p.cola.push({ tipo: 'tropa', tropa: tipo, cantidad, fin: now() + TROOPS[tipo].tiempo * cantidad * 1000 });
    save();
    return json(res, 200, { ok: true, mensaje: `Entrenando ${cantidad} × ${TROOPS[tipo].nombre}`, jugador: vistaPropia(p) });
  }

  if (url.pathname === '/api/atacar') {
    const def = state.players[body.objetivoId];
    if (!def || def.id === p.id) return json(res, 400, { error: 'Objetivo inválido' });
    if (def.escudoHasta > now()) return json(res, 400, { error: `${def.nombre} tiene escudo activo` });
    if (state.marches.some(m => m.de === p.id)) return json(res, 400, { error: 'Ya tienes una marcha en curso' });
    const envio = {};
    let total = 0;
    for (const k of Object.keys(TROOPS)) {
      const n = clamp(parseInt((body.tropas || {})[k]) || 0, 0, p.tropas[k]);
      if (n > 0) { envio[k] = n; p.tropas[k] -= n; total += n; }
    }
    if (total < 1) return json(res, 400, { error: 'Envía al menos 1 tropa' });
    p.escudoHasta = 0; p.stats.ataques++;
    const dist = Math.hypot(def.x - p.x, def.y - p.y);
    const segundos = clamp(dist / 12, 15, 180);
    state.marches.push({ id: crypto.randomUUID(), de: p.id, para: def.id, tropas: envio, inicio: now(), llegada: now() + segundos * 1000 });
    save(); broadcast('mundo', mundo());
    return json(res, 200, { ok: true, mensaje: `Marcha hacia ${def.nombre}: llega en ${Math.round(segundos)} s`, jugador: vistaPropia(p) });
  }

  if (url.pathname === '/api/mover') {
    if (p.edificios.castillo < 5) return json(res, 400, { error: 'Mover tu fortaleza se desbloquea en castillo nivel 5' });
    if (state.marches.some(m => m.de === p.id || m.para === p.id)) return json(res, 400, { error: 'Espera a que termine la marcha en curso' });
    const x = Math.round(Number(body.x)), y = Math.round(Number(body.y));
    if (!posicionLibre(x, y, p.id, 90)) return json(res, 400, { error: 'Ese lugar está ocupado o fuera del mapa' });
    p.x = x; p.y = y; save(); broadcast('mundo', mundo());
    return json(res, 200, { ok: true, mensaje: `Fortaleza trasladada a X:${x} Y:${y}`, jugador: vistaPropia(p) });
  }

  if (url.pathname === '/api/mision') {
    const m = MISSIONS.find(x => x.id === body.misionId);
    if (!m) return json(res, 400, { error: 'Misión desconocida' });
    if (p.misionesReclamadas.includes(m.id)) return json(res, 400, { error: 'Ya reclamaste esta misión' });
    if (progresoMision(p, m) < m.meta) return json(res, 400, { error: 'Misión aún no completada' });
    p.misionesReclamadas.push(m.id); p.monedas += m.monedas; p.articulos.push(m.articulo);
    save();
    return json(res, 200, { ok: true, mensaje: `+${m.monedas} monedas especiales y «${m.articulo}»`, jugador: vistaPropia(p) });
  }

  if (url.pathname === '/api/usar-articulo') {
    const i = p.articulos.indexOf(body.articulo);
    if (i < 0) return json(res, 400, { error: 'No tienes ese artículo' });
    p.articulos.splice(i, 1); p.oro += 150; p.alimento += 150; save();
    return json(res, 200, { ok: true, mensaje: 'Artículo usado: +150 oro y +150 alimento para construir', jugador: vistaPropia(p) });
  }

  return json(res, 404, { error: 'Ruta desconocida' });
}

// Cliente incrustado: todo el juego (HTML/CSS/JS) viaja dentro de server.js,
// para poder subir el proyecto a GitHub como archivos sueltos sin carpetas.
const CLIENTE_HTML = "<!doctype html>\n<html lang=\"es\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">\n<title>Kingdoms of Stone — Estrategia medieval multijugador</title>\n<style>\n*{box-sizing:border-box}html,body{margin:0;height:100%;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;background:#10182b;color:#f3ead2}\n.oculto{display:none!important}\n.overlay{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:radial-gradient(ellipse at 50% 30%,#3a4a6b,#10182b 70%);padding:16px;z-index:10}\n.tarjeta{background:linear-gradient(180deg,#1d2947,#141e36);border:2px solid #c9a227;border-radius:18px;padding:22px;max-width:420px;width:100%;box-shadow:0 18px 50px rgba(0,0,0,.55)}\n.tarjeta h1{margin:0 0 8px;font-size:28px;color:#ffd75e}\n.tarjeta label{display:block;margin:12px 0 4px;font-size:14px;color:#cdbf9a}\n.tarjeta input{width:100%;padding:12px;border-radius:10px;border:1px solid #46587e;background:#0e1628;color:#fff;font-size:16px;margin-top:4px}\nbutton{cursor:pointer;border:1px solid #46587e;background:#22325a;color:#f3ead2;border-radius:10px;padding:10px 14px;font-size:15px}\nbutton:active{transform:scale(.98)}button:disabled{opacity:.45;cursor:not-allowed}\n.primario{width:100%;background:linear-gradient(180deg,#e8b93c,#c9931a);color:#241a02;font-weight:700;border:none;margin-top:16px;padding:14px;font-size:17px}\n.nota{font-size:12px;color:#9aa7c4;text-align:center}\n#hud{position:fixed;top:0;left:0;right:0;z-index:5;background:linear-gradient(180deg,rgba(13,20,40,.96),rgba(13,20,40,.85));border-bottom:2px solid #c9a227;padding:8px 12px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}\n.poder{font-size:20px;font-weight:800;color:#ffd75e}.poder small{display:block;font-size:11px;color:#cdbf9a;font-weight:600}\n.recursos{display:flex;gap:12px;font-size:15px;flex-wrap:wrap}\n#juego{position:fixed;inset:64px 0 62px 0}\n#lienzo{width:100%;height:100%;display:block;touch-action:none}\n#coords{position:absolute;left:50%;transform:translateX(-50%);bottom:8px;background:rgba(10,16,32,.8);padding:5px 14px;border-radius:999px;font-size:13px;border:1px solid #c9a227}\n#avisos{position:absolute;top:8px;left:50%;transform:translateX(-50%);width:min(94%,520px);display:flex;flex-direction:column;gap:6px;pointer-events:none}\n.aviso{background:rgba(20,30,55,.94);border:1px solid #c9a227;border-radius:12px;padding:9px 13px;font-size:14px;text-align:center;box-shadow:0 6px 20px rgba(0,0,0,.4)}\n#panel{position:absolute;left:8px;right:8px;bottom:44px;max-height:46%;overflow:auto;background:rgba(16,24,46,.96);border:1.5px solid #c9a227;border-radius:16px;padding:12px;display:none}\n#panel.abierto{display:block}\n#panel h2{margin:2px 0 8px;font-size:18px;color:#ffd75e}\n.fila{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid #2b3a5f}\n.fila:last-child{border-bottom:none}.fila small{color:#aebad6;display:block}\n.cerrar{float:right;padding:4px 10px}\n#nav{position:fixed;bottom:0;left:0;right:0;z-index:5;display:flex;background:#0d1428;border-top:2px solid #c9a227}\n#nav button{flex:1;background:none;border:none;border-radius:0;padding:8px 0 10px;font-size:19px;color:#cdbf9a;display:flex;flex-direction:column;align-items:center;gap:1px}\n#nav button span{font-size:11px}#nav button.activo{background:linear-gradient(180deg,#7a1f1f,#5c1414);color:#fff}\ninput[type=number]{width:64px;padding:8px;border-radius:8px;border:1px solid #46587e;background:#0e1628;color:#fff}\n\n</style>\n</head>\n<body>\n<div id=\"entrar\" class=\"overlay\">\n  <div class=\"tarjeta\">\n    <h1>🏰 Kingdoms of Stone</h1>\n    <p>Un solo mapa para todos: desierto, valle y monte. Tu fortaleza nacerá en un lugar aleatorio. Construye, cultiva, entrena tropas y entra en guerra con otros jugadores.</p>\n    <label>Tu nombre de señor/a<input id=\"nombre\" maxlength=\"20\" placeholder=\"Ej. Luis\" autocomplete=\"nickname\"></label>\n    <label>Alianza (siglas)<input id=\"alianza\" maxlength=\"8\" placeholder=\"Ej. REINO\"></label>\n    <button id=\"btnEntrar\" class=\"primario\">Entrar al mundo</button>\n    <p class=\"nota\">Prototipo multijugador. Tu sesión se guarda en este dispositivo.</p>\n  </div>\n</div>\n\n<header id=\"hud\" class=\"oculto\">\n  <div class=\"poder\">⚔️ <span id=\"poder\">0</span><small id=\"quien\"></small></div>\n  <div class=\"recursos\">\n    <span>🪙 <b id=\"oro\">0</b></span><span>🌾 <b id=\"alimento\">0</b></span>\n    <span>💎 <b id=\"monedas\">0</b></span><span>🛡️ <b id=\"escudo\">—</b></span>\n  </div>\n</header>\n\n<main id=\"juego\" class=\"oculto\">\n  <canvas id=\"lienzo\"></canvas>\n  <div id=\"coords\"></div>\n  <div id=\"avisos\"></div>\n  <section id=\"panel\"></section>\n</main>\n\n<nav id=\"nav\" class=\"oculto\">\n  <button data-vista=\"mapa\" class=\"activo\">🗺️<span>Mapa</span></button>\n  <button data-vista=\"fortaleza\">🏰<span>Fortaleza</span></button>\n  <button data-vista=\"misiones\">📜<span>Misiones</span></button>\n  <button data-vista=\"inventario\">🎒<span>Artículos</span></button>\n</nav>\n\n<script>\n'use strict';\n// Kingdoms of Stone — cliente móvil. Arte canvas original, temática medieval.\nconst $ = s => document.querySelector(s);\nlet sesion = JSON.parse(localStorage.getItem('cdp-sesion') || 'null');\nlet yo = null, mundo = null, MISIONES = [], EDIFICIOS = {}, TROPAS = {};\nlet vista = 'mapa', cam = { x: 600, y: 450, zoom: 1 }, seleccionado = null, modoMover = false;\nconst lienzo = $('#lienzo'), ctx = lienzo.getContext('2d');\n\nfunction aviso(txt) {\n  const d = document.createElement('div'); d.className = 'aviso'; d.textContent = txt;\n  $('#avisos').appendChild(d); setTimeout(() => d.remove(), 5200);\n}\nasync function api(ruta, body = {}) {\n  const r = await fetch(ruta, {\n    method: 'POST', headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({ ...body, playerId: sesion?.playerId, token: sesion?.token }),\n  });\n  const data = await r.json().catch(() => ({}));\n  if (!r.ok) throw new Error(data.error || 'Error de conexión');\n  return data;\n}\nasync function accion(ruta, body) {\n  try {\n    const d = await api(ruta, body);\n    if (d.jugador) yo = d.jugador;\n    if (d.mensaje) aviso(d.mensaje);\n    pintarHUD(); pintarPanel();\n  } catch (e) { aviso('⚠️ ' + e.message); }\n}\n\n$('#btnEntrar').onclick = async () => {\n  const nombre = $('#nombre').value.trim() || sesion?.nombre || '';\n  if (nombre.length < 2) return aviso('Escribe tu nombre');\n  try {\n    const d = await api('/api/entrar', { nombre, alianza: $('#alianza').value.trim() });\n    if (d.playerId) { sesion = { playerId: d.playerId, token: d.token, nombre }; localStorage.setItem('cdp-sesion', JSON.stringify(sesion)); }\n    yo = d.jugador; mundo = d.mundo; MISIONES = d.misiones; EDIFICIOS = d.edificios; TROPAS = d.tropas;\n    cam.x = yo.x; cam.y = yo.y;\n    $('#entrar').classList.add('oculto');\n    for (const id of ['#hud', '#juego', '#nav']) $(id).classList.remove('oculto');\n    redimensionar(); pintarHUD(); conectarSSE();\n    aviso(`🏰 Tu fortaleza nació en X:${yo.x} Y:${yo.y}. ¡A construir!`);\n    setInterval(refrescar, 4000);\n  } catch (e) { aviso('⚠️ ' + e.message); }\n};\nif (sesion?.nombre) $('#nombre').value = sesion.nombre;\n\nfunction conectarSSE() {\n  const es = new EventSource('/api/eventos');\n  es.addEventListener('mundo', e => { mundo = JSON.parse(e.data); });\n  es.addEventListener('batalla', e => {\n    const b = JSON.parse(e.data);\n    aviso(b.gana ? `⚔️ ${b.atacante} venció a ${b.defensor} y se llevó ${b.botin.oro} oro y ${b.botin.alimento} alimento`\n                 : `🛡️ ${b.defensor} repelió el ataque de ${b.atacante}`);\n    refrescar();\n  });\n}\nasync function refrescar() {\n  if (!sesion) return;\n  try { const d = await api('/api/estado'); yo = d.jugador; mundo = d.mundo; pintarHUD(); if ($('#panel').classList.contains('abierto')) pintarPanel(); } catch (_) {}\n}\nfunction pintarHUD() {\n  if (!yo) return;\n  $('#poder').textContent = yo.poder.toLocaleString('es');\n  $('#quien').textContent = `[${yo.alianza}] ${yo.nombre} · Castillo Nv. ${yo.edificios.castillo}/30 · ${yo.aspecto}`;\n  $('#oro').textContent = yo.oro; $('#alimento').textContent = yo.alimento; $('#monedas').textContent = yo.monedas;\n  const resto = Math.max(0, yo.escudoHasta - Date.now());\n  $('#escudo').textContent = resto > 0 ? Math.ceil(resto / 60000) + ' min' : 'sin escudo';\n  $('#coords').textContent = vista === 'mapa' ? `Tu fortaleza · X: ${yo.x} · Y: ${yo.y}` : `Interior · X: ${yo.x} · Y: ${yo.y}`;\n}\n\ndocument.querySelectorAll('#nav button').forEach(b => b.onclick = () => {\n  document.querySelectorAll('#nav button').forEach(x => x.classList.remove('activo'));\n  b.classList.add('activo'); vista = b.dataset.vista; modoMover = false;\n  if (vista === 'misiones' || vista === 'inventario') { $('#panel').classList.add('abierto'); pintarPanel(); }\n  else if (vista === 'fortaleza') { $('#panel').classList.add('abierto'); pintarPanel(); }\n  else { $('#panel').classList.remove('abierto'); }\n  pintarHUD();\n});\n\n// ---------- Paneles ----------\nfunction aspecto(n) { return n <= 5 ? 'Humilde' : n <= 10 ? 'Piedra' : n <= 15 ? 'Reforzado' : n <= 20 ? 'Señorial' : n <= 25 ? 'Imponente' : 'Legendario'; }\nfunction costo(tipo, nivel) { return Math.round(EDIFICIOS[tipo].base * Math.pow(1.55, nivel)); }\nfunction progreso(m) {\n  if (m.tipo.startsWith('edificio:') || m.tipo.startsWith('nivel:')) return yo.edificios[m.tipo.split(':')[1]] || 0;\n  if (m.tipo === 'tropas') return yo.stats.tropasEntrenadas;\n  if (m.tipo === 'ataques') return yo.stats.ataques;\n  if (m.tipo === 'victorias') return yo.stats.victorias;\n  if (m.tipo === 'oro') return yo.oro;\n  return 0;\n}\nfunction pintarPanel() {\n  const panel = $('#panel'); if (!yo || !panel.classList.contains('abierto')) return;\n  if (vista === 'fortaleza') {\n    let h = `<button class=\"cerrar\" onclick=\"document.querySelector('#panel').classList.remove('abierto')\">✕</button><h2>🏰 Mi fortaleza</h2>`;\n    h += `<div class=\"fila\"><div>Tropas <b>${Object.values(yo.tropasDetalle).reduce((a, b) => a + b, 0)}/${yo.capacidad}</b><small>Heridos en hospital: ${yo.heridos} · Producción: +${yo.produccion.oro.toFixed(1)} oro/s, +${yo.produccion.alimento.toFixed(1)} alimento/s</small></div></div>`;\n    for (const [tipo, def] of Object.entries(EDIFICIOS)) {\n      const n = yo.edificios[tipo] || 0;\n      const enObra = yo.cola.find(c => c.tipo === 'edificio' && c.edificio === tipo);\n      h += `<div class=\"fila\"><div><b>${def.nombre}</b> Nv. ${n}/30 <small>${n ? aspecto(n) : 'Sin construir'}${enObra ? ' · en obra…' : ''}</small></div>\n        <button ${n >= 30 || enObra ? 'disabled' : ''} onclick=\"construir('${tipo}')\">${n === 0 ? 'Construir' : 'Mejorar'} · ${costo(tipo, n)} 🪙</button></div>`;\n    }\n    h += `<h2>⚔️ Entrenar tropas</h2>`;\n    for (const [tipo, def] of Object.entries(TROOPS_SAFE())) {\n      h += `<div class=\"fila\"><div><b>${def.nombre}</b> ×${yo.tropasDetalle[tipo]}<small>Poder ${def.poder} · ${def.oro} oro, ${def.alimento} alimento c/u</small></div>\n        <span><input type=\"number\" id=\"cant-${tipo}\" value=\"5\" min=\"1\" max=\"100\"> <button onclick=\"entrenar('${tipo}')\">Entrenar</button></span></div>`;\n    }\n    const moverOk = yo.edificios.castillo >= 5;\n    h += `<div class=\"fila\"><div><b>Mover fortaleza</b><small>${moverOk ? 'Toca un lugar libre del mapa para trasladarte y entrar en guerra.' : 'Se desbloquea en castillo nivel 5.'}</small></div>\n      <button ${moverOk ? '' : 'disabled'} onclick=\"activarMover()\">Mover</button></div>`;\n    panel.innerHTML = h;\n  } else if (vista === 'misiones') {\n    let h = `<button class=\"cerrar\" onclick=\"document.querySelector('#panel').classList.remove('abierto')\">✕</button><h2>📜 Misiones</h2>`;\n    for (const m of MISIONES) {\n      const p = Math.min(progreso(m), m.meta), hecha = p >= m.meta, reclamada = yo.misionesReclamadas.includes(m.id);\n      h += `<div class=\"fila\"><div>${m.texto}<small>Progreso ${p}/${m.meta} · Recompensa: ${m.monedas} 💎 + «${m.articulo}»</small></div>\n        <button ${!hecha || reclamada ? 'disabled' : ''} onclick=\"reclamar('${m.id}')\">${reclamada ? 'Reclamada' : 'Reclamar'}</button></div>`;\n    }\n    panel.innerHTML = h;\n  } else if (vista === 'inventario') {\n    let h = `<button class=\"cerrar\" onclick=\"document.querySelector('#panel').classList.remove('abierto')\">✕</button><h2>🎒 Artículos</h2>`;\n    if (!yo.articulos.length) h += `<p>Completa misiones para ganar artículos y monedas especiales.</p>`;\n    yo.articulos.forEach(a => {\n      h += `<div class=\"fila\"><div><b>${a}</b><small>Al usarlo: +150 oro y +150 alimento para construir o mejorar.</small></div>\n        <button onclick=\"usarArticulo('${a.replace(/'/g, '')}')\">Usar</button></div>`;\n    });\n    panel.innerHTML = h;\n  }\n}\nfunction TROOPS_SAFE() { return TROPAS; }\nwindow.construir = tipo => accion('/api/construir', { edificio: tipo });\nwindow.entrenar = tipo => accion('/api/entrenar', { tropa: tipo, cantidad: Number($('#cant-' + tipo).value) || 1 });\nwindow.reclamar = id => accion('/api/mision', { misionId: id });\nwindow.usarArticulo = a => accion('/api/usar-articulo', { articulo: a });\nwindow.activarMover = () => {\n  modoMover = true; vista = 'mapa';\n  document.querySelectorAll('#nav button').forEach(x => x.classList.toggle('activo', x.dataset.vista === 'mapa'));\n  $('#panel').classList.remove('abierto');\n  aviso('🗺️ Toca un lugar libre del mapa para mover tu fortaleza');\n};\nfunction panelRival(j) {\n  const panel = $('#panel'); panel.classList.add('abierto');\n  const escudo = j.escudoHasta > Date.now();\n  panel.innerHTML = `<button class=\"cerrar\" onclick=\"document.querySelector('#panel').classList.remove('abierto')\">✕</button>\n    <h2>🏰 [${j.alianza}] ${j.nombre}</h2>\n    <div class=\"fila\"><div>Castillo Nv. ${j.castillo}/30 · ${j.aspecto}<small>Poder ${j.poder} · Tropas aprox. ${j.tropas} · X:${j.x} Y:${j.y}${escudo ? ' · 🛡️ con escudo' : ''}</small></div></div>\n    <div class=\"fila\"><div>Enviar marcha<small>Se enviará la mitad de cada tipo de tropa. Atacar quita tu escudo.</small></div>\n    <button ${escudo ? 'disabled' : ''} onclick=\"atacar('${j.id}')\">⚔️ Atacar</button></div>`;\n}\nwindow.atacar = id => {\n  const tropas = {};\n  for (const [k, v] of Object.entries(yo.tropasDetalle)) tropas[k] = Math.floor(v / 2);\n  $('#panel').classList.remove('abierto');\n  accion('/api/atacar', { objetivoId: id, tropas });\n};\n\n// ---------- Canvas isométrico ----------\nfunction redimensionar() {\n  const dpr = Math.min(2, devicePixelRatio || 1);\n  lienzo.width = lienzo.clientWidth * dpr; lienzo.height = lienzo.clientHeight * dpr;\n  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);\n}\naddEventListener('resize', redimensionar);\nconst iso = (x, y) => ({ sx: (x - y) * 0.72, sy: (x + y) * 0.36 });\nfunction aPantalla(x, y) {\n  const c = iso(cam.x, cam.y), p = iso(x, y);\n  return { x: lienzo.clientWidth / 2 + (p.sx - c.sx) * cam.zoom, y: lienzo.clientHeight / 2 + (p.sy - c.sy) * cam.zoom };\n}\nfunction dePantalla(sx, sy) {\n  const c = iso(cam.x, cam.y);\n  const px = (sx - lienzo.clientWidth / 2) / cam.zoom + c.sx;\n  const py = (sy - lienzo.clientHeight / 2) / cam.zoom + c.sy;\n  const a = px / 0.72, b = py / 0.36;\n  return { x: (a + b) / 2, y: (b - a) / 2 };\n}\nfunction zona(x) { return x < 400 ? 'desierto' : x > 800 ? 'monte' : 'valle'; }\nfunction semilla(n) { let s = n; return () => { s = (s * 16807) % 2147483647; return s / 2147483647; }; }\n\nfunction dibujarTerreno() {\n  const W = lienzo.clientWidth, H = lienzo.clientHeight;\n  const grad = ctx.createLinearGradient(0, 0, W, 0);\n  grad.addColorStop(0, '#d9b878'); grad.addColorStop(0.34, '#a8b06a'); grad.addColorStop(0.62, '#6f9a52'); grad.addColorStop(1, '#4e7250');\n  ctx.fillStyle = grad; ctx.fillRect(0, 0, W, H);\n  const rnd = semilla(12345);\n  // Decoración fija del mundo único: dunas/cactus, árboles, montañas\n  for (let i = 0; i < 260; i++) {\n    const x = rnd() * 1200, y = rnd() * 900, p = aPantalla(x, y), z = zona(x);\n    if (p.x < -60 || p.y < -60 || p.x > W + 60 || p.y > H + 60) continue;\n    const s = cam.zoom;\n    if (z === 'desierto') {\n      ctx.fillStyle = 'rgba(190,150,80,.5)';\n      ctx.beginPath(); ctx.ellipse(p.x, p.y, 26 * s, 7 * s, 0, 0, 7); ctx.fill();\n      if (rnd() > 0.6) { ctx.strokeStyle = '#3f7a3a'; ctx.lineWidth = 3 * s; ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x, p.y - 14 * s); ctx.stroke(); }\n    } else {\n      ctx.fillStyle = z === 'monte' && rnd() > 0.82 ? '#7d8a96' : '#2f6335';\n      ctx.beginPath(); ctx.moveTo(p.x, p.y - (z === 'monte' && rnd() > 0.5 ? 30 : 16) * s);\n      ctx.lineTo(p.x - 9 * s, p.y); ctx.lineTo(p.x + 9 * s, p.y); ctx.closePath(); ctx.fill();\n      if (z === 'monte' && rnd() > 0.82) { ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.moveTo(p.x, p.y - 30 * s); ctx.lineTo(p.x - 4 * s, p.y - 21 * s); ctx.lineTo(p.x + 4 * s, p.y - 21 * s); ctx.fill(); }\n    }\n  }\n  // Etiquetas de zona\n  ctx.font = `700 ${13}px system-ui`; ctx.textAlign = 'center';\n  for (const [txt, x] of [['🏜️ DESIERTO', 200], ['🌾 VALLE', 600], ['🏔️ MONTE', 1000]]) {\n    const p = aPantalla(x, 60); ctx.fillStyle = 'rgba(20,26,44,.65)';\n    const w = ctx.measureText(txt).width + 18;\n    ctx.beginPath(); ctx.roundRect(p.x - w / 2, p.y - 13, w, 24, 12); ctx.fill();\n    ctx.fillStyle = '#ffe9a8'; ctx.fillText(txt, p.x, p.y + 4);\n  }\n}\nfunction dibujarCastillo(p, escala, nivel, esMio) {\n  const s = escala, t = Date.now() / 1000;\n  const tramo = Math.ceil(nivel / 5); // 1..6 aspecto\n  ctx.save(); ctx.translate(p.x, p.y);\n  // Sombra y base\n  ctx.fillStyle = 'rgba(0,0,0,.28)'; ctx.beginPath(); ctx.ellipse(0, 6 * s, 46 * s, 15 * s, 0, 0, 7); ctx.fill();\n  ctx.fillStyle = '#8a7a5c'; ctx.beginPath();\n  ctx.moveTo(0, -18 * s); ctx.lineTo(48 * s, 6 * s); ctx.lineTo(0, 30 * s); ctx.lineTo(-48 * s, 6 * s); ctx.closePath(); ctx.fill();\n  // Muralla\n  ctx.strokeStyle = tramo === 1 ? '#7a5a38' : '#6e6e78'; ctx.lineWidth = 5 * s;\n  ctx.beginPath(); ctx.moveTo(-42 * s, 2 * s); ctx.lineTo(0, 24 * s); ctx.lineTo(42 * s, 2 * s); ctx.stroke();\n  const piedra = ['#9a7b52', '#9b968c', '#8d929c', '#a8a29a', '#b5ab98', '#c9c2ae'][tramo - 1];\n  const techo = ['#8a5a34', '#9c4a34', '#7d3b2e', '#5d4a8a', '#b8860b', '#3fa7c4'][tramo - 1];\n  const torre = (x, y, alto, ancho) => {\n    ctx.fillStyle = piedra; ctx.fillRect(x - ancho / 2, y - alto, ancho, alto);\n    ctx.fillStyle = 'rgba(0,0,0,.18)'; ctx.fillRect(x, y - alto, ancho / 2, alto);\n    ctx.fillStyle = '#3a2e22'; ctx.fillRect(x - 2.5 * s, y - alto * 0.55, 5 * s, 8 * s); // ventana\n    ctx.fillStyle = techo; ctx.beginPath();\n    ctx.moveTo(x - ancho * 0.68, y - alto); ctx.lineTo(x, y - alto - ancho * 0.95); ctx.lineTo(x + ancho * 0.68, y - alto); ctx.closePath(); ctx.fill();\n  };\n  const crecimiento = 0.75 + tramo * 0.11;\n  torre(-26 * s, 4 * s, 44 * s * crecimiento, 17 * s);\n  torre(26 * s, 4 * s, 44 * s * crecimiento, 17 * s);\n  torre(0, 8 * s, 66 * s * crecimiento, 26 * s);\n  if (tramo >= 4) { torre(-13 * s, 10 * s, 52 * s * crecimiento, 13 * s); torre(13 * s, 10 * s, 52 * s * crecimiento, 13 * s); }\n  // Puerta y estandarte\n  ctx.fillStyle = '#2c2118'; ctx.beginPath(); ctx.roundRect(-6 * s, -6 * s, 12 * s, 15 * s, 6 * s); ctx.fill();\n  const ondeo = Math.sin(t * 3 + p.x) * 2 * s;\n  ctx.strokeStyle = '#4a3826'; ctx.lineWidth = 2 * s;\n  ctx.beginPath(); ctx.moveTo(0, -66 * s * crecimiento - 22 * s); ctx.lineTo(0, -66 * s * crecimiento - 40 * s); ctx.stroke();\n  ctx.fillStyle = esMio ? '#2e7fd9' : '#c0392b';\n  ctx.beginPath(); ctx.moveTo(0, -66 * s * crecimiento - 40 * s);\n  ctx.lineTo(17 * s, -66 * s * crecimiento - 35 * s + ondeo); ctx.lineTo(0, -66 * s * crecimiento - 29 * s); ctx.closePath(); ctx.fill();\n  if (tramo >= 5) { // cúpula dorada / cristal legendario\n    ctx.fillStyle = tramo === 6 ? 'rgba(120,230,255,.9)' : '#e8b93c';\n    ctx.beginPath(); ctx.arc(0, -66 * s * crecimiento - 24 * s, 5 * s, 0, 7); ctx.fill();\n  }\n  ctx.restore();\n}\nfunction dibujarMapa() {\n  dibujarTerreno();\n  if (!mundo) return;\n  const porId = Object.fromEntries(mundo.jugadores.map(j => [j.id, j]));\n  // Marchas: línea punteada y tropas en camino\n  for (const m of mundo.marchas) {\n    const a = porId[m.de], b = porId[m.para]; if (!a || !b) continue;\n    const pa = aPantalla(a.x, a.y), pb = aPantalla(b.x, b.y);\n    ctx.strokeStyle = 'rgba(60,220,120,.9)'; ctx.lineWidth = 2.5; ctx.setLineDash([7, 6]);\n    ctx.beginPath(); ctx.moveTo(pa.x, pa.y); ctx.lineTo(pb.x, pb.y); ctx.stroke(); ctx.setLineDash([]);\n    const f = Math.min(1, Math.max(0, (Date.now() - m.inicio) / (m.llegada - m.inicio)));\n    const x = pa.x + (pb.x - pa.x) * f, y = pa.y + (pb.y - pa.y) * f;\n    ctx.font = '18px system-ui'; ctx.textAlign = 'center'; ctx.fillText('⚔️', x, y - 8);\n    ctx.font = '700 11px system-ui'; ctx.fillStyle = '#fff';\n    ctx.fillText(Math.ceil((m.llegada - Date.now()) / 1000) + 's', x, y + 8);\n  }\n  const orden = [...mundo.jugadores].sort((a, b) => a.y - b.y);\n  for (const j of orden) {\n    const p = aPantalla(j.x, j.y), esMio = yo && j.id === yo.id;\n    const s = cam.zoom * (0.9 + Math.ceil(j.castillo / 5) * 0.07);\n    dibujarCastillo(p, s, j.castillo, esMio);\n    // Cúpula de escudo azul\n    if (j.escudoHasta > Date.now()) {\n      const r = 58 * s, g = ctx.createRadialGradient(p.x, p.y - 30 * s, 8, p.x, p.y - 20 * s, r);\n      g.addColorStop(0, 'rgba(140,220,255,.10)'); g.addColorStop(0.8, 'rgba(60,170,255,.20)'); g.addColorStop(1, 'rgba(90,200,255,.55)');\n      ctx.fillStyle = g; ctx.beginPath(); ctx.ellipse(p.x, p.y - 18 * s, r, r * 0.82, 0, 0, 7); ctx.fill();\n      ctx.strokeStyle = 'rgba(140,225,255,.9)'; ctx.lineWidth = 2; ctx.stroke();\n      ctx.font = '700 11px system-ui'; ctx.fillStyle = '#bfe9ff'; ctx.textAlign = 'center';\n      ctx.fillText('🛡️ ' + Math.ceil((j.escudoHasta - Date.now()) / 60000) + ' min', p.x, p.y - 92 * s);\n    }\n    // Emblema y etiqueta alianza/nombre/nivel\n    ctx.font = `${20 * s}px system-ui`; ctx.textAlign = 'center';\n    ctx.fillText(esMio ? '👑' : '🦁', p.x, p.y - 78 * s);\n    const etiqueta = `[${j.alianza}] ${j.nombre} · Nv.${j.castillo}`;\n    ctx.font = '700 12px system-ui';\n    const w = ctx.measureText(etiqueta).width + 16;\n    ctx.fillStyle = esMio ? 'rgba(24,80,150,.92)' : 'rgba(90,26,26,.92)';\n    ctx.beginPath(); ctx.roundRect(p.x - w / 2, p.y + 26 * s, w, 20, 10); ctx.fill();\n    ctx.fillStyle = '#fff'; ctx.fillText(etiqueta, p.x, p.y + 40 * s);\n  }\n  if (modoMover) {\n    ctx.fillStyle = 'rgba(10,16,32,.75)'; ctx.fillRect(0, 0, lienzo.clientWidth, 34);\n    ctx.fillStyle = '#ffe9a8'; ctx.font = '700 14px system-ui'; ctx.textAlign = 'center';\n    ctx.fillText('🗺️ Toca un lugar libre para mover tu fortaleza', lienzo.clientWidth / 2, 22);\n  }\n}\nconst PARCELAS = [\n  ['castillo', 0, -120, '🏰'], ['cuartel', -150, -30, '⚔️'], ['mina', 150, -30, '⛏️'],\n  ['granja', -110, 70, '🌾'], ['hospital', 110, 70, '🏥'], ['casa', 0, 120, '🏠'],\n];\nfunction dibujarInterior() {\n  const W = lienzo.clientWidth, H = lienzo.clientHeight;\n  const g = ctx.createRadialGradient(W / 2, H / 2, 40, W / 2, H / 2, Math.max(W, H) * 0.75);\n  g.addColorStop(0, '#7fae56'); g.addColorStop(1, '#3f6b3a');\n  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);\n  if (!yo) return;\n  const cx = W / 2, cy = H / 2, s = Math.min(W, H) / 460;\n  // Muralla rombo\n  ctx.strokeStyle = '#7c7668'; ctx.lineWidth = 12 * s;\n  ctx.beginPath(); ctx.moveTo(cx, cy - 210 * s); ctx.lineTo(cx + 230 * s, cy); ctx.lineTo(cx, cy + 210 * s); ctx.lineTo(cx - 230 * s, cy); ctx.closePath(); ctx.stroke();\n  // Fuente central\n  ctx.fillStyle = '#9db8c8'; ctx.beginPath(); ctx.ellipse(cx, cy, 34 * s, 16 * s, 0, 0, 7); ctx.fill();\n  ctx.fillStyle = '#4aa3d8'; ctx.beginPath(); ctx.ellipse(cx, cy - 2 * s, 27 * s, 12 * s, 0, 0, 7); ctx.fill();\n  ctx.font = `${18 * s}px system-ui`; ctx.textAlign = 'center'; ctx.fillText('⛲', cx, cy - 8 * s);\n  for (const [tipo, dx, dy, icono] of PARCELAS) {\n    const n = yo.edificios[tipo] || 0, x = cx + dx * s, y = cy + dy * s;\n    ctx.fillStyle = 'rgba(0,0,0,.2)'; ctx.beginPath(); ctx.ellipse(x, y + 16 * s, 52 * s, 18 * s, 0, 0, 7); ctx.fill();\n    ctx.fillStyle = n ? '#cbb98f' : 'rgba(255,255,255,.16)';\n    ctx.beginPath(); ctx.moveTo(x, y - 24 * s); ctx.lineTo(x + 56 * s, y + 4 * s); ctx.lineTo(x, y + 32 * s); ctx.lineTo(x - 56 * s, y + 4 * s); ctx.closePath(); ctx.fill();\n    if (tipo === 'castillo' && n) dibujarCastillo({ x, y: y + 10 * s }, s * 1.05, n, true);\n    else {\n      ctx.font = `${(n ? 44 : 30) * s}px system-ui`;\n      ctx.globalAlpha = n ? 1 : 0.45; ctx.fillText(n ? icono : '➕', x, y + 6 * s); ctx.globalAlpha = 1;\n      if (n >= 16) { ctx.font = `${20 * s}px system-ui`; ctx.fillText('🚩', x + 30 * s, y - 26 * s); }\n      if (n >= 26) { ctx.font = `${20 * s}px system-ui`; ctx.fillText('💎', x - 30 * s, y - 26 * s); }\n    }\n    const etiqueta = `${EDIFICIOS[tipo]?.nombre || tipo} · Nv. ${n}/30`;\n    ctx.font = '700 11.5px system-ui';\n    const w = ctx.measureText(etiqueta).width + 14;\n    ctx.fillStyle = 'rgba(16,24,46,.9)';\n    ctx.beginPath(); ctx.roundRect(x - w / 2, y + 34 * s, w, 19, 9); ctx.fill();\n    ctx.fillStyle = '#ffe9a8'; ctx.fillText(etiqueta, x, y + 47 * s);\n    const obra = yo.cola.find(c => c.tipo === 'edificio' && c.edificio === tipo);\n    if (obra) { ctx.fillStyle = '#fff'; ctx.fillText('🔨 ' + Math.max(0, Math.ceil((obra.fin - Date.now()) / 1000)) + 's', x, y - 34 * s); }\n  }\n  // Cúpula de escudo sobre la fortaleza\n  if (yo.escudoHasta > Date.now()) {\n    ctx.strokeStyle = 'rgba(120,215,255,.75)'; ctx.lineWidth = 2.5;\n    ctx.beginPath(); ctx.ellipse(cx, cy - 30 * s, 245 * s, 205 * s, 0, 0, 7); ctx.stroke();\n  }\n}\nfunction bucle() {\n  if (yo) { vista === 'mapa' || vista === 'misiones' || vista === 'inventario' ? dibujarMapa() : dibujarInterior(); }\n  requestAnimationFrame(bucle);\n}\nrequestAnimationFrame(bucle);\n\n// Interacción: arrastrar mapa, zoom con rueda/pellizco simple, tocar bases\nlet arrastre = null, movido = false;\nlienzo.addEventListener('pointerdown', e => { arrastre = { x: e.clientX, y: e.clientY }; movido = false; });\nlienzo.addEventListener('pointermove', e => {\n  if (!arrastre || vista !== 'mapa') return;\n  const dx = e.clientX - arrastre.x, dy = e.clientY - arrastre.y;\n  if (Math.abs(dx) + Math.abs(dy) > 6) movido = true;\n  const a = dePantalla(lienzo.clientWidth / 2 - dx, lienzo.clientHeight / 2 - dy);\n  cam.x = Math.max(0, Math.min(1200, a.x)); cam.y = Math.max(0, Math.min(900, a.y));\n  arrastre = { x: e.clientX, y: e.clientY };\n});\nlienzo.addEventListener('pointerup', e => {\n  const eraArrastre = movido; arrastre = null;\n  if (eraArrastre || vista !== 'mapa' || !mundo) return;\n  const rect = lienzo.getBoundingClientRect();\n  const sx = e.clientX - rect.left, sy = e.clientY - rect.top;\n  if (modoMover) {\n    const destino = dePantalla(sx, sy); modoMover = false;\n    accion('/api/mover', { x: Math.round(destino.x), y: Math.round(destino.y) })\n      .then(() => { cam.x = yo.x; cam.y = yo.y; });\n    return;\n  }\n  for (const j of mundo.jugadores) {\n    const p = aPantalla(j.x, j.y);\n    if (Math.hypot(p.x - sx, p.y - sy) < 62 * cam.zoom) {\n      if (yo && j.id === yo.id) { document.querySelector('[data-vista=\"fortaleza\"]').click(); }\n      else panelRival(j);\n      return;\n    }\n  }\n});\nlienzo.addEventListener('wheel', e => {\n  e.preventDefault();\n  cam.zoom = Math.max(0.45, Math.min(2.2, cam.zoom * (e.deltaY < 0 ? 1.1 : 0.9)));\n}, { passive: false });\n\n</script>\n</body>\n</html>\n";
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(CLIENTE_HTML);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('No encontrado');
  } catch (e) { console.error(e); json(res, 500, { error: 'Error del servidor' }); }
});
server.listen(PORT, () => console.log(`Kingdoms of Stone escuchando en http://localhost:${PORT}`));
