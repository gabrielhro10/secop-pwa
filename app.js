// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
'use strict';
/* ===== Configuración ===== */
const API_PROC = 'https://www.datos.gov.co/resource/p6dx-8zbt.json'; // SECOP II - Procesos
const API_CONT = 'https://www.datos.gov.co/resource/jbjy-vk9h.json'; // SECOP II - Contratos (proveedor)
const FECHA = 'fecha_de_publicacion_del';
const TTL = 6 * 60 * 60 * 1000;  // caché local: 6 horas
const LIMITE = 10000;
const LOTE_IDS = 100;             // ids por consulta al cruzar con contratos
const PARALELO = 6;

const ALIASES = {
  'uniatlantico': '890102257',
  'universidad del atlantico': '890102257',
  'universidad del atlántico': '890102257',
};

/* ===== Utilidades ===== */
const $ = id => document.getElementById(id);
const nf = new Intl.NumberFormat('es-CO');
const fmtInt = v => nf.format(Math.round(v || 0));
const fmtCOP = v => '$ ' + nf.format(Math.round(v || 0));
const fmtCorto = v => {
  const a = Math.abs(v);
  if (a >= 1e12) return '$ ' + (v / 1e12).toLocaleString('es-CO', { maximumFractionDigits: 2 }) + ' billones';
  if (a >= 1e9)  return '$ ' + (v / 1e9).toLocaleString('es-CO', { maximumFractionDigits: 1 }) + ' mil M';
  if (a >= 1e6)  return '$ ' + (v / 1e6).toLocaleString('es-CO', { maximumFractionDigits: 1 }) + ' M';
  return fmtCOP(v);
};
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const soql = s => String(s).replace(/'/g, "''");
const sinTildes = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '');
// patrón LIKE tolerante a tildes: vocales -> comodín de un carácter
const patronLike = s => soql(sinTildes(s.trim().toUpperCase()).replace(/[AEIOU]/g, '_'));

/* ===== Caché + fetch ===== */
const mem = new Map();

async function getJSON(url, { fresh = false, signal } = {}) {
  if (!fresh) {
    if (mem.has(url)) return { data: mem.get(url), cache: true };
    try {
      const c = JSON.parse(localStorage.getItem('c:' + url));
      if (c && Date.now() - c.t < TTL) { mem.set(url, c.d); return { data: c.d, cache: true }; }
    } catch { /* ignorar */ }
  }
  const r = await fetch(url, { signal, cache: fresh ? 'reload' : 'default' });
  if (!r.ok) {
    let msg = r.status + ' ' + r.statusText;
    try { msg = (await r.json()).message || msg; } catch { /* ignorar */ }
    throw new Error(msg);
  }
  const data = await r.json();
  mem.set(url, data);
  try { localStorage.setItem('c:' + url, JSON.stringify({ t: Date.now(), d: data })); }
  catch { Object.keys(localStorage).filter(k => k.startsWith('c:')).forEach(k => localStorage.removeItem(k)); }
  return { data, cache: false };
}
const url = (base, params) => base + '?' + Object.entries(params)
  .filter(([, v]) => v !== '' && v != null)
  .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');

/* ===== Filtros ===== */
function leerFiltros() {
  return { entidad: $('fEntidad').value.trim(), anio: $('fAnio').value, texto: $('fTexto').value.trim() };
}
function nitDe(ent) {
  const a = ALIASES[ent.toLowerCase()];
  return a || (/^\d{5,}$/.test(ent) ? ent : null);
}
function whereProc(f, { conAnio = true } = {}) {
  const w = [];
  const nit = nitDe(f.entidad);
  if (nit) w.push(`nit_entidad='${nit}'`);
  else if (f.entidad) w.push(`upper(entidad) like '%${patronLike(f.entidad)}%'`);
  if (conAnio && f.anio) w.push(`${FECHA} between '${f.anio}-01-01T00:00:00' and '${f.anio}-12-31T23:59:59.999'`);
  if (f.texto) w.push(`upper(nombre_del_procedimiento) like '%${patronLike(f.texto)}%'`);
  return w.join(' AND ');
}
function guardarEnURL(f) {
  const p = new URLSearchParams();
  Object.entries(f).forEach(([k, v]) => v && p.set(k, v));
  history.replaceState(null, '', '?' + p);
}

/* ===== Años disponibles ===== */
async function cargarAnios(f, anioDeseado, fresh) {
  const q = url(API_PROC, {
    $select: `date_extract_y(${FECHA}) as anio, count(*) as n`,
    $where: whereProc(f, { conAnio: false }), $group: 'anio', $order: 'anio DESC',
  });
  const { data } = await getJSON(q, { fresh });
  const sel = $('fAnio');
  const actual = anioDeseado ?? sel.value;
  sel.innerHTML = '<option value="">Todos</option>' + data.filter(d => d.anio)
    .map(d => `<option value="${d.anio}">${d.anio} (${fmtInt(d.n)})</option>`).join('');
  sel.value = [...sel.options].some(o => o.value === actual) ? actual : '';
}

/* ===== Cruce con contratos: id_del_portafolio = proceso_de_compra ===== */
async function contratosDe(ids, nit, { fresh, signal }) {
  const lotes = [];
  for (let i = 0; i < ids.length; i += LOTE_IDS) lotes.push(ids.slice(i, i + LOTE_IDS));
  const mapa = new Map();
  let i = 0;
  const trabajador = async () => {
    while (i < lotes.length) {
      const lote = lotes[i++];
      const w = (nit ? `nit_entidad='${nit}' AND ` : '') + `proceso_de_compra in(${lote.map(x => `'${soql(x)}'`).join(',')})`;
      const { data } = await getJSON(url(API_CONT, {
        $select: 'proceso_de_compra, proveedor_adjudicado, documento_proveedor, valor_del_contrato, estado_contrato',
        $where: w, $limit: 5000,
      }), { fresh, signal });
      for (const c of data) {
        if (!mapa.has(c.proceso_de_compra)) mapa.set(c.proceso_de_compra, []);
        mapa.get(c.proceso_de_compra).push(c);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALELO, lotes.length) }, trabajador));
  return mapa;
}

const progreso = p => { $('progreso').style.width = p + '%'; };

/* ===== Consulta principal ===== */
let filas = [];
let orden = { k: 'fecha', asc: false };
let abortCtl = null;

async function consultar({ fresh = false } = {}) {
  const f = leerFiltros();
  guardarEnURL(f);
  abortCtl?.abort(); abortCtl = new AbortController();
  const signal = abortCtl.signal;
  const est = $('estado'); est.className = 'estado'; est.textContent = 'Consultando procesos…';
  const t0 = performance.now();
  progreso(15);

  const q = url(API_PROC, {
    $select: 'id_del_portafolio, fecha_de_publicacion_del, referencia_del_proceso, nombre_del_procedimiento, tipo_de_contrato, estado_resumen, precio_base, urlproceso',
    $where: whereProc(f), $order: FECHA + ' DESC', $limit: LIMITE,
  });
  $('urlApi').textContent = q;
  try {
    const { data: procs } = await getJSON(q, { fresh, signal });
    est.textContent = `Cruzando ${fmtInt(procs.length)} procesos con contratos…`;
    progreso(50);
    const ids = [...new Set(procs.map(p => p.id_del_portafolio).filter(Boolean))];
    const cont = await contratosDe(ids, nitDe(f.entidad), { fresh, signal });

    filas = procs.map(p => {
      const cs = cont.get(p.id_del_portafolio) || [];
      return {
        fecha: (p.fecha_de_publicacion_del || '').slice(0, 10),
        ref: p.referencia_del_proceso || '',
        objeto: p.nombre_del_procedimiento || '',
        tipo: p.tipo_de_contrato || '',
        estado: cs.length ? cs.map(c => c.estado_contrato).join(' / ') : (p.estado_resumen || ''),
        precio: +p.precio_base || 0,
        proveedor: cs.map(c => c.proveedor_adjudicado).filter(Boolean).join(' / '),
        nitProv: cs.map(c => c.documento_proveedor).filter(Boolean).join(' / '),
        valor: cs.reduce((s, c) => s + (+c.valor_del_contrato || 0), 0),
        link: p.urlproceso?.url || '',
      };
    });
    const ms = Math.round(performance.now() - t0);
    est.textContent = `${fmtInt(filas.length)}${filas.length === LIMITE ? '+ (límite)' : ''} procesos · ${ms} ms`;
    $('titulo').textContent = `Procesos${f.anio ? ' · ' + f.anio : ''}`;
    pintar();
    progreso(0);
  } catch (e) {
    if (e.name === 'AbortError') return;
    progreso(0);
    est.className = 'estado err'; est.textContent = 'Error: ' + e.message;
  }
}

/* ===== Tabla ===== */
const COLS = [
  ['fecha', 'Publicación'],
  ['ref', 'Referencia'],
  ['objeto', 'Objeto'],
  ['proveedor', 'Proveedor'],
  ['nitProv', 'NIT / CC proveedor'],
  ['tipo', 'Tipo'],
  ['estado', 'Estado'],
  ['precio', 'Precio base', fmtCOP, true],
  ['valor', 'Valor contrato', v => v ? fmtCOP(v) : '', true],
];

function visibles() {
  const t = sinTildes($('fBuscar').value.trim().toLowerCase());
  const r = t ? filas.filter(x => sinTildes(`${x.proveedor} ${x.nitProv} ${x.objeto} ${x.ref}`.toLowerCase()).includes(t)) : filas.slice();
  const { k, asc } = orden;
  r.sort((a, b) => {
    const x = a[k], y = b[k];
    const c = typeof x === 'number' ? x - y : String(x).localeCompare(String(y), 'es');
    return asc ? c : -c;
  });
  return r;
}

function pintar() {
  const r = visibles();
  let h = '<thead><tr>' + COLS.map(([k, l, , n]) =>
    `<th data-k="${k}" class="c-${k} ${n ? 'num ' : ''}${orden.k === k ? 'ord' + (orden.asc ? ' asc' : '') : ''}">${l}</th>`).join('') + '<th></th></tr></thead><tbody>';
  for (const x of r) {
    h += '<tr>' + COLS.map(([k, l, fn, n]) => {
      if (k === 'proveedor' && !x.proveedor) return `<td data-l="${l}" class="c-proveedor sin">sin contrato</td>`;
      return `<td data-l="${l}" class="c-${k}${n ? ' num' : ''}">${esc(fn ? fn(x[k]) : x[k])}</td>`;
    }).join('');
    h += `<td class="c-link">${x.link ? `<a href="${esc(x.link)}" target="_blank" rel="noopener">SECOP ↗</a>` : ''}</td></tr>`;
  }
  $('lista').innerHTML = h + '</tbody>';
  $('btnCsv').hidden = !r.length;
  pintarKPIs(r);
}

function pintarKPIs(r) {
  let pb = 0, val = 0, conC = 0;
  const provs = new Set();
  for (const x of r) {
    pb += x.precio; val += x.valor;
    if (x.proveedor) { conC++; x.proveedor.split(' / ').forEach(p => provs.add(p.toLowerCase())); }
  }
  const k = [
    ['Procesos', fmtInt(r.length)],
    ['Con contrato', `${fmtInt(conC)} (${r.length ? Math.round(100 * conC / r.length) : 0}%)`],
    ['Proveedores distintos', fmtInt(provs.size)],
    ['Precio base total', fmtCorto(pb)],
    ['Valor contratado', fmtCorto(val)],
  ];
  $('kpis').innerHTML = k.map(([l, v]) => `<div class="kpi"><span>${l}</span><b>${v}</b></div>`).join('');
}

/* ===== CSV ===== */
function descargarCSV() {
  const f = leerFiltros();
  const rows = [COLS.map(c => c[1]).concat('URL'), ...visibles().map(x => COLS.map(([k]) => x[k]).concat(x.link))];
  const csv = '﻿' + rows.map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(';')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `secop_${f.entidad}_${f.anio || 'todos'}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

/* ===== Inicio ===== */
function init() {
  const p = new URLSearchParams(location.search);
  if (p.has('entidad')) $('fEntidad').value = p.get('entidad');
  if (p.has('texto')) $('fTexto').value = p.get('texto');
  const anioURL = p.get('anio') || '';

  let entidadPrevia = null;
  const ejecutar = async (fresh = false) => {
    const f = leerFiltros();
    if (f.entidad !== entidadPrevia || fresh) {
      try { await cargarAnios(f, entidadPrevia === null ? anioURL : undefined, fresh); } catch { /* se verá en la consulta */ }
      entidadPrevia = f.entidad;
    }
    consultar({ fresh });
  };

  $('filtros').addEventListener('submit', e => { e.preventDefault(); hoja(false); ejecutar(); });
  $('fAnio').addEventListener('change', () => ejecutar());
  $('btnRefrescar').addEventListener('click', () => ejecutar(true));
  $('btnCsv').addEventListener('click', descargarCSV);
  let tBuscar;
  $('fBuscar').addEventListener('input', () => { clearTimeout(tBuscar); tBuscar = setTimeout(pintar, 150); });
  $('lista').addEventListener('click', e => {
    const th = e.target.closest('th[data-k]'); if (!th) return;
    const k = th.dataset.k;
    orden = { k, asc: orden.k === k ? !orden.asc : !['fecha', 'precio', 'valor'].includes(k) };
    pintar();
  });
  ejecutar();
}
init();

/* ===== Hoja de filtros (<1000 px) ===== */
function hoja(abierta) { document.body.classList.toggle('sheet-open', abierta); }
$('btn-settings').addEventListener('click', () => hoja(!document.body.classList.contains('sheet-open')));
$('btn-done').addEventListener('click', () => hoja(false));
$('backdrop').addEventListener('click', () => hoja(false));
document.addEventListener('keydown', e => { if (e.key === 'Escape') hoja(false); });

/* ===== PWA ===== */
$('version').textContent = self.APP_VERSION;
AppUpdate.init();
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(console.warn));
}
if (matchMedia('(display-mode: standalone)').matches || navigator.standalone) $('fila-instalar').hidden = true;
let promptInstalar = null;
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault(); promptInstalar = e; $('btnInstall').hidden = false; $('ayuda-instalar').hidden = true;
});
$('btnInstall').addEventListener('click', async () => {
  if (!promptInstalar) return;
  promptInstalar.prompt(); await promptInstalar.userChoice;
  promptInstalar = null; $('fila-instalar').hidden = true;
});
