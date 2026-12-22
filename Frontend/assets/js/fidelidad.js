// App/Frontend/assets/js/fidelidad.js
(() => {
  const STORAGE_CLIENTES = 'pezgordo_clientes_v1';
  const STORAGE_COLA = 'pezgordo_sync_fidelidad_v1';
  const META = 8;
  const CATEGORIAS_SIN_PROMO = new Set(['bebida', 'bebidas', 'drink', 'drinks', 'extra', 'extras']);
  const PRODUCTOS_SIN_PROMO = new Set(['Colas', 'Contenedores']);

  const API_BASE =
    window.API_BASE_URL ||
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
      ? 'http://localhost:3000'
      : 'https://el-pez-gordo-api.onrender.com');

  let clienteActivo = null;
  let canjearGratisActivo = false;

  const readJSON = (k, def = []) => {
    try { return JSON.parse(localStorage.getItem(k) || JSON.stringify(def)); }
    catch { return def; }
  };
  const writeJSON = (k, v) => localStorage.setItem(k, JSON.stringify(v));

  function esElegible(item) {
    const nombre = String(item.producto_nombre ?? item.nombre ?? '').trim();
    const categoria = String(item.categoria || '').trim().toLowerCase();
    if (PRODUCTOS_SIN_PROMO.has(nombre)) return false;
    if (CATEGORIAS_SIN_PROMO.has(categoria)) return false;
    return Number(item.cantidad) > 0;
  }

  function encolar(evento) {
    const cola = readJSON(STORAGE_COLA, []);
    cola.push({ ...evento, ts: new Date().toISOString() });
    writeJSON(STORAGE_COLA, cola);
  }

  function upsertLocal(cliente) {
    const list = readJSON(STORAGE_CLIENTES, []);
    const idx = list.findIndex((c) => c.identificacion === cliente.identificacion);
    if (idx >= 0) list[idx] = { ...list[idx], ...cliente };
    else list.push(cliente);
    writeJSON(STORAGE_CLIENTES, list);
  }

  async function buscar(q) {
    const term = String(q || '').trim().toLowerCase();
    if (!term) return [];

    if (navigator.onLine) {
      try {
        const res = await fetch(`${API_BASE}/api/clientes?q=${encodeURIComponent(term)}`);
        if (res.ok) {
          const data = await res.json();
          const rows = Array.isArray(data) ? data : (data.clientes || []);
          rows.forEach(upsertLocal);
          if (rows.length) return rows;
        }
      } catch { /* fallback a local */ }
    }

    return readJSON(STORAGE_CLIENTES, []).filter(
      (c) =>
        String(c.identificacion || '').toLowerCase().includes(term) ||
        String(c.nombre || '').toLowerCase().includes(term)
    );
  }

  async function guardarCliente(data) {
    const identificacion = String(data.identificacion || '').trim();
    const nombre = String(data.nombre || '').trim();
    const telefono = String(data.telefono || '').trim();
    const correo = String(data.correo || '').trim();

    if (!identificacion || !nombre || !telefono) {
      throw new Error('Cédula/RUC, nombre y teléfono son obligatorios');
    }

    const temp = {
      id: data.id || `local_${identificacion}`,
      identificacion,
      nombre,
      telefono,
      correo,
      platos_acumulados: 0,
      gratis_disponibles: 0,
    };
    upsertLocal(temp);

    if (navigator.onLine) {
      try {
        const res = await fetch(`${API_BASE}/api/clientes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ identificacion, nombre, telefono, correo }),
        });
        if (res.ok) {
          const out = await res.json();
          const saved = out.cliente || out;
          upsertLocal(saved);
          return saved;
        }
      } catch { /* encola para luego */ }
    }

    encolar({ tipo: 'UPSERT_CLIENTE', payload: { identificacion, nombre, telefono, correo } });
    return temp;
  }

  function calcularDescuento(items = [], aplicar = canjearGratisActivo) {
    if (!aplicar || !clienteActivo || (clienteActivo.gratis_disponibles || 0) <= 0) {
      return { descuento: 0, platoGratis: null };
    }
    const elegibles = items.filter(esElegible);
    if (!elegibles.length) return { descuento: 0, platoGratis: null };
    const menor = elegibles.reduce((min, cur) =>
      Number(cur.precio_unitario ?? cur.precio ?? 0) < Number(min.precio_unitario ?? min.precio ?? 0)
        ? cur
        : min
    );
    return {
      descuento: Number(menor.precio_unitario ?? menor.precio ?? 0),
      platoGratis: menor.producto_nombre ?? menor.nombre,
    };
  }

  async function registrarCobro({ pedidoId = null, items = [] }) {
    if (!clienteActivo) return null;

    const { descuento, platoGratis } = calcularDescuento(items, canjearGratisActivo);
    const platosSumados = items.filter(esElegible).reduce((acc, i) => acc + (Number(i.cantidad) || 0), 0);

    let gratis = Number(clienteActivo.gratis_disponibles || 0);
    if (canjearGratisActivo && platoGratis && gratis > 0) gratis -= 1;
    const totalAcum = Number(clienteActivo.platos_acumulados || 0) + platosSumados;
    const nuevosGratis = Math.floor(totalAcum / META);

    clienteActivo = {
      ...clienteActivo,
      platos_acumulados: totalAcum % META,
      gratis_disponibles: gratis + nuevosGratis,
    };
    upsertLocal(clienteActivo);

    const payload = {
      clienteId: String(clienteActivo.id).startsWith('local_') ? null : clienteActivo.id,
      identificacion: clienteActivo.identificacion,
      ventaId: pedidoId,
      items,
      canjeoGratis: Boolean(canjearGratisActivo && platoGratis),
    };

    if (navigator.onLine) {
      try {
        const res = await fetch(`${API_BASE}/api/fidelidad/cobrar`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (res.ok) {
          const out = await res.json();
          if (out.cliente) {
            clienteActivo = out.cliente;
            upsertLocal(clienteActivo);
          }
        } else {
          encolar({ tipo: 'COBRO_FIDELIDAD', payload });
        }
      } catch {
        encolar({ tipo: 'COBRO_FIDELIDAD', payload });
      }
    } else {
      encolar({ tipo: 'COBRO_FIDELIDAD', payload });
    }

    canjearGratisActivo = false;
    renderUI();
    return { cliente: clienteActivo, descuento, platoGratis, nuevosGratis, platosSumados };
  }

  async function sincronizarCola() {
    const cola = readJSON(STORAGE_COLA, []);
    if (!navigator.onLine || !cola.length) return false;
    try {
      const res = await fetch(`${API_BASE}/api/fidelidad/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventos: cola }),
      });
      if (res.ok) {
        writeJSON(STORAGE_COLA, []);
        return true;
      }
    } catch { /* se reintenta luego */ }
    return false;
  }

  function renderUI() {
    const badge = document.getElementById('info-cliente-activa');
    const btnCanje = document.getElementById('btn-canjear-gratis');
    if (!badge) return;

    if (!clienteActivo) {
      badge.hidden = true;
      if (btnCanje) btnCanje.hidden = true;
      return;
    }

    badge.hidden = false;
    document.getElementById('cli-nombre').textContent = clienteActivo.nombre;
    document.getElementById('cli-id').textContent = ` (${clienteActivo.identificacion})`;
    document.getElementById('cli-progreso').textContent = `${clienteActivo.platos_acumulados || 0}/8 platos`;

    if (btnCanje) {
      const disp = Number(clienteActivo.gratis_disponibles || 0);
      btnCanje.hidden = disp <= 0;
      btnCanje.textContent = canjearGratisActivo
        ? '✓ 9no gratis aplicado'
        : `Canjear 9no gratis (${disp})`;
    }
  }

  function init(onChange) {
    const input = document.getElementById('buscar-cliente');
    const modal = document.getElementById('modal-cliente');
    const form = document.getElementById('form-cliente');

    document.getElementById('btn-abrir-modal-cliente')?.addEventListener('click', () => modal?.showModal());
    document.getElementById('btn-cerrar-modal')?.addEventListener('click', () => modal?.close());

    form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      try {
        const saved = await guardarCliente({
          identificacion: fd.get('identificacion'),
          nombre: fd.get('nombre'),
          telefono: fd.get('telefono'),
          correo: fd.get('correo'),
        });
        clienteActivo = saved;
        canjearGratisActivo = false;
        const sel = document.getElementById('tipo-comprobante');
        if (sel) sel.value = 'factura';
        form.reset();
        modal?.close();
        renderUI();
        onChange?.();
      } catch (err) {
        alert(err.message);
      }
    });

    input?.addEventListener('change', async () => {
      const matches = await buscar(input.value);
      if (matches.length) {
        clienteActivo = matches[0];
        canjearGratisActivo = false;
        renderUI();
        onChange?.();
      }
    });

    document.getElementById('btn-canjear-gratis')?.addEventListener('click', () => {
      canjearGratisActivo = !canjearGratisActivo;
      renderUI();
      onChange?.();
    });

    document.getElementById('btn-limpiar-cliente')?.addEventListener('click', () => {
      clienteActivo = null;
      canjearGratisActivo = false;
      if (input) input.value = '';
      renderUI();
      onChange?.();
    });

    window.addEventListener('online', () => { sincronizarCola(); });
  }

  window.FidelidadPOS = {
    init,
    calcularDescuento,
    registrarCobro,
    sincronizarCola,
    getCliente: () => clienteActivo,
    getTipoComprobante: () => document.getElementById('tipo-comprobante')?.value || 'consumidor_final',
  };
})();