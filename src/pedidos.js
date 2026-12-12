// src/pedidos.js - Pedidos multi-sucursal para botclienterapi (ES Modules + whatsapp-web.js)
// Lee todo de config.json (catalogo + bloque "pedidos"), asi que lo del panel se aplica al instante.
// Requiere Node 18+ (fetch nativo). Sin dependencias nuevas.

import fs from 'fs';
import { guardarPedido } from './database.js';

const CONFIG_PATH = new URL('../config.json', import.meta.url);

const CAMPOS_TARIFA = ['envioBase', 'envioPorKm', 'radioMaxKm', 'consumoMinimo',
  'tiempoLlevar', 'tiempoAqui', 'tiempoDomicilioBase', 'tiempoPorKm'];

const DEFAULTS = {
  ciudadBusqueda: 'Aguascalientes, Mexico',
  modoTarifas: 'igual', // 'igual' = mismas tarifas en todas | 'diferente' = cada sucursal las suyas
  envioBase: 20,
  envioPorKm: 6,
  radioMaxKm: 8,
  consumoMinimo: 120,
  tiempoLlevar: 15,
  tiempoAqui: 20,
  tiempoDomicilioBase: 30,
  tiempoPorKm: 3,
  transferencia: { banco: 'BANCO', titular: 'TITULAR', clabe: '000000000000000000', link: '' },
};

const hayValor = (v) => v !== undefined && v !== null && v !== '' && !isNaN(Number(v));

function cargarConfig() {
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const rp = raw.pedidos || {};
  const p = { ...DEFAULTS, ...rp };
  p.transferencia = { ...DEFAULTS.transferencia, ...(rp.transferencia || {}) };

  let sucursales = (rp.sucursales || [])
    .filter((su) => su.activa !== false && su.whatsapp &&
      isFinite(parseFloat(su.lat)) && isFinite(parseFloat(su.lng)))
    .map((su) => ({ ...su, lat: parseFloat(su.lat), lon: parseFloat(su.lng) }));

  // Sin sucursales: se usa el propio negocio (datos basicos).
  // La entrega a domicilio solo se ofrece si hay ubicacion (latitud y longitud) del negocio.
  if (sucursales.length === 0) {
    const la = parseFloat(raw.ubicacion?.lat);
    const lo = parseFloat(raw.ubicacion?.lng);
    const hayUbicacion = isFinite(la) && isFinite(lo);
    sucursales = [{
      id: 1, nombre: raw.nombreNegocio || 'Mi negocio', direccion: raw.direccion || '',
      lat: hayUbicacion ? la : null, lon: hayUbicacion ? lo : null, linkMaps: raw.linkMaps || '',
      whatsapp: rp.numeroDueno || raw.telefonoAsesor || '',
    }];
  }

  return {
    nombre: raw.nombreNegocio || 'Mi Negocio',
    aperturaGlobal: hayValor(raw.horarioApertura) ? Number(raw.horarioApertura) : 0,
    cierreGlobal: hayValor(raw.horarioCierre) ? Number(raw.horarioCierre) : 24,
    menu: (raw.catalogo || [])
      .filter((x) => x.disponible !== false && !(hayValor(x.stock) && Number(x.stock) <= 0))
      .map((x, i) => ({ ...x, id: i + 1, clave: x.uid || x.nombre, stock: hayValor(x.stock) ? Number(x.stock) : null })),
    sucursales,
    p,
  };
}

// Tarifa aplicable: general, o la propia de la sucursal si el modo es "diferente"
function tarifaDe(p, su) {
  const t = {};
  for (const c of CAMPOS_TARIFA) {
    const propio = p.modoTarifas === 'diferente' && su ? su[c] : undefined;
    t[c] = hayValor(propio) ? Number(propio) : Number(hayValor(p[c]) ? p[c] : DEFAULTS[c]);
  }
  return t;
}

function horarioSucursal(C, su) {
  return {
    a: hayValor(su.horaApertura) ? Number(su.horaApertura) : C.aperturaGlobal,
    c: hayValor(su.horaCierre) ? Number(su.horaCierre) : C.cierreGlobal,
  };
}

// Usa la hora del equipo donde corre el bot
function estaAbierta(C, su) {
  const { a, c } = horarioSucursal(C, su);
  const h = new Date().getHours();
  return a < c ? h >= a && h < c : h >= a || h < c;
}

const sesiones = new Map(); // id del chat -> estado del pedido
const MINUTOS_EXPIRA = 30;  // un pedido a medias se descarta tras 30 min sin respuesta

function sesionVigente(id) {
  const s = sesiones.get(id);
  if (!s) return null;
  if (Date.now() - s.ultimo > MINUTOS_EXPIRA * 60 * 1000) {
    sesiones.delete(id);
    return null;
  }
  return s;
}

const dinero = (n) => `$${Number(n).toFixed(2)}`;
const aRad = (g) => (g * Math.PI) / 180;
const mapsLink = (su) => (su.lat != null && su.lon != null ? `https://maps.google.com/?q=${su.lat},${su.lon}` : (su.linkMaps || ''));
const lineaMapa = (su) => { const l = mapsLink(su); return l ? `\n${l}` : ''; };
// Numero para WhatsApp: solo digitos; si son 10 (Mexico) le agrega el 52
const numeroWhatsapp = (n) => { const d = String(n || '').replace(/\D/g, ''); return d.length === 10 ? `52${d}` : d; };

function haversineKm(a, b) {
  const R = 6371;
  const dLat = aRad(b.lat - a.lat);
  const dLon = aRad(b.lon - a.lon);
  const x = Math.sin(dLat / 2) ** 2 +
    Math.cos(aRad(a.lat)) * Math.cos(aRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// Distancia por calles (OSRM publico, gratis). Si falla: linea recta x 1.3
async function distanciaKm(origen, destino) {
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/` +
      `${origen.lon},${origen.lat};${destino.lon},${destino.lat}?overview=false`;
    const j = await (await fetch(url)).json();
    if (j.routes && j.routes[0]) return j.routes[0].distance / 1000;
  } catch (e) {}
  return haversineKm(origen, destino) * 1.3;
}

// Direccion escrita -> coordenadas (Nominatim/OpenStreetMap, gratis)
async function geocodificar(direccion, ciudad) {
  try {
    const q = encodeURIComponent(`${direccion}, ${ciudad}`);
    const r = await fetch(`https://nominatim.openstreetmap.org/search?q=${q}&format=json&limit=1`,
      { headers: { 'User-Agent': 'botclienterapi-pedidos/1.0' } });
    const j = await r.json();
    if (j[0]) return { lat: parseFloat(j[0].lat), lon: parseFloat(j[0].lon) };
  } catch (e) {}
  return null;
}

// Mide las 3 sucursales mas cercanas en linea recta (para no saturar el servicio de rutas)
// y elige la mas cercana por calles que este abierta y dentro de su radio
async function elegirSucursal(C, coords) {
  const cercanas = C.sucursales
    .map((su) => ({ su, aire: haversineKm(su, coords) }))
    .sort((x, y) => x.aire - y.aire)
    .slice(0, 3);
  const medidas = [];
  for (const c of cercanas) medidas.push({ su: c.su, km: await distanciaKm(c.su, coords) });
  medidas.sort((x, y) => x.km - y.km);
  const enRadio = medidas.filter((m) => m.km <= tarifaDe(C.p, m.su).radioMaxKm);
  const elegida = enRadio.find((m) => estaAbierta(C, m.su));
  return { elegida, enRadio, medidas };
}

const textoMenu = (C) => C.menu.map((x) => `*${x.id}.* ${x.nombre}${x.precio > 0 ? ` - ${dinero(x.precio)}` : ''}`).join('\n');

// Acepta: "1x2, 3" / "2x1,4x2"
function parsearProductos(texto, C) {
  const items = [];
  for (const parte of texto.toLowerCase().split(/[,\n]+|\s+y\s+/)) {
    const m = parte.trim().match(/^(\d+)\s*(?:x\s*(\d+))?$/);
    if (!m) continue;
    const prod = C.menu.find((x) => x.id === parseInt(m[1], 10));
    const cant = m[2] ? parseInt(m[2], 10) : 1;
    if (prod && cant > 0 && cant < 50) items.push({ id: prod.id, clave: prod.clave, nombre: prod.nombre, precio: prod.precio, cant, stock: prod.stock });
  }
  return items;
}

function agregarItems(s, nuevos) {
  for (const n of nuevos) {
    const ex = s.items.find((i) => i.clave === n.clave);
    if (ex) ex.cant += n.cant; else s.items.push({ id: n.id, clave: n.clave, nombre: n.nombre, precio: n.precio, cant: n.cant });
  }
}

// Antes de cobrar: si mientras pedia se agoto algo, ajusta el pedido y devuelve los avisos
function revisarStock(s, C) {
  const avisos = [];
  for (const it of [...s.items]) {
    const prod = C.menu.find((m) => m.clave === it.clave);
    if (!prod) {
      s.items = s.items.filter((x) => x !== it);
      avisos.push(`Lo sentimos, *${it.nombre}* se agotó y lo quitamos de tu pedido.`);
    } else if (prod.stock !== null && it.cant > prod.stock) {
      it.cant = prod.stock;
      avisos.push(`De *${it.nombre}* solo quedan ${prod.stock}, ajustamos tu pedido.`);
    }
  }
  return avisos;
}

// Descuenta del stock lo que se pidio (solo productos que tienen cantidad definida)
function descontarStock(items) {
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  let cambio = false;
  for (const it of items) {
    const prod = (raw.catalogo || []).find((x) => (x.uid || x.nombre) === it.clave);
    if (prod && hayValor(prod.stock)) {
      prod.stock = Math.max(0, Number(prod.stock) - it.cant);
      cambio = true;
    }
  }
  if (cambio) {
    const tmp = new URL('../config.json.tmp', import.meta.url);
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), 'utf8');
    fs.renameSync(tmp, CONFIG_PATH);
  }
}

const subtotal = (s) => s.items.reduce((t, i) => t + i.precio * i.cant, 0);
const totalPedido = (s) => subtotal(s) + (s.envio || 0);
const listaItems = (s) => s.items.map((i) => `• ${i.cant} x ${i.nombre}${i.precio > 0 ? ` - ${dinero(i.precio * i.cant)}` : ''}`).join('\n');

function tiempoEstimado(s) {
  const t = s.tarifa;
  if (s.tipo === 'llevar') return t.tiempoLlevar;
  if (s.tipo === 'aqui') return t.tiempoAqui;
  return Math.round(t.tiempoDomicilioBase + s.km * t.tiempoPorKm);
}

const NOMBRE_TIPO = { llevar: 'Para llevar', aqui: 'Comer en el establecimiento', domicilio: 'Entrega a domicilio' };
const NOMBRE_PAGO = { efectivo: 'Efectivo', tarjeta: 'Tarjeta', transferencia: 'Transferencia' };

function asignarSucursal(s, C, su) {
  s.sucursal = su;
  s.tarifa = tarifaDe(C.p, su);
}

const pedirProductos = (C) =>
  `Este es el catálogo:\n\n${textoMenu(C)}\n\nEscribe lo que quieres, por ejemplo: *1x2, 3*`;

async function finalizar(client, msg, s, C, comprobante) {
  const su = s.sucursal;
  const tiempo = tiempoEstimado(s);
  const total = totalPedido(s);

  try { descontarStock(s.items); } catch (e) { console.error('No se pudo actualizar el stock:', e.message); }

  // Guardar en la base de datos (aparece en la pestaña Pedidos del panel)
  let folio = null;
  try {
    const partes = [s.items.map((i) => `${i.cant}x ${i.nombre}`).join(', '), NOMBRE_TIPO[s.tipo]];
    if (C.sucursales.length > 1) partes.push(`Sucursal: ${su.nombre}`);
    if (s.tipo === 'domicilio') partes.push(`Entrega: ${s.direccion} (${s.km.toFixed(1)} km, envío ${dinero(s.envio)})`);
    partes.push(`Pago: ${NOMBRE_PAGO[s.pago]}${s.pago === 'efectivo' ? ` (paga con ${dinero(s.pagaCon)})` : ''}`);
    folio = guardarPedido(msg.from, null, partes.join(' | '), total);
  } catch (e) {
    console.error('No se pudo guardar el pedido en la base de datos:', e.message);
  }

  let resumen = `✅ *Pedido confirmado - ${C.nombre}*${folio ? ` (Folio #${folio})` : ''}\n\n${listaItems(s)}\n\n`;
  resumen += `Subtotal: ${dinero(subtotal(s))}\n`;
  if (s.tipo === 'domicilio') resumen += `Envío (${s.km.toFixed(1)} km): ${dinero(s.envio)}\n`;
  resumen += `*Total: ${dinero(total)}*\n\nTipo: ${NOMBRE_TIPO[s.tipo]}\n`;
  if (C.sucursales.length > 1) resumen += `Sucursal: ${su.nombre}\n`;
  if (s.tipo === 'domicilio') resumen += `Dirección de entrega: ${s.direccion}\n`;
  else if (su.direccion) resumen += `Recoge en: ${su.direccion}${lineaMapa(su)}\n`;
  resumen += `Pago: ${NOMBRE_PAGO[s.pago]}`;
  if (s.pago === 'efectivo') resumen += ` (paga con ${dinero(s.pagaCon)}, cambio ${dinero(s.pagaCon - total)})`;
  resumen += `\n⏱️ Tiempo estimado: *${tiempo} min*\n\n¡Gracias por tu pedido!`;
  await msg.reply(resumen);

  const aviso = `🔔 *NUEVO PEDIDO${folio ? ' #' + folio : ''} - ${su.nombre}*\nCliente: wa.me/${msg.from.replace('@c.us', '')}\n\n` +
    resumen.replace(/^✅.*\n\n/, '').replace(/\n\n¡Gracias.*$/, '');
  // Sin numero configurado: el aviso va al propio numero del bot
  let destino = `${numeroWhatsapp(su.whatsapp)}@c.us`;
  if (!numeroWhatsapp(su.whatsapp)) destino = client.info?.wid?._serialized || destino;
  try {
    await client.sendMessage(destino, aviso);
    if (s.tipo === 'domicilio' && s.coords) {
      await client.sendMessage(destino, `📍 https://maps.google.com/?q=${s.coords.lat},${s.coords.lon}`);
    }
    if (comprobante) await client.sendMessage(destino, comprobante, { caption: '🧾 Comprobante de transferencia' });
  } catch (e) {
    console.error('No se pudo enviar el aviso del pedido:', e.message);
  }
  sesiones.delete(msg.from);
}

async function preguntarPago(msg, s) {
  s.paso = 'pago';
  await msg.reply(`Total a pagar: *${dinero(totalPedido(s))}*\n\n¿Cómo vas a pagar?\n` +
    `*1.* 💵 Efectivo\n*2.* 💳 Tarjeta\n*3.* 🏦 Transferencia`);
}

export async function iniciarPedido(msg) {
  const C = cargarConfig();
  if (C.sucursales.length === 0) {
    console.log('AVISO pedidos: no hay sucursales configuradas. En el panel (Configuracion > Pedidos y envios) agrega una con nombre, latitud, longitud y WhatsApp, deja marcada "Sucursal activa" y guarda.');
    await msg.reply('Por el momento no podemos tomar pedidos por aquí. Escribe *menu* para ver otras opciones.');
    return;
  }
  const hayDomicilio = C.sucursales.some((su) => su.lat != null && su.lon != null);
  const opciones = hayDomicilio ? ['llevar', 'aqui', 'domicilio'] : ['llevar', 'aqui'];
  sesiones.set(msg.from, { paso: 'tipo', items: [], ultimo: Date.now(), opciones });
  await msg.reply(`¿Cómo quieres tu pedido?\n\n*1.* 🥡 Para llevar\n*2.* 🍽️ Comer aquí` +
    (hayDomicilio ? `\n*3.* 🛵 Entrega a domicilio` : '') +
    `\n\n(Escribe *cancelar* en cualquier momento para salir)`);
}

export const hayPedidoActivo = (msg) => sesionVigente(msg.from) !== null;

// Devuelve true si el mensaje fue manejado por el flujo de pedidos
export async function manejarPedido(client, msg) {
  const id = msg.from;
  const texto = (msg.body || '').trim();
  const t = texto.toLowerCase();
  const s = sesionVigente(id);
  if (!s) return false;
  s.ultimo = Date.now();

  // Si escribe "hola" o "menu" en medio del pedido, se descarta y el bot muestra el menu
  if (['hola', 'menu', 'menú', 'inicio'].includes(t)) {
    sesiones.delete(id);
    return false;
  }

  const C = cargarConfig();
  const { p } = C;

  if (t === 'cancelar') {
    sesiones.delete(id);
    await msg.reply('Pedido cancelado. Escribe *menu* para volver al inicio.');
    return true;
  }

  switch (s.paso) {
    case 'tipo': {
      const opcion = /^\d$/.test(t) ? (s.opciones || ['llevar', 'aqui'])[parseInt(t, 10) - 1] : null;
      if (!opcion) {
        await msg.reply(`Responde con ${(s.opciones || []).length === 3 ? '1, 2 o 3' : '1 o 2'} por favor.`);
        return true;
      }
      s.tipo = opcion;

      if (s.tipo === 'domicilio') {
        s.paso = 'ubicacion';
        await msg.reply('📍 Mándame tu *ubicación* (clip 📎 → Ubicación) para ' + (C.sucursales.length > 1 ? 'buscar la sucursal más cercana y ' : '') + 'calcular el envío con precisión, ' +
          'o escribe tu dirección completa (calle, número y colonia).');
      } else if (C.sucursales.length === 1) {
        asignarSucursal(s, C, C.sucursales[0]);
        s.paso = 'productos';
        const su = s.sucursal;
        await msg.reply(`📍 *${su.nombre}*${su.direccion ? `\n${su.direccion}` : ''}${lineaMapa(su)}\n\n${pedirProductos(C)}`);
      } else {
        s.paso = 'sucursal';
        const lista = C.sucursales.map((su, i) =>
          `*${i + 1}.* ${su.nombre}${su.direccion ? ` - ${su.direccion}` : ''}${estaAbierta(C, su) ? '' : ' (cerrada ahora)'}`).join('\n');
        await msg.reply(`¿En qué sucursal?\n\n${lista}\n\nResponde con el número, o mándame tu *ubicación* y te digo cuál te queda más cerca.`);
      }
      return true;
    }

    case 'sucursal': {
      let elegida = null;
      let nota = '';
      if (msg.type === 'location' && msg.location) {
        const c = { lat: parseFloat(msg.location.latitude), lon: parseFloat(msg.location.longitude) };
        const ordenadas = [...C.sucursales].sort((x, y) => haversineKm(x, c) - haversineKm(y, c));
        elegida = ordenadas.find((su) => estaAbierta(C, su)) || ordenadas[0];
        const km = haversineKm(elegida, c) * 1.3;
        nota = `Te queda más cerca *${elegida.nombre}* (≈ ${km.toFixed(1)} km).\n`;
      } else if (/^\d+$/.test(t)) {
        elegida = C.sucursales[parseInt(t, 10) - 1] || null;
      }
      if (!elegida) {
        await msg.reply('Responde con el número de la sucursal o mándame tu ubicación 📍');
        return true;
      }
      if (!estaAbierta(C, elegida)) {
        const { a, c } = horarioSucursal(C, elegida);
        await msg.reply(`${elegida.nombre} está cerrada ahora (horario ${a}:00 a ${c}:00). Elige otra sucursal o escribe *cancelar*.`);
        return true;
      }
      asignarSucursal(s, C, elegida);
      s.paso = 'productos';
      await msg.reply(`${nota}📍 *${elegida.nombre}*${elegida.direccion ? `\n${elegida.direccion}` : ''}${lineaMapa(elegida)}\n\n${pedirProductos(C)}`);
      return true;
    }

    case 'ubicacion': {
      let coords = null;
      if (msg.type === 'location' && msg.location) {
        coords = { lat: parseFloat(msg.location.latitude), lon: parseFloat(msg.location.longitude) };
        s.direccion = msg.location.description || msg.location.name || 'Ubicación compartida por WhatsApp';
      } else if (texto.length >= 8) {
        coords = await geocodificar(texto, p.ciudadBusqueda);
        s.direccion = texto;
        if (!coords) {
          await msg.reply('No pude ubicar esa dirección 😕. Intenta con más detalle o mándame tu *ubicación* de WhatsApp.');
          return true;
        }
      } else {
        await msg.reply('Mándame tu ubicación o tu dirección completa por favor.');
        return true;
      }

      const { elegida, enRadio, medidas } = await elegirSucursal(C, coords);

      if (!elegida) {
        if (enRadio.length > 0) {
          const m = enRadio[0];
          const { a, c } = horarioSucursal(C, m.su);
          await msg.reply(`La sucursal más cercana (${m.su.nombre}) está cerrada ahora. Su horario es de ${a}:00 a ${c}:00. ` +
            `Escribe *menu* para volver al inicio.`);
        } else {
          const km = medidas.length ? medidas[0].km.toFixed(1) : '?';
          await msg.reply(`Lo sentimos, estás a ${km} km de nuestra sucursal más cercana y está fuera de nuestra zona de reparto. ` +
            `Puedes pedir *para llevar* si gustas (escribe *menu*).`);
        }
        sesiones.delete(id);
        return true;
      }

      asignarSucursal(s, C, elegida.su);
      s.coords = coords;
      s.km = elegida.km;
      s.envio = Math.round(s.tarifa.envioBase + elegida.km * s.tarifa.envioPorKm);
      s.paso = 'productos';
      await msg.reply((C.sucursales.length > 1 ? `🏪 Tu pedido saldrá de *${elegida.su.nombre}*\n` : '') +
        `📍 Distancia: *${elegida.km.toFixed(1)} km*\n🛵 Costo de envío: *${dinero(s.envio)}*\n` +
        `🧾 Consumo mínimo para entrega: *${dinero(s.tarifa.consumoMinimo)}*\n\n${pedirProductos(C)}`);
      return true;
    }

    case 'productos': {
      const nuevos = parsearProductos(texto, C);
      if (nuevos.length === 0) {
        await msg.reply('No entendí 🤔. Escribe los números del catálogo, por ejemplo: *1x2, 3*');
        return true;
      }
      const avisos = [];
      const aceptados = [];
      for (const n of nuevos) {
        if (n.stock !== null) {
          const ya = (s.items.find((i) => i.clave === n.clave) || {}).cant || 0;
          const libre = n.stock - ya;
          if (n.cant > libre) {
            avisos.push(libre > 0 ? `De *${n.nombre}* solo quedan ${n.stock} unidades.` : `Ya no hay más *${n.nombre}* disponible.`);
            if (libre <= 0) continue;
            n.cant = libre;
          }
        }
        aceptados.push(n);
      }
      if (avisos.length > 0) await msg.reply(avisos.join('\n'));
      if (aceptados.length === 0) return true;
      agregarItems(s, aceptados);
      const sub = subtotal(s);
      if (s.tipo === 'domicilio' && sub < s.tarifa.consumoMinimo) {
        await msg.reply(`${listaItems(s)}\n\nSubtotal: ${dinero(sub)}\n` +
          `Para entrega a domicilio el mínimo es ${dinero(s.tarifa.consumoMinimo)}. ` +
          `Te faltan *${dinero(s.tarifa.consumoMinimo - sub)}*, agrega algo más:\n\n${textoMenu(C)}`);
        return true;
      }
      s.paso = 'mas';
      await msg.reply(`Tu pedido hasta ahora:\n${listaItems(s)}\n\nSubtotal: ${dinero(sub)}\n\n` +
        `¿Quieres agregar algo más? Responde *si* o *no*.`);
      return true;
    }

    case 'mas': {
      if (/^(si|sí|s)$/.test(t)) {
        s.paso = 'productos';
        await msg.reply(`Escribe lo que quieres agregar:\n\n${textoMenu(C)}`);
      } else if (/^(no|n|nada|listo)$/.test(t)) {
        const avisos = revisarStock(s, C);
        if (avisos.length === 0) {
          await preguntarPago(msg, s);
        } else {
          const sub = subtotal(s);
          if (s.items.length === 0) {
            s.paso = 'productos';
            await msg.reply(`${avisos.join('\n')}\n\nElige otra cosa del catálogo:\n\n${textoMenu(C)}`);
          } else if (s.tipo === 'domicilio' && sub < s.tarifa.consumoMinimo) {
            s.paso = 'productos';
            await msg.reply(`${avisos.join('\n')}\n\n${listaItems(s)}\n\nSubtotal: ${dinero(sub)}\n` +
              `Para entrega a domicilio el mínimo es ${dinero(s.tarifa.consumoMinimo)}. Te faltan *${dinero(s.tarifa.consumoMinimo - sub)}*, agrega algo más:\n\n${textoMenu(C)}`);
          } else {
            await msg.reply(`${avisos.join('\n')}\n\nTu pedido quedó así:\n${listaItems(s)}\n\nSubtotal: ${dinero(sub)}\n\n¿Quieres agregar algo más? Responde *si* o *no*.`);
          }
        }
      } else {
        await msg.reply('Responde *si* o *no* por favor.');
      }
      return true;
    }

    case 'pago': {
      const total = totalPedido(s);
      if (t === '1') {
        s.pago = 'efectivo';
        s.paso = 'cambio';
        await msg.reply(`Total: ${dinero(total)}.\n💵 ¿Con cuánto vas a pagar? (para llevar el cambio exacto)`);
      } else if (t === '2') {
        s.pago = 'tarjeta';
        await msg.reply(s.tipo === 'domicilio'
          ? '💳 Llevamos terminal, pagas con tarjeta al recibir tu pedido.'
          : '💳 Pagas con tarjeta en el local.');
        await finalizar(client, msg, s, C);
      } else if (t === '3') {
        s.pago = 'transferencia';
        s.paso = 'comprobante';
        const tr = p.transferencia;
        let m = `🏦 *Datos para transferencia*\nBanco: ${tr.banco}\nTitular: ${tr.titular}\nCLABE: ${tr.clabe}\n` +
          `Monto: *${dinero(total)}*\n`;
        if (tr.link) m += `\n🔗 O paga aquí: ${tr.link}\n`;
        m += `\nCuando pagues, mándame una *captura del comprobante* para confirmar tu pedido 📸`;
        await msg.reply(m);
      } else {
        await msg.reply('Responde 1, 2 o 3 por favor.');
      }
      return true;
    }

    case 'cambio': {
      const monto = parseFloat(texto.replace(/[^0-9.]/g, ''));
      const total = totalPedido(s);
      if (isNaN(monto)) { await msg.reply('Escribe solo el monto, por ejemplo: *200*'); return true; }
      if (monto < total) {
        await msg.reply(`El total es ${dinero(total)}, el monto debe ser igual o mayor. ¿Con cuánto pagas?`);
        return true;
      }
      s.pagaCon = monto;
      await finalizar(client, msg, s, C);
      return true;
    }

    case 'comprobante': {
      if (msg.hasMedia) {
        let media = null;
        try { media = await msg.downloadMedia(); } catch (e) {}
        await finalizar(client, msg, s, C, media);
      } else {
        await msg.reply('Estoy esperando la *captura del comprobante* 📸. Mándala como imagen para confirmar.');
      }
      return true;
    }
  }
  return false;
}