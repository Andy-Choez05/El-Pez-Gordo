require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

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
  try {
    const conn = await pool.getConnection();
    await conn.ping();
    conn.release();
    res.json({
      ok: true,
      mensaje: 'Backend El Pez Gordo conectado a la BD',
    });
  } catch (err) {
    console.error('Error en /api/health:', err);
    res.status(500).json({
      ok: false,
      error: 'Error de conexión a la base de datos',
      detalle: err.message,
    });
  }
});

// Listar ventas recientes (con sus ítems)
app.get('/api/ventas', async (req, res) => {
  try {
    const fecha = req.query.fecha ? String(req.query.fecha).trim() : null;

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

    res.json({ ok: true, ventas: resultado });
  } catch (err) {
    console.error('Error en GET /api/ventas:', err);
    res.status(500).json({
      ok: false,
      error: 'No se pudieron obtener las ventas',
      detalle: err.message,
    });
  }
});

// Registrar una nueva venta y asignar número de comanda correlativo
app.post('/api/ventas', async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const {
      fecha,
      hora,
      nota = '',
      detalles = '',
      total,
      efectivo_recibido = 0,
      vuelto = 0,
      items = [],
    } = req.body || {};

    if (!Array.isArray(items) || items.length === 0) {
      conn.release();
      return res.status(400).json({
        ok: false,
        error: 'La venta debe incluir al menos un producto en items',
      });
    }

    await conn.beginTransaction();

    const [maxRows] = await conn.query(
      'SELECT COALESCE(MAX(numero_comanda), 0) AS max_comanda FROM ventas'
    );
    const numeroComanda = Number(maxRows[0].max_comanda) + 1;

    const normalizados = items.map((it) => {
      const precio = Number(it.precio_unitario ?? it.precio ?? 0);
      const cantidad = Number(it.cantidad ?? 1);
      const subtotal = Number(it.subtotal ?? precio * cantidad);
      return {
        producto_nombre: String(it.producto_nombre ?? it.nombre ?? 'Producto'),
        precio_unitario: Number(precio.toFixed(2)),
        cantidad,
        subtotal: Number(subtotal.toFixed(2)),
      };
    });

    const totalCalculado =
      total !== undefined && total !== null && total !== ''
        ? Number(Number(total).toFixed(2))
        : Number(
            normalizados.reduce((acc, row) => acc + row.subtotal, 0).toFixed(2)
          );

    const efectivoNum = Number(Number(efectivo_recibido || 0).toFixed(2));
    const vueltoNum = Number(Number(vuelto || 0).toFixed(2));

    const resumenDetalles =
      detalles && String(detalles).trim()
        ? String(detalles).trim()
        : normalizados
            .map((it) => `${it.cantidad}x ${it.producto_nombre}`)
            .join(', ');

    const ahora = new Date();
    const fechaStr =
      fecha && String(fecha).trim()
        ? String(fecha).trim()
        : ahora.toISOString().slice(0, 10);
    const horaStr =
      hora && String(hora).trim()
        ? String(hora).trim()
        : ahora.toTimeString().slice(0, 8);

    const [ventaResult] = await conn.query(
      `INSERT INTO ventas
        (numero_comanda, fecha, hora, nota, detalles, total, efectivo_recibido, vuelto)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        numeroComanda,
        fechaStr,
        horaStr,
        String(nota || '').slice(0, 255),
        resumenDetalles,
        totalCalculado,
        efectivoNum,
        vueltoNum,
      ]
    );

    const ventaId = ventaResult.insertId;

    await Promise.all(
      normalizados.map((row) =>
        conn.query(
          `INSERT INTO venta_items
            (venta_id, producto_nombre, precio_unitario, cantidad, subtotal)
           VALUES (?, ?, ?, ?, ?)`,
          [
            ventaId,
            row.producto_nombre.slice(0, 100),
            row.precio_unitario,
            row.cantidad,
            row.subtotal,
          ]
        )
      )
    );
    await conn.commit();
    conn.release();

    res.status(201).json({
      ok: true,
      venta: {
        id: ventaId,
        numero_comanda: numeroComanda,
        fecha: fechaStr,
        hora: horaStr,
        nota: String(nota || '').slice(0, 255),
        detalles: resumenDetalles,
        total: totalCalculado,
        efectivo_recibido: efectivoNum,
        vuelto: vueltoNum,
        items: normalizados,
      },
    });
  } catch (err) {
    try {
      await conn.rollback();
    } catch (_) {}
    conn.release();
    console.error('Error en POST /api/ventas:', err);
    res.status(500).json({
      ok: false,
      error: 'No se pudo registrar la venta',
      detalle: err.message,
    });
  }
});

app.listen(PORT, () => {
  console.log(`Servidor El Pez Gordo escuchando en http://localhost:${PORT}`);
});