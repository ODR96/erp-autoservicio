# Hoja de ruta ERPetto

Se tacha con `[x]` cuando está en producción y probado, no cuando está escrito.
Orden dentro de cada bloque = prioridad.

---

## 1. Ya, para el local propio

Lo que puede hacer perder plata o datos hoy.

- [ ] **Backup automático de la base**, fuera del VPS (otro servidor, nube o tu PC), diario y con varias copias.
- [ ] **Probar el backup**: restaurarlo una vez en una base aparte y abrir el sistema con él. Un backup que nunca se restauró no es un backup.
- [ ] **Migraciones numeradas**: una tabla de versión de esquema y archivos `001_…`, `002_…` que se aplican en orden. Reemplaza los `ALTER TABLE` con `try/except` repartidos por los módulos.
- [ ] **Instalación limpia**: con la base vacía, el sistema arranca entero (hoy `crear_base.py` quedó atrás).
- [ ] **Pruebas automáticas de los caminos de plata**: cobro simple, mixto, QR, fiado, anulación, cierre Z, ganancia del mes, pago a proveedor, sangría y sobre.
- [ ] **Compras siempre con comprobante**:
  - [ ] Pago de mostrador con proveedor (botones de los proveedores marcados).
  - [ ] Proveedor sin factura: el pago arma un comprobante interno de compra y se imputa a él.
  - [ ] Proveedor con factura: el pago queda a cuenta; al cargar la factura se ofrece aplicarle los pagos sin imputar.
  - [ ] Bandeja "pagos sin proveedor" (el "Otro" del cajero) para asignar desde la oficina.
  - [ ] Opción por terminal: "en esta caja se registran pagos a proveedor: sí / no".
- [ ] **Margen real del mes por proveedor y por rubro** (comprobantes contra ventas, nunca pagos).
- [ ] **HTTPS** cuando haya dominio (habilita PWA en el iPhone, cámara y webhook de Mercado Pago).

## 2. Pendientes del local (no bloquean nada)

- [ ] Chat de análisis con Gemini (qué y cuánto se vende; solo lectura, solo Admin). Diseñado, sin código.
- [ ] Conteo desde el celular más cómodo (con capturas del iPhone).
- [ ] Gastos en el pulgar.
- [ ] Corregir los saldos a favor de proveedores mal imputados.
- [ ] Mixto de depósito y oficina con Mercado Pago.
- [ ] Ventas por día: la parte en efectivo y fiado de los pagos mixtos.
- [ ] Payway integrado (cuando lleguen credenciales y homologación).
- [ ] Point de Mercado Pago (cuando haya lector).
- [ ] Página 404, parpadeo de Productos antes del login, token del bot desde `.env`, `data/` en `.gitignore`.
- [ ] Actualizar `CONTEXTO.md` o borrarlo (quedó viejo).

## 3. Para ofrecerlo a otro comercio

- [ ] Todo el bloque 1.
- [ ] Textos fijos a Configuración: nombre, dirección, CUIT, encabezado de tickets, login, título de la API.
- [ ] Mercado Pago, WhatsApp y demás credenciales por instalación (Configuración o `.env` propio), documentado.
- [ ] Guía de instalación de una instalación nueva (servidor, base vacía, `.env`, nginx, PM2, backup).
- [ ] **AFIP factura electrónica** (A, B, C; nota de crédito). Sin esto, la mayoría de los comercios no lo puede usar como sistema principal.
- [ ] Notas de crédito y devoluciones a proveedor.

## 4. Piloto: corralón de tu hermano

Tu corralón sigue fuera del sistema hasta que esté terminado (no partirse en dos comercios).
El sistema del año pasado (Docker parado en el VPS) queda reemplazado por este.
Hoy factura a mano en la web de ARCA: para que el piloto no duplique trabajo, AFIP sube de prioridad acá.

- [ ] Relevamiento: cuántas cajas y depósitos, cómo cobra (cheques, cuenta corriente, transferencias), qué usaba del sistema viejo.
- [ ] Cheques de terceros (recibir, depositar, endosar a proveedor, rechazado).
- [ ] Unidades y conversiones: se compra por barra, pallet o bolsa y se vende por metro, m², m³ o unidad.
- [ ] Presupuestos con vencimiento y actualización de precios.
- [ ] Remitos y entregas parciales; flete.
- [ ] Actualización masiva de precios por proveedor o rubro (porcentaje).
- [ ] Cuenta corriente de clientes por comprobante (qué factura debe cada uno), con vencimientos.
- [ ] Listas de precios (minorista, mayorista, constructora).
- [ ] Stock por depósito o ubicación (patio, galpón).

## 5. Antes de pasar a PostgreSQL + TypeScript (V2)

La V2 no es el próximo paso. Se encara cuando esto esté listo y haya un motivo real
(varias sucursales en una base, muchas cajas escribiendo a la vez, o servicio compartido).

- [ ] Migraciones numeradas (bloque 1): el esquema tiene que estar en un solo lugar para traducirlo.
- [ ] Pruebas de los caminos de plata (bloque 1): misma entrada, mismo resultado en SQLite y en PostgreSQL.
- [ ] Inventario de SQL propio de SQLite: `date()`, `strftime`, `julianday`, `IFNULL`, `INSERT OR …`, `PRAGMA`, `AUTOINCREMENT`, marcadores `?`.
- [ ] Fechas con un solo formato en toda la base (hoy hay `T` y espacio mezclados).
- [ ] Plata en `NUMERIC` y no en `REAL` (decidir redondeo y migrar).
- [ ] Booleanos y estados con valores fijos (`CHECK` o tablas de referencia).
- [ ] Acceso a datos en una capa propia en lugar de SQL suelto en cada ruta.
- [ ] Cuenta corriente de proveedores y clientes por comprobante (imputación completa).
- [ ] Frontend a TypeScript de a una pantalla, **separado** del cambio de base. Nunca los dos a la vez.
