require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');

const app = express();
const PORT = process.env.PORT || 3000;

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
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'x-pos-token'],
  })
);

app.disable('x-powered-by');
app.use(express.json({ limit: '50kb' }));

function validarTokenPOS(req, res, next) {
  if (!process.env.POS_API_TOKEN) return next();
  const token = req.header('x-pos-token');
  if (!token || token !== process.env.POS_API_TOKEN) {
    return res.status(401).json({ ok: false, error: 'No autorizado' });
  }
  return next();
}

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

// Ruta de verificación de salud y conexión a la BD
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

// Listar ventas recientes (con sus ítems)
app.get('/api/ventas', validarTokenPOS, async (req, res) => {
  try {
    const fechaRaw = req.query.fecha ? String(req.query.fecha).trim() : null;
    const fecha = fechaRaw && /^\d{4}-\d{2}-\d{2}$/.test(fechaRaw) ? fechaRaw : null;

    let ventasQuery = `
      SELECT id, numero_comanda, fecha, hora, nota, detalles, total, efectivo_recibido, vuelto, creado_en
      FROM ventas
    `;
    const params = [];

    if (fecha) {
      ventasQuery += ' WHERE fecha = ?';
      params.push(fecha);
    }

    ventasQuery += ' ORDER BY id DESC LIMIT 100';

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

// Registrar una nueva venta y asignar número de comanda correlativo
app.post('/api/ventas', validarTokenPOS, async (req, res) => {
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
    } = req.body || {};

    if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
      return res.status(400).json({
        ok: false,
        error: 'La venta debe incluir entre 1 y 50 productos en items',
      });
    }

    const normalizados = [];
    for (const it of items) {
      const precio = Number(it.precio_unitario ?? it.precio);
      const cantidad = Number(it.cantidad);

      if (!Number.isFinite(precio) || precio < 0 || precio > 10000) {
        return res.status(400).json({
          ok: false,
          error: 'Precio unitario inválido en uno de los productos',
        });
      }

      if (!Number.isInteger(cantidad) || cantidad <= 0 || cantidad > 500) {
        return res.status(400).json({
          ok: false,
          error: 'Cantidad inválida en uno de los productos',
        });
      }

      const precioRedondeado = Number(precio.toFixed(2));
      const subtotalRedondeado = Number((precioRedondeado * cantidad).toFixed(2));
      const nombreLimpio = String(it.producto_nombre ?? it.nombre ?? 'Producto')
        .trim()
        .slice(0, 100);

      normalizados.push({
        producto_nombre: nombreLimpio || 'Producto',
        precio_unitario: precioRedondeado,
        cantidad,
        subtotal: subtotalRedondeado,
      });
    }

    const totalCalculado = Number(
      normalizados.reduce((acc, row) => acc + row.subtotal, 0).toFixed(2)
    );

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

    const [maxRows] = await conn.query(
      'SELECT COALESCE(MAX(numero_comanda), 0) AS max_comanda FROM ventas'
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
        total: totalCalculado,
        efectivo_recibido: efectivoRedondeado,
        vuelto: vueltoRedondeado,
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