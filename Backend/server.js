const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', 1);

const origenesPermitidos = [
  'https://el-pez-gordo-frontend.vercel.app',
  'http://localhost:3000',
  'http://127.0.0.1:5500',
  'http://localhost:5500',
];

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || origenesPermitidos.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Origen no permitido por CORS'));
    },
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-pos-token', 'x-admin-token'],
  })
);

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use(express.json({ limit: '50kb' }));

const VENTANA_MS = 60 * 1000;
const MAX_PETICIONES_POR_VENTANA = 90;
const registroPeticiones = new Map();

function limitarPeticiones(req, res, next) {
  const ahora = Date.now();
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  let entrada = registroPeticiones.get(ip);

  if (!entrada || ahora > entrada.resetAt) {
    entrada = { count: 1, resetAt: ahora + VENTANA_MS };
    registroPeticiones.set(ip, entrada);
  } else {
    entrada.count += 1;
  }

  if (registroPeticiones.size > 1000) {
    for (const [key, val] of registroPeticiones.entries()) {
      if (ahora > val.resetAt) {
        registroPeticiones.delete(key);
      }
    }
  }

  if (entrada.count > MAX_PETICIONES_POR_VENTANA) {
    const segundosRestantes = Math.max(1, Math.ceil((entrada.resetAt - ahora) / 1000));
    res.set('Retry-After', String(segundosRestantes));
    return res.status(429).json({
      ok: false,
      error: 'Demasiadas peticiones. Espera un momento e inténtalo de nuevo.',
    });
  }

  return next();
}

const intentosLoginAdmin = new Map();
function limitarLoginAdmin(req, res, next) {
  const ahora = Date.now();
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const ventana = 60 * 1000;
  let actual = intentosLoginAdmin.get(ip);

  if (!actual || ahora > actual.resetAt) {
    actual = { count: 1, resetAt: ahora + ventana };
    intentosLoginAdmin.set(ip, actual);
  } else {
    actual.count += 1;
  }

  if (actual.count > 10) {
    const segs = Math.max(1, Math.ceil((actual.resetAt - ahora) / 1000));
    res.set('Retry-After', String(segs));
    return res.status(429).json({
      ok: false,
      error: 'Demasiados intentos de acceso Admin. Espera un minuto.',
    });
  }

  return next();
}

app.use('/api', limitarPeticiones);

const PRECIOS_CATALOGO = new Map([
  ['Cevichifle pescado Pequeño', 1.25],
  ['Cevichifle pescado Grande', 1.75],
  ['Cevichifle camarón', 2.00],
  ['Cevichifle mixto', 2.50],
  ['Ceviche pescado Pequeño', 2.00],
  ['Ceviche pescado Grande', 2.50],
  ['Ceviche camarón Pequeño', 2.50],
  ['Ceviche camarón Grande', 3.00],
  ['Ceviche mixto', 3.00],
  ['Pollo hornado Pequeño', 1.25],
  ['Pollo hornado Grande', 1.75],
  ['Arroz con pollo Pequeño', 1.25],
  ['Arroz con pollo Grande', 1.75],
  ['Arroz mixto pechuga', 2.00],
  ['Arroz mixto con pernil', 2.25],
  ['Carne mechada', 2.00],
  ['Contenedores', 0.25],
  ['Colas', 0.50],
]);

const PRODUCTOS_SIN_FIDELIDAD = new Set(['Colas', 'Contenedores']);
const CATEGORIAS_SIN_FIDELIDAD = new Set(['bebida', 'bebidas', 'drink', 'drinks', 'extra', 'extras']);
const META_FIDELIDAD_PLATOS = 8;

const ADMIN_SECRET =
  process.env.ADMIN_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
const DURACION_TOKEN_MS = 8 * 60 * 60 * 1000;

function compararSeguro(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function emitirTokenAdmin() {
  const exp = Date.now() + DURACION_TOKEN_MS;
  const payload = Buffer.from(JSON.stringify({ role: 'admin', exp })).toString('base64url');
  const firma = crypto
    .createHmac('sha256', ADMIN_SECRET)
    .update(payload)
    .digest('base64url');
  return { token: `${payload}.${firma}`, expiresAt: exp };
}

function verificarTokenAdmin(token) {
  if (!token || typeof token !== 'string') return null;
  const partes = token.split('.');
  if (partes.length !== 2) return null;
  const [payload, firma] = partes;
  const firmaEsperada = crypto
    .createHmac('sha256', ADMIN_SECRET)
    .update(payload)
    .digest('base64url');

  if (!compararSeguro(firma, firmaEsperada)) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.role !== 'admin' || typeof data.exp !== 'number') return null;
    if (Date.now() > data.exp) return null;
    return data;
  } catch (_) {
    return null;
  }
}

function extraerTokenRequest(req) {
  const authHeader = req.header('authorization') || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  return (req.header('x-admin-token') || req.header('x-pos-token') || '').trim();
}

function exigirAdmin(req, res, next) {
  if (!process.env.ADMIN_PIN) {
    return res.status(503).json({
      ok: false,
      error: 'Perfil Admin no configurado en el servidor',
    });
  }
  const token = extraerTokenRequest(req);
  const sesion = verificarTokenAdmin(token);
  if (!sesion) {
    return res.status(401).json({
      ok: false,
      error: 'Sesión de Administrador requerida o expirada',
    });
  }
  req.adminSession = sesion;
  return next();
}

app.post('/api/admin/login', limitarLoginAdmin, (req, res) => {
  const pinConfigurado = process.env.ADMIN_PIN;
  if (!pinConfigurado) {
    return res.status(503).json({
      ok: false,
      error: 'ADMIN_PIN no está configurado en el servidor',
    });
  }

  const pinRecibido = req.body && req.body.pin !== undefined ? String(req.body.pin).trim() : '';
  if (!pinRecibido || !compararSeguro(pinRecibido, String(pinConfigurado).trim())) {
    return res.status(401).json({
      ok: false,
      error: 'PIN de Administrador incorrecto',
    });
  }

  const sesion = emitirTokenAdmin();
  return res.json({
    ok: true,
    role: 'admin',
    token: sesion.token,
    expiresAt: sesion.expiresAt,
  });
});

app.get('/api/admin/verify', (req, res) => {
  const token = extraerTokenRequest(req);
  const sesion = verificarTokenAdmin(token);
  if (!sesion) {
    return res.status(401).json({ ok: false, valid: false });
  }
  return res.json({ ok: true, valid: true, role: 'admin', expiresAt: sesion.expiresAt });
});

const useSSL = process.env.DB_SSL === 'true';
const rejectUnauthorized = process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false';

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 4000,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'el_pez_gordo',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  ssl: useSSL
    ? {
        minVersion: 'TLSv1.2',
        rejectUnauthorized,
      }
    : undefined,
});

function esPlatoElegibleFidelidad(item) {
  const nombre = String(item.producto_nombre ?? item.nombre ?? '').trim();
  const categoria = String(item.categoria || '').trim().toLowerCase();
  if (PRODUCTOS_SIN_FIDELIDAD.has(nombre)) return false;
  if (CATEGORIAS_SIN_FIDELIDAD.has(categoria)) return false;
  return true;
}

app.get('/api/health', async (req, res) => {
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.ping();
    conn.release();
    return res.json({
      ok: true,
      mensaje: 'Backend El Pez Gordo conectado a la BD',
    });
  } catch (err) {
    if (conn) {
      try {
        conn.release();
      } catch (_) {}
    }
    console.error('Error en /api/health:', err);
    return res.status(500).json({
      ok: false,
      error: 'Error de conexión a la base de datos',
    });
  }
});

// ==========================================
// FACTURACIÓN Y FIDELIDAD (8 PLATOS -> 9NO GRATIS)
// ==========================================

app.get('/api/clientes', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) {
      return res.json({ ok: true, clientes: [] });
    }
    const like = `%${q}%`;
    const [rows] = await pool.query(
      `SELECT id, identificacion, nombre, telefono, correo, platos_acumulados, gratis_disponibles
       FROM clientes
       WHERE identificacion LIKE ? OR nombre LIKE ?
       ORDER BY nombre ASC
       LIMIT 15`,
      [like, like]
    );
    return res.json({ ok: true, clientes: rows });
  } catch (err) {
    console.error('Error en GET /api/clientes:', err);
    return res.status(500).json({ ok: false, error: 'Error buscando clientes' });
  }
});

app.post('/api/clientes', async (req, res) => {
  try {
    const identificacion = String(req.body?.identificacion || '').trim().slice(0, 20);
    const nombre = String(req.body?.nombre || '').trim().slice(0, 150);
    const telefono = String(req.body?.telefono || '').trim().slice(0, 25) || null;
    const correo = String(req.body?.correo || '').trim().slice(0, 120) || null;

    if (!identificacion || !nombre) {
      return res.status(400).json({
        ok: false,
        error: 'Cédula/RUC y nombre son obligatorios para facturación',
      });
    }

    await pool.query(
      `INSERT INTO clientes (identificacion, nombre, telefono, correo)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         nombre = VALUES(nombre),
         telefono = VALUES(telefono),
         correo = VALUES(correo)`,
      [identificacion, nombre, telefono, correo]
    );

    const [rows] = await pool.query(
      `SELECT id, identificacion, nombre, telefono, correo, platos_acumulados, gratis_disponibles
       FROM clientes
       WHERE identificacion = ?
       LIMIT 1`,
      [identificacion]
    );

    return res.status(201).json({ ok: true, cliente: rows[0] });
  } catch (err) {
    console.error('Error en POST /api/clientes:', err);
    return res.status(500).json({ ok: false, error: 'Error guardando datos del cliente' });
  }
});

app.post('/api/fidelidad/cobrar', async (req, res) => {
  let conn;
  try {
    const {
      clienteId = null,
      identificacion = '',
      ventaId = null,
      items = [],
      canjeoGratis = false,
    } = req.body || {};

    const idClienteNum = Number(clienteId);
    const identLimpia = String(identificacion || '').trim();

    if ((!Number.isInteger(idClienteNum) || idClienteNum <= 0) && !identLimpia) {
      return res.status(400).json({
        ok: false,
        error: 'Debes indicar clienteId o identificacion del cliente',
      });
    }

    const listaItems = Array.isArray(items) ? items : [];
    const elegibles = listaItems
      .filter((it) => Number(it.cantidad) > 0 && esPlatoElegibleFidelidad(it))
      .map((it) => {
        const nombre = String(it.producto_nombre ?? it.nombre ?? '').trim().slice(0, 120);
        const precioCatalogo = PRECIOS_CATALOGO.get(nombre);
        const precio = precioCatalogo !== undefined ? precioCatalogo : Number(it.precio_unitario ?? it.precio ?? 0);
        return {
          nombre,
          cantidad: Number(it.cantidad),
          precio: Number.isFinite(precio) ? precio : 0,
        };
      });

    const platosSumados = elegibles.reduce((sum, it) => sum + it.cantidad, 0);

    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [rows] = Number.isInteger(idClienteNum) && idClienteNum > 0
      ? await conn.query('SELECT * FROM clientes WHERE id = ? FOR UPDATE', [idClienteNum])
      : await conn.query('SELECT * FROM clientes WHERE identificacion = ? FOR UPDATE', [identLimpia]);

    if (!rows.length) {
      await conn.rollback();
      conn.release();
      return res.status(404).json({ ok: false, error: 'Cliente no encontrado' });
    }

    const cliente = rows[0];
    let gratisDisponibles = Number(cliente.gratis_disponibles || 0);
    let descuento = 0;
    let platoGratis = null;

    if (canjeoGratis && gratisDisponibles > 0 && elegibles.length > 0) {
      const menor = elegibles.reduce((min, cur) => (cur.precio < min.precio ? cur : min));
      descuento = Number(menor.precio.toFixed(2));
      platoGratis = menor.nombre;
      gratisDisponibles -= 1;

      await conn.query(
        `INSERT INTO fidelidad_canjes (cliente_id, pedido_id, plato_nombre, monto_descontado)
         VALUES (?, ?, ?, ?)`,
        [cliente.id, ventaId || null, platoGratis, descuento]
      );
    }

    const totalAcumulado = Number(cliente.platos_acumulados || 0) + platosSumados;
    const nuevosGratis = Math.floor(totalAcumulado / META_FIDELIDAD_PLATOS);
    const platosAcumulados = totalAcumulado % META_FIDELIDAD_PLATOS;
    gratisDisponibles += nuevosGratis;

    await conn.query(
      `UPDATE clientes
       SET platos_acumulados = ?, gratis_disponibles = ?
       WHERE id = ?`,
      [platosAcumulados, gratisDisponibles, cliente.id]
    );

    await conn.commit();
    conn.release();
    conn = null;

    const [actualizados] = await pool.query(
      `SELECT id, identificacion, nombre, telefono, correo, platos_acumulados, gratis_disponibles
       FROM clientes
       WHERE id = ?`,
      [cliente.id]
    );

    return res.json({
      ok: true,
      cliente: actualizados[0],
      platosSumados,
      nuevosGratis,
      descuento,
      platoGratis,
    });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (_) {}
      try { conn.release(); } catch (_) {}
    }
    console.error('Error en POST /api/fidelidad/cobrar:', err);
    return res.status(500).json({ ok: false, error: 'Error procesando fidelidad' });
  }
});

app.post('/api/fidelidad/sync', async (req, res) => {
  const eventos = Array.isArray(req.body?.eventos) ? req.body.eventos : [];
  let clientesSincronizados = 0;
  let cobrosSincronizados = 0;

  for (const ev of eventos) {
    try {
      if (ev?.tipo === 'UPSERT_CLIENTE' && ev.payload?.identificacion && ev.payload?.nombre) {
        await pool.query(
          `INSERT INTO clientes (identificacion, nombre, telefono, correo)
           VALUES (?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             nombre = VALUES(nombre),
             telefono = VALUES(telefono),
             correo = VALUES(correo)`,
          [
            String(ev.payload.identificacion).trim().slice(0, 20),
            String(ev.payload.nombre).trim().slice(0, 150),
            ev.payload.telefono ? String(ev.payload.telefono).trim().slice(0, 25) : null,
            ev.payload.correo ? String(ev.payload.correo).trim().slice(0, 120) : null,
          ]
        );
        clientesSincronizados += 1;
      } else if (ev?.tipo === 'COBRO_FIDELIDAD' && ev.payload?.identificacion) {
        const conn = await pool.getConnection();
        try {
          await conn.beginTransaction();
          const [rows] = await conn.query(
            'SELECT * FROM clientes WHERE identificacion = ? FOR UPDATE',
            [String(ev.payload.identificacion).trim()]
          );
          if (rows.length) {
            const cliente = rows[0];
            const elegibles = (Array.isArray(ev.payload.items) ? ev.payload.items : []).filter(
              (it) => Number(it.cantidad) > 0 && esPlatoElegibleFidelidad(it)
            );
            const platosSumados = elegibles.reduce((s, it) => s + Number(it.cantidad || 0), 0);
            let gratisDisponibles = Number(cliente.gratis_disponibles || 0);

            if (ev.payload.canjeoGratis && gratisDisponibles > 0 && elegibles.length > 0) {
              const menor = elegibles.reduce((min, cur) =>
                Number(cur.precio_unitario ?? cur.precio ?? 0) < Number(min.precio_unitario ?? min.precio ?? 0)
                  ? cur
                  : min
              );
              const monto = Number(menor.precio_unitario ?? menor.precio ?? 0);
              gratisDisponibles -= 1;
              await conn.query(
                `INSERT INTO fidelidad_canjes (cliente_id, pedido_id, plato_nombre, monto_descontado)
                 VALUES (?, ?, ?, ?)`,
                [cliente.id, ev.payload.ventaId || null, menor.producto_nombre || menor.nombre || 'Plato', monto]
              );
            }

            const totalAcum = Number(cliente.platos_acumulados || 0) + platosSumados;
            const nuevosGratis = Math.floor(totalAcum / META_FIDELIDAD_PLATOS);
            const platosAcumulados = totalAcum % META_FIDELIDAD_PLATOS;
            gratisDisponibles += nuevosGratis;

            await conn.query(
              `UPDATE clientes
               SET platos_acumulados = ?, gratis_disponibles = ?
               WHERE id = ?`,
              [platosAcumulados, gratisDisponibles, cliente.id]
            );
            await conn.commit();
            cobrosSincronizados += 1;
          } else {
            await conn.rollback();
          }
        } catch (txErr) {
          await conn.rollback();
          throw txErr;
        } finally {
          conn.release();
        }
      }
    } catch (err) {
      console.error('Error en sync de fidelidad:', err);
    }
  }

  return res.json({
    ok: true,
    procesados: clientesSincronizados + cobrosSincronizados,
    clientesSincronizados,
    cobrosSincronizados,
  });
});

app.get('/api/ventas', exigirAdmin, async (req, res) => {
  try {
    const fechaRaw = req.query.fecha ? String(req.query.fecha).trim() : null;
    const mesRaw = req.query.mes ? String(req.query.mes).trim() : null;

    const fecha = fechaRaw && /^\d{4}-\d{2}-\d{2}$/.test(fechaRaw) ? fechaRaw : null;
    const mes = mesRaw && /^\d{4}-\d{2}$/.test(mesRaw) ? mesRaw : null;

    let ventasQuery = `
      SELECT id, numero_comanda, fecha, hora, nota, detalles, total, efectivo_recibido, vuelto, creado_en
      FROM ventas
    `;
    const params = [];

    if (fecha) {
      ventasQuery += ' WHERE fecha = ? ORDER BY id DESC';
      params.push(fecha);
    } else if (mes) {
      ventasQuery += ' WHERE fecha LIKE ? ORDER BY id DESC LIMIT 2000';
      params.push(`${mes}-%`);
    } else {
      ventasQuery += ' ORDER BY id DESC LIMIT 250';
    }

    const [ventasRows] = await pool.query(ventasQuery, params);
    if (!ventasRows.length) {
      return res.json({ ok: true, ventas: [] });
    }

    const ids = ventasRows.map((v) => v.id);
    const placeholders = ids.map(() => '?').join(',');
    const [itemsRows] = await pool.query(
      `SELECT id, venta_id, producto_nombre, precio_unitario, cantidad, subtotal
       FROM venta_items
       WHERE venta_id IN (${placeholders})
       ORDER BY id ASC`,
      ids
    );

    const itemsByVenta = new Map();
    for (const item of itemsRows) {
      if (!itemsByVenta.has(item.venta_id)) {
        itemsByVenta.set(item.venta_id, []);
      }
      itemsByVenta.get(item.venta_id).push(item);
    }

    const resultado = ventasRows.map((v) => ({
      ...v,
      items: itemsByVenta.get(v.id) || [],
    }));

    return res.json({ ok: true, ventas: resultado });
  } catch (err) {
    console.error('Error en GET /api/ventas:', err);
    return res.status(500).json({
      ok: false,
      error: 'No se pudieron obtener las ventas',
    });
  }
});

app.post('/api/ventas', exigirAdmin, async (req, res) => {
  let conn;
  try {
    const {
      fecha,
      hora,
      nota = '',
      detalles = '',
      efectivo_recibido = 0,
      vuelto = 0,
      items = [],
      cliente_id = null,
      tipo_comprobante = 'consumidor_final',
      canjeo_gratis = false,
    } = req.body || {};

    if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
      return res.status(400).json({
        ok: false,
        error: 'La venta debe incluir entre 1 y 50 productos en items',
      });
    }

    const normalizados = [];
    for (const it of items) {
      const nombreLimpio = String(it.producto_nombre ?? it.nombre ?? '')
        .trim()
        .slice(0, 100);
      const cantidad = Number(it.cantidad);

      if (!nombreLimpio || !PRECIOS_CATALOGO.has(nombreLimpio)) {
        return res.status(400).json({
          ok: false,
          error: `Producto no válido o no registrado en el catálogo: ${nombreLimpio || 'sin nombre'}`,
        });
      }

      if (!Number.isInteger(cantidad) || cantidad <= 0 || cantidad > 500) {
        return res.status(400).json({
          ok: false,
          error: 'Cantidad inválida en uno de los productos',
        });
      }

      const precioOficial = PRECIOS_CATALOGO.get(nombreLimpio);
      const subtotalRedondeado = Number((precioOficial * cantidad).toFixed(2));

      normalizados.push({
        producto_nombre: nombreLimpio,
        precio_unitario: precioOficial,
        cantidad,
        subtotal: subtotalRedondeado,
      });
    }

    const subtotalCatalogo = Number(
      normalizados.reduce((acc, row) => acc + row.subtotal, 0).toFixed(2)
    );

    const comprobanteLimpio = tipo_comprobante === 'factura' ? 'factura' : 'consumidor_final';
    const clienteIdNum = Number(cliente_id);
    const tieneCliente = Number.isInteger(clienteIdNum) && clienteIdNum > 0;

    if (comprobanteLimpio === 'factura' && !tieneCliente) {
      return res.status(400).json({
        ok: false,
        error: 'Para emitir factura debes asociar un cliente registrado',
      });
    }

    const efectivoNum = Number(efectivo_recibido || 0);
    const vueltoNum = Number(vuelto || 0);

    if (!Number.isFinite(efectivoNum) || efectivoNum < 0 || efectivoNum > 100000) {
      return res.status(400).json({
        ok: false,
        error: 'Monto de efectivo recibido inválido',
      });
    }

    if (!Number.isFinite(vueltoNum) || vueltoNum < 0 || vueltoNum > 100000) {
      return res.status(400).json({
        ok: false,
        error: 'Monto de vuelto inválido',
      });
    }

    const efectivoRedondeado = Number(efectivoNum.toFixed(2));
    const vueltoRedondeado = Number(vueltoNum.toFixed(2));

    const resumenDetalles =
      detalles && String(detalles).trim()
        ? String(detalles).trim().slice(0, 500)
        : normalizados
            .map((it) => `${it.cantidad}x ${it.producto_nombre}`)
            .join(', ')
            .slice(0, 500);

    const ahora = new Date();
    const fechaRaw = fecha ? String(fecha).trim() : '';
    const horaRaw = hora ? String(hora).trim() : '';

    const fechaStr = /^\d{4}-\d{2}-\d{2}$/.test(fechaRaw)
      ? fechaRaw
      : ahora.toISOString().slice(0, 10);

    const horaStr = /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(horaRaw)
      ? horaRaw
      : ahora.toTimeString().slice(0, 8);

    const notaLimpia = String(nota || '').trim().slice(0, 255);

    conn = await pool.getConnection();
    await conn.beginTransaction();

    let descuentoFidelidad = 0;
    let platoCanjeado = null;
    let clienteActualizado = null;

    if (tieneCliente) {
      const [cliRows] = await conn.query(
        'SELECT * FROM clientes WHERE id = ? FOR UPDATE',
        [clienteIdNum]
      );
      if (!cliRows.length) {
        await conn.rollback();
        conn.release();
        return res.status(404).json({ ok: false, error: 'Cliente de facturación no encontrado' });
      }

      const cliente = cliRows[0];
      let gratisDisponibles = Number(cliente.gratis_disponibles || 0);
      const elegibles = normalizados.filter((row) => esPlatoElegibleFidelidad(row));
      const platosSumados = elegibles.reduce((sum, row) => sum + row.cantidad, 0);

      if (canjeo_gratis && gratisDisponibles > 0 && elegibles.length > 0) {
        const menor = elegibles.reduce((min, cur) =>
          cur.precio_unitario < min.precio_unitario ? cur : min
        );
        descuentoFidelidad = Number(menor.precio_unitario.toFixed(2));
        platoCanjeado = menor.producto_nombre;
        gratisDisponibles -= 1;
      }

      const totalAcum = Number(cliente.platos_acumulados || 0) + platosSumados;
      const nuevosGratis = Math.floor(totalAcum / META_FIDELIDAD_PLATOS);
      const platosAcumulados = totalAcum % META_FIDELIDAD_PLATOS;
      gratisDisponibles += nuevosGratis;

      await conn.query(
        `UPDATE clientes
         SET platos_acumulados = ?, gratis_disponibles = ?
         WHERE id = ?`,
        [platosAcumulados, gratisDisponibles, cliente.id]
      );

      clienteActualizado = {
        id: cliente.id,
        identificacion: cliente.identificacion,
        nombre: cliente.nombre,
        platos_acumulados: platosAcumulados,
        gratis_disponibles: gratisDisponibles,
        nuevos_gratis: nuevosGratis,
      };
    }

    const totalCalculado = Number(Math.max(0, subtotalCatalogo - descuentoFidelidad).toFixed(2));

    if (efectivoRedondeado > 0) {
      if (efectivoRedondeado + 0.009 < totalCalculado) {
        await conn.rollback();
        conn.release();
        return res.status(400).json({
          ok: false,
          error: 'El efectivo recibido es menor al total de la venta',
        });
      }
      const vueltoEsperado = Number(Math.max(0, efectivoRedondeado - totalCalculado).toFixed(2));
      if (Math.abs(vueltoRedondeado - vueltoEsperado) > 0.02) {
        await conn.rollback();
        conn.release();
        return res.status(400).json({
          ok: false,
          error: 'El vuelto calculado no coincide con el efectivo recibido y el total',
        });
      }
    }

    const [maxRows] = await conn.query(
      'SELECT COALESCE(MAX(numero_comanda), 0) AS max_comanda FROM ventas FOR UPDATE'
    );
    const numeroComanda = Number(maxRows[0].max_comanda) + 1;

    const [ventaResult] = await conn.query(
      `INSERT INTO ventas
        (numero_comanda, fecha, hora, nota, detalles, total, efectivo_recibido, vuelto)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        numeroComanda,
        fechaStr,
        horaStr,
        notaLimpia,
        resumenDetalles,
        totalCalculado,
        efectivoRedondeado,
        vueltoRedondeado,
      ]
    );

    const ventaId = ventaResult.insertId;

    if (clienteActualizado && platoCanjeado) {
      await conn.query(
        `INSERT INTO fidelidad_canjes (cliente_id, pedido_id, plato_nombre, monto_descontado)
         VALUES (?, ?, ?, ?)`,
        [clienteActualizado.id, ventaId, platoCanjeado, descuentoFidelidad]
      );
    }

    for (const row of normalizados) {
      await conn.query(
        `INSERT INTO venta_items
          (venta_id, producto_nombre, precio_unitario, cantidad, subtotal)
         VALUES (?, ?, ?, ?, ?)`,
        [
          ventaId,
          row.producto_nombre,
          row.precio_unitario,
          row.cantidad,
          row.subtotal,
        ]
      );
    }

    await conn.commit();
    conn.release();
    conn = null;

    return res.status(201).json({
      ok: true,
      venta: {
        id: ventaId,
        numero_comanda: numeroComanda,
        fecha: fechaStr,
        hora: horaStr,
        nota: notaLimpia,
        detalles: resumenDetalles,
        subtotal: subtotalCatalogo,
        descuento_fidelidad: descuentoFidelidad,
        plato_canjeado: platoCanjeado,
        total: totalCalculado,
        efectivo_recibido: efectivoRedondeado,
        vuelto: vueltoRedondeado,
        tipo_comprobante: comprobanteLimpio,
        cliente: clienteActualizado,
        items: normalizados,
      },
    });
  } catch (err) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (_) {}
      try {
        conn.release();
      } catch (_) {}
    }
    console.error('Error en POST /api/ventas:', err);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo registrar la venta',
    });
  }
});

app.delete('/api/ventas/:id', exigirAdmin, async (req, res) => {
  let conn;
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ ok: false, error: 'ID inválido' });
    }

    conn = await pool.getConnection();
    await conn.beginTransaction();

    await conn.query('DELETE FROM venta_items WHERE venta_id = ?', [id]);
    const [result] = await conn.query('DELETE FROM ventas WHERE id = ?', [id]);

    if (result.affectedRows === 0) {
      await conn.rollback();
      conn.release();
      return res.status(404).json({ ok: false, error: 'Venta no encontrada' });
    }

    await conn.commit();
    conn.release();
    conn = null;

    return res.json({ ok: true, id });
  } catch (err) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (_) {}
      try {
        conn.release();
      } catch (_) {}
    }
    console.error('Error en DELETE /api/ventas/:id:', err);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo eliminar la venta',
    });
  }
});

app.get('/api/egresos', exigirAdmin, async (req, res) => {
  try {
    const mesRaw = req.query.mes ? String(req.query.mes).trim() : null;
    const mes = mesRaw && /^\d{4}-\d{2}$/.test(mesRaw) ? mesRaw : null;

    let query = `SELECT id, fecha, hora, descripcion, monto, creado_en FROM egresos`;
    const params = [];

    if (mes) {
      query += ` WHERE fecha LIKE ? ORDER BY id DESC LIMIT 1000`;
      params.push(`${mes}-%`);
    } else {
      query += ` ORDER BY id DESC LIMIT 250`;
    }

    const [rows] = await pool.query(query, params);
    return res.json({ ok: true, egresos: rows });
  } catch (err) {
    console.error('Error en GET /api/egresos:', err);
    return res.status(500).json({
      ok: false,
      error: 'No se pudieron obtener los egresos',
    });
  }
});

app.post('/api/egresos', exigirAdmin, async (req, res) => {
  try {
    const { fecha, hora, descripcion = '', monto } = req.body || {};
    const descLimpia = String(descripcion).trim().slice(0, 255);
    const montoNum = Number(monto);

    if (!descLimpia) {
      return res.status(400).json({ ok: false, error: 'La descripción es obligatoria' });
    }
    if (!Number.isFinite(montoNum) || montoNum <= 0 || montoNum > 100000) {
      return res.status(400).json({ ok: false, error: 'Monto de egreso inválido' });
    }

    const ahora = new Date();
    const fechaRaw = fecha ? String(fecha).trim() : '';
    const horaRaw = hora ? String(hora).trim() : '';

    const fechaStr = /^\d{4}-\d{2}-\d{2}$/.test(fechaRaw)
      ? fechaRaw
      : ahora.toISOString().slice(0, 10);

    const horaStr = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(horaRaw)
      ? (horaRaw.length === 5 ? `${horaRaw}:00` : horaRaw)
      : ahora.toTimeString().slice(0, 8);

    const montoRedondeado = Number(montoNum.toFixed(2));

    const [result] = await pool.query(
      `INSERT INTO egresos (fecha, hora, descripcion, monto) VALUES (?, ?, ?, ?)`,
      [fechaStr, horaStr, descLimpia, montoRedondeado]
    );

    return res.status(201).json({
      ok: true,
      egreso: {
        id: result.insertId,
        fecha: fechaStr,
        hora: horaStr.slice(0, 5),
        descripcion: descLimpia,
        monto: montoRedondeado,
      },
    });
  } catch (err) {
    console.error('Error en POST /api/egresos:', err);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo registrar el egreso',
    });
  }
});

app.delete('/api/egresos/:id', exigirAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ ok: false, error: 'ID inválido' });
    }

    await pool.query('DELETE FROM egresos WHERE id = ?', [id]);
    return res.json({ ok: true });
  } catch (err) {
    console.error('Error en DELETE /api/egresos/:id:', err);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo eliminar el egreso',
    });
  }
});

app.get('/api/admin/resumen', exigirAdmin, async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT COUNT(*) AS total_ventas, COALESCE(SUM(total), 0) AS monto_total FROM ventas`
    );
    return res.json({
      ok: true,
      resumen: rows[0],
    });
  } catch (err) {
    console.error('Error en GET /api/admin/resumen:', err);
    return res.status(500).json({
      ok: false,
      error: 'No se pudo obtener el resumen administrativo',
    });
  }
});

app.use((err, req, res, next) => {
  if (err && err.message === 'Origen no permitido por CORS') {
    return res.status(403).json({ ok: false, error: 'Origen no permitido' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: 'JSON inválido' });
  }
  return next(err);
});

app.listen(PORT, () => {
  console.log(`Servidor El Pez Gordo escuchando en http://localhost:${PORT}`);
});