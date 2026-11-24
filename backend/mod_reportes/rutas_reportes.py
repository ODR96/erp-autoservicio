from fastapi import APIRouter, HTTPException, Depends, BackgroundTasks
from pydantic import BaseModel
from datetime import datetime, timedelta, timezone
from typing import List, Literal
import re
import sqlite3
from backend.database import obtener_conexion
from backend.mod_usuarios.rutas_usuarios import VerificarRol

router = APIRouter()

ZONA_AR = timezone(timedelta(hours=-3))


def _ahora_ar():
    return datetime.now(ZONA_AR)


def _hoy_ar_iso():
    return _ahora_ar().strftime("%Y-%m-%d")


def _mes_ar(mes: str = None):
    return mes or _ahora_ar().strftime("%Y-%m")


def _mes_pedido(mes: str = None) -> str:
    pedido = _mes_ar(mes)
    if not re.fullmatch(r"\d{4}-\d{2}", pedido):
        raise HTTPException(status_code=400, detail="Mes inválido.")
    if not 1 <= int(pedido[5:7]) <= 12:
        raise HTTPException(status_code=400, detail="Mes inválido.")
    return pedido


def _rango_mes(mes: str):
    """[desde, hasta) del mes. Comparar contra el rango usa el índice; strftime(col) no."""
    anio, m = int(mes[:4]), int(mes[5:7])
    siguiente = f"{anio + 1}-01" if m == 12 else f"{anio}-{m + 1:02d}"
    return f"{mes}-01", f"{siguiente}-01"


# Ventas que cuentan: cobradas o fiadas confirmadas. Fuera ANULADA y los pedidos de depósito sin cobrar.
ESTADOS_VENTA_SQL = "('COMPLETADA', 'PAGADO_PENDIENTE_ENTREGA', 'ENTREGADA')"


def _exigir_admin_activo(sesion: dict) -> int:
    """El rol lo dice el token, y además tiene que seguir siendo Admin activo.
    El body, el query y el localStorage no cuentan."""
    try:
        usuario_id = int(sesion.get("sub"))
    except (TypeError, ValueError):
        raise HTTPException(status_code=401, detail="Sesión inválida.")
    conexion = obtener_conexion()
    try:
        fila = conexion.execute(
            "SELECT 1 FROM usuarios WHERE id = ? AND rol = 'ADMIN' AND estado = 'ACTIVO'",
            (usuario_id,),
        ).fetchone()
    finally:
        conexion.close()
    if not fila:
        raise HTTPException(status_code=403, detail="Acceso denegado.")
    return usuario_id


def _sumar_venta_sin_iva(cursor, where_sql, params) -> float:
    """Venta del período sin el IVA. El descuento del ticket entra. El recargo de la tarjeta no."""
    plantilla = '''
        SELECT IFNULL(SUM(
            d.subtotal * (
                CASE
                    WHEN IFNULL(base.lineas, 0) = 0 THEN 0
                    ELSE ({precio}) / base.lineas
                END
            ) / (1.0 + IFNULL(p.porcentaje_iva, 21) / 100.0)
        ), 0)
        FROM ventas_detalle d
        JOIN ventas_cabecera c ON c.id = d.venta_id
        LEFT JOIN productos p ON p.id = d.producto_id
        JOIN (
            SELECT d2.venta_id, SUM(IFNULL(d2.subtotal, 0)) AS lineas
            FROM ventas_detalle d2
            JOIN ventas_cabecera c ON c.id = d2.venta_id
            WHERE IFNULL(d2.anulado, 0) = 0 AND ''' + where_sql + '''
            GROUP BY d2.venta_id
        ) base ON base.venta_id = d.venta_id
        WHERE IFNULL(d.anulado, 0) = 0 AND ''' + where_sql
    # where_sql va dos veces: en la base (solo las ventas del período) y afuera.
    params = tuple(params) * 2
    ultimo = None
    for precio in (
        "(IFNULL(c.total_venta, 0) - IFNULL(c.recargo_medio, 0))",
        "IFNULL(c.total_venta, 0)",
    ):
        try:
            cursor.execute(plantilla.format(precio=precio), params)
            return float(cursor.fetchone()[0] or 0)
        except sqlite3.OperationalError as e:
            ultimo = e
    if ultimo:
        raise ultimo
    return 0.0


def _calcular_sueldos_comprometidos(cursor, mes: str) -> float:
    """Sueldos que este mes YA se van a deber y todavía NO se liquidaron.

    - MENSUAL: la tarifa vigente menos lo ya liquidado (PAGADO) en ese mes.
    - JORNAL / POR_HORA: solo días u horas ya cargados y sin liquidar en ese mes.
      No inventamos el resto del mes (el empleado puede no venir).

    Nunca se suma lo que ya está en gastos_operativos por una liquidación:
    eso ya vive en 'gastos del local'. Acá solo el hueco.
    """
    desde_mes = f"{mes}-01"
    try:
        cursor.execute('''
            SELECT usuario_id, modalidad_pago, valor, vigente_desde
            FROM historial_tarifas_empleado
            WHERE vigente_hasta IS NULL AND vigente_desde <= ?
        ''', (f"{mes}-31",))
        tarifas = cursor.fetchall()
    except sqlite3.OperationalError:
        return 0.0

    if not tarifas:
        return 0.0

    comprometido = 0.0
    for t in tarifas:
        usuario_id = t['usuario_id'] if isinstance(t, sqlite3.Row) else t[0]
        modalidad = t['modalidad_pago'] if isinstance(t, sqlite3.Row) else t[1]
        valor = t['valor'] if isinstance(t, sqlite3.Row) else t[2]

        if modalidad == 'MENSUAL':
            cursor.execute('''
                SELECT IFNULL(SUM(monto_bruto), 0) FROM liquidaciones_sueldos
                WHERE usuario_id = ? AND estado = 'PAGADO'
                AND strftime('%Y-%m', fecha_liquidacion) = ?
            ''', (usuario_id, mes))
            ya_liquidado = cursor.fetchone()[0] or 0.0
            hueco = round((valor or 0) - ya_liquidado, 2)
            if hueco > 0:
                comprometido += hueco
        else:
            cursor.execute('''
                SELECT IFNULL(SUM(presente), 0), IFNULL(SUM(horas_trabajadas), 0)
                FROM partes_de_trabajo
                WHERE usuario_id = ? AND liquidacion_id IS NULL
                AND fecha >= ? AND fecha <= ?
            ''', (usuario_id, desde_mes, f"{mes}-31"))
            dias, horas = cursor.fetchone()
            unidades = (horas or 0) if modalidad == 'POR_HORA' else (dias or 0)
            if unidades > 0:
                comprometido += round(unidades * (valor or 0), 2)

    return round(comprometido, 2)

# =================================================================
# MIGRACIÓN AUTOMÁTICA (mismo patrón que mod_gastos/mod_rrhh): a diferencia de antes,
# esta tabla ya NO depende de que alguien haya corrido crear_base.py/actualizar_bas.py
# a mano, ni de que se haya registrado al menos un faltante (la columna usuario_anoto
# se creaba recién ahí). Si faltaba la tabla o la columna, GET /faltantes_pendientes
# tiraba 500 apenas alguien abría la pantalla de Proveedores.
# =================================================================
def asegurar_tablas_reportes():
    conexion = obtener_conexion()
    cursor = conexion.cursor()

    cursor.execute('''
        CREATE TABLE IF NOT EXISTS productos_solicitados_faltantes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            fecha_hora DATETIME DEFAULT CURRENT_TIMESTAMP,
            descripcion_producto TEXT,
            cantidad_pedida REAL,
            notas TEXT
        )
    ''')

    cursor.execute("PRAGMA table_info(productos_solicitados_faltantes)")
    columnas = [c[1] for c in cursor.fetchall()]
    nuevas = {
        'usuario_anoto': "TEXT DEFAULT 'Desconocido'",
        'estado': "TEXT DEFAULT 'PENDIENTE'",
        'fecha_pedido': 'TEXT',
        'fecha_recibido': 'TEXT',
        'origen': "TEXT DEFAULT 'POS'",
    }
    for col, ddl in nuevas.items():
        if col not in columnas:
            cursor.execute(f"ALTER TABLE productos_solicitados_faltantes ADD COLUMN {col} {ddl}")

    # Stock mínimo / lista de compras no es faltante de mostrador.
    cursor.execute('''
        UPDATE productos_solicitados_faltantes
        SET origen = 'COMPRAS'
        WHERE IFNULL(origen, 'POS') = 'POS'
          AND usuario_anoto = 'Sistema (stock mínimo)'
    ''')

    conexion.commit()
    conexion.close()


# Sin estos, cada reporte (y el cierre Z) recorre todas las ventas de la historia.
INDICES_REPORTES = (
    "CREATE INDEX IF NOT EXISTS idx_ventas_cab_fecha ON ventas_cabecera (fecha_hora)",
    "CREATE INDEX IF NOT EXISTS idx_ventas_cab_turno ON ventas_cabecera (turno_id)",
    "CREATE INDEX IF NOT EXISTS idx_ventas_det_venta ON ventas_detalle (venta_id)",
    "CREATE INDEX IF NOT EXISTS idx_ventas_det_producto ON ventas_detalle (producto_id)",
    "CREATE INDEX IF NOT EXISTS idx_ventas_mixtos_venta ON ventas_pagos_mixtos (venta_id)",
    "CREATE INDEX IF NOT EXISTS idx_lotes_producto ON lotes_stock (producto_id)",
    "CREATE INDEX IF NOT EXISTS idx_turnos_apertura ON turnos_caja (fecha_hora_apertura)",
    "CREATE INDEX IF NOT EXISTS idx_gastos_fecha ON gastos_operativos (fecha)",
    "CREATE INDEX IF NOT EXISTS idx_mermas_fecha ON registro_mermas (fecha_hora)",
)


def asegurar_indices_reportes():
    conexion = obtener_conexion()
    try:
        for sql in INDICES_REPORTES:
            try:
                conexion.execute(sql)
            except sqlite3.OperationalError:
                pass  # tabla que esta instalación todavía no creó
        conexion.commit()
    finally:
        conexion.close()


asegurar_tablas_reportes()
asegurar_indices_reportes()

# 1. ACTUALIZAMOS EL MODELO PARA SABER QUIÉN PIDE
class ProductoFaltante(BaseModel):
    descripcion: str
    cantidad: float = 1.0
    notas: str = ""
    usuario_nombre: str = "Desconocido"
    origen: Literal['POS', 'COMPRAS'] = 'POS'

class CambioEstadoFaltantes(BaseModel):
    ids: List[int]
    estado: Literal['PENDIENTE', 'PEDIDO', 'RECIBIDO']

class CambioCantidadFaltante(BaseModel):
    id: int
    cantidad: float

class ItemPedidoWhatsApp(BaseModel):
    producto: str
    cantidad: str = "1"
    observacion: str = ""

class PedidoFaltantesWhatsApp(BaseModel):
    items: List[ItemPedidoWhatsApp]
    quien: str = ""

# --- 1. ALERTAS DEL DASHBOARD (Para ver a la mañana) ---
@router.get("/alertas", dependencies=[Depends(VerificarRol(["ADMIN", "ENCARGADO"]))])
def obtener_alertas_dashboard():
    conexion = obtener_conexion()
    conexion.row_factory = sqlite3.Row
    cursor = conexion.cursor()
    try:
        # EL ARREGLO: Agregamos p.proveedor_habitual_id a la consulta SELECT
        cursor.execute('''
            SELECT p.id as producto_id, p.nombre, p.stock_minimo_alerta, p.proveedor_habitual_id,
                   IFNULL(p.costo_sin_iva, 0) as costo_sin_iva,
                   IFNULL((SELECT SUM(cantidad_disponible) FROM lotes_stock WHERE producto_id = p.id AND estado_lote = 'Activo'), 0) as stock_actual
            FROM productos p
            WHERE stock_actual <= p.stock_minimo_alerta 
            AND p.activo = 1
            AND IFNULL(p.controla_stock, 1) = 1
            AND p.id NOT IN (SELECT producto_padre_id FROM productos_combos)
        ''')
        alertas_stock = [dict(row) for row in cursor.fetchall()]

        # EL ARREGLO: Agregamos p.id as producto_id
        cursor.execute('''
            SELECT p.id as producto_id, p.nombre, l.numero_lote_proveedor, l.fecha_vencimiento, l.cantidad_disponible 
            FROM lotes_stock l
            JOIN productos p ON l.producto_id = p.id
            WHERE l.cantidad_disponible > 0 
            AND l.estado_lote = 'Activo' 
            AND l.fecha_vencimiento <= date(?, '+' || IFNULL(p.dias_alerta_vencimiento, 30) || ' days')
            AND IFNULL(p.controla_stock, 1) = 1
            AND p.id NOT IN (SELECT producto_padre_id FROM productos_combos)
            ORDER BY l.fecha_vencimiento ASC
        ''', (_hoy_ar_iso(),))
        alertas_vencimiento = [dict(row) for row in cursor.fetchall()]
        cursor.execute('''
            SELECT COUNT(DISTINCT p.id)
            FROM lotes_stock l
            JOIN productos p ON p.id = l.producto_id
            WHERE l.numero_lote_proveedor = 'VENTA_SIN_STOCK'
              AND l.estado_lote = 'Activo'
              AND l.cantidad_disponible < 0
              AND IFNULL(p.controla_stock, 1) = 1
              AND p.activo = 1
        ''')
        pendientes = cursor.fetchone()[0] or 0
        return {
            "alertas_stock_critico": alertas_stock,
            "alertas_vencimientos": alertas_vencimiento,
            "pendientes_regularizar": pendientes,
        }
    finally:
        conexion.close()


# --- 2. LA VERDAD DE LA MILANESA: GANANCIA NETA REAL ---
@router.get("/ganancia_neta", dependencies=[Depends(VerificarRol(["ADMIN"]))])
def calcular_ganancia_neta(mes: str = None):
    mes = _mes_pedido(mes)
    desde, hasta = _rango_mes(mes)

    conexion = obtener_conexion()
    conexion.row_factory = sqlite3.Row
    cursor = conexion.cursor()

    try:
        # 1. Lo cobrado o fiado confirmado, con sus comisiones y recargos: una sola pasada.
        cursor.execute(f'''
            SELECT IFNULL(SUM(total_venta), 0) AS ingresos,
                   IFNULL(SUM(comision_medio), 0) AS comisiones,
                   IFNULL(SUM(recargo_medio), 0) AS recargos
            FROM ventas_cabecera
            WHERE fecha_hora >= ? AND fecha_hora < ?
              AND estado IN {ESTADOS_VENTA_SQL}
        ''', (desde, hasta))
        cab = cursor.fetchone()
        ingresos = float(cab["ingresos"] or 0)
        comisiones = float(cab["comisiones"] or 0)
        recargos = float(cab["recargos"] or 0)

        # 2. CMV: costo del lote al momento de vender. Ventas viejas (NULL) usan el maestro.
        cursor.execute(f'''
            SELECT SUM(v.cantidad * COALESCE(v.costo_unitario_historico, p.costo_sin_iva, 0))
            FROM ventas_detalle v
            JOIN ventas_cabecera c ON v.venta_id = c.id
            LEFT JOIN productos p ON v.producto_id = p.id
            WHERE c.fecha_hora >= ? AND c.fecha_hora < ?
            AND c.estado IN {ESTADOS_VENTA_SQL}
            AND IFNULL(v.anulado, 0) = 0
        ''', (desde, hasta))
        costos_mercaderia = cursor.fetchone()[0] or 0.0

        # 3. GASTOS OPERATIVOS FIJOS (Los que cargaste en el módulo de Gastos)
        # BLINDAJE: excluimos categorías RETIRO_SOCIO / MOVIMIENTO_INTERNO, que son
        # movimientos de tesorería y NO deben afectar la rentabilidad del negocio.
        cursor.execute('''
            SELECT SUM(g.monto) 
            FROM gastos_operativos g
            JOIN categorias_gasto c ON g.categoria_id = c.id
            WHERE g.fecha >= ? AND g.fecha < ?
            AND IFNULL(c.tipo_categoria, 'OPERATIVO') = 'OPERATIVO'
            AND IFNULL(g.estado, 'ACTIVO') = 'ACTIVO'
        ''', (desde, hasta))
        gastos = cursor.fetchone()[0] or 0.0

        sueldos_comprometidos = _calcular_sueldos_comprometidos(cursor, mes)
        piso_operativo_mes = round(gastos + sueldos_comprometidos, 2)

        # 3b. MERMAS: pérdida de mercadería (no es CMV de lo vendido ni gasto de caja/cheques)
        mermas = 0.0
        try:
            cursor.execute('''
                SELECT IFNULL(SUM(costo_perdido), 0) FROM registro_mermas
                WHERE fecha_hora >= ? AND fecha_hora < ?
            ''', (desde, hasta))
            mermas = cursor.fetchone()[0] or 0.0
        except sqlite3.OperationalError:
            mermas = 0.0

        # La venta del ticket incluye IVA. El CMV no. La ganancia usa las dos sin IVA.
        # El recargo de tarjeta no es venta: si ya cubrió la comisión, esa comisión no se resta de nuevo.
        ventas_sin_iva = _sumar_venta_sin_iva(
            cursor,
            f"c.fecha_hora >= ? AND c.fecha_hora < ? AND c.estado IN {ESTADOS_VENTA_SQL}",
            (desde, hasta),
        )
        comision_no_cubierta = max(0.0, comisiones - recargos)

        # 4. MATEMÁTICA PURA DE NEGOCIOS (hechos: no mezcla proyección)
        ganancia_neta = ventas_sin_iva - costos_mercaderia - comision_no_cubierta - gastos - mermas

        margen_porcentaje = (ganancia_neta / ventas_sin_iva * 100) if ventas_sin_iva > 0 else 0

        # Retiros del dueño: no restan ganancia; se comparan contra ella.
        retiros_dueno = 0.0
        try:
            cursor.execute('''
                SELECT IFNULL(SUM(monto), 0) FROM retiros_dueno
                WHERE fecha_hora >= ? AND fecha_hora < ? AND estado = 'ACTIVO'
            ''', (desde, hasta))
            retiros_dueno = cursor.fetchone()[0] or 0.0
        except sqlite3.OperationalError:
            retiros_dueno = 0.0

        conexion.close()

        return {
            "mes_analizado": mes,
            "resumen_financiero": {
                "1_ingresos_por_ventas": round(ingresos, 2),
                "ventas_sin_iva": round(ventas_sin_iva, 2),
                "2_costo_de_la_mercaderia": round(costos_mercaderia, 2),
                "3_gastos_del_local": round(gastos, 2),
                "4_GANANCIA_NETA_PURA": round(ganancia_neta, 2),
                "5_rentabilidad_del_mes": f"{round(margen_porcentaje, 2)}%",
                "6_sueldos_comprometidos": sueldos_comprometidos,
                "7_piso_operativo_mes": piso_operativo_mes,
                "8_mermas_del_mes": round(mermas, 2),
                "9_comisiones_medios": round(comisiones, 2),
                "comision_no_cubierta": round(comision_no_cubierta, 2),
                "retiros_dueno": round(retiros_dueno, 2),
                "quedo_en_el_negocio": round(ganancia_neta - retiros_dueno, 2)
            }
        }
    except Exception as e:
            if conexion:
                conexion.rollback() # <-- "Ctrl + Z" por si quedó algo a medio guardar
                conexion.close()
                
            mensaje_error = str(e)
            # 1. Si es un error feo de base de datos, pared ciega al navegador y log en tu consola
            if "sqlite3" in str(type(e)).lower() or "syntax" in mensaje_error.lower():
                print(f"🚨 ERROR CRÍTICO SQL: {mensaje_error}")
                return {"error": "Ocurrió un error interno al procesar la solicitud."}
                
            # 2. Si es un error de negocio tuyo, lo mostramos normal
            return {"error": mensaje_error}
    
@router.post("/registrar_faltante", dependencies=[Depends(VerificarRol(["ADMIN", "ENCARGADO", "CAJERO"]))])
def registrar_pedido_no_encontrado(p: ProductoFaltante):
    if not (p.descripcion or "").strip():
        raise HTTPException(status_code=400, detail="Falta el nombre del producto.")
    if p.cantidad <= 0:
        raise HTTPException(status_code=400, detail="La cantidad tiene que ser mayor a cero.")
    conexion = obtener_conexion()
    cursor = conexion.cursor()
    try:
        cursor.execute('''
            INSERT INTO productos_solicitados_faltantes
                (descripcion_producto, cantidad_pedida, notas, usuario_anoto, estado, fecha_hora, origen)
            VALUES (?, ?, ?, ?, 'PENDIENTE', ?, ?)
        ''', (p.descripcion, p.cantidad, p.notas, p.usuario_nombre, _ahora_ar().strftime("%Y-%m-%d %H:%M:%S"), p.origen))
        nuevo_id = cursor.lastrowid
        conexion.commit()
        return {"mensaje": "Anotado.", "id": nuevo_id}
    finally:
        conexion.close()

@router.post("/faltantes/whatsapp", dependencies=[Depends(VerificarRol(["ADMIN", "ENCARGADO"]))])
def enviar_pedido_faltantes_whatsapp(pedido: PedidoFaltantesWhatsApp, background_tasks: BackgroundTasks):
    items = [i for i in pedido.items if (i.producto or "").strip()]
    if not items:
        raise HTTPException(status_code=400, detail="No hay ítems para enviar.")

    from backend.whatsapp_puente import avisar_pedido_faltantes, destino_grupo_compras
    if not destino_grupo_compras():
        raise HTTPException(status_code=400, detail="Falta el grupo de compras en Configuración.")

    serial = [
        {"producto": i.producto.strip(), "cantidad": i.cantidad or "1", "observacion": i.observacion or ""}
        for i in items
    ]
    background_tasks.add_task(avisar_pedido_faltantes, serial, (pedido.quien or "").strip())
    return {"mensaje": "Pedido disparado al grupo de WhatsApp.", "items": len(serial)}

@router.get("/faltantes_pendientes", dependencies=[Depends(VerificarRol(["ADMIN", "ENCARGADO"]))])
def obtener_faltantes_pendientes():
    conexion = obtener_conexion()
    conexion.row_factory = sqlite3.Row
    cursor = conexion.cursor()
    try:
        cursor.execute('''
            SELECT f.id,
                   f.descripcion_producto,
                   f.cantidad_pedida,
                   f.notas,
                   f.usuario_anoto,
                   f.fecha_hora,
                   IFNULL(f.estado, 'PENDIENTE') AS estado,
                   f.fecha_pedido,
                   f.fecha_recibido,
                   CASE
                       WHEN COUNT(p.id) = 1 THEN IFNULL(MAX(p.costo_sin_iva), 0)
                       ELSE NULL
                   END AS costo_sin_iva
            FROM productos_solicitados_faltantes f
            LEFT JOIN productos p
              ON lower(trim(p.nombre)) = lower(trim(f.descripcion_producto))
            GROUP BY f.id
            ORDER BY CASE IFNULL(f.estado, 'PENDIENTE')
                        WHEN 'PENDIENTE' THEN 0
                        WHEN 'PEDIDO' THEN 1
                        ELSE 2
                     END,
                     f.id DESC
        ''')
        faltantes = [dict(row) for row in cursor.fetchall()]
        return {"faltantes": faltantes}
    except Exception as e:
        return {"error": str(e)}
    finally:
        conexion.close()

@router.patch("/faltantes/estado", dependencies=[Depends(VerificarRol(["ADMIN", "ENCARGADO"]))])
def cambiar_estado_faltantes(cambio: CambioEstadoFaltantes):
    ids = list(dict.fromkeys([i for i in cambio.ids if i]))
    if not ids:
        raise HTTPException(status_code=400, detail="Seleccioná al menos un producto.")

    conexion = obtener_conexion()
    cursor = conexion.cursor()
    try:
        ahora = _ahora_ar().strftime("%Y-%m-%d %H:%M:%S")
        placeholders = ",".join("?" * len(ids))
        if cambio.estado == "PEDIDO":
            cursor.execute(
                f'''UPDATE productos_solicitados_faltantes
                    SET estado = 'PEDIDO', fecha_pedido = ?
                    WHERE id IN ({placeholders})''',
                [ahora, *ids]
            )
        elif cambio.estado == "RECIBIDO":
            cursor.execute(
                f'''UPDATE productos_solicitados_faltantes
                    SET estado = 'RECIBIDO', fecha_recibido = ?
                    WHERE id IN ({placeholders})''',
                [ahora, *ids]
            )
        else:
            cursor.execute(
                f'''UPDATE productos_solicitados_faltantes
                    SET estado = 'PENDIENTE', fecha_pedido = NULL, fecha_recibido = NULL
                    WHERE id IN ({placeholders})''',
                ids
            )
        conexion.commit()
        return {"mensaje": "Estado actualizado.", "actualizados": cursor.rowcount, "estado": cambio.estado}
    finally:
        conexion.close()

@router.patch("/faltantes/cantidad", dependencies=[Depends(VerificarRol(["ADMIN", "ENCARGADO"]))])
def cambiar_cantidad_faltante(cambio: CambioCantidadFaltante):
    if cambio.cantidad <= 0:
        raise HTTPException(status_code=400, detail="La cantidad tiene que ser mayor a cero.")

    conexion = obtener_conexion()
    cursor = conexion.cursor()
    try:
        cursor.execute(
            "UPDATE productos_solicitados_faltantes SET cantidad_pedida = ? WHERE id = ?",
            (cambio.cantidad, cambio.id)
        )
        conexion.commit()
        if cursor.rowcount == 0:
            raise HTTPException(status_code=404, detail="El faltante ya no existe.")
        return {"mensaje": "Cantidad actualizada.", "id": cambio.id, "cantidad": cambio.cantidad}
    finally:
        conexion.close()

@router.delete("/resolver_faltante/{faltante_id}", dependencies=[Depends(VerificarRol(["ADMIN", "ENCARGADO"]))])
def borrar_faltante_resuelto(faltante_id: int):
    conexion = obtener_conexion()
    cursor = conexion.cursor()
    try:
        cursor.execute("DELETE FROM productos_solicitados_faltantes WHERE id = ?", (faltante_id,))
        conexion.commit()
        if cursor.rowcount == 0:
            raise HTTPException(status_code=404, detail="El faltante ya no existe.")
        return {"mensaje": "Quitado de la lista"}
    finally:
        conexion.close()

# --- 2. RANKING DE PRODUCTOS (Top Ventas) ---
@router.get("/ranking_ventas", dependencies=[Depends(VerificarRol(["ADMIN"]))])
def obtener_ranking_productos(periodo: str = "dia", mes: str = None, limit: int = 10):
    conexion = obtener_conexion()
    conexion.row_factory = sqlite3.Row
    cursor = conexion.cursor()

    hoy = _hoy_ar_iso()
    tope = max(1, min(int(limit or 10), 100))
    filtro = "vc.fecha_hora >= ? AND vc.fecha_hora < ?"
    if mes:
        params = _rango_mes(_mes_pedido(mes))
    elif periodo == "dia":
        params = (hoy, (_ahora_ar() + timedelta(days=1)).strftime("%Y-%m-%d"))
    elif periodo == "semana":
        params = ((_ahora_ar() - timedelta(days=7)).strftime("%Y-%m-%d"),
                  (_ahora_ar() + timedelta(days=1)).strftime("%Y-%m-%d"))
    else:
        params = _rango_mes(_mes_ar())

    query = f'''
        SELECT p.nombre, IFNULL(p.unidad_medida, 'Unidad') AS unidad_medida,
               SUM(vd.cantidad) as total_vendido, SUM(vd.subtotal) as recaudacion
        FROM ventas_detalle vd
        JOIN ventas_cabecera vc ON vd.venta_id = vc.id
        JOIN productos p ON vd.producto_id = p.id
        WHERE {filtro}
        AND vc.estado IN {ESTADOS_VENTA_SQL}
        AND IFNULL(vd.anulado, 0) = 0
        GROUP BY p.id
        ORDER BY recaudacion DESC
        LIMIT {tope}
    '''
    try:
        cursor.execute(query, params)
        return [dict(r) for r in cursor.fetchall()]
    finally:
        conexion.close()

# --- 3. BAJA ROTACIÓN (Los "Clavos" que no se mueven) ---
@router.get("/baja_rotacion", dependencies=[Depends(VerificarRol(["ADMIN"]))])
def productos_sin_salida():
    conexion = obtener_conexion()
    conexion.row_factory = sqlite3.Row
    cursor = conexion.cursor()
    try:
        # EL ARREGLO: Calcula dias_clavado y filtra los ingresados hoy
        hoy = _hoy_ar_iso()
        hace_30 = (_ahora_ar() - timedelta(days=30)).strftime("%Y-%m-%d")
        query = f'''
            SELECT p.id as producto_id, p.nombre, 
                   SUM(l.cantidad_disponible) as stock_estancado,
                   CAST(julianday(?) - julianday(MIN(l.fecha_ingreso)) AS INTEGER) as dias_clavado
            FROM productos p
            JOIN lotes_stock l ON p.id = l.producto_id
            WHERE l.cantidad_disponible > 0 AND l.estado_lote = 'Activo'
            AND l.fecha_ingreso <= ?
            AND p.activo = 1
            AND IFNULL(p.controla_stock, 1) = 1
            AND NOT EXISTS (
                SELECT 1
                FROM ventas_detalle vd
                JOIN ventas_cabecera vc ON vd.venta_id = vc.id
                WHERE vd.producto_id = p.id
                AND vc.fecha_hora >= ?
                AND vc.estado IN {ESTADOS_VENTA_SQL}
                AND IFNULL(vd.anulado, 0) = 0
            )
            GROUP BY p.id
            ORDER BY dias_clavado DESC
        '''
        cursor.execute(query, (hoy, hace_30, hace_30))
        estancados = [dict(e) for e in cursor.fetchall()]
        return estancados
    finally:
        conexion.close()

@router.get("/ventas_por_pago", dependencies=[Depends(VerificarRol(["ADMIN"]))])
def ventas_por_metodo(mes: str = None):
    conexion = obtener_conexion()
    conexion.row_factory = sqlite3.Row
    cursor = conexion.cursor()
    try:
        query = f'''
            WITH VentasPuras AS (
                -- 1. Ventas puras (Toman el nombre tal cual viene de la caja principal)
                SELECT metodo_pago, COUNT(id) as cantidad_transacciones, SUM(total_venta) as total_dinero
                FROM ventas_cabecera
                WHERE fecha_hora >= ? AND fecha_hora < ?
                AND metodo_pago != 'MIXTO'
                AND estado IN {ESTADOS_VENTA_SQL}
                GROUP BY metodo_pago
            ),
            VentasMixtas AS (
                -- 2. Ventas Mixtas (TRADUCIMOS los nombres internos para que coincidan con los puros)
                SELECT 
                    CASE 
                        WHEN UPPER(vm.metodo_pago) LIKE '%DEBITO%' THEN 'Tarjeta débito'
                        WHEN UPPER(vm.metodo_pago) LIKE '%TARJETA%' OR UPPER(vm.metodo_pago) LIKE '%CREDITO%' THEN 'Tarjeta crédito'
                        WHEN UPPER(vm.metodo_pago) = 'TRANSFERENCIA' THEN 'Billetera Virtual / QR'
                        WHEN UPPER(vm.metodo_pago) = 'EFECTIVO' THEN 'EFECTIVO'
                        ELSE vm.metodo_pago 
                    END as metodo_pago_traducido, 
                    COUNT(DISTINCT vc.id) as cantidad_transacciones, 
                    SUM(vm.monto) as total_dinero
                FROM ventas_pagos_mixtos vm
                JOIN ventas_cabecera vc ON vm.venta_id = vc.id
                WHERE vc.fecha_hora >= ? AND vc.fecha_hora < ?
                AND vc.estado IN {ESTADOS_VENTA_SQL}
                GROUP BY metodo_pago_traducido
            )
            -- 3. Unimos y sumamos todo bajo los nombres ya unificados
            SELECT 
                metodo_pago_traducido as metodo_pago, 
                SUM(cantidad_transacciones) as cantidad_transacciones, 
                SUM(total_dinero) as total_dinero
            FROM (
                SELECT
                    CASE
                        WHEN UPPER(metodo_pago) LIKE '%DEBITO%' THEN 'Tarjeta débito'
                        WHEN UPPER(metodo_pago) LIKE '%TARJETA%' OR UPPER(metodo_pago) LIKE '%CREDITO%' THEN 'Tarjeta crédito'
                        ELSE metodo_pago
                    END as metodo_pago_traducido,
                    cantidad_transacciones, total_dinero
                FROM VentasPuras
                UNION ALL
                SELECT metodo_pago_traducido, cantidad_transacciones, total_dinero FROM VentasMixtas
            )
            GROUP BY metodo_pago_traducido
            ORDER BY total_dinero DESC
        '''
        desde, hasta = _rango_mes(_mes_pedido(mes))
        cursor.execute(query, (desde, hasta, desde, hasta))
        metodos = [dict(row) for row in cursor.fetchall()]
        return metodos
    except Exception as e:
        print(f"🚨 Error en ventas_por_pago: {e}")
        return {"error": str(e)}
    finally:
        conexion.close()

class LanzarOferta(BaseModel):
    producto_id: int
    porcentaje_descuento: float # Ej: 20 para un 20% OFF
    motivo: str # "Vencimiento Cercano" o "Baja Rotación"
    dias: int = 7 # Cuántos días dura, contando hoy

@router.post("/lanzar_oferta", dependencies=[Depends(VerificarRol(["ADMIN"]))])
def crear_oferta_urgente(oferta: LanzarOferta):
    from backend.mod_productos.rutas_productos import asegurar_columnas_promociones
    asegurar_columnas_promociones()
    conexion = obtener_conexion()
    cursor = conexion.cursor()
    
    try:
        # A. Buscamos el precio actual
        cursor.execute(
            "SELECT precio_venta_final, nombre, IFNULL(costo_sin_iva, 0), IFNULL(porcentaje_iva, 21) FROM productos WHERE id = ?",
            (oferta.producto_id,),
        )
        prod = cursor.fetchone()
        if not prod:
            raise Exception("El producto no existe.")

        if not (0 < oferta.porcentaje_descuento < 100):
            raise Exception("El descuento va de 1 a 99 %.")
        if oferta.dias < 1 or oferta.dias > 60:
            raise Exception("La oferta dura de 1 a 60 días.")
        nuevo_precio = round(prod[0] * (1 - (oferta.porcentaje_descuento / 100)), 2)
        iva = float(prod[3] if prod[3] is not None else 21)
        if iva < 0:
            iva = 21.0
        costo_con_iva = round(float(prod[2] or 0) * (1 + iva / 100), 2)
        if nuevo_precio <= costo_con_iva:
            raise Exception(
                f"El precio quedaría en ${nuevo_precio:.2f}, por debajo del costo con IVA (${costo_con_iva:.2f})."
            )
        # B. Promo de cantidad 1 con fecha: la ficha no se toca y al vencer la caja vuelve sola al precio de lista.
        hoy = datetime.now(ZONA_AR).date()
        hasta = hoy + timedelta(days=oferta.dias - 1)
        cursor.execute(
            "DELETE FROM promociones_volumen WHERE producto_id = ? AND origen = 'LIQUIDAR'",
            (oferta.producto_id,),
        )
        cursor.execute(
            '''
            INSERT INTO promociones_volumen
                (producto_id, cantidad_minima, precio_oferta_unitario, tipo, fecha_desde, fecha_hasta, origen, cartel_retirado)
            VALUES (?, 1, ?, 'VOLUMEN', ?, ?, 'LIQUIDAR', 0)
            ''',
            (oferta.producto_id, nuevo_precio, hoy.isoformat(), hasta.isoformat()),
        )
        
        # C. Lo mandamos a la COLA DE IMPRESIÓN (para el cartel de góndola)
        cursor.execute('''
            INSERT INTO cola_impresion_etiquetas (producto_id, tipo_cartel, cantidad_copias, impreso, precio_antes)
            VALUES (?, 'Cartel_A4', 2, 0, ?)
        ''', (oferta.producto_id, prod[0]))
        
        conexion.commit()
        conexion.close()
        return {
            "mensaje": (
                f"{prod[1]} queda a ${nuevo_precio:.2f} hasta el {hasta.strftime('%d/%m')}. "
                "Después vuelve solo al precio de lista. El cartel A4 quedó en la cola."
            )
        }
        
    except Exception as e:
            if conexion:
                conexion.rollback() # <-- "Ctrl + Z" por si quedó algo a medio guardar
                conexion.close()
                
            mensaje_error = str(e)
            # 1. Si es un error feo de base de datos, pared ciega al navegador y log en tu consola
            if "sqlite3" in str(type(e)).lower() or "syntax" in mensaje_error.lower():
                print(f"🚨 ERROR CRÍTICO SQL: {mensaje_error}")
                return {"error": "Ocurrió un error interno al procesar la solicitud."}
                
            # 2. Si es un error de negocio tuyo, lo mostramos normal
            return {"error": mensaje_error}
        
        
@router.get("/detalle_ventas_hora", dependencies=[Depends(VerificarRol(["ADMIN"]))])
def detalle_ventas_por_hora(hora: str):
    # MAGIA: .zfill(2) transforma un "8" en "08", o deja el "11" como "11"
    hora_corta = hora.split(":")[0].zfill(2)
    
    # Buscamos el día exacto en Argentina
    fecha_hoy = datetime.now(ZONA_AR).strftime("%Y-%m-%d")
    
    conexion = obtener_conexion()
    conexion.row_factory = sqlite3.Row
    cursor = conexion.cursor()
    try:
        # Buscamos los tickets cruzando exactamente fecha y hora formadas
        query = f'''
            SELECT id, id AS numero_ticket, metodo_pago, total_venta, cajero_nombre
            FROM ventas_cabecera
            WHERE fecha_hora >= ? AND fecha_hora < ?
            AND strftime('%H', fecha_hora) = ?
            AND estado IN {ESTADOS_VENTA_SQL}
            ORDER BY fecha_hora DESC
        '''
        manana = (datetime.now(ZONA_AR) + timedelta(days=1)).strftime("%Y-%m-%d")
        cursor.execute(query, (fecha_hoy, manana, hora_corta))
        tickets = [dict(row) for row in cursor.fetchall()]
        
        return {"hora": hora, "tickets": tickets}
    except Exception as e:
        print(f"🚨 Error en detalle_hora: {e}")
        return {"error": str(e)}
    finally:
        conexion.close()


@router.get("/cierres", dependencies=[Depends(VerificarRol(["ADMIN"]))])
def listar_cierres_mes(mes: str = None, incluir_oficina: bool = False):
    mes = _mes_pedido(mes)
    desde, hasta = _rango_mes(mes)
    conexion = obtener_conexion()
    conexion.row_factory = sqlite3.Row
    cursor = conexion.cursor()
    try:
        cursor.execute('''
            SELECT COUNT(*)
            FROM turnos_caja t
            LEFT JOIN cajas_fisicas cf ON t.caja_id = cf.id
            WHERE t.fecha_hora_apertura >= ? AND t.fecha_hora_apertura < ?
              AND IFNULL(cf.solo_admin, 0) = 1
        ''', (desde, hasta))
        ocultos_oficina = cursor.fetchone()[0] or 0

        # Todo se agrega solo sobre los turnos abiertos en el mes, no sobre la historia entera.
        cursor.execute(f'''
            WITH turnos_mes AS (
                SELECT id FROM turnos_caja
                WHERE fecha_hora_apertura >= ? AND fecha_hora_apertura < ?
            ),
            cab AS (
                SELECT id, turno_id, total_venta, comision_medio, recargo_medio
                FROM ventas_cabecera
                WHERE turno_id IN (SELECT id FROM turnos_mes)
                  AND estado IN {ESTADOS_VENTA_SQL}
            ),
            ventas_turno AS (
                SELECT turno_id,
                       COUNT(id) AS tickets,
                       IFNULL(SUM(total_venta), 0) AS ventas,
                       IFNULL(SUM(IFNULL(comision_medio, 0)), 0) AS comision,
                       IFNULL(SUM(IFNULL(recargo_medio, 0)), 0) AS recargo
                FROM cab
                GROUP BY turno_id
            ),
            cmv_turno AS (
                SELECT c.turno_id,
                       IFNULL(SUM(d.cantidad * COALESCE(d.costo_unitario_historico, p.costo_sin_iva, 0)), 0) AS cmv
                FROM ventas_detalle d
                JOIN cab c ON d.venta_id = c.id
                LEFT JOIN productos p ON d.producto_id = p.id
                WHERE IFNULL(d.anulado, 0) = 0
                GROUP BY c.turno_id
            ),
            venta_neta_turno AS (
                SELECT c.turno_id,
                       IFNULL(SUM(
                           d.subtotal * (
                               CASE
                                   WHEN IFNULL(base.lineas, 0) = 0 THEN 0
                                   ELSE (IFNULL(c.total_venta, 0) - IFNULL(c.recargo_medio, 0)) / base.lineas
                               END
                           ) / (1.0 + IFNULL(p.porcentaje_iva, 21) / 100.0)
                       ), 0) AS neta
                FROM ventas_detalle d
                JOIN cab c ON c.id = d.venta_id
                LEFT JOIN productos p ON p.id = d.producto_id
                JOIN (
                    SELECT d2.venta_id, SUM(IFNULL(d2.subtotal, 0)) AS lineas
                    FROM ventas_detalle d2
                    JOIN cab c2 ON c2.id = d2.venta_id
                    WHERE IFNULL(d2.anulado, 0) = 0
                    GROUP BY d2.venta_id
                ) base ON base.venta_id = d.venta_id
                WHERE IFNULL(d.anulado, 0) = 0
                GROUP BY c.turno_id
            )
            SELECT t.id, t.caja_id, t.fecha_hora_apertura, t.fecha_hora_cierre,
                   t.monto_inicial, t.monto_final_sistema, t.monto_final_declarado,
                   t.diferencia, t.estado_turno,
                   IFNULL(u.nombre_completo, '—') as cajero,
                   IFNULL(cf.nombre, '') as caja_nombre,
                   IFNULL(cf.solo_admin, 0) as solo_admin,
                   IFNULL(vt.tickets, 0) as tickets,
                   IFNULL(vt.ventas, 0) as ventas,
                   IFNULL(vt.comision, 0) as comision,
                   IFNULL(ct.cmv, 0) as cmv,
                   ROUND(IFNULL(vn.neta, 0) - IFNULL(ct.cmv, 0) - MAX(0, IFNULL(vt.comision, 0) - IFNULL(vt.recargo, 0)), 2) as ganancia_bruta
            FROM turnos_caja t
            LEFT JOIN usuarios u ON t.usuario_id = u.id
            LEFT JOIN cajas_fisicas cf ON t.caja_id = cf.id
            LEFT JOIN ventas_turno vt ON vt.turno_id = t.id
            LEFT JOIN cmv_turno ct ON ct.turno_id = t.id
            LEFT JOIN venta_neta_turno vn ON vn.turno_id = t.id
            WHERE t.id IN (SELECT id FROM turnos_mes)
              AND (? = 1 OR IFNULL(cf.solo_admin, 0) = 0)
            ORDER BY t.fecha_hora_apertura DESC
        ''', (desde, hasta, 1 if incluir_oficina else 0))
        return {
            "cierres": [dict(r) for r in cursor.fetchall()],
            "mes": mes,
            "ocultos_oficina": 0 if incluir_oficina else ocultos_oficina,
        }
    finally:
        conexion.close()


@router.get("/sobres")
def listar_faltantes_sobres(mes: str = None, sesion: dict = Depends(VerificarRol(["ADMIN"]))):
    """Sobres de caja fuerte ya contados donde faltó plata. No mueve nada.

    El mes es el del sobre (cuando el cajero lo armó). El faltante es lo contado
    menos lo declarado, y solo entra si es negativo. Transferencias al banco no
    son sobres. Los que todavía están por recibir no tienen faltante.
    """
    _exigir_admin_activo(sesion)
    mes = _mes_pedido(mes)
    desde, hasta = _rango_mes(mes)
    vacio = {"mes": mes, "cajeros": [], "sobres": [], "sin_contar": 0, "sin_contar_anteriores": 0, "total_faltante": 0.0}
    conexion = obtener_conexion()
    conexion.row_factory = sqlite3.Row
    try:
        filas = conexion.execute('''
            SELECT p.id, p.fecha_hora, p.recibido_en, p.origen_tipo, p.turno_id, p.concepto,
                   p.monto_declarado, p.monto_contado, p.diferencia, p.nota, p.usuario_id,
                   IFNULL(NULLIF(TRIM(u.nombre_completo), ''), 'Sin nombre') AS cajero
            FROM tesoreria_pendientes p
            LEFT JOIN usuarios u ON u.id = p.usuario_id
            WHERE p.estado = 'RECIBIDO'
              AND p.cuenta = 'CAJA_FUERTE'
              AND p.origen_tipo IN ('CIERRE_TURNO', 'SANGRIA')
              AND p.diferencia < -0.009
              AND p.fecha_hora >= ? AND p.fecha_hora < ?
            ORDER BY cajero, p.fecha_hora, p.id
        ''', (desde, hasta)).fetchall()
        def _pendientes(filtro, params):
            return conexion.execute(f'''
                SELECT COUNT(*)
                FROM tesoreria_pendientes
                WHERE estado = 'PENDIENTE'
                  AND cuenta = 'CAJA_FUERTE'
                  AND origen_tipo IN ('CIERRE_TURNO', 'SANGRIA')
                  AND {filtro}
            ''', params).fetchone()[0] or 0
        sin_contar = _pendientes("fecha_hora >= ? AND fecha_hora < ?", (desde, hasta))
        sin_contar_anteriores = _pendientes("fecha_hora < ?", (desde,))
    except sqlite3.OperationalError as e:
        if "no such table" in str(e).lower():
            return vacio
        raise
    finally:
        conexion.close()

    grupos = {}
    sobres = []
    total = 0.0
    for fila in filas:
        faltante = round(abs(float(fila["diferencia"] or 0)), 2)
        total = round(total + faltante, 2)
        uid = fila["usuario_id"]
        grupo = grupos.get(uid)
        if not grupo:
            grupo = {"usuario_id": uid, "cajero": fila["cajero"], "sobres": 0, "faltante": 0.0}
            grupos[uid] = grupo
        grupo["sobres"] += 1
        grupo["faltante"] = round(grupo["faltante"] + faltante, 2)
        sobres.append({
            "id": fila["id"],
            "fecha_hora": fila["fecha_hora"],
            "recibido_en": fila["recibido_en"],
            "origen_tipo": fila["origen_tipo"],
            "turno_id": fila["turno_id"],
            "concepto": fila["concepto"],
            "declarado": round(float(fila["monto_declarado"] or 0), 2),
            "contado": round(float(fila["monto_contado"] or 0), 2),
            "faltante": faltante,
            "nota": fila["nota"] or "",
            "usuario_id": uid,
            "cajero": fila["cajero"],
        })
    cajeros = sorted(grupos.values(), key=lambda g: (-g["faltante"], g["cajero"]))
    return {
        "mes": mes,
        "cajeros": cajeros,
        "sobres": sobres,
        "sin_contar": sin_contar,
        "sin_contar_anteriores": sin_contar_anteriores,
        "total_faltante": total,
    }


@router.get("/ventas_por_dia", dependencies=[Depends(VerificarRol(["ADMIN"]))])
def ventas_por_dia(mes: str = None):
    mes = _mes_pedido(mes)
    desde, hasta = _rango_mes(mes)
    conexion = obtener_conexion()
    conexion.row_factory = sqlite3.Row
    cursor = conexion.cursor()
    try:
        cursor.execute(f'''
            SELECT date(fecha_hora) as dia,
                   COUNT(id) as tickets,
                   IFNULL(SUM(total_venta), 0) as total,
                   IFNULL(SUM(CASE WHEN UPPER(metodo_pago) LIKE '%EFECTIVO%' THEN total_venta ELSE 0 END), 0) as efectivo,
                   IFNULL(SUM(CASE WHEN UPPER(metodo_pago) IN ('CUENTA CORRIENTE', 'FIADO') THEN total_venta ELSE 0 END), 0) as fiado
            FROM ventas_cabecera
            WHERE fecha_hora >= ? AND fecha_hora < ?
              AND estado IN {ESTADOS_VENTA_SQL}
            GROUP BY date(fecha_hora)
            ORDER BY dia
        ''', (desde, hasta))
        return {"dias": [dict(r) for r in cursor.fetchall()], "mes": mes}
    finally:
        conexion.close()
