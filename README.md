# El Pez Gordo - Sistema POS 

Sistema web de punto de venta, control de comandas, egresos y reporte diario de ventas hecho a medida y personalizado para **El Pez Gordo**.

Está pensado para trabajar sin internet en el local y sincronizar las ventas y gastos con la base de datos en la nube apenas haya señal.

- **App en producción:** https://el-pez-gordo-frontend.vercel.app

## Qué hace

- **Caja POS:** manejo de varias cuentas abiertas al mismo tiempo, cálculo automático de vuelto, notas por pedido y resumen diario listo para mandar por WhatsApp.
- **Impresión de tickets (58 mm):** en Android envía directo a impresoras térmicas Bluetooth o USB usando RawBT, en PC imprime usando la vista limpia de `@media print`.
- **Dashboard:** filtros por hoy, por semana y por mes o meses anteriores, registro de egresos, cálculo de ganancia neta, platos más vendidos y ventas por día.
- **Modo híbrido:** Opcion para alternar entre guardado solo en dispositivo o sincronizado en la nube con cola de pendientes automática.
- **Acceso Admin:** bloqueo por PIN contra el backend y respaldo para poder abrir la caja aunque no haya señal.

## Estructura del proyecto

```text
App/
├── Backend/
│   ├── .env.ejemplo
│   ├── db.sql
│   ├── package-lock.json
│   ├── package.json
│   └── server.js
├── Frontend/
│   ├── assets/
│   │   ├── icons/
│   │   │   ├── Fondo.jpeg
│   │   │   └── logo.png
│   │   └── js/
│   │       ├── fidelidad.js
│   │       └── xlsx.full.min.js
│   ├── dashboard.html
│   ├── index.html
│   ├── manifest.json
│   ├── sw.js
│   └── vercel.json
├── .gitignore
└── README.md
