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
const WORLD = { w: 3600, h: 2700 }; // mapa grande: 9 veces el área original
const MUNDO_VERSION = 2;
// Nodos de recursos del mapa: minas, parcelas y bosques para recolectar.
const TIPOS_NODO = {
  mina_oro:    { nombre: 'Mina de oro',    recurso: 'oro',      icono: '⛏️' },
  mina_piedra: { nombre: 'Cantera de piedra', recurso: 'piedra', icono: '🪨' },
  parcela:     { nombre: 'Parcela de cultivo', recurso: 'alimento', icono: '🌾' },
  bosque:      { nombre: 'Bosque maderero', recurso: 'madera',  icono: '🪓' },
};
function generarNodos() {
  let sem = 987654321;
  const rnd = () => { sem = (sem * 16807) % 2147483647; return sem / 2147483647; };
  const nodos = [];
  const zonas = { desierto: [120, 1080], valle: [1320, 2280], monte: [2520, 3480] };
  const plan = [
    ['mina_oro', 'desierto', 8], ['mina_oro', 'monte', 8],
    ['mina_piedra', 'monte', 10], ['mina_piedra', 'desierto', 6],
    ['parcela', 'valle', 16], ['parcela', 'desierto', 4],
    ['bosque', 'valle', 12], ['bosque', 'monte', 12],
  ];
  let id = 1;
  for (const [tipo, zona, cuantos] of plan) {
    for (let i = 0; i < cuantos; i++) {
      for (let intento = 0; intento < 60; intento++) {
        const x = Math.round(zonas[zona][0] + rnd() * (zonas[zona][1] - zonas[zona][0]));
        const y = Math.round(140 + rnd() * (WORLD.h - 280));
        if (nodos.some(n => Math.hypot(n.x - x, n.y - y) < 230)) continue;
        const max = 700 + Math.round(rnd() * 700);
        nodos.push({ id: 'nodo-' + (id++), tipo, x, y, cantidad: max, max, respawnHasta: 0, ocupadoHasta: 0 });
        break;
      }
    }
  }
  return nodos;
}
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

let state = { players: {}, marches: [], nodos: [], recolecciones: [], mundoVersion: MUNDO_VERSION };
try {
  if (fs.existsSync(DATA_FILE)) state = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
} catch (e) { console.error('No se pudo leer data.json, empiezo limpio:', e.message); }
state.players = state.players || {}; state.marches = state.marches || [];
state.nodos = state.nodos || []; state.recolecciones = state.recolecciones || [];
// Migración al mapa grande: si el mundo guardado es de la versión anterior
// (1200x900), las fortalezas se reubican en la misma zona proporcional
// (coordenadas x3) y se les dan los recursos nuevos. Si el hosting borró
// el disco (Render gratis), el mundo simplemente empieza de cero.
if (state.mundoVersion !== MUNDO_VERSION) {
  for (const p of Object.values(state.players)) {
    p.x = Math.round(Math.min(WORLD.w - 100, Math.max(100, p.x * 3)));
    p.y = Math.round(Math.min(WORLD.h - 100, Math.max(100, p.y * 3)));
  }
  state.mundoVersion = MUNDO_VERSION;
}
for (const p of Object.values(state.players)) {
  if (p.madera === undefined) p.madera = 250;
  if (p.piedra === undefined) p.piedra = 180;
}
if (!state.nodos.length) state.nodos = generarNodos();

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
  if (x < 90 || y < 90 || x > WORLD.w - 90 || y > WORLD.h - 90) return false;
  for (const p of Object.values(state.players)) {
    if (p.id === exceptoId) continue;
    if (Math.hypot(p.x - x, p.y - y) < distMin) return false;
  } return true;
}
function posicionAleatoria() {
  for (let i = 0; i < 200; i++) {
    const x = 120 + Math.random() * (WORLD.w - 240);
    const y = 120 + Math.random() * (WORLD.h - 240);
    if (posicionLibre(x, y, null, 240)) return { x: Math.round(x), y: Math.round(y) };
  }
  return { x: 1800, y: 1350 };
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
    ...vistaPublica(p), oro: Math.floor(p.oro), alimento: Math.floor(p.alimento), madera: Math.floor(p.madera || 0), piedra: Math.floor(p.piedra || 0),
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
    nodos: state.nodos.map(n => ({ id: n.id, tipo: n.tipo, x: n.x, y: n.y, cantidad: Math.floor(n.cantidad), max: n.max, respawnHasta: n.respawnHasta, ocupadoHasta: n.ocupadoHasta })),
    recolecciones: state.recolecciones.map(r => ({ id: r.id, jugadorId: r.jugadorId, nodoId: r.nodoId, recurso: r.recurso, cantidad: r.cantidad, inicio: r.inicio, llegada: r.llegada, finTrabajo: r.finTrabajo, regreso: r.regreso })),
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
    let botin = { oro: 0, alimento: 0, madera: 0, piedra: 0 };
    if (gana) {
      botin.oro = Math.floor(def.oro * 0.25); botin.alimento = Math.floor(def.alimento * 0.25);
      botin.madera = Math.floor((def.madera || 0) * 0.15); botin.piedra = Math.floor((def.piedra || 0) * 0.15);
      def.oro -= botin.oro; def.alimento -= botin.alimento; def.madera -= botin.madera; def.piedra -= botin.piedra;
      atk.oro += botin.oro; atk.alimento += botin.alimento; atk.madera = (atk.madera || 0) + botin.madera; atk.piedra = (atk.piedra || 0) + botin.piedra;
      atk.stats.victorias++; def.escudoHasta = t + 30 * 60 * 1000; // escudo tras derrota
    }
    broadcast('batalla', { atacante: atk.nombre, defensor: def.nombre, gana, botin, hora: t });
    save(); broadcast('mundo', mundo());
    return false;
  });
}
function resolverRecolecciones() {
  const t = now();
  for (const n of state.nodos) {
    if (n.cantidad <= 0 && n.respawnHasta && n.respawnHasta <= t) {
      n.cantidad = n.max; n.respawnHasta = 0; save(); broadcast('mundo', mundo());
    }
  }
  state.recolecciones = state.recolecciones.filter(r => {
    if (r.regreso > t) return true;
    const p = state.players[r.jugadorId];
    if (p) {
      p[r.recurso] = (p[r.recurso] || 0) + r.cantidad;
      broadcast('recoleccion', { jugadorId: p.id, nombre: p.nombre, recurso: r.recurso, cantidad: r.cantidad, nodoId: r.nodoId });
    }
    save(); broadcast('mundo', mundo());
    return false;
  });
}
setInterval(() => { resolverMarchas(); resolverRecolecciones(); }, 1000);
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
      oro: 400, alimento: 400, madera: 250, piedra: 180, monedas: 0, articulos: [],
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
    const costoMadera = Math.round(costo * 0.3), costoPiedra = Math.round(costo * 0.2);
    if (p.oro < costo || (p.madera || 0) < costoMadera || (p.piedra || 0) < costoPiedra)
      return json(res, 400, { error: `Necesitas ${costo} oro, ${costoMadera} madera y ${costoPiedra} piedra (recolecta en el mapa)` });
    p.oro -= costo; p.madera -= costoMadera; p.piedra -= costoPiedra;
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
    const segundos = clamp(dist / 36, 15, 240); // mapa grande: marcha proporcional
    state.marches.push({ id: crypto.randomUUID(), de: p.id, para: def.id, tropas: envio, inicio: now(), llegada: now() + segundos * 1000 });
    save(); broadcast('mundo', mundo());
    return json(res, 200, { ok: true, mensaje: `Marcha hacia ${def.nombre}: llega en ${Math.round(segundos)} s`, jugador: vistaPropia(p) });
  }

  if (url.pathname === '/api/mover') {
    if (p.edificios.castillo < 5) return json(res, 400, { error: 'Mover tu fortaleza se desbloquea en castillo nivel 5' });
    if (state.marches.some(m => m.de === p.id || m.para === p.id)) return json(res, 400, { error: 'Espera a que termine la marcha en curso' });
    const x = Math.round(Number(body.x)), y = Math.round(Number(body.y));
    if (!posicionLibre(x, y, p.id, 140)) return json(res, 400, { error: 'Ese lugar está ocupado o fuera del mapa' });
    p.x = x; p.y = y; save(); broadcast('mundo', mundo());
    return json(res, 200, { ok: true, mensaje: `Fortaleza trasladada a X:${x} Y:${y}`, jugador: vistaPropia(p) });
  }

  if (url.pathname === '/api/recolectar') {
    const nodo = state.nodos.find(n => n.id === body.nodoId);
    if (!nodo) return json(res, 400, { error: 'Nodo de recursos desconocido' });
    if (nodo.cantidad <= 0) return json(res, 400, { error: 'Ese nodo está agotado, reaparecerá pronto' });
    if (nodo.ocupadoHasta > now()) return json(res, 400, { error: 'Otro jugador ya está recolectando ahí' });
    if (state.recolecciones.filter(r => r.jugadorId === p.id).length >= 2)
      return json(res, 400, { error: 'Ya tienes 2 recolecciones en curso' });
    const dist = Math.hypot(nodo.x - p.x, nodo.y - p.y);
    const viaje = clamp(dist / 90, 4, 45);       // segundos de ida (y de regreso)
    const trabajo = 14;                            // segundos talando/picando/cosechando
    const cantidad = Math.min(Math.floor(nodo.cantidad), 90 + p.edificios.castillo * 12);
    nodo.cantidad -= cantidad;
    if (nodo.cantidad <= 0) nodo.respawnHasta = now() + 5 * 60 * 1000;
    const t0 = now();
    nodo.ocupadoHasta = t0 + (viaje + trabajo) * 1000;
    const recurso = TIPOS_NODO[nodo.tipo].recurso;
    state.recolecciones.push({
      id: crypto.randomUUID(), jugadorId: p.id, nodoId: nodo.id, recurso, cantidad,
      inicio: t0, llegada: t0 + viaje * 1000, finTrabajo: t0 + (viaje + trabajo) * 1000,
      regreso: t0 + (viaje * 2 + trabajo) * 1000,
    });
    save(); broadcast('mundo', mundo());
    return json(res, 200, { ok: true, mensaje: `Recolectores en camino a ${TIPOS_NODO[nodo.tipo].nombre}: traerán ${cantidad} de ${recurso}`, jugador: vistaPropia(p), mundo: mundo() });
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
    p.articulos.splice(i, 1); p.oro += 150; p.alimento += 150; p.madera = (p.madera || 0) + 100; p.piedra = (p.piedra || 0) + 80; save();
    return json(res, 200, { ok: true, mensaje: 'Artículo usado: +150 oro, +150 alimento, +100 madera y +80 piedra', jugador: vistaPropia(p) });
  }

  return json(res, 404, { error: 'Ruta desconocida' });
}

// Cliente incrustado: todo el juego (HTML/CSS/JS) viaja dentro de server.js,
// para poder subir el proyecto a GitHub como archivos sueltos sin carpetas.
const CLIENTE_HTML = "<!doctype html>\n<html lang=\"es\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">\n<title>Kingdoms of Stone — Estrategia medieval multijugador</title>\n<style>\n*{box-sizing:border-box}html,body{margin:0;height:100%;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;background:#10182b;color:#f3ead2}\n.oculto{display:none!important}\n.overlay{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:radial-gradient(ellipse at 50% 30%,#3a4a6b,#10182b 70%);padding:16px;z-index:10}\n.tarjeta{background:linear-gradient(180deg,#1d2947,#141e36);border:2px solid #c9a227;border-radius:18px;padding:22px;max-width:420px;width:100%;box-shadow:0 18px 50px rgba(0,0,0,.55)}\n.tarjeta h1{margin:0 0 8px;font-size:28px;color:#ffd75e}\n.tarjeta label{display:block;margin:12px 0 4px;font-size:14px;color:#cdbf9a}\n.tarjeta input{width:100%;padding:12px;border-radius:10px;border:1px solid #46587e;background:#0e1628;color:#fff;font-size:16px;margin-top:4px}\nbutton{cursor:pointer;border:1px solid #46587e;background:#22325a;color:#f3ead2;border-radius:10px;padding:10px 14px;font-size:15px}\nbutton:active{transform:scale(.98)}button:disabled{opacity:.45;cursor:not-allowed}\n.primario{width:100%;background:linear-gradient(180deg,#e8b93c,#c9931a);color:#241a02;font-weight:700;border:none;margin-top:16px;padding:14px;font-size:17px}\n.nota{font-size:12px;color:#9aa7c4;text-align:center}\n#hud{position:fixed;top:0;left:0;right:0;z-index:5;background:linear-gradient(180deg,rgba(13,20,40,.96),rgba(13,20,40,.85));border-bottom:2px solid #c9a227;padding:8px 12px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}\n.poder{font-size:20px;font-weight:800;color:#ffd75e}.poder small{display:block;font-size:11px;color:#cdbf9a;font-weight:600}\n.recursos{display:flex;gap:12px;font-size:15px;flex-wrap:wrap}\n#juego{position:fixed;inset:64px 0 62px 0}\n#lienzo{width:100%;height:100%;display:block;touch-action:none}\n#coords{position:absolute;left:50%;transform:translateX(-50%);bottom:8px;background:rgba(10,16,32,.8);padding:5px 14px;border-radius:999px;font-size:13px;border:1px solid #c9a227}\n#avisos{position:absolute;top:8px;left:50%;transform:translateX(-50%);width:min(94%,520px);display:flex;flex-direction:column;gap:6px;pointer-events:none}\n.aviso{background:rgba(20,30,55,.94);border:1px solid #c9a227;border-radius:12px;padding:9px 13px;font-size:14px;text-align:center;box-shadow:0 6px 20px rgba(0,0,0,.4)}\n#panel{position:absolute;left:8px;right:8px;bottom:44px;max-height:46%;overflow:auto;background:rgba(16,24,46,.96);border:1.5px solid #c9a227;border-radius:16px;padding:12px;display:none}\n#panel.abierto{display:block}\n#panel h2{margin:2px 0 8px;font-size:18px;color:#ffd75e}\n.fila{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid #2b3a5f}\n.fila:last-child{border-bottom:none}.fila small{color:#aebad6;display:block}\n.cerrar{float:right;padding:4px 10px}\n#nav{position:fixed;bottom:0;left:0;right:0;z-index:5;display:flex;background:#0d1428;border-top:2px solid #c9a227}\n#nav button{flex:1;background:none;border:none;border-radius:0;padding:8px 0 10px;font-size:19px;color:#cdbf9a;display:flex;flex-direction:column;align-items:center;gap:1px}\n#nav button span{font-size:11px}#nav button.activo{background:linear-gradient(180deg,#7a1f1f,#5c1414);color:#fff}\ninput[type=number]{width:64px;padding:8px;border-radius:8px;border:1px solid #46587e;background:#0e1628;color:#fff}\n\n</style>\n</head>\n<body>\n<div id=\"entrar\" class=\"overlay\">\n  <div class=\"tarjeta\">\n    <h1>🏰 Kingdoms of Stone</h1>\n    <p>Un solo mapa para todos: desierto, valle y monte. Tu fortaleza nacerá en un lugar aleatorio. Mapa grande con minas, parcelas y bosques para recolectar. Construye, cultiva, tala, entrena tropas y entra en guerra con otros jugadores.</p>\n    <label>Tu nombre de señor/a<input id=\"nombre\" maxlength=\"20\" placeholder=\"Ej. Luis\" autocomplete=\"nickname\"></label>\n    <label>Alianza (siglas)<input id=\"alianza\" maxlength=\"8\" placeholder=\"Ej. REINO\"></label>\n    <button id=\"btnEntrar\" class=\"primario\">Entrar al mundo</button>\n    <p class=\"nota\">Prototipo multijugador. Tu sesión se guarda en este dispositivo.</p>\n  </div>\n</div>\n\n<header id=\"hud\" class=\"oculto\">\n  <div class=\"poder\">⚔️ <span id=\"poder\">0</span><small id=\"quien\"></small></div>\n  <div class=\"recursos\">\n    <span>🪙 <b id=\"oro\">0</b></span><span>🌾 <b id=\"alimento\">0</b></span>\n    <span>🪵 <b id=\"madera\">0</b></span><span>🪨 <b id=\"piedra\">0</b></span><span>💎 <b id=\"monedas\">0</b></span><span>🛡️ <b id=\"escudo\">—</b></span>\n  </div>\n</header>\n\n<main id=\"juego\" class=\"oculto\">\n  <canvas id=\"lienzo\"></canvas>\n  <div id=\"coords\"></div>\n  <div id=\"avisos\"></div>\n  <section id=\"panel\"></section>\n</main>\n\n<nav id=\"nav\" class=\"oculto\">\n  <button data-vista=\"mapa\" class=\"activo\">🗺️<span>Mapa</span></button>\n  <button data-vista=\"fortaleza\">🏰<span>Fortaleza</span></button>\n  <button data-vista=\"misiones\">📜<span>Misiones</span></button>\n  <button data-vista=\"inventario\">🎒<span>Artículos</span></button>\n</nav>\n\n<script>\n'use strict';\n// Kingdoms of Stone — cliente móvil. Arte canvas original, temática medieval.\nconst $ = s => document.querySelector(s);\nlet sesion = JSON.parse(localStorage.getItem('cdp-sesion') || 'null');\nlet yo = null, mundo = null, MISIONES = [], EDIFICIOS = {}, TROPAS = {};\nlet vista = 'mapa', cam = { x: 1800, y: 1350, zoom: 0.85 }, seleccionado = null, modoMover = false;\nconst lienzo = $('#lienzo'), ctx = lienzo.getContext('2d');\n\nfunction aviso(txt) {\n  const d = document.createElement('div'); d.className = 'aviso'; d.textContent = txt;\n  $('#avisos').appendChild(d); setTimeout(() => d.remove(), 5200);\n}\nasync function api(ruta, body = {}) {\n  const r = await fetch(ruta, {\n    method: 'POST', headers: { 'Content-Type': 'application/json' },\n    body: JSON.stringify({ ...body, playerId: sesion?.playerId, token: sesion?.token }),\n  });\n  const data = await r.json().catch(() => ({}));\n  if (!r.ok) throw new Error(data.error || 'Error de conexión');\n  return data;\n}\nasync function accion(ruta, body) {\n  try {\n    const d = await api(ruta, body);\n    if (d.jugador) yo = d.jugador;\n    if (d.mensaje) aviso(d.mensaje);\n    pintarHUD(); pintarPanel();\n  } catch (e) { aviso('⚠️ ' + e.message); }\n}\n\n$('#btnEntrar').onclick = async () => {\n  const nombre = $('#nombre').value.trim() || sesion?.nombre || '';\n  if (nombre.length < 2) return aviso('Escribe tu nombre');\n  try {\n    const d = await api('/api/entrar', { nombre, alianza: $('#alianza').value.trim() });\n    if (d.playerId) { sesion = { playerId: d.playerId, token: d.token, nombre }; localStorage.setItem('cdp-sesion', JSON.stringify(sesion)); }\n    yo = d.jugador; mundo = d.mundo; MISIONES = d.misiones; EDIFICIOS = d.edificios; TROPAS = d.tropas;\n    cam.x = yo.x; cam.y = yo.y;\n    $('#entrar').classList.add('oculto');\n    for (const id of ['#hud', '#juego', '#nav']) $(id).classList.remove('oculto');\n    redimensionar(); pintarHUD(); conectarSSE();\n    aviso(`🏰 Tu fortaleza nació en X:${yo.x} Y:${yo.y}. ¡A construir!`);\n    setInterval(refrescar, 4000);\n  } catch (e) { aviso('⚠️ ' + e.message); }\n};\nif (sesion?.nombre) $('#nombre').value = sesion.nombre;\n\nfunction conectarSSE() {\n  const es = new EventSource('/api/eventos');\n  es.addEventListener('mundo', e => { mundo = JSON.parse(e.data); });\n  es.addEventListener('recoleccion', e => {\n    const r = JSON.parse(e.data);\n    if (yo && r.jugadorId === yo.id) {\n      const p = aPantalla(yo.x, yo.y);\n      const icono = { oro: '🪙', alimento: '🌾', madera: '🪵', piedra: '🪨' }[r.recurso] || '';\n      agregarFlotante(p.x, p.y - 90, `+${r.cantidad} ${icono}`, '#ffe28a');\n      aviso(`✅ Recolección lista: +${r.cantidad} de ${r.recurso}`);\n      refrescar();\n    }\n  });\n  es.addEventListener('batalla', e => {\n    const b = JSON.parse(e.data);\n    aviso(b.gana ? `⚔️ ${b.atacante} venció a ${b.defensor} y se llevó ${b.botin.oro} oro y ${b.botin.alimento} alimento`\n                 : `🛡️ ${b.defensor} repelió el ataque de ${b.atacante}`);\n    refrescar();\n  });\n}\nasync function refrescar() {\n  if (!sesion) return;\n  try { const d = await api('/api/estado'); yo = d.jugador; mundo = d.mundo; pintarHUD(); if ($('#panel').classList.contains('abierto')) pintarPanel(); } catch (_) {}\n}\nfunction pintarHUD() {\n  if (!yo) return;\n  $('#poder').textContent = yo.poder.toLocaleString('es');\n  $('#quien').textContent = `[${yo.alianza}] ${yo.nombre} · Castillo Nv. ${yo.edificios.castillo}/30 · ${yo.aspecto}`;\n  $('#oro').textContent = yo.oro; $('#alimento').textContent = yo.alimento; $('#monedas').textContent = yo.monedas;\n  $('#madera').textContent = yo.madera ?? 0; $('#piedra').textContent = yo.piedra ?? 0;\n  const resto = Math.max(0, yo.escudoHasta - Date.now());\n  $('#escudo').textContent = resto > 0 ? Math.ceil(resto / 60000) + ' min' : 'sin escudo';\n  $('#coords').textContent = vista === 'mapa' ? `Tu fortaleza · X: ${yo.x} · Y: ${yo.y}` : `Interior · X: ${yo.x} · Y: ${yo.y}`;\n}\n\ndocument.querySelectorAll('#nav button').forEach(b => b.onclick = () => {\n  document.querySelectorAll('#nav button').forEach(x => x.classList.remove('activo'));\n  b.classList.add('activo'); vista = b.dataset.vista; modoMover = false;\n  if (vista === 'misiones' || vista === 'inventario') { $('#panel').classList.add('abierto'); pintarPanel(); }\n  else if (vista === 'fortaleza') { $('#panel').classList.add('abierto'); pintarPanel(); }\n  else { $('#panel').classList.remove('abierto'); }\n  pintarHUD();\n});\n\n// ---------- Paneles ----------\nfunction aspecto(n) { return n <= 5 ? 'Humilde' : n <= 10 ? 'Piedra' : n <= 15 ? 'Reforzado' : n <= 20 ? 'Señorial' : n <= 25 ? 'Imponente' : 'Legendario'; }\nfunction costo(tipo, nivel) { return Math.round(EDIFICIOS[tipo].base * Math.pow(1.55, nivel)); }\nfunction progreso(m) {\n  if (m.tipo.startsWith('edificio:') || m.tipo.startsWith('nivel:')) return yo.edificios[m.tipo.split(':')[1]] || 0;\n  if (m.tipo === 'tropas') return yo.stats.tropasEntrenadas;\n  if (m.tipo === 'ataques') return yo.stats.ataques;\n  if (m.tipo === 'victorias') return yo.stats.victorias;\n  if (m.tipo === 'oro') return yo.oro;\n  return 0;\n}\nfunction pintarPanel() {\n  const panel = $('#panel'); if (!yo || !panel.classList.contains('abierto')) return;\n  if (vista === 'fortaleza') {\n    let h = `<button class=\"cerrar\" onclick=\"document.querySelector('#panel').classList.remove('abierto')\">✕</button><h2>🏰 Mi fortaleza</h2>`;\n    h += `<div class=\"fila\"><div>Tropas <b>${Object.values(yo.tropasDetalle).reduce((a, b) => a + b, 0)}/${yo.capacidad}</b><small>Heridos en hospital: ${yo.heridos} · Producción: +${yo.produccion.oro.toFixed(1)} oro/s, +${yo.produccion.alimento.toFixed(1)} alimento/s</small></div></div>`;\n    for (const [tipo, def] of Object.entries(EDIFICIOS)) {\n      const n = yo.edificios[tipo] || 0;\n      const enObra = yo.cola.find(c => c.tipo === 'edificio' && c.edificio === tipo);\n      h += `<div class=\"fila\"><div><b>${def.nombre}</b> Nv. ${n}/30 <small>${n ? aspecto(n) : 'Sin construir'}${enObra ? ' · en obra…' : ''}</small></div>\n        <button ${n >= 30 || enObra ? 'disabled' : ''} onclick=\"construir('${tipo}')\">${n === 0 ? 'Construir' : 'Mejorar'} · ${costo(tipo, n)} 🪙 ${Math.round(costo(tipo, n) * 0.3)} 🪵 ${Math.round(costo(tipo, n) * 0.2)} 🪨</button></div>`;\n    }\n    h += `<h2>⚔️ Entrenar tropas</h2>`;\n    for (const [tipo, def] of Object.entries(TROOPS_SAFE())) {\n      h += `<div class=\"fila\"><div><b>${def.nombre}</b> ×${yo.tropasDetalle[tipo]}<small>Poder ${def.poder} · ${def.oro} oro, ${def.alimento} alimento c/u</small></div>\n        <span><input type=\"number\" id=\"cant-${tipo}\" value=\"5\" min=\"1\" max=\"100\"> <button onclick=\"entrenar('${tipo}')\">Entrenar</button></span></div>`;\n    }\n    const moverOk = yo.edificios.castillo >= 5;\n    h += `<div class=\"fila\"><div><b>Mover fortaleza</b><small>${moverOk ? 'Toca un lugar libre del mapa para trasladarte y entrar en guerra.' : 'Se desbloquea en castillo nivel 5.'}</small></div>\n      <button ${moverOk ? '' : 'disabled'} onclick=\"activarMover()\">Mover</button></div>`;\n    panel.innerHTML = h;\n  } else if (vista === 'misiones') {\n    let h = `<button class=\"cerrar\" onclick=\"document.querySelector('#panel').classList.remove('abierto')\">✕</button><h2>📜 Misiones</h2>`;\n    for (const m of MISIONES) {\n      const p = Math.min(progreso(m), m.meta), hecha = p >= m.meta, reclamada = yo.misionesReclamadas.includes(m.id);\n      h += `<div class=\"fila\"><div>${m.texto}<small>Progreso ${p}/${m.meta} · Recompensa: ${m.monedas} 💎 + «${m.articulo}»</small></div>\n        <button ${!hecha || reclamada ? 'disabled' : ''} onclick=\"reclamar('${m.id}')\">${reclamada ? 'Reclamada' : 'Reclamar'}</button></div>`;\n    }\n    panel.innerHTML = h;\n  } else if (vista === 'inventario') {\n    let h = `<button class=\"cerrar\" onclick=\"document.querySelector('#panel').classList.remove('abierto')\">✕</button><h2>🎒 Artículos</h2>`;\n    if (!yo.articulos.length) h += `<p>Completa misiones para ganar artículos y monedas especiales.</p>`;\n    yo.articulos.forEach(a => {\n      h += `<div class=\"fila\"><div><b>${a}</b><small>Al usarlo: +150 oro, +150 alimento, +100 madera y +80 piedra.</small></div>\n        <button onclick=\"usarArticulo('${a.replace(/'/g, '')}')\">Usar</button></div>`;\n    });\n    panel.innerHTML = h;\n  }\n}\nfunction TROOPS_SAFE() { return TROPAS; }\nwindow.construir = tipo => accion('/api/construir', { edificio: tipo });\nwindow.entrenar = tipo => accion('/api/entrenar', { tropa: tipo, cantidad: Number($('#cant-' + tipo).value) || 1 });\nwindow.reclamar = id => accion('/api/mision', { misionId: id });\nwindow.usarArticulo = a => accion('/api/usar-articulo', { articulo: a });\nwindow.activarMover = () => {\n  modoMover = true; vista = 'mapa';\n  document.querySelectorAll('#nav button').forEach(x => x.classList.toggle('activo', x.dataset.vista === 'mapa'));\n  $('#panel').classList.remove('abierto');\n  aviso('🗺️ Toca un lugar libre del mapa para mover tu fortaleza');\n};\nfunction panelNodo(n) {\n  const panel = $('#panel'); panel.classList.add('abierto');\n  const info = NODO_INFO[n.tipo];\n  const dist = Math.round(Math.hypot(n.x - yo.x, n.y - yo.y));\n  const viaje = Math.round(Math.max(4, Math.min(45, dist / 90)));\n  const cantidad = Math.min(n.cantidad, 90 + yo.edificios.castillo * 12);\n  const ocupado = n.ocupadoHasta > Date.now(), agotado = n.cantidad <= 0;\n  const mias = (mundo.recolecciones || []).filter(r => r.jugadorId === yo.id).length;\n  panel.innerHTML = `<button class=\"cerrar\" onclick=\"document.querySelector('#panel').classList.remove('abierto')\">✕</button>\n    <h2>${info.icono} ${info.nombre}</h2>\n    <div class=\"fila\"><div>Quedan <b>${n.cantidad}</b> de ${info.recurso}<small>Distancia ${dist} · viaje ${viaje}s ida + 14s de trabajo + ${viaje}s regreso · traerás unos ${cantidad} de ${info.recurso}${agotado ? ' · agotado, reaparece pronto' : ''}${ocupado ? ' · otro jugador recolectando' : ''}</small></div></div>\n    <div class=\"fila\"><div>Enviar recolectores<small>Puedes tener hasta 2 recolecciones a la vez (llevas ${mias}).</small></div>\n    <button ${agotado || ocupado || mias >= 2 ? 'disabled' : ''} onclick=\"recolectar('${n.id}')\">${info.icono} Recolectar</button></div>`;\n}\nwindow.recolectar = id => {\n  $('#panel').classList.remove('abierto');\n  accion('/api/recolectar', { nodoId: id }).then(() => refrescar());\n};\nfunction panelRival(j) {\n  const panel = $('#panel'); panel.classList.add('abierto');\n  const escudo = j.escudoHasta > Date.now();\n  panel.innerHTML = `<button class=\"cerrar\" onclick=\"document.querySelector('#panel').classList.remove('abierto')\">✕</button>\n    <h2>🏰 [${j.alianza}] ${j.nombre}</h2>\n    <div class=\"fila\"><div>Castillo Nv. ${j.castillo}/30 · ${j.aspecto}<small>Poder ${j.poder} · Tropas aprox. ${j.tropas} · X:${j.x} Y:${j.y}${escudo ? ' · 🛡️ con escudo' : ''}</small></div></div>\n    <div class=\"fila\"><div>Enviar marcha<small>Se enviará la mitad de cada tipo de tropa. Atacar quita tu escudo.</small></div>\n    <button ${escudo ? 'disabled' : ''} onclick=\"atacar('${j.id}')\">⚔️ Atacar</button></div>`;\n}\nwindow.atacar = id => {\n  const tropas = {};\n  for (const [k, v] of Object.entries(yo.tropasDetalle)) tropas[k] = Math.floor(v / 2);\n  $('#panel').classList.remove('abierto');\n  accion('/api/atacar', { objetivoId: id, tropas });\n};\n\n// ---------- Canvas isométrico ----------\nfunction redimensionar() {\n  const dpr = Math.min(2, devicePixelRatio || 1);\n  lienzo.width = lienzo.clientWidth * dpr; lienzo.height = lienzo.clientHeight * dpr;\n  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);\n}\naddEventListener('resize', redimensionar);\nconst iso = (x, y) => ({ sx: (x - y) * 0.72, sy: (x + y) * 0.36 });\nfunction aPantalla(x, y) {\n  const c = iso(cam.x, cam.y), p = iso(x, y);\n  return { x: lienzo.clientWidth / 2 + (p.sx - c.sx) * cam.zoom, y: lienzo.clientHeight / 2 + (p.sy - c.sy) * cam.zoom };\n}\nfunction dePantalla(sx, sy) {\n  const c = iso(cam.x, cam.y);\n  const px = (sx - lienzo.clientWidth / 2) / cam.zoom + c.sx;\n  const py = (sy - lienzo.clientHeight / 2) / cam.zoom + c.sy;\n  const a = px / 0.72, b = py / 0.36;\n  return { x: (a + b) / 2, y: (b - a) / 2 };\n}\nfunction zona(x) { return x < 1200 ? 'desierto' : x > 2400 ? 'monte' : 'valle'; }\nfunction semilla(n) { let s = n; return () => { s = (s * 16807) % 2147483647; return s / 2147483647; }; }\n// ---------- Gráficos pseudo-3D isométricos (canvas, sin librerías) ----------\n// Luz cálida desde la izquierda: cara izquierda clara, derecha en sombra,\n// techos con profundidad, torres cilíndricas y sombras proyectadas.\nconst MUNDO_W = () => (mundo && mundo.mundo ? mundo.mundo.w : 3600);\nconst MUNDO_H = () => (mundo && mundo.mundo ? mundo.mundo.h : 2700);\nfunction tono(hex, f) {\n  const n = parseInt(hex.slice(1), 16);\n  const r = Math.min(255, Math.round(((n >> 16) & 255) * f));\n  const g = Math.min(255, Math.round(((n >> 8) & 255) * f));\n  const b = Math.min(255, Math.round((n & 255) * f));\n  return `rgb(${r},${g},${b})`;\n}\nfunction poli(puntos, color) {\n  ctx.fillStyle = color; ctx.beginPath();\n  ctx.moveTo(puntos[0][0], puntos[0][1]);\n  for (let i = 1; i < puntos.length; i++) ctx.lineTo(puntos[i][0], puntos[i][1]);\n  ctx.closePath(); ctx.fill();\n}\nfunction sombra(x, y, rx, ry, alfa = 0.3) {\n  ctx.fillStyle = `rgba(20,26,18,${alfa})`;\n  ctx.beginPath(); ctx.ellipse(x + rx * 0.35, y + ry * 0.4, rx, ry, 0, 0, 7); ctx.fill();\n}\n// Caja isométrica con volumen: tapa rombo + cara izquierda clara + derecha oscura.\nfunction cajaIso(cx, cy, w, d, h, color) {\n  poli([[cx - w, cy - h], [cx, cy - h + d], [cx, cy + d], [cx - w, cy]], tono(color, 1.02)); // izquierda\n  poli([[cx + w, cy - h], [cx, cy - h + d], [cx, cy + d], [cx + w, cy]], tono(color, 0.68)); // derecha\n  poli([[cx, cy - h - d], [cx + w, cy - h], [cx, cy - h + d], [cx - w, cy - h]], tono(color, 1.22)); // tapa\n  return cy - h; // altura de la tapa en el centro\n}\n// Techo piramidal isométrico sobre una caja (w,d = semiejes de la tapa).\nfunction techoIso(cx, cyTapa, w, d, alto, color) {\n  const cima = [cx, cyTapa - d - alto];\n  poli([cima, [cx - w, cyTapa], [cx, cyTapa + d]], tono(color, 1.12));\n  poli([cima, [cx, cyTapa + d], [cx + w, cyTapa]], tono(color, 0.66));\n  poli([cima, [cx + w, cyTapa], [cx, cyTapa - d]], tono(color, 0.9));\n  poli([cima, [cx, cyTapa - d], [cx - w, cyTapa]], tono(color, 1.28));\n  // Tejas: líneas siguiendo la pendiente frontal\n  ctx.strokeStyle = 'rgba(0,0,0,.16)'; ctx.lineWidth = Math.max(1, w * 0.03);\n  for (let i = 1; i <= 3; i++) {\n    const f = i / 4;\n    ctx.beginPath();\n    ctx.moveTo(cx - w * (1 - f), cyTapa - alto * f);\n    ctx.lineTo(cx, cyTapa + d * (1 - f) - alto * f);\n    ctx.lineTo(cx + w * (1 - f), cyTapa - alto * f);\n    ctx.stroke();\n  }\n  return cima[1];\n}\nfunction ventana(x, y, s, encendida = true) {\n  ctx.fillStyle = '#241a10';\n  ctx.beginPath(); ctx.roundRect(x - 2.6 * s, y - 4 * s, 5.2 * s, 8 * s, 2.6 * s); ctx.fill();\n  if (encendida) {\n    const parpadeo = 0.75 + 0.25 * Math.sin(Date.now() / 300 + x * 1.7);\n    ctx.fillStyle = `rgba(255,196,64,${parpadeo})`;\n    ctx.beginPath(); ctx.roundRect(x - 1.7 * s, y - 3 * s, 3.4 * s, 6 * s, 1.7 * s); ctx.fill();\n  }\n}\n// Torre cilíndrica con degradado, almenas y cono de techo.\nfunction torreCil(x, y, r, alto, piedra, techo, s, conBandera, colorBandera) {\n  sombra(x, y, r * 1.25, r * 0.42, 0.26);\n  const g = ctx.createLinearGradient(x - r, 0, x + r, 0);\n  g.addColorStop(0, tono(piedra, 1.18)); g.addColorStop(0.45, piedra); g.addColorStop(1, tono(piedra, 0.55));\n  ctx.fillStyle = g;\n  ctx.beginPath();\n  ctx.moveTo(x - r, y); ctx.lineTo(x - r, y - alto);\n  ctx.ellipse(x, y - alto, r, r * 0.38, 0, Math.PI, 0, true);\n  ctx.lineTo(x + r, y);\n  ctx.ellipse(x, y, r, r * 0.38, 0, 0, Math.PI);\n  ctx.closePath(); ctx.fill();\n  // Hiladas de piedra\n  ctx.strokeStyle = 'rgba(0,0,0,.14)'; ctx.lineWidth = Math.max(1, s);\n  for (let i = 1; i <= 3; i++) {\n    const yy = y - alto * i / 4;\n    ctx.beginPath(); ctx.ellipse(x, yy, r, r * 0.38, 0, 0.15, Math.PI - 0.15); ctx.stroke();\n  }\n  ventana(x, y - alto * 0.62, s);\n  ventana(x - r * 0.45, y - alto * 0.34, s * 0.8, false);\n  // Almenas\n  ctx.fillStyle = tono(piedra, 1.1);\n  for (let i = -2; i <= 2; i++) ctx.fillRect(x + i * r * 0.42 - r * 0.14, y - alto - r * 0.34, r * 0.28, r * 0.36);\n  // Cono del techo con luz/sombra\n  const cimaY = y - alto - r * 1.9;\n  poli([[x, cimaY], [x - r * 1.18, y - alto - r * 0.28], [x, y - alto + r * 0.12]], tono(techo, 1.15));\n  poli([[x, cimaY], [x, y - alto + r * 0.12], [x + r * 1.18, y - alto - r * 0.28]], tono(techo, 0.62));\n  if (conBandera) bandera(x, cimaY, s, colorBandera);\n  return cimaY;\n}\nfunction bandera(x, y, s, color) {\n  const t = Date.now() / 1000, ondeo = Math.sin(t * 4 + x * 0.05) * 2.2 * s;\n  ctx.strokeStyle = '#4a3826'; ctx.lineWidth = 1.8 * s;\n  ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, y - 17 * s); ctx.stroke();\n  ctx.fillStyle = color;\n  ctx.beginPath();\n  ctx.moveTo(x, y - 17 * s);\n  ctx.quadraticCurveTo(x + 8 * s, y - 15 * s + ondeo, x + 16 * s, y - 12.5 * s + ondeo);\n  ctx.quadraticCurveTo(x + 8 * s, y - 10 * s + ondeo * 0.5, x, y - 8 * s);\n  ctx.closePath(); ctx.fill();\n  ctx.fillStyle = 'rgba(255,255,255,.25)';\n  ctx.beginPath(); ctx.moveTo(x, y - 17 * s); ctx.lineTo(x + 7 * s, y - 15.4 * s + ondeo * 0.6); ctx.lineTo(x, y - 13 * s); ctx.fill();\n}\nfunction paleta(tramo) {\n  return {\n    piedra: ['#a07a4e', '#9b968c', '#8d929c', '#a8a29a', '#bcae94', '#d3c9ae'][tramo - 1],\n    techo: ['#8a5a34', '#9c4a34', '#7d3b2e', '#5d4a8a', '#c99612', '#2f9db8'][tramo - 1],\n    madera: '#7a5230',\n  };\n}\nfunction humo(x, y, s) {\n  const t = Date.now() / 1000;\n  for (let i = 0; i < 3; i++) {\n    const f = ((t * 0.35 + i / 3) % 1);\n    ctx.fillStyle = `rgba(235,238,242,${0.32 * (1 - f)})`;\n    ctx.beginPath();\n    ctx.arc(x + Math.sin(t + i * 2) * 3 * s + f * 10 * s, y - f * 26 * s, (3 + f * 7) * s, 0, 7);\n    ctx.fill();\n  }\n}\n\nfunction arbol3D(x, y, s, monte) {\n  sombra(x, y, 13 * s, 4.5 * s, 0.28);\n  ctx.fillStyle = '#5d4028';\n  poli([[x - 2.4 * s, y], [x - 1.4 * s, y - 9 * s], [x + 1.4 * s, y - 9 * s], [x + 2.4 * s, y]], '#5d4028');\n  const capas = monte ? 3 : 2;\n  for (let i = 0; i < capas; i++) {\n    const baseY = y - (6 + i * 9) * s, ancho = (15 - i * 3.4) * s, alto = 17 * s;\n    poli([[x, baseY - alto], [x - ancho, baseY], [x, baseY + 3 * s]], i % 2 ? '#35703c' : '#2c6334');\n    poli([[x, baseY - alto], [x, baseY + 3 * s], [x + ancho, baseY]], i % 2 ? '#1f4a28' : '#24552e');\n  }\n}\nfunction montana3D(x, y, s) {\n  sombra(x, y, 34 * s, 10 * s, 0.3);\n  poli([[x, y - 52 * s], [x - 36 * s, y], [x - 6 * s, y]], '#8b98a5');\n  poli([[x, y - 52 * s], [x - 6 * s, y], [x + 14 * s, y]], '#6b7885');\n  poli([[x, y - 52 * s], [x + 14 * s, y], [x + 38 * s, y]], '#4e5a66');\n  poli([[x, y - 52 * s], [x - 10 * s, y - 38 * s], [x - 2 * s, y - 34 * s], [x + 3 * s, y - 40 * s], [x + 11 * s, y - 37 * s]], '#ffffff');\n  poli([[x - 24 * s, y - 20 * s], [x - 36 * s, y], [x - 14 * s, y]], 'rgba(0,0,0,.12)');\n}\nfunction cactus3D(x, y, s) {\n  sombra(x, y, 10 * s, 3.6 * s, 0.26);\n  const g = ctx.createLinearGradient(x - 4 * s, 0, x + 4 * s, 0);\n  g.addColorStop(0, '#4c9950'); g.addColorStop(1, '#265c2e');\n  ctx.fillStyle = g;\n  ctx.beginPath(); ctx.roundRect(x - 3.6 * s, y - 22 * s, 7.2 * s, 22 * s, 3.6 * s); ctx.fill();\n  ctx.beginPath(); ctx.roundRect(x - 10 * s, y - 15 * s, 5 * s, 10 * s, 2.5 * s); ctx.fill();\n  ctx.beginPath(); ctx.roundRect(x + 5.5 * s, y - 18 * s, 5 * s, 12 * s, 2.5 * s); ctx.fill();\n  ctx.fillStyle = '#e86a92'; ctx.beginPath(); ctx.arc(x, y - 23 * s, 2.6 * s, 0, 7); ctx.fill();\n}\nfunction hashCelda(cx, cy) {\n  let n = (cx * 374761393 + cy * 668265263) | 0;\n  n = (n ^ (n >> 13)) * 1274126177;\n  return ((n ^ (n >> 16)) >>> 0) / 4294967295;\n}\nfunction dibujarTerreno() {\n  const W = lienzo.clientWidth, H = lienzo.clientHeight, t = Date.now() / 1000;\n  // Base por zonas según la cámara (desierto oeste, valle centro, monte este)\n  const izq = dePantalla(0, H / 2).x, der = dePantalla(W, H / 2).x;\n  const grad = ctx.createLinearGradient(0, 0, W, 0);\n  const colorEn = x => x < 1200 ? '#dcbc7e' : x > 2400 ? '#55795a' : '#7fae56';\n  grad.addColorStop(0, colorEn(izq)); grad.addColorStop(0.5, colorEn((izq + der) / 2)); grad.addColorStop(1, colorEn(der));\n  ctx.fillStyle = grad; ctx.fillRect(0, 0, W, H);\n  // Relieve: manchas de luz/sombra y retícula isométrica sutil del mundo\n  const esquinas = [dePantalla(0, 0), dePantalla(W, 0), dePantalla(0, H), dePantalla(W, H)];\n  const minX = Math.max(0, Math.min(...esquinas.map(e => e.x)) - 160), maxX = Math.min(MUNDO_W(), Math.max(...esquinas.map(e => e.x)) + 160);\n  const minY = Math.max(0, Math.min(...esquinas.map(e => e.y)) - 160), maxY = Math.min(MUNDO_H(), Math.max(...esquinas.map(e => e.y)) + 160);\n  const paso = 150;\n  for (let gx = Math.floor(minX / paso); gx <= maxX / paso; gx++) {\n    for (let gy = Math.floor(minY / paso); gy <= maxY / paso; gy++) {\n      const p = aPantalla(gx * paso + paso / 2, gy * paso + paso / 2);\n      if (p.x < -160 || p.y < -120 || p.x > W + 160 || p.y > H + 120) continue;\n      const s = cam.zoom, r = hashCelda(gx, gy);\n      if ((gx + gy) % 2 === 0) {\n        ctx.fillStyle = 'rgba(255,255,255,.045)';\n        poli([[p.x, p.y - 54 * s], [p.x + 108 * s, p.y], [p.x, p.y + 54 * s], [p.x - 108 * s, p.y]], 'rgba(255,255,255,.045)');\n      }\n      if (r > 0.72) { // loma con luz y sombra\n        ctx.fillStyle = 'rgba(255,250,220,.10)';\n        ctx.beginPath(); ctx.ellipse(p.x - 18 * s, p.y - 8 * s, 62 * s, 20 * s, -0.25, 0, 7); ctx.fill();\n        ctx.fillStyle = 'rgba(30,50,25,.12)';\n        ctx.beginPath(); ctx.ellipse(p.x + 26 * s, p.y + 10 * s, 58 * s, 18 * s, -0.25, 0, 7); ctx.fill();\n      }\n    }\n  }\n  // Decoración con volumen, generada por celdas visibles (rendimiento móvil)\n  const items = [];\n  const celda = 120;\n  for (let gx = Math.floor(minX / celda); gx <= maxX / celda; gx++) {\n    for (let gy = Math.floor(minY / celda); gy <= maxY / celda; gy++) {\n      const r = hashCelda(gx * 3 + 11, gy * 7 + 5);\n      if (r < 0.42) continue;\n      const x = gx * celda + 20 + hashCelda(gx, gy + 99) * 80;\n      const y = gy * celda + 20 + hashCelda(gx + 77, gy) * 80;\n      const p = aPantalla(x, y);\n      if (p.x < -90 || p.y < -110 || p.x > W + 90 || p.y > H + 60) continue;\n      items.push({ x, y, p, r });\n    }\n  }\n  items.sort((a, b) => a.p.y - b.p.y);\n  for (const it of items) {\n    const s = cam.zoom * (0.85 + it.r * 0.5), z = zona(it.x);\n    if (z === 'desierto') {\n      // Duna con cresta iluminada y cara en sombra\n      poli([[it.p.x - 42 * s, it.p.y], [it.p.x - 6 * s, it.p.y - 13 * s], [it.p.x + 20 * s, it.p.y]], 'rgba(238,205,140,.85)');\n      poli([[it.p.x - 6 * s, it.p.y - 13 * s], [it.p.x + 46 * s, it.p.y], [it.p.x + 20 * s, it.p.y]], 'rgba(178,138,74,.8)');\n      if (it.r > 0.68) cactus3D(it.p.x + 14 * s, it.p.y + 2 * s, s);\n    } else if (z === 'monte' && it.r > 0.8) montana3D(it.p.x, it.p.y, s);\n    else arbol3D(it.p.x, it.p.y, s, z === 'monte');\n  }\n  // Sombras de nubes a la deriva + pájaros\n  for (let i = 0; i < 4; i++) {\n    const nx = ((t * 14 + i * 340) % (W + 420)) - 210, ny = 60 + i * 130 + Math.sin(t * 0.3 + i) * 16;\n    ctx.fillStyle = 'rgba(25,40,30,.13)';\n    ctx.beginPath(); ctx.ellipse(nx, ny, 95, 26, 0, 0, 7); ctx.fill();\n    ctx.beginPath(); ctx.ellipse(nx + 55, ny + 10, 65, 20, 0, 0, 7); ctx.fill();\n  }\n  ctx.strokeStyle = 'rgba(30,40,60,.65)'; ctx.lineWidth = 1.8;\n  for (let i = 0; i < 4; i++) {\n    const bx = ((t * 26 + i * 260) % (W + 160)) - 80, by = 54 + i * 34 + Math.sin(t * 2 + i * 2) * 6;\n    const ala = Math.sin(t * 9 + i * 1.7) * 4;\n    ctx.beginPath();\n    ctx.moveTo(bx - 8, by - ala); ctx.quadraticCurveTo(bx - 2, by + 2, bx, by);\n    ctx.quadraticCurveTo(bx + 2, by + 2, bx + 8, by - ala); ctx.stroke();\n  }\n  // Etiquetas de zona\n  ctx.font = '700 13px system-ui'; ctx.textAlign = 'center';\n  for (const [txt, x] of [['🏜️ DESIERTO', 600], ['🌾 VALLE', 1800], ['🏔️ MONTE', 3000]]) {\n    const p = aPantalla(x, 150);\n    if (p.x < -80 || p.x > W + 80 || p.y < 0 || p.y > H) continue;\n    ctx.fillStyle = 'rgba(20,26,44,.65)';\n    const w = ctx.measureText(txt).width + 18;\n    ctx.beginPath(); ctx.roundRect(p.x - w / 2, p.y - 13, w, 24, 12); ctx.fill();\n    ctx.fillStyle = '#ffe9a8'; ctx.fillText(txt, p.x, p.y + 4);\n  }\n}\n\nfunction dibujarCastillo(p, escala, nivel, esMio) {\n  const s = escala, tramo = Math.ceil(Math.max(1, nivel) / 5);\n  const { piedra, techo } = paleta(tramo);\n  const crece = 0.78 + tramo * 0.1;\n  ctx.save(); ctx.translate(p.x, p.y);\n  sombra(0, 14 * s, 58 * s, 17 * s, 0.34);\n  // Plataforma de piedra con grosor (extrusión isométrica)\n  cajaIso(0, 16 * s, 54 * s, 27 * s, 10 * s, '#8a7a5c');\n  // Muralla frontal con grosor y almenas\n  const muro = tramo === 1 ? '#8a6a42' : piedra;\n  poli([[-48 * s, -2 * s], [0, 22 * s], [0, 34 * s], [-48 * s, 10 * s]], tono(muro, 1.0));\n  poli([[48 * s, -2 * s], [0, 22 * s], [0, 34 * s], [48 * s, 10 * s]], tono(muro, 0.66));\n  ctx.fillStyle = tono(muro, 1.18);\n  for (let i = 0; i <= 6; i++) {\n    const f = i / 6;\n    ctx.fillRect((-48 + 48 * f) * s - 2.6 * s, (-2 + 24 * f) * s - 6 * s, 5.2 * s, 6 * s);\n    ctx.fillRect((48 - 48 * f) * s - 2.6 * s, (-2 + 24 * f) * s - 6 * s, 5.2 * s, 6 * s);\n  }\n  // Torres de esquina cilíndricas\n  torreCil(-34 * s, 2 * s, 11 * s, 46 * s * crece, piedra, techo, s, tramo >= 3, esMio ? '#2e7fd9' : '#c0392b');\n  torreCil(34 * s, 2 * s, 11 * s, 46 * s * crece, piedra, techo, s, tramo >= 3, esMio ? '#2e7fd9' : '#c0392b');\n  // Torre del homenaje: caja 3D + techo piramidal\n  const tapaY = cajaIso(0, 12 * s, 24 * s, 13 * s, 58 * s * crece, piedra);\n  // Hiladas y ventanas en las caras\n  ctx.strokeStyle = 'rgba(0,0,0,.13)'; ctx.lineWidth = Math.max(1, s);\n  for (let i = 1; i <= 3; i++) {\n    const yy = 12 * s - 58 * s * crece * i / 4;\n    ctx.beginPath(); ctx.moveTo(-24 * s, yy - 6 * s); ctx.lineTo(0, yy + 7 * s); ctx.lineTo(24 * s, yy - 6 * s); ctx.stroke();\n  }\n  ventana(-11 * s, tapaY + 22 * s, s); ventana(11 * s, tapaY + 22 * s, s);\n  ventana(0, tapaY + 34 * s, s * 1.1);\n  const cimaY = techoIso(0, tapaY, 27 * s, 15 * s, 26 * s * crece, techo);\n  if (tramo >= 4) { // torretas laterales señoriales\n    torreCil(-17 * s, 10 * s, 7.5 * s, 40 * s * crece, piedra, techo, s * 0.8, false, '#888');\n    torreCil(17 * s, 10 * s, 7.5 * s, 40 * s * crece, piedra, techo, s * 0.8, false, '#888');\n  }\n  // Puerta con arco y rastrillo sobre la muralla frontal\n  ctx.fillStyle = '#241a10';\n  ctx.beginPath(); ctx.roundRect(-7 * s, 12 * s, 14 * s, 20 * s, [7 * s, 7 * s, 0, 0]); ctx.fill();\n  ctx.strokeStyle = 'rgba(200,200,210,.55)'; ctx.lineWidth = 1.4 * s;\n  for (let i = -2; i <= 2; i++) { ctx.beginPath(); ctx.moveTo(i * 3 * s, 15 * s); ctx.lineTo(i * 3 * s, 31 * s); ctx.stroke(); }\n  ctx.strokeStyle = tono(muro, 1.3); ctx.lineWidth = 2.4 * s;\n  ctx.beginPath(); ctx.arc(0, 19 * s, 8.4 * s, Math.PI, 0); ctx.stroke();\n  // Antorchas junto a la puerta\n  for (const dx of [-13, 13]) {\n    const flama = 1 + Math.sin(Date.now() / 90 + dx) * 0.25;\n    const fg = ctx.createRadialGradient(dx * s, 16 * s, 1, dx * s, 16 * s, 11 * s);\n    fg.addColorStop(0, 'rgba(255,190,70,.85)'); fg.addColorStop(1, 'rgba(255,120,30,0)');\n    ctx.fillStyle = fg; ctx.beginPath(); ctx.arc(dx * s, 16 * s, 11 * s * flama, 0, 7); ctx.fill();\n    ctx.fillStyle = '#ffcf5e'; ctx.beginPath(); ctx.ellipse(dx * s, 15 * s, 2.2 * s, 4 * s * flama, 0, 0, 7); ctx.fill();\n  }\n  humo(15 * s, tapaY - 8 * s, s * 0.8);\n  bandera(0, cimaY, s * 1.15, esMio ? '#2e7fd9' : '#c0392b');\n  if (tramo >= 5) { // orbe dorado / cristal legendario con brillo\n    const oy = cimaY - 26 * s, pulso = 1 + Math.sin(Date.now() / 420) * 0.12;\n    const og = ctx.createRadialGradient(0, oy, 1, 0, oy, 15 * s * pulso);\n    og.addColorStop(0, tramo === 6 ? 'rgba(190,245,255,.95)' : 'rgba(255,230,150,.95)');\n    og.addColorStop(1, 'rgba(255,200,60,0)');\n    ctx.fillStyle = og; ctx.beginPath(); ctx.arc(0, oy, 15 * s * pulso, 0, 7); ctx.fill();\n    ctx.fillStyle = tramo === 6 ? '#8fe8ff' : '#e8b93c';\n    ctx.beginPath(); ctx.arc(0, oy, 4.6 * s, 0, 7); ctx.fill();\n  }\n  ctx.restore();\n}\nfunction cupulaEscudo(p, s, grande) {\n  const r = (grande ? 250 : 64) * s, cy = p.y - (grande ? 26 : 24) * s;\n  const g = ctx.createRadialGradient(p.x - r * 0.35, cy - r * 0.45, r * 0.1, p.x, cy, r);\n  g.addColorStop(0, 'rgba(200,240,255,.28)');\n  g.addColorStop(0.55, 'rgba(80,180,255,.13)');\n  g.addColorStop(0.88, 'rgba(50,150,255,.30)');\n  g.addColorStop(1, 'rgba(120,215,255,.55)');\n  ctx.fillStyle = g;\n  ctx.beginPath(); ctx.ellipse(p.x, cy, r, r * 0.84, 0, 0, 7); ctx.fill();\n  ctx.strokeStyle = 'rgba(160,230,255,.95)'; ctx.lineWidth = 2;\n  ctx.beginPath(); ctx.ellipse(p.x, cy, r, r * 0.84, 0, 0, 7); ctx.stroke();\n  // Reflejo especular y facetas\n  ctx.strokeStyle = 'rgba(255,255,255,.75)'; ctx.lineWidth = 3 * s; ctx.lineCap = 'round';\n  ctx.beginPath(); ctx.ellipse(p.x, cy, r * 0.82, r * 0.68, 0, Math.PI * 1.08, Math.PI * 1.45); ctx.stroke();\n  ctx.strokeStyle = 'rgba(170,230,255,.28)'; ctx.lineWidth = 1.2;\n  for (const f of [0.45, 0.7]) { ctx.beginPath(); ctx.ellipse(p.x, cy, r * f, r * f * 0.84, 0, 0, 7); ctx.stroke(); }\n  ctx.beginPath(); ctx.ellipse(p.x, cy + r * 0.8, r * 0.96, r * 0.16, 0, 0, Math.PI); ctx.stroke();\n}\n\n// ---------- Nodos de recursos con animación de recolección ----------\nconst NODO_INFO = {\n  mina_oro: { nombre: 'Mina de oro', recurso: 'oro', icono: '🪙', herramienta: 'pico' },\n  mina_piedra: { nombre: 'Cantera de piedra', recurso: 'piedra', icono: '🪨', herramienta: 'pico' },\n  parcela: { nombre: 'Parcela de cultivo', recurso: 'alimento', icono: '🌾', herramienta: 'hoz' },\n  bosque: { nombre: 'Bosque maderero', recurso: 'madera', icono: '🪵', herramienta: 'hacha' },\n};\nlet flotantes = []; // números flotantes +recurso (limitados)\nfunction agregarFlotante(x, y, texto, color) {\n  flotantes.push({ x, y, texto, color, nace: Date.now() });\n  if (flotantes.length > 14) flotantes.shift();\n}\nfunction particulas(x, y, s, color, n = 5) {\n  const t = Date.now() / 1000;\n  for (let i = 0; i < n; i++) {\n    const f = ((t * 1.4 + i / n) % 1);\n    ctx.fillStyle = color.replace('A', String(0.75 * (1 - f)));\n    ctx.beginPath();\n    ctx.arc(x + Math.sin(i * 2.4 + t * 3) * 12 * s * f, y - f * 26 * s, (1.6 + f * 2) * s, 0, 7);\n    ctx.fill();\n  }\n}\nfunction trabajador(x, y, s, herramienta) {\n  const t = Date.now() / 1000, golpe = Math.sin(t * 7);\n  sombra(x, y, 8 * s, 3 * s, 0.3);\n  ctx.fillStyle = '#3a4a6b'; // piernas\n  poli([[x - 3.4 * s, y], [x - 1 * s, y - 8 * s], [x + 1.6 * s, y - 8 * s], [x + 3.6 * s, y]], '#3a4a6b');\n  ctx.fillStyle = '#a8542e'; // torso inclinado al golpear\n  ctx.save(); ctx.translate(x, y - 8 * s); ctx.rotate(golpe * 0.16);\n  ctx.beginPath(); ctx.roundRect(-3.6 * s, -9 * s, 7.2 * s, 10 * s, 3 * s); ctx.fill();\n  ctx.fillStyle = '#e8b98a'; ctx.beginPath(); ctx.arc(0, -12 * s, 3.6 * s, 0, 7); ctx.fill();\n  ctx.fillStyle = '#c9a227'; ctx.beginPath(); ctx.ellipse(0, -14.4 * s, 5 * s, 1.8 * s, 0, 0, 7); ctx.fill(); // sombrero\n  // Brazo + herramienta oscilando\n  const ang = -0.7 + golpe * 0.85;\n  const hx = Math.cos(ang) * 11 * s, hy = -7 * s + Math.sin(ang) * 11 * s;\n  ctx.strokeStyle = '#e8b98a'; ctx.lineWidth = 2.6 * s; ctx.lineCap = 'round';\n  ctx.beginPath(); ctx.moveTo(2 * s, -7 * s); ctx.lineTo(hx, hy); ctx.stroke();\n  ctx.strokeStyle = '#6e4a26'; ctx.lineWidth = 2.2 * s;\n  ctx.beginPath(); ctx.moveTo(hx - Math.cos(ang) * 4 * s, hy - Math.sin(ang) * 4 * s);\n  ctx.lineTo(hx + Math.cos(ang) * 7 * s, hy + Math.sin(ang) * 7 * s); ctx.stroke();\n  ctx.strokeStyle = '#c8ccd4'; ctx.lineWidth = 2.8 * s;\n  const px = hx + Math.cos(ang) * 7 * s, py = hy + Math.sin(ang) * 7 * s;\n  ctx.beginPath();\n  if (herramienta === 'hacha') { ctx.moveTo(px, py - 5 * s); ctx.lineTo(px + 5 * s, py + 2 * s); }\n  else if (herramienta === 'hoz') { ctx.arc(px, py, 5 * s, ang, ang + 2.2); }\n  else { ctx.moveTo(px - 6 * s, py - 3 * s); ctx.quadraticCurveTo(px, py + 3 * s, px + 6 * s, py - 3 * s); }\n  ctx.stroke();\n  ctx.restore();\n}\nfunction dibujarNodo(n, p, s) {\n  const info = NODO_INFO[n.tipo], agotado = n.cantidad <= 0;\n  const reco = (mundo.recolecciones || []).find(r => r.nodoId === n.id);\n  const trabajando = reco && Date.now() >= reco.llegada && Date.now() <= reco.finTrabajo;\n  ctx.save(); if (agotado) ctx.globalAlpha = 0.45;\n  sombra(p.x, p.y + 8 * s, 42 * s, 13 * s, 0.3);\n  if (n.tipo === 'bosque') {\n    arbol3D(p.x - 20 * s, p.y + 4 * s, s * 1.25, false);\n    arbol3D(p.x + 18 * s, p.y + 6 * s, s * 1.05, false);\n    arbol3D(p.x, p.y - 8 * s, s * 1.45, false);\n    // Troncos cortados\n    for (const dx of [-30, 28]) {\n      ctx.fillStyle = '#8a6238'; ctx.beginPath(); ctx.ellipse(p.x + dx * s, p.y + 12 * s, 8 * s, 3.4 * s, 0, 0, 7); ctx.fill();\n      ctx.fillStyle = '#d9b878'; ctx.beginPath(); ctx.ellipse(p.x + dx * s, p.y + 10 * s, 8 * s, 3.4 * s, 0, 0, 7); ctx.fill();\n    }\n  } else if (n.tipo === 'parcela') {\n    // Parcela isométrica con surcos y cultivo ondeando\n    poli([[p.x, p.y - 26 * s], [p.x + 52 * s, p.y], [p.x, p.y + 26 * s], [p.x - 52 * s, p.y]], '#8a6238');\n    poli([[p.x, p.y - 22 * s], [p.x + 46 * s, p.y], [p.x, p.y + 22 * s], [p.x - 46 * s, p.y]], '#a87c44');\n    const t = Date.now() / 1000;\n    for (let fila = -2; fila <= 2; fila++) {\n      for (let i = -3; i <= 3; i++) {\n        const cxp = p.x + i * 12 * s + fila * 6 * s, cyp = p.y + fila * 7 * s - Math.abs(i) * 1.6 * s;\n        const ondeo = Math.sin(t * 2.4 + i + fila * 2) * 1.8 * s;\n        ctx.strokeStyle = '#d9a83c'; ctx.lineWidth = 2 * s; ctx.lineCap = 'round';\n        ctx.beginPath(); ctx.moveTo(cxp, cyp); ctx.quadraticCurveTo(cxp + ondeo, cyp - 8 * s, cxp + ondeo * 1.6, cyp - 13 * s); ctx.stroke();\n        ctx.fillStyle = '#f2c14e'; ctx.beginPath(); ctx.ellipse(cxp + ondeo * 1.6, cyp - 14 * s, 2.4 * s, 4 * s, ondeo * 0.1, 0, 7); ctx.fill();\n      }\n    }\n  } else { // minas: montículo rocoso 3D con bocamina\n    const roca = n.tipo === 'mina_oro' ? '#7d7468' : '#7d858f';\n    poli([[p.x, p.y - 44 * s], [p.x - 44 * s, p.y + 10 * s], [p.x - 8 * s, p.y + 14 * s]], tono(roca, 1.15));\n    poli([[p.x, p.y - 44 * s], [p.x - 8 * s, p.y + 14 * s], [p.x + 18 * s, p.y + 14 * s]], tono(roca, 0.85));\n    poli([[p.x, p.y - 44 * s], [p.x + 18 * s, p.y + 14 * s], [p.x + 46 * s, p.y + 10 * s]], tono(roca, 0.6));\n    // Bocamina con arco de madera\n    ctx.fillStyle = '#17110b';\n    ctx.beginPath(); ctx.roundRect(p.x - 11 * s, p.y - 12 * s, 22 * s, 24 * s, [11 * s, 11 * s, 0, 0]); ctx.fill();\n    ctx.strokeStyle = '#6e4a26'; ctx.lineWidth = 4 * s;\n    ctx.beginPath(); ctx.moveTo(p.x - 13 * s, p.y + 12 * s); ctx.lineTo(p.x - 13 * s, p.y - 8 * s);\n    ctx.lineTo(p.x + 13 * s, p.y - 8 * s); ctx.lineTo(p.x + 13 * s, p.y + 12 * s); ctx.stroke();\n    // Vetas brillantes / cristales\n    const brillo = 0.6 + 0.4 * Math.sin(Date.now() / 380 + p.x);\n    ctx.fillStyle = n.tipo === 'mina_oro' ? `rgba(255,205,60,${brillo})` : `rgba(190,225,255,${brillo})`;\n    for (const [dx, dy] of [[-26, -14], [24, -20], [-16, 2], [30, -2]]) {\n      ctx.beginPath();\n      ctx.moveTo(p.x + dx * s, p.y + dy * s - 6 * s); ctx.lineTo(p.x + (dx + 4) * s, p.y + dy * s);\n      ctx.lineTo(p.x + dx * s, p.y + dy * s + 5 * s); ctx.lineTo(p.x + (dx - 4) * s, p.y + dy * s);\n      ctx.closePath(); ctx.fill();\n    }\n    // Carretilla con mineral\n    ctx.fillStyle = '#6e4a26'; ctx.beginPath(); ctx.roundRect(p.x + 20 * s, p.y + 10 * s, 17 * s, 8 * s, 2 * s); ctx.fill();\n    ctx.fillStyle = '#2c2118'; ctx.beginPath(); ctx.arc(p.x + 28 * s, p.y + 20 * s, 4 * s, 0, 7); ctx.fill();\n    ctx.fillStyle = n.tipo === 'mina_oro' ? '#f2c14e' : '#aeb8c2';\n    ctx.beginPath(); ctx.ellipse(p.x + 28 * s, p.y + 10 * s, 8 * s, 4 * s, 0, 0, 7); ctx.fill();\n  }\n  ctx.restore();\n  if (trabajando) {\n    trabajador(p.x + 16 * s, p.y + 14 * s, s, info.herramienta);\n    const colorP = n.tipo === 'bosque' ? 'rgba(120,200,90,A)' : n.tipo === 'parcela' ? 'rgba(242,193,78,A)' : 'rgba(255,220,120,A)';\n    particulas(p.x + 24 * s, p.y + 2 * s, s, colorP, 5);\n    // Barra de progreso del trabajo\n    const f = Math.min(1, (Date.now() - reco.llegada) / Math.max(1, reco.finTrabajo - reco.llegada));\n    ctx.fillStyle = 'rgba(10,16,32,.8)'; ctx.beginPath(); ctx.roundRect(p.x - 26 * s, p.y - 58 * s, 52 * s, 8 * s, 4 * s); ctx.fill();\n    ctx.fillStyle = '#57c84e'; ctx.beginPath(); ctx.roundRect(p.x - 24 * s, p.y - 56 * s, 48 * s * f, 4 * s, 2 * s); ctx.fill();\n  }\n  // Etiqueta del nodo con cantidad\n  const etiqueta = agotado ? `${info.icono} Agotado` : `${info.icono} ${n.cantidad}`;\n  ctx.font = '700 11px system-ui'; ctx.textAlign = 'center';\n  const w = ctx.measureText(etiqueta).width + 14;\n  ctx.fillStyle = 'rgba(16,24,46,.88)';\n  ctx.beginPath(); ctx.roundRect(p.x - w / 2, p.y + 22 * s, w, 18, 9); ctx.fill();\n  ctx.fillStyle = '#ffe9a8'; ctx.fillText(etiqueta, p.x, p.y + 35 * s);\n}\nfunction dibujarCarreta(x, y, s, icono) {\n  sombra(x, y + 4 * s, 16 * s, 5 * s, 0.3);\n  const rebote = Math.abs(Math.sin(Date.now() / 140)) * 2 * s;\n  ctx.fillStyle = '#7a5230';\n  ctx.beginPath(); ctx.roundRect(x - 13 * s, y - 10 * s - rebote, 26 * s, 11 * s, 3 * s); ctx.fill();\n  ctx.fillStyle = '#5d4028';\n  ctx.beginPath(); ctx.arc(x - 8 * s, y + 2 * s, 4.6 * s, 0, 7); ctx.fill();\n  ctx.beginPath(); ctx.arc(x + 8 * s, y + 2 * s, 4.6 * s, 0, 7); ctx.fill();\n  ctx.font = `${15 * s}px system-ui`; ctx.textAlign = 'center';\n  ctx.fillText(icono, x, y - 12 * s - rebote);\n}\n\nfunction dibujarMapa() {\n  dibujarTerreno();\n  if (!mundo) return;\n  const W = lienzo.clientWidth, H = lienzo.clientHeight;\n  const porId = Object.fromEntries(mundo.jugadores.map(j => [j.id, j]));\n  const nodoPorId = Object.fromEntries((mundo.nodos || []).map(n => [n.id, n]));\n  // Nodos de recursos visibles, ordenados por profundidad\n  const nodosVis = (mundo.nodos || [])\n    .map(n => ({ n, p: aPantalla(n.x, n.y) }))\n    .filter(o => o.p.x > -110 && o.p.y > -130 && o.p.x < W + 110 && o.p.y < H + 80)\n    .sort((a, b) => a.p.y - b.p.y);\n  for (const { n, p } of nodosVis) dibujarNodo(n, p, cam.zoom);\n  // Recolecciones: carreta ida / trabajo / regreso\n  for (const r of mundo.recolecciones || []) {\n    const j = porId[r.jugadorId], n = nodoPorId[r.nodoId];\n    if (!j || !n) continue;\n    const pa = aPantalla(j.x, j.y), pb = aPantalla(n.x, n.y), t = Date.now();\n    ctx.strokeStyle = 'rgba(255,215,110,.75)'; ctx.lineWidth = 2; ctx.setLineDash([5, 7]);\n    ctx.beginPath(); ctx.moveTo(pa.x, pa.y + 10); ctx.lineTo(pb.x, pb.y + 10); ctx.stroke(); ctx.setLineDash([]);\n    let f = null;\n    if (t < r.llegada) f = (t - r.inicio) / Math.max(1, r.llegada - r.inicio);\n    else if (t > r.finTrabajo) f = 1 - (t - r.finTrabajo) / Math.max(1, r.regreso - r.finTrabajo);\n    if (f !== null) {\n      const x = pa.x + (pb.x - pa.x) * Math.min(1, Math.max(0, f));\n      const y = pa.y + (pb.y - pa.y) * Math.min(1, Math.max(0, f)) + 12;\n      dibujarCarreta(x, y, cam.zoom, NODO_INFO[n.tipo].icono);\n    }\n  }\n  // Marchas de ataque\n  for (const m of mundo.marchas) {\n    const a = porId[m.de], b = porId[m.para]; if (!a || !b) continue;\n    const pa = aPantalla(a.x, a.y), pb = aPantalla(b.x, b.y);\n    ctx.strokeStyle = 'rgba(60,220,120,.9)'; ctx.lineWidth = 2.5; ctx.setLineDash([7, 6]);\n    ctx.beginPath(); ctx.moveTo(pa.x, pa.y); ctx.lineTo(pb.x, pb.y); ctx.stroke(); ctx.setLineDash([]);\n    const f = Math.min(1, Math.max(0, (Date.now() - m.inicio) / (m.llegada - m.inicio)));\n    const x = pa.x + (pb.x - pa.x) * f, y = pa.y + (pb.y - pa.y) * f;\n    sombra(x, y + 6, 14, 5, 0.3);\n    ctx.font = '18px system-ui'; ctx.textAlign = 'center';\n    ctx.fillText('⚔️', x, y - 8 - Math.abs(Math.sin(Date.now() / 180)) * 3);\n    ctx.font = '700 11px system-ui'; ctx.fillStyle = '#fff';\n    ctx.fillText(Math.ceil((m.llegada - Date.now()) / 1000) + 's', x, y + 14);\n  }\n  const orden = [...mundo.jugadores].sort((a, b) => a.y - b.y);\n  for (const j of orden) {\n    const p = aPantalla(j.x, j.y), esMio = yo && j.id === yo.id;\n    if (p.x < -130 || p.y < -180 || p.x > W + 130 || p.y > H + 90) continue;\n    const s = cam.zoom * (0.95 + Math.ceil(j.castillo / 5) * 0.07);\n    dibujarCastillo(p, s, j.castillo, esMio);\n    if (j.escudoHasta > Date.now()) {\n      cupulaEscudo(p, s, false);\n      ctx.font = '700 11px system-ui'; ctx.fillStyle = '#bfe9ff'; ctx.textAlign = 'center';\n      ctx.fillText('🛡️ ' + Math.ceil((j.escudoHasta - Date.now()) / 60000) + ' min', p.x, p.y - 96 * s);\n    }\n    ctx.font = `${20 * s}px system-ui`; ctx.textAlign = 'center';\n    ctx.fillText(esMio ? '👑' : '🦁', p.x, p.y - 82 * s);\n    const etiqueta = `[${j.alianza}] ${j.nombre} · Nv.${j.castillo}`;\n    ctx.font = '700 12px system-ui';\n    const w = ctx.measureText(etiqueta).width + 16;\n    ctx.fillStyle = esMio ? 'rgba(24,80,150,.92)' : 'rgba(90,26,26,.92)';\n    ctx.beginPath(); ctx.roundRect(p.x - w / 2, p.y + 34 * s, w, 20, 10); ctx.fill();\n    ctx.fillStyle = '#fff'; ctx.fillText(etiqueta, p.x, p.y + 48 * s);\n  }\n  // Números flotantes de recursos\n  flotantes = flotantes.filter(f => Date.now() - f.nace < 2400);\n  for (const f of flotantes) {\n    const edad = (Date.now() - f.nace) / 2400;\n    ctx.globalAlpha = 1 - edad;\n    ctx.font = '800 17px system-ui'; ctx.textAlign = 'center';\n    ctx.fillStyle = f.color;\n    ctx.strokeStyle = 'rgba(10,16,32,.8)'; ctx.lineWidth = 3;\n    const yy = f.y - edad * 52;\n    ctx.strokeText(f.texto, f.x, yy); ctx.fillText(f.texto, f.x, yy);\n    ctx.globalAlpha = 1;\n  }\n  dibujarMinimapa();\n  if (modoMover) {\n    ctx.fillStyle = 'rgba(10,16,32,.75)'; ctx.fillRect(0, 0, W, 34);\n    ctx.fillStyle = '#ffe9a8'; ctx.font = '700 14px system-ui'; ctx.textAlign = 'center';\n    ctx.fillText('🗺️ Toca un lugar libre para mover tu fortaleza', W / 2, 22);\n  }\n}\nconst MINIMAPA = { w: 118, h: 88, margen: 10 };\nfunction dibujarMinimapa() {\n  const W = lienzo.clientWidth, x0 = W - MINIMAPA.w - MINIMAPA.margen, y0 = MINIMAPA.margen;\n  ctx.save();\n  ctx.fillStyle = 'rgba(13,20,40,.88)';\n  ctx.beginPath(); ctx.roundRect(x0 - 3, y0 - 3, MINIMAPA.w + 6, MINIMAPA.h + 6, 10); ctx.fill();\n  ctx.strokeStyle = '#c9a227'; ctx.lineWidth = 1.4; ctx.stroke();\n  const tercio = MINIMAPA.w / 3;\n  ctx.fillStyle = '#dcbc7e'; ctx.fillRect(x0, y0, tercio, MINIMAPA.h);\n  ctx.fillStyle = '#7fae56'; ctx.fillRect(x0 + tercio, y0, tercio, MINIMAPA.h);\n  ctx.fillStyle = '#55795a'; ctx.fillRect(x0 + tercio * 2, y0, tercio, MINIMAPA.h);\n  const px = wx => x0 + wx / MUNDO_W() * MINIMAPA.w;\n  const py = wy => y0 + wy / MUNDO_H() * MINIMAPA.h;\n  for (const n of mundo.nodos || []) {\n    ctx.fillStyle = n.tipo === 'mina_oro' ? '#f2c14e' : n.tipo === 'bosque' ? '#2c6334' : n.tipo === 'parcela' ? '#ffe28a' : '#cfd6de';\n    ctx.beginPath(); ctx.arc(px(n.x), py(n.y), 1.8, 0, 7); ctx.fill();\n  }\n  for (const j of mundo.jugadores) {\n    ctx.fillStyle = yo && j.id === yo.id ? '#2e7fd9' : '#c0392b';\n    ctx.beginPath(); ctx.arc(px(j.x), py(j.y), yo && j.id === yo.id ? 4 : 3, 0, 7); ctx.fill();\n    ctx.strokeStyle = '#fff'; ctx.lineWidth = 1; ctx.stroke();\n  }\n  ctx.strokeStyle = 'rgba(255,255,255,.85)'; ctx.lineWidth = 1.4;\n  ctx.strokeRect(px(cam.x) - 13, py(cam.y) - 10, 26, 20);\n  ctx.restore();\n}\n\n// ---------- Interior de la fortaleza en 3D ----------\nconst PARCELAS = [\n  ['castillo', 0, -120, '🏰'], ['cuartel', -150, -30, '⚔️'], ['mina', 150, -30, '⛏️'],\n  ['granja', -110, 70, '🌾'], ['hospital', 110, 70, '🏥'], ['casa', 0, 120, '🏠'],\n];\nfunction dibujarEdificio(tipo, x, y, s, nivel) {\n  const tramo = Math.ceil(Math.max(1, nivel) / 5), { piedra, techo, madera } = paleta(tramo);\n  const crece = 0.8 + tramo * 0.09;\n  sombra(x, y + 10 * s, 44 * s, 13 * s, 0.32);\n  if (tipo === 'granja') {\n    poli([[x, y - 20 * s], [x + 50 * s, y + 4 * s], [x, y + 28 * s], [x - 50 * s, y + 4 * s]], '#8a6238');\n    const t = Date.now() / 1000;\n    for (let fila = -1; fila <= 1; fila++) for (let i = -2; i <= 2; i++) {\n      const cxp = x + i * 15 * s + fila * 7 * s, cyp = y + 8 * s + fila * 8 * s;\n      const ondeo = Math.sin(t * 2.4 + i * 1.3 + fila) * 2 * s;\n      ctx.strokeStyle = '#d9a83c'; ctx.lineWidth = 2.2 * s; ctx.lineCap = 'round';\n      ctx.beginPath(); ctx.moveTo(cxp, cyp); ctx.quadraticCurveTo(cxp + ondeo, cyp - 10 * s, cxp + ondeo * 1.6, cyp - 16 * s); ctx.stroke();\n      ctx.fillStyle = '#f2c14e'; ctx.beginPath(); ctx.ellipse(cxp + ondeo * 1.6, cyp - 17 * s, 3 * s, 5 * s, 0, 0, 7); ctx.fill();\n    }\n    // Granero 3D + molino girando\n    const tapaY = cajaIso(x - 26 * s, y - 6 * s, 17 * s, 10 * s, 24 * s * crece, '#a8542e');\n    techoIso(x - 26 * s, tapaY, 19 * s, 11 * s, 13 * s, '#7d3b2e');\n    const mx = x + 30 * s, my = y - 34 * s * crece;\n    ctx.strokeStyle = madera; ctx.lineWidth = 4 * s;\n    ctx.beginPath(); ctx.moveTo(mx - 8 * s, y + 8 * s); ctx.lineTo(mx, my); ctx.lineTo(mx + 8 * s, y + 8 * s); ctx.stroke();\n    const ang = t * 1.1;\n    ctx.strokeStyle = '#e8dcc0'; ctx.lineWidth = 3.4 * s; ctx.lineCap = 'round';\n    for (let i = 0; i < 4; i++) {\n      const a = ang + i * Math.PI / 2;\n      ctx.beginPath(); ctx.moveTo(mx, my); ctx.lineTo(mx + Math.cos(a) * 17 * s, my + Math.sin(a) * 17 * s); ctx.stroke();\n    }\n    ctx.fillStyle = '#6e4a26'; ctx.beginPath(); ctx.arc(mx, my, 3.4 * s, 0, 7); ctx.fill();\n    return;\n  }\n  if (tipo === 'mina') {\n    poli([[x, y - 46 * s * crece], [x - 46 * s, y + 12 * s], [x - 8 * s, y + 16 * s]], tono('#7d7468', 1.15));\n    poli([[x, y - 46 * s * crece], [x - 8 * s, y + 16 * s], [x + 18 * s, y + 16 * s]], tono('#7d7468', 0.85));\n    poli([[x, y - 46 * s * crece], [x + 18 * s, y + 16 * s], [x + 48 * s, y + 12 * s]], tono('#7d7468', 0.6));\n    ctx.fillStyle = '#17110b';\n    ctx.beginPath(); ctx.roundRect(x - 12 * s, y - 12 * s, 24 * s, 26 * s, [12 * s, 12 * s, 0, 0]); ctx.fill();\n    ctx.strokeStyle = madera; ctx.lineWidth = 4.4 * s;\n    ctx.beginPath(); ctx.moveTo(x - 14 * s, y + 14 * s); ctx.lineTo(x - 14 * s, y - 8 * s);\n    ctx.lineTo(x + 14 * s, y - 8 * s); ctx.lineTo(x + 14 * s, y + 14 * s); ctx.stroke();\n    const brillo = 0.6 + 0.4 * Math.sin(Date.now() / 380);\n    ctx.fillStyle = `rgba(255,205,60,${brillo})`;\n    for (const [dx, dy] of [[-28, -16], [26, -24], [34, -4]]) {\n      ctx.beginPath(); ctx.moveTo(x + dx * s, y + dy * s - 7 * s); ctx.lineTo(x + (dx + 4.4) * s, y + dy * s);\n      ctx.lineTo(x + dx * s, y + dy * s + 5 * s); ctx.lineTo(x + (dx - 4.4) * s, y + dy * s); ctx.fill();\n    }\n    dibujarCarreta(x + 30 * s, y + 16 * s, s * 0.9, '🪙');\n    return;\n  }\n  const colores = { cuartel: piedra, casa: '#c8b28a', hospital: '#e6e2d4' };\n  const alto = (tipo === 'cuartel' ? 40 : 32) * s * crece;\n  const tapaY = cajaIso(x, y + 8 * s, 30 * s, 16 * s, alto, colores[tipo] || piedra);\n  ctx.strokeStyle = 'rgba(0,0,0,.12)'; ctx.lineWidth = Math.max(1, s);\n  for (let i = 1; i <= 2; i++) {\n    const yy = y + 8 * s - alto * i / 3;\n    ctx.beginPath(); ctx.moveTo(x - 30 * s, yy - 8 * s); ctx.lineTo(x, yy + 8 * s); ctx.lineTo(x + 30 * s, yy - 8 * s); ctx.stroke();\n  }\n  ventana(x - 14 * s, tapaY + 16 * s, s); ventana(x + 14 * s, tapaY + 16 * s, s);\n  const cimaY = techoIso(x, tapaY, 33 * s, 18 * s, 20 * s * crece, tipo === 'hospital' ? '#9c4a34' : techo);\n  // Puerta con arco\n  ctx.fillStyle = '#2c2118';\n  ctx.beginPath(); ctx.roundRect(x - 5.5 * s, y - 4 * s, 11 * s, 17 * s, [5.5 * s, 5.5 * s, 0, 0]); ctx.fill();\n  if (tipo === 'cuartel') {\n    torreCil(x - 30 * s, y + 6 * s, 8 * s, 38 * s * crece, piedra, techo, s * 0.85, true, '#c0392b');\n    bandera(x, cimaY, s, '#c0392b');\n    ctx.font = `${16 * s}px system-ui`; ctx.textAlign = 'center'; ctx.fillText('⚔️', x, tapaY + 30 * s);\n  } else if (tipo === 'hospital') {\n    ctx.fillStyle = '#c0392b';\n    ctx.fillRect(x - 3 * s, cimaY + 4 * s, 6 * s, 18 * s);\n    ctx.fillRect(x - 9 * s, cimaY + 10 * s, 18 * s, 6 * s);\n  } else { // casa con chimenea y humo\n    cajaIso(x + 17 * s, tapaY - 2 * s, 5 * s, 3 * s, 13 * s, '#8d7a68');\n    humo(x + 17 * s, tapaY - 18 * s, s);\n    if (tramo >= 4) bandera(x, cimaY, s * 0.85, '#2e7fd9');\n  }\n  if (tramo >= 6) {\n    ctx.font = `${17 * s}px system-ui`; ctx.textAlign = 'center';\n    ctx.fillText('💎', x - 34 * s, y - 30 * s);\n  }\n}\nfunction dibujarInterior() {\n  const W = lienzo.clientWidth, H = lienzo.clientHeight;\n  const g = ctx.createRadialGradient(W / 2, H / 2, 40, W / 2, H / 2, Math.max(W, H) * 0.8);\n  g.addColorStop(0, '#86b45c'); g.addColorStop(1, '#3c6838');\n  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);\n  if (!yo) return;\n  const cx = W / 2, cy = H / 2, s = Math.min(W, H) / 470;\n  // Suelo de la fortaleza con grosor (plataforma isométrica)\n  poli([[cx - 238 * s, cy], [cx, cy + 214 * s], [cx, cy + 232 * s], [cx - 238 * s, cy + 18 * s]], '#6d5b3e');\n  poli([[cx + 238 * s, cy], [cx, cy + 214 * s], [cx, cy + 232 * s], [cx + 238 * s, cy + 18 * s]], '#54452f');\n  poli([[cx, cy - 214 * s], [cx + 238 * s, cy], [cx, cy + 214 * s], [cx - 238 * s, cy]], '#7fae56');\n  // Caminos de piedra hacia la fuente\n  ctx.strokeStyle = 'rgba(205,190,150,.75)'; ctx.lineWidth = 13 * s; ctx.lineCap = 'round';\n  ctx.beginPath(); ctx.moveTo(cx, cy - 120 * s); ctx.lineTo(cx, cy + 130 * s); ctx.stroke();\n  ctx.beginPath(); ctx.moveTo(cx - 160 * s, cy - 8 * s); ctx.lineTo(cx + 160 * s, cy - 8 * s); ctx.stroke();\n  // Muralla trasera con grosor, almenas y torres de esquina\n  const tramoC = Math.ceil(Math.max(1, yo.edificios.castillo) / 5), { piedra, techo } = paleta(tramoC);\n  const muro = tramoC === 1 ? '#8a6a42' : piedra;\n  poli([[cx - 238 * s, cy - 26 * s], [cx, cy - 240 * s], [cx, cy - 214 * s], [cx - 238 * s, cy]], tono(muro, 1.05));\n  poli([[cx + 238 * s, cy - 26 * s], [cx, cy - 240 * s], [cx, cy - 214 * s], [cx + 238 * s, cy]], tono(muro, 0.72));\n  ctx.fillStyle = tono(muro, 1.2);\n  for (let i = 0; i <= 8; i++) {\n    const f = i / 8;\n    ctx.fillRect(cx + (-238 + 238 * f) * s - 3 * s, cy + (-26 - 214 * f) * s - 7 * s, 6 * s, 7 * s);\n    ctx.fillRect(cx + (238 - 238 * f) * s - 3 * s, cy + (-26 - 214 * f) * s - 7 * s, 6 * s, 7 * s);\n  }\n  torreCil(cx - 232 * s, cy + 4 * s, 13 * s, 52 * s, piedra, techo, s, true, '#2e7fd9');\n  torreCil(cx + 232 * s, cy + 4 * s, 13 * s, 52 * s, piedra, techo, s, true, '#2e7fd9');\n  torreCil(cx, cy - 208 * s, 13 * s, 56 * s, piedra, techo, s, true, '#2e7fd9');\n  // Árboles interiores\n  arbol3D(cx - 196 * s, cy + 66 * s, s * 1.1, false);\n  arbol3D(cx + 196 * s, cy + 66 * s, s * 1.1, false);\n  arbol3D(cx - 70 * s, cy - 168 * s, s, false);\n  arbol3D(cx + 78 * s, cy - 164 * s, s, false);\n  // Parcelas y edificios 3D ordenados por profundidad\n  const orden = [...PARCELAS].sort((a, b) => a[2] - b[2]);\n  for (const [tipo, dx, dy, icono] of orden) {\n    const n = yo.edificios[tipo] || 0, x = cx + dx * s, y = cy + dy * s;\n    cajaIso(x, y + 18 * s, 56 * s, 28 * s, 7 * s, n ? '#c2ab7e' : '#9a8a68');\n    if (tipo === 'castillo' && n) dibujarCastillo({ x, y: y + 8 * s }, s * 1.02, n, true);\n    else if (n) dibujarEdificio(tipo, x, y, s, n);\n    else {\n      ctx.globalAlpha = 0.55;\n      ctx.font = `${30 * s}px system-ui`; ctx.textAlign = 'center';\n      ctx.fillText('➕', x, y + 2 * s);\n      ctx.globalAlpha = 1;\n    }\n    const etiqueta = `${EDIFICIOS[tipo]?.nombre || tipo} · Nv. ${n}/30`;\n    ctx.font = '700 11.5px system-ui'; ctx.textAlign = 'center';\n    const w = ctx.measureText(etiqueta).width + 14;\n    ctx.fillStyle = 'rgba(16,24,46,.9)';\n    ctx.beginPath(); ctx.roundRect(x - w / 2, y + 40 * s, w, 19, 9); ctx.fill();\n    ctx.fillStyle = '#ffe9a8'; ctx.fillText(etiqueta, x, y + 53 * s);\n    const obra = yo.cola.find(c => c.tipo === 'edificio' && c.edificio === tipo);\n    if (obra) {\n      trabajador(x + 34 * s, y + 18 * s, s * 0.9, 'pico');\n      particulas(x + 42 * s, y + 6 * s, s, 'rgba(255,220,120,A)', 4);\n      ctx.fillStyle = '#fff'; ctx.font = '700 12px system-ui';\n      ctx.fillText('🔨 ' + Math.max(0, Math.ceil((obra.fin - Date.now()) / 1000)) + 's', x, y - 44 * s);\n    }\n  }\n  // Fuente central 3D con chorros animados\n  sombra(cx, cy + 8 * s, 40 * s, 13 * s, 0.3);\n  ctx.fillStyle = '#8d99a6';\n  ctx.beginPath(); ctx.ellipse(cx, cy + 4 * s, 38 * s, 16 * s, 0, 0, Math.PI); ctx.fill();\n  ctx.fillRect(cx - 38 * s, cy - 6 * s, 76 * s, 10 * s);\n  ctx.fillStyle = '#aeb9c4'; ctx.beginPath(); ctx.ellipse(cx, cy - 6 * s, 38 * s, 16 * s, 0, 0, 7); ctx.fill();\n  const agua = ctx.createRadialGradient(cx - 10 * s, cy - 10 * s, 4, cx, cy - 6 * s, 34 * s);\n  agua.addColorStop(0, '#9fdcff'); agua.addColorStop(1, '#2f7fc4');\n  ctx.fillStyle = agua; ctx.beginPath(); ctx.ellipse(cx, cy - 6 * s, 31 * s, 12.5 * s, 0, 0, 7); ctx.fill();\n  ctx.strokeStyle = 'rgba(190,235,255,.9)'; ctx.lineWidth = 2.2 * s; ctx.lineCap = 'round';\n  const tf = Date.now() / 1000;\n  for (const dx of [-16, 0, 16]) {\n    const altoChorro = (20 + Math.sin(tf * 5 + dx) * 4) * s;\n    ctx.beginPath();\n    ctx.moveTo(cx, cy - 26 * s);\n    ctx.quadraticCurveTo(cx + dx * s * 0.6, cy - 26 * s - altoChorro, cx + dx * s, cy - 8 * s);\n    ctx.stroke();\n  }\n  ctx.fillStyle = '#8d99a6'; ctx.fillRect(cx - 3 * s, cy - 30 * s, 6 * s, 24 * s);\n  ctx.fillStyle = '#c9d4de'; ctx.beginPath(); ctx.arc(cx, cy - 32 * s, 5 * s, 0, 7); ctx.fill();\n  // Muralla frontal baja (no tapa los edificios)\n  poli([[cx - 238 * s, cy], [cx, cy + 214 * s], [cx, cy + 232 * s], [cx - 238 * s, cy + 18 * s]], tono(muro, 0.92));\n  poli([[cx + 238 * s, cy], [cx, cy + 214 * s], [cx, cy + 232 * s], [cx + 238 * s, cy + 18 * s]], tono(muro, 0.6));\n  torreCil(cx, cy + 218 * s, 13 * s, 44 * s, piedra, techo, s, false, '#888');\n  if (yo.escudoHasta > Date.now()) cupulaEscudo({ x: cx, y: cy + 30 * s }, s, true);\n}\nfunction bucle() {\n  if (yo) { vista === 'mapa' || vista === 'misiones' || vista === 'inventario' ? dibujarMapa() : dibujarInterior(); }\n  requestAnimationFrame(bucle);\n}\nrequestAnimationFrame(bucle);\n\n// Interacción: arrastrar mapa, zoom con rueda/pellizco simple, tocar bases\nlet arrastre = null, movido = false;\nconst punteros = new Map(); let pellizco = null;\nlienzo.addEventListener('pointerdown', e => {\n  punteros.set(e.pointerId, { x: e.clientX, y: e.clientY });\n  if (punteros.size === 2) {\n    const [a, b] = [...punteros.values()];\n    pellizco = { dist: Math.hypot(a.x - b.x, a.y - b.y), zoom: cam.zoom };\n    arrastre = null; movido = true;\n  } else { arrastre = { x: e.clientX, y: e.clientY }; movido = false; }\n});\nlienzo.addEventListener('pointermove', e => {\n  if (punteros.has(e.pointerId)) punteros.set(e.pointerId, { x: e.clientX, y: e.clientY });\n  if (pellizco && punteros.size === 2 && vista === 'mapa') {\n    const [a, b] = [...punteros.values()];\n    const d = Math.hypot(a.x - b.x, a.y - b.y);\n    cam.zoom = Math.max(0.16, Math.min(2.4, pellizco.zoom * d / Math.max(1, pellizco.dist)));\n    return;\n  }\n  if (!arrastre || vista !== 'mapa') return;\n  const dx = e.clientX - arrastre.x, dy = e.clientY - arrastre.y;\n  if (Math.abs(dx) + Math.abs(dy) > 6) movido = true;\n  const a = dePantalla(lienzo.clientWidth / 2 - dx, lienzo.clientHeight / 2 - dy);\n  cam.x = Math.max(0, Math.min(MUNDO_W(), a.x)); cam.y = Math.max(0, Math.min(MUNDO_H(), a.y));\n  arrastre = { x: e.clientX, y: e.clientY };\n});\nconst soltarPuntero = e => { punteros.delete(e.pointerId); if (punteros.size < 2) pellizco = null; };\nlienzo.addEventListener('pointercancel', soltarPuntero);\nlienzo.addEventListener('pointerup', e => {\n  soltarPuntero(e);\n  const eraArrastre = movido; arrastre = null;\n  if (eraArrastre || vista !== 'mapa' || !mundo) return;\n  const rect = lienzo.getBoundingClientRect();\n  const sx = e.clientX - rect.left, sy = e.clientY - rect.top;\n  if (modoMover) {\n    const destino = dePantalla(sx, sy); modoMover = false;\n    accion('/api/mover', { x: Math.round(destino.x), y: Math.round(destino.y) })\n      .then(() => { cam.x = yo.x; cam.y = yo.y; });\n    return;\n  }\n  // Tocar el minimapa salta la cámara a ese punto del mundo grande\n  const mmX = lienzo.clientWidth - MINIMAPA.w - MINIMAPA.margen, mmY = MINIMAPA.margen;\n  if (sx >= mmX && sx <= mmX + MINIMAPA.w && sy >= mmY && sy <= mmY + MINIMAPA.h) {\n    cam.x = (sx - mmX) / MINIMAPA.w * MUNDO_W();\n    cam.y = (sy - mmY) / MINIMAPA.h * MUNDO_H();\n    return;\n  }\n  for (const n of mundo.nodos || []) {\n    const p = aPantalla(n.x, n.y);\n    if (Math.hypot(p.x - sx, p.y - sy) < Math.max(34, 52 * cam.zoom)) { panelNodo(n); return; }\n  }\n  for (const j of mundo.jugadores) {\n    const p = aPantalla(j.x, j.y);\n    if (Math.hypot(p.x - sx, p.y - sy) < 62 * cam.zoom) {\n      if (yo && j.id === yo.id) { document.querySelector('[data-vista=\"fortaleza\"]').click(); }\n      else panelRival(j);\n      return;\n    }\n  }\n});\nlienzo.addEventListener('wheel', e => {\n  e.preventDefault();\n  cam.zoom = Math.max(0.16, Math.min(2.4, cam.zoom * (e.deltaY < 0 ? 1.12 : 0.89)));\n}, { passive: false });\n\n</script>\n</body>\n</html>\n";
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
