async function apiFetch(recurso, config = {}) {
    if (!config.headers) config.headers = {};
    const token = localStorage.getItem('token') || localStorage.getItem('token_pos');
    if (token) config.headers['Authorization'] = `Bearer ${token}`;

    const respuesta = await fetch(recurso, config);
    if (respuesta.status === 401) {
        console.warn("Sesión expirada o sin permisos (401)");
        localStorage.clear();
        window.location.href = 'index.html';
        throw new Error("Acceso denegado (401)");
    }
    return respuesta;
}

function normalizarTexto(texto) {
    if (!texto) return "";
    return texto.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function textoDiaCobro(dia) {
    const d = parseInt(dia, 10);
    if (!d || d < 1 || d > 31) return 'Sin día de cobro';
    return `Cobra el día ${d}`;
}

function leerDiaCobro(id) {
    const el = document.getElementById(id);
    if (!el) return null;
    const d = parseInt(el.value, 10);
    return (d >= 1 && d <= 31) ? d : null;
}

function armarSelectDiaCobro(id, valor) {
    const sel = document.getElementById(id);
    if (!sel) return;
    if (sel.options.length < 2) {
        let html = '<option value="">Sin pactar</option>';
        for (let i = 1; i <= 31; i++) html += `<option value="${i}">Día ${i}</option>`;
        sel.innerHTML = html;
    }
    const d = parseInt(valor, 10);
    sel.value = (d >= 1 && d <= 31) ? String(d) : '';
}

setInterval(() => {
    const d = new Date();
    const reloj = document.getElementById('reloj');
    const fecha = document.getElementById('fecha');
    if (!reloj || !fecha) return;
    reloj.innerText = d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false });
    fecha.innerText = d.toLocaleDateString('es-AR', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}, 1000);

// ===== VARIABLES GLOBALES Y SEGURIDAD =====
let carrito = []; let subtotalVenta = 0; let totalVenta = 0; let porcentajeDescuento = 0; let porcentajeRecargo = 0; let mult = 1; let ventasEnEspera = []; let cajaAbierta = false; let turnoActualId = null;
let terminal_id = localStorage.getItem('caja_fisica_id') || null;
let empleadoLogueado = JSON.parse(localStorage.getItem('empleado_pos')) || null;
let token = localStorage.getItem('token_pos') || null;

const inputScan = document.getElementById("inputScan");
const modalApertura = new bootstrap.Modal(document.getElementById('modalApertura'));
const modalGestion = new bootstrap.Modal(document.getElementById('modalGestionCaja'));
const modalDeuda = new bootstrap.Modal(document.getElementById('modalCobrarDeuda'));
const modalBuscador = new bootstrap.Modal(document.getElementById('modalBuscador'));
const modalNuevoCliente = new bootstrap.Modal(document.getElementById('modalNuevoCliente'));
armarSelectDiaCobro('nuevoClienteDiaVencimiento', '');
const modalCobroEfectivo = new bootstrap.Modal(document.getElementById('modalCobroEfectivo'));
const modalSeleccionCliente = new bootstrap.Modal(document.getElementById('modalSeleccionCliente'));

document.addEventListener("DOMContentLoaded", () => {
    cargarCategoriasRapidas();

    const token = localStorage.getItem('token');
    const rol = localStorage.getItem('usuario_rol');
    const nombre = localStorage.getItem('usuario_nombre');

    if (!token || !nombre) {
        window.location.href = 'index.html';
        return;
    }

    // Leemos el usuario real (Si no está, sacamos el del localStorage global)
    const idUsuario = localStorage.getItem('usuario_id') || 1;
    let empleadoGuardado = JSON.parse(localStorage.getItem('empleado_pos'));

    const sesion = { nombre: nombre, rol: rol, id: parseInt(idUsuario, 10) || 1 };
    const sesionSupervisor = rol === 'ADMIN' || rol === 'ENCARGADO';
    const guardadoEsOtro = empleadoGuardado && String(empleadoGuardado.id) !== String(sesion.id);
    if (!empleadoGuardado || (sesionSupervisor && guardadoEsOtro)) {
        empleadoLogueado = sesion;
        localStorage.setItem('empleado_pos', JSON.stringify(sesion));
    } else {
        empleadoLogueado = empleadoGuardado;
    }
    iniciarInterfazPOS();
    asegurarComisiones();
});

// --- MOTOR DE AUTORIZACIONES REALES ---
function sesionEsJefe() {
    const rol = ((empleadoLogueado && empleadoLogueado.rol) || '').toUpperCase();
    return rol === 'ADMIN' || rol === 'ENCARGADO';
}

function firmaDeSesion() {
    return (empleadoLogueado && (empleadoLogueado.nombre_completo || empleadoLogueado.nombre))
        || localStorage.getItem('usuario_nombre')
        || 'Encargado';
}

function enterConfirmaSwal() {
    const popup = Swal.getPopup();
    if (!popup) return;
    popup.querySelectorAll('input, select').forEach((el) => {
        el.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.altKey) return;
            e.preventDefault();
            Swal.clickConfirm();
        });
    });
}

function cablearEnterEnOrden(ids, alFinal) {
    ids.forEach((id, i) => {
        const el = document.getElementById(id);
        if (!el || el.dataset.enterCableado) return;
        el.dataset.enterCableado = '1';
        el.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            const sig = document.getElementById(ids[i + 1]);
            if (sig) {
                sig.focus();
                if (typeof sig.select === 'function' && sig.tagName !== 'SELECT') sig.select();
                return;
            }
            alFinal();
        });
    });
}

async function autorizarConPin(pin) {
    try {
        Swal.fire({ title: 'Verificando...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
        const res = await apiFetch(`${obtenerBaseUrl()}/usuarios/autorizar`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin_secreto: pin, roles_permitidos: ['ENCARGADO', 'ADMIN'] })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail);
        Swal.fire({ toast: true, position: 'top-end', icon: 'success', title: `Autorizado por ${data.usuario}`, showConfirmButton: false, timer: 1500 });
        return data.usuario;
    } catch (e) {
        Swal.fire('Denegado', 'PIN incorrecto o sin privilegios.', 'error');
        return false;
    }
}

async function pedirAutorizacionRemota(mensaje) {
    let creado;
    try {
        const res = await apiFetch(`${obtenerBaseUrl()}/usuarios/autorizacion-remota`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ motivo: String(mensaje || '').replace(/<[^>]+>/g, ' ').slice(0, 300), turno_id: turnoActualId || 0 })
        });
        creado = await res.json();
        if (!res.ok || creado.error) throw new Error(creado.error || creado.detail || 'No se pudo avisar.');
    } catch (e) {
        await Swal.fire('WhatsApp', e.message || 'No se pudo avisar.', 'error');
        return false;
    }

    let resultado = null;
    let timer = null;
    const espera = await Swal.fire({
        title: 'Esperando autorización',
        html: 'Solicitud enviada. Vigencia: 3 minutos.',
        allowOutsideClick: false,
        showConfirmButton: false,
        showCancelButton: true,
        cancelButtonText: 'Cancelar',
        didOpen: () => {
            Swal.showLoading();
            timer = setInterval(async () => {
                if (!Swal.isVisible()) return;
                try {
                    const st = await apiFetch(`${obtenerBaseUrl()}/usuarios/autorizacion-remota/${creado.token}`);
                    const data = await st.json();
                    if (data.estado === 'APROBADA') {
                        resultado = data.usuario || 'Encargado';
                        clearInterval(timer);
                        Swal.close();
                    } else if (data.estado && data.estado !== 'PENDIENTE') {
                        resultado = false;
                        clearInterval(timer);
                        Swal.close();
                    }
                } catch (e) { /* el próximo intento */ }
            }, 2000);
        },
        willClose: () => { if (timer) clearInterval(timer); }
    });
    if (resultado) {
        Swal.fire({ toast: true, position: 'top-end', icon: 'success', title: `Autorizado por ${resultado}`, showConfirmButton: false, timer: 1500 });
        return resultado;
    }
    if (espera.dismiss && resultado === null) return false;
    await Swal.fire('Sin respuesta', 'La solicitud venció.', 'warning');
    return false;
}

async function solicitarAutorizacion(mensaje) {
    if (sesionEsJefe()) return firmaDeSesion();
    const pedido = await Swal.fire({
        title: 'Autorización requerida',
        html: `${mensaje}<br><br><input id="swal-pin-auth" type="password" class="swal2-input" placeholder="PIN de Encargado o Admin" autocomplete="off">`,
        showCancelButton: true,
        showDenyButton: true,
        confirmButtonText: 'Autorizar con PIN',
        denyButtonText: '<i class="bi bi-whatsapp"></i> Solicitar por WhatsApp',
        cancelButtonText: 'Cancelar',
        confirmButtonColor: '#d33',
        denyButtonColor: '#25D366',
        focusConfirm: false,
        didOpen: () => {
            const pin = document.getElementById('swal-pin-auth');
            if (pin) pin.focus();
            enterConfirmaSwal();
        },
        preConfirm: () => {
            const pin = (document.getElementById('swal-pin-auth').value || '').trim();
            if (!pin) {
                Swal.showValidationMessage('Ingresá el PIN.');
                return false;
            }
            return pin;
        }
    });
    if (pedido.isDenied) return pedirAutorizacionRemota(mensaje);
    if (!pedido.isConfirmed || !pedido.value) return false;
    return autorizarConPin(pedido.value);
}

async function procesarLoginPOS() {
    const cred = document.getElementById('loginCredencial').value.trim();
    const pin = document.getElementById('loginPin').value.trim();
    if (!cred || !pin) return Swal.fire('Error', 'Ingrese credencial y PIN', 'warning');

    Swal.fire({ title: 'Verificando...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });

    try {
        const res = await apiFetch(`${obtenerBaseUrl()}/usuarios/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ codigo_credencial: cred, pin_secreto: pin })
        });
        const data = await res.json();

        if (!res.ok) throw new Error(data.detail || 'Login fallido');

        // Guardamos en memoria permanente
        empleadoLogueado = data.usuario;
        token = data.token_acceso;
        localStorage.setItem('empleado_pos', JSON.stringify(empleadoLogueado));
        localStorage.setItem('token_pos', token);

        Swal.close();
        document.getElementById('loginCredencial').value = '';
        document.getElementById('loginPin').value = '';

        iniciarInterfazPOS();
    } catch (e) {
        Swal.fire('Acceso Denegado', 'Credencial o PIN incorrectos.', 'error');
    }
}

// Función nueva para cambiar de empleado
async function cerrarSesionCajero() {
    const result = await Swal.fire({
        title: '¿Cerrar sesión?',
        text: `Saldrás del usuario ${empleadoLogueado.nombre}.`,
        icon: 'warning',
        showCancelButton: true,
        confirmButtonText: '<i class="bi bi-box-arrow-right"></i> Sí, salir',
        cancelButtonText: 'Cancelar',
        customClass: { confirmButton: 'btn btn-danger me-2 px-4 fw-bold', cancelButton: 'btn btn-secondary px-4 fw-bold', popup: 'rounded-4 shadow-lg border-0' },
        buttonsStyling: false
    });

    if (result.isConfirmed) {
        localStorage.clear(); // Borramos toda la memoria
        window.location.href = 'index.html'; // Volvemos a la puerta principal
    }
}

async function iniciarInterfazPOS() {
    const nombre = localStorage.getItem('usuario_nombre');
    const rol = localStorage.getItem('usuario_rol');

    document.getElementById('nombreCajeroLogueado').innerText = nombre;
    const configLocal = JSON.parse(localStorage.getItem('config_negocio')) || { nombre_negocio: "Mi Negocio" };
    document.getElementById('uiNombreNegocio').innerText = configLocal.nombre_negocio.toUpperCase();

    if (!nombre) {
        window.location.href = 'index.html';
        return;
    }

    const flechaAdmin = document.querySelector('a[href="admin_productos.html"]');
    if (flechaAdmin) {
        flechaAdmin.style.display = (rol === 'ADMIN' || rol === 'ENCARGADO') ? 'block' : 'none';
    }
    const cajaPinAlta = document.getElementById('cajaPinAltaCliente');
    if (cajaPinAlta) cajaPinAlta.classList.toggle('d-none', sesionEsJefe());

    let cajasPermitidas = [];
    try {
        const resCajas = await apiFetch(`${obtenerBaseUrl()}/caja/cajas_fisicas`);
        const dataCajas = await resCajas.json();
        cajasPermitidas = dataCajas.cajas || [];
        if (rol !== 'ADMIN') {
            cajasPermitidas = cajasPermitidas.filter(c => !c.solo_admin && Number(c.id) !== 99);
        }
    } catch (error) {
        cajasPermitidas = [];
    }
    if (terminal_id && cajasPermitidas.length && !cajasPermitidas.some(c => String(c.id) === String(terminal_id))) {
        terminal_id = null;
        localStorage.removeItem('caja_fisica_id');
    }

    if (!terminal_id) {
        try {
            let opcionesCajas = {};
            cajasPermitidas.forEach(c => {
                opcionesCajas[c.id.toString()] = c.nombre;
            });
            if (Object.keys(opcionesCajas).length === 0) {
                Swal.fire('Error', 'No hay cajas habilitadas para este usuario.', 'error');
                return;
            }

            // 3. Mostramos el cartel 100% dinámico
            const { value: cajaSeleccionada } = await Swal.fire({
                title: '🖥️ Configurar Terminal',
                text: 'Asigne esta computadora a una de las cajas habilitadas:',
                input: 'select',
                inputOptions: opcionesCajas,
                inputPlaceholder: 'Seleccione una caja...',
                showCancelButton: false,
                allowOutsideClick: false,
                confirmButtonText: 'Guardar Configuración',
                confirmButtonColor: '#1b365d',
                inputValidator: (value) => {
                    return new Promise((resolve) => {
                        if (value) resolve();
                        else resolve('Debe seleccionar una caja para continuar');
                    });
                }
            });

            if (cajaSeleccionada) {
                terminal_id = parseInt(cajaSeleccionada);
                localStorage.setItem('caja_fisica_id', terminal_id);
                await Swal.fire('Configurada', `Terminal asignada correctamente.`, 'success');
            }
        } catch (error) {
            Swal.fire('Error', 'No se pudieron cargar las cajas. Verifique la conexión al servidor.', 'error');
            return; // Frena la carga del POS si no puede bajar la lista
        }
    }

    const cargarCarritoSobreviviente = () => {
        try {
            let carritoGuardado = localStorage.getItem('carrito_pos_recupero');
            if (carritoGuardado) {
                carrito = JSON.parse(carritoGuardado);
                if (carrito.length > 0) {
                    actualizarTabla();
                    Swal.fire({ toast: true, position: 'top-end', icon: 'info', title: 'Ticket recuperado', showConfirmButton: false, timer: 2000 });
                }
            }
            let esperaGuardada = localStorage.getItem('ventas_espera_pos');
            if (esperaGuardada) {
                ventasEnEspera = JSON.parse(esperaGuardada);
                document.getElementById('badgeEspera').innerText = `${ventasEnEspera.length} en espera`;
            }
        } catch (e) { }
    };

    try {
        const res = await apiFetch(`${obtenerBaseUrl()}/caja/estado?caja_id=${terminal_id}`);
        const data = await res.json();

        if (data.estado === 'ABIERTO') {
            cajaAbierta = true;
            turnoActualId = data.turno_id;
            localStorage.setItem('turno_actual_offline', data.turno_id);
            actualizarInfoCabecera(data.turno_id);

            cargarCarritoSobreviviente();
            setTimeout(() => inputScan.focus(), 500);
        } else {
            modalApertura.show();
            setTimeout(() => document.getElementById("montoApertura").focus(), 500);
        }
    } catch (error) {
        let turnoGuardado = localStorage.getItem('turno_actual_offline');
        if (turnoGuardado) {
            cajaAbierta = true;
            turnoActualId = turnoGuardado;
            actualizarInfoCabecera(turnoGuardado);
            cargarCarritoSobreviviente();
            setTimeout(() => inputScan.focus(), 500);
        } else {
            modalApertura.show();
        }
    }
}

function actualizarInfoCabecera(turnoId) {
    setTimeout(() => {
        const infoBar = document.querySelector(".ticket-info-bar span");
        if (infoBar) {
            const displayTurno = turnoId ? `#${turnoId}` : "---";
            const numCaja = terminal_id ? terminal_id : "?";
            infoBar.innerHTML = `<strong>Caja:</strong> ${numCaja} | <strong>Turno:</strong> ${displayTurno} | <strong>Cajero:</strong> ${empleadoLogueado.nombre}`;
        }
    }, 100);
}

// ==========================================
// MÓDULO: HISTORIAL Y ANULACIONES
// ==========================================
const modalHistorial = new bootstrap.Modal(document.getElementById('modalHistorialVentas'));

function escHtmlPos(valor) {
    return String(valor ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}

async function abrirHistorialTurno() {
    if (!turnoActualId) return Swal.fire('Error', 'No hay turno abierto.', 'error');

    modalGestion.hide();

    try {
        const res = await apiFetch(`${obtenerBaseUrl()}/ventas/historial/${turnoActualId}`);
        const data = await res.json();

        if (data.error) throw new Error(data.error);

        const tbody = document.getElementById('tablaHistorialVentas');

        if (data.ventas.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" class="text-center py-4 text-muted">Aún no hay ventas en este turno.</td></tr>';
        } else {
            tbody.innerHTML = data.ventas.map(v => {
                const esAnulada = v.estado === 'ANULADA';
                const colorFila = esAnulada ? 'text-muted text-decoration-line-through' : '';
                const badge = esAnulada ? '<span class="badge bg-danger">Anulada</span>' : '<span class="badge bg-success">Ok</span>';
                const btnVer = `<button class="btn btn-sm btn-outline-info me-1" onclick="verDetalleTicketGlobal(${v.id})" title="Ver Detalle"><i class="bi bi-eye"></i></button>`;
                const btnImprimir = `<button class="btn btn-sm btn-outline-primary me-1" onclick="imprimirTicket80mm(${v.id})" title="Reimprimir Ticket"><i class="bi bi-printer"></i></button>`;
                const metodo = String(v.metodo_pago || '');
                const esFiado = ['FIADO', 'CUENTA CORRIENTE'].includes(metodo.toUpperCase());
                const btnWa = !esAnulada && esFiado
                    ? `<button class="btn btn-sm btn-outline-success me-1" onclick="mandarTicketWhatsapp(${v.id})" title="Mandar por WhatsApp"><i class="bi bi-whatsapp"></i></button>`
                    : '';
                const btnAnular = esAnulada
                    ? '<button class="btn btn-sm btn-secondary" disabled><i class="bi bi-x-circle"></i></button>'
                    : `<button class="btn btn-sm btn-outline-danger" onclick="confirmarAnulacion(${v.id}, '${v.numero_ticket}')" title="Anular Venta"><i class="bi bi-trash"></i></button>`;
                const hora = new Date(v.fecha_hora).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
                const nombreFiado = String(v.nombre_cliente || '').trim();
                const celdaMetodo = esFiado && nombreFiado
                    ? `${metodo}<div class="small text-warning fw-bold">${escHtmlPos(nombreFiado)}</div>`
                    : metodo;

                return `
    <tr class="${colorFila}">
        <td class="align-middle">${hora}</td>
        <td class="align-middle fw-bold">${v.numero_ticket}</td>
        <td class="align-middle">${celdaMetodo}</td>
        <td class="align-middle text-end fw-bold">$${v.total_venta.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</td>
        <td class="align-middle text-center">${badge}</td>
        <td class="align-middle text-center">
        <div class="d-flex justify-content-center">
            ${btnVer}
            ${btnImprimir}
            ${btnWa}
            ${btnAnular}
        </div>
        </td>
    </tr>`;
            }).join('');
        }
        modalHistorial.show();
    } catch (e) {
        Swal.fire('Error', 'No se pudo cargar el historial: ' + e.message, 'error');
    }
}

async function verDetalleTicketGlobal(ventaId) {
    Swal.fire({ title: 'Cargando detalle...', didOpen: () => Swal.showLoading() });
    try {
        const res = await apiFetch(`${obtenerBaseUrl()}/ventas/ticket/${ventaId}`);
        const data = await res.json();
        if (data.error) throw new Error(data.error);

        let html = `<div class="table-responsive"><table class="table table-sm text-start align-middle">
            <thead class="table-light"><tr><th>Cant.</th><th>Producto</th><th class="text-end">Total</th></tr></thead><tbody>`;

        data.detalle_compra.forEach(d => {
            html += `<tr>
                <td class="fw-bold">${d.cantidad}</td>
                <td class="small">${d.nombre}</td>
                <td class="text-end">$${d.subtotal.toFixed(2)}</td>
            </tr>`;
        });

        const clienteTicket = (data.encabezado && data.encabezado.cliente) ? String(data.encabezado.cliente).trim() : '';
        const metodoTicket = String(data.totales.metodo_pago || '');
        const esFiadoTicket = ['FIADO', 'CUENTA CORRIENTE'].includes(metodoTicket.toUpperCase());
        const lineaCliente = (esFiadoTicket && clienteTicket)
            ? `<div class="text-start small mt-1">Cuenta corriente: <b>${escHtmlPos(clienteTicket)}</b></div>`
            : '';

        html += `</tbody></table></div>
                 <div class="text-end fw-bold fs-5 mt-2 text-primary">Total: $${data.totales.total_a_pagar.toFixed(2)}</div>
                 ${Number(data.totales.recargo_medio) > 0 ? `<div class="text-end small">Recargo medio: $${Number(data.totales.recargo_medio).toFixed(2)}</div>` : ''}
                 <div class="text-start text-muted small mt-2">Método: ${escHtmlPos(metodoTicket)}</div>
                 ${lineaCliente}`;

        Swal.fire({
            title: `<i class="bi bi-receipt text-primary"></i> Ticket #${ventaId}`,
            html: html, width: '500px', showCloseButton: true, confirmButtonText: 'Cerrar', confirmButtonColor: '#6c757d'
        });
    } catch (e) {
        Swal.fire('Error', 'No se pudo cargar el detalle del ticket.', 'error');
    }
}

async function confirmarAnulacion(ventaId, ticket) {
    // EL TRUCO: Escondemos el historial de Bootstrap para que no nos congele el input del PIN
    modalHistorial.hide();

    // EL PATOVICA DIGITAL: Pedir PIN si no es Admin o Encargado
    if (!empleadoLogueado || (empleadoLogueado.rol !== 'ADMIN' && empleadoLogueado.rol !== 'ENCARGADO')) {
        const autorizadoPor = await solicitarAutorizacion(`Anular ticket ${ticket}.`);
        if (!autorizadoPor) {
            modalHistorial.show(); // Si cancela o erra el PIN, le devolvemos el historial
            return;
        }
    }

    // Alerta de seguridad antes de anular
    const confirm = await Swal.fire({
        title: '¿Anular Ticket ' + ticket + '?',
        text: 'El stock vuelve a la góndola. Si hubo QR, Mercado Pago tiene que devolver la plata: si no la devuelve, el ticket no se anula.',
        icon: 'warning',
        showCancelButton: true,
        confirmButtonColor: '#d33',
        cancelButtonColor: '#6c757d',
        confirmButtonText: 'Sí, anular venta',
        cancelButtonText: 'Cancelar'
    });

    if (confirm.isConfirmed) {
        try {
            // LLamada a tu backend para anular (CON TOKEN Y USUARIO)
            const res = await apiFetch(`${obtenerBaseUrl()}/ventas/anular/${ventaId}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    usuario_id: empleadoLogueado.id,
                    turno_id: turnoActualId
                })
            });
            const data = await res.json();

            if (data.error) throw new Error(data.error);

            Swal.fire('¡Anulada!', 'La venta ha sido anulada y el stock restaurado.', 'success');

            // Recargamos la tabla para que se vea tachada y volvemos a abrir el historial
            abrirHistorialTurno();
        } catch (e) {
            // ... sigue igual ...
            Swal.fire('Error', e.message, 'error');
            modalHistorial.show();
        }
    } else {
        modalHistorial.show(); // Si canceló la anulación final, vuelve al historial
    }
}

function filtrarHistorialVentas() {
    // Tomamos lo que escribís y lo pasamos a minúsculas
    const textoBuscado = document.getElementById('inputBuscarHistorial').value.toLowerCase();

    // Agarramos todas las filas de la tabla
    const filas = document.querySelectorAll('#tablaHistorialVentas tr');

    filas.forEach(fila => {
        // Leemos todo el texto de la fila (Ticket, Hora, Método, Plata)
        const contenidoFila = fila.textContent.toLowerCase();

        // Si el texto que escribiste está en la fila, la mostramos. Si no, la ocultamos.
        if (contenidoFila.includes(textoBuscado)) {
            fila.style.display = '';
        } else {
            fila.style.display = 'none';
        }
    });
}

async function iniciarTurno(motivoDiferencia = null) {
    const monto = parseFloat(document.getElementById("montoApertura").value);
    if (isNaN(monto) || monto < 0) return Swal.fire('Atención', 'Ingrese un monto inicial.', 'warning');
    Swal.fire({ title: 'Abriendo...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });

    try {
        const payload = { caja_id: terminal_id, usuario_id: empleadoLogueado.id, monto_inicial: monto };
        if (motivoDiferencia) payload.motivo_diferencia = motivoDiferencia;
        const response = await apiFetch(`${obtenerBaseUrl()}/caja/abrir`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        const data = await response.json();
        if (data.requiere_motivo) {
            // No se muestra cuánto dejó el turno anterior: el conteo es a ciegas.
            // El modal de Bootstrap le roba el foco al input de Swal: se oculta mientras.
            modalApertura.hide();
            const { value: motivo, dismiss } = await Swal.fire({
                title: 'No coincide',
                text: data.error,
                input: 'text',
                inputPlaceholder: 'Motivo (Ej: faltaban monedas)',
                showCancelButton: true,
                confirmButtonText: 'Abrir igual',
                cancelButtonText: 'Volver a contar',
                inputValidator: (v) => (!v || v.trim().length < 3) ? 'Escribí el motivo' : undefined
            });
            if (dismiss || !motivo) {
                modalApertura.show();
                const input = document.getElementById("montoApertura");
                setTimeout(() => { input.focus(); input.select(); }, 500);
                return;
            }
            return iniciarTurno(motivo.trim());
        }
        if (data.error) throw new Error(data.error);

        cajaAbierta = true; turnoActualId = data.turno_id;
        modalApertura.hide(); actualizarInfoCabecera(data.turno_id);
        Swal.fire({ title: '¡Caja Abierta!', icon: 'success', timer: 1500, showConfirmButton: false });
        setTimeout(() => inputScan.focus(), 1500);
    } catch (error) {
        await Swal.fire('Error', error.message, 'error');
        if (!cajaAbierta) modalApertura.show();
    }
}

function pressNumpad(n) { inputScan.value += n; inputScan.focus(); }
async function setModo(m) {
    if (m === 'CANT' && inputScan.value) {
        mult = parseFloat(inputScan.value);
        inputScan.value = "";
        inputScan.placeholder = `Cant: ${mult} x (Pase producto)`;
        inputScan.focus();
    } else if (m === 'PRECIO' && inputScan.value) {
        const precioVarios = parseFloat(inputScan.value);
        inputScan.value = "";

        // El cuadro súper rápido (podes escribir y darle a Enter sin usar el mouse)
        const { value: nombreVarios } = await Swal.fire({
            title: 'Artículo Varios',
            input: 'text',
            inputLabel: `Precio: $${precioVarios.toFixed(2)}`,
            inputPlaceholder: 'Ej: Caramelos, Escoba... (Enter para omitir)',
            showCancelButton: true,
            confirmButtonText: 'Agregar (Enter)',
            cancelButtonText: 'Cancelar (Esc)',
            didOpen: () => {
                const input = Swal.getInput();
                input.focus();
                input.addEventListener('keypress', (e) => {
                    if (e.key === 'Enter') Swal.clickConfirm();
                });
            }
        });

        // Si el cajero le dio a Aceptar o apretó Enter
        if (nombreVarios !== undefined) {
            // Si lo dejó en blanco por apuro, le ponemos "Varios" por defecto
            const nombreFinal = nombreVarios.trim() === '' ? 'Varios' : nombreVarios.trim();

            // MAGIA: Le generamos un ID único con Date.now() para que no se agrupen
            agregarAlCarrito({
                id: Date.now(),
                nombre: nombreFinal,
                precio_venta_final: precioVarios
            });
        }
        inputScan.focus();
    } else {
        inputScan.focus();
    }
}
function borrarUltimo() { if (carrito.length > 0) { carrito.pop(); actualizarTabla(); } inputScan.focus(); }

inputScan.addEventListener("keyup", (e) => {
    // Toda la magia ocurre SOLO cuando el cajero presiona Enter
    if (e.key === "Enter") {
        let valorLimpio = inputScan.value.trim().toLowerCase();

        // 1. ATAJO VARIOS (+): Si el texto tiene un "+" (Ej: +1500 o 1500+)
        if (valorLimpio.includes('+')) {
            let precioVarios = parseFloat(valorLimpio.replace('+', ''));
            
            if (!isNaN(precioVarios) && precioVarios > 0) {
                inputScan.value = precioVarios; // Limpiamos el "+" para que tu modal lea solo el número
                setModo('PRECIO'); // Dispara tu modal original pidiendo el nombre
            } else {
                inputScan.value = "";
            }
            return; // Cortamos acá para que no busque el "+" en la base de datos
        }

        // 2. MULTIPLICADOR (*): (Ej: 5*77912345)
        if (valorLimpio.includes('*')) {
            let partes = valorLimpio.split('*');
            let cantidadIngresada = parseFloat(partes[0].trim());

            if (!isNaN(cantidadIngresada) && cantidadIngresada > 0) {
                mult = cantidadIngresada; 
                valorLimpio = partes[1].trim(); 
            }
        }

        if (valorLimpio !== "") buscarProducto(valorLimpio);
    }
});

// ===== NUEVO: INTEGRACIÓN REAL CON TU BACKEND PYTHON (Swagger) =====
async function buscarProducto(q) {
    if (!cajaAbierta) return Swal.fire('Caja Cerrada', 'Debe abrir la caja primero.', 'warning');

    let query = q.trim().toLowerCase();

    try {
        if (!navigator.onLine) throw new Error("OFFLINE");

        const response = await apiFetch(`${obtenerBaseUrl()}/productos/buscar?termino=${encodeURIComponent(query)}`);
        if (!response.ok) throw new Error("Error servidor");

        const data = await response.json();
        procesarResultadosBusqueda(data.productos, query);

    } catch (error) {
        // GUARDAVIDAS NIVEL 2: Búsqueda Offline
        if (error.message === "OFFLINE" || error.message === "Failed to apiFetch" || error.message.includes("NetworkError")) {

            let catalogoOffline = JSON.parse(localStorage.getItem('catalogo_productos_offline')) || [];
            if (catalogoOffline.length === 0) return Swal.fire('Sin Internet', 'Sin conexión y el catálogo offline está vacío.', 'error');

            // 1. Buscamos por código de barras exacto o ID
            let exactos = catalogoOffline.filter(p => p.codigo_barras === query || p.id.toString() === query);

            if (exactos.length > 0) {
                procesarResultadosBusqueda(exactos, query);
            } else {
                // 2. Si no, buscamos por nombre aproximado
                let palabras = query.split(" ");
                let aproximados = catalogoOffline.filter(p => {
                    let textoProd = (p.nombre + " " + (p.codigo_barras || "")).toLowerCase();
                    return palabras.every(pal => textoProd.includes(pal));
                });
                procesarResultadosBusqueda(aproximados, query);
            }
        } else {
            Swal.fire('Error', 'Fallo interno al buscar producto.', 'error');
        }
    }

    inputScan.value = ""; inputScan.placeholder = "[F2] Lector o texto..."; inputScan.focus();
}

// Sub-rutina inteligente para no repetir código (PEGAR ABAJO DE buscarProducto)
function procesarResultadosBusqueda(productos, queryOriginal) {
    if (productos && productos.length === 1) {
        agregarAlCarrito({ ...productos[0] });
    } else if (productos && productos.length > 1) {
        // Modo silencioso para avisar que entró el F3 Offline
        if (!navigator.onLine) Swal.fire({ toast: true, position: 'top-end', icon: 'info', title: 'Resultados múltiples (Modo Offline)', showConfirmButton: false, timer: 1500 });

        document.getElementById('inputBusquedaAvanzada').value = queryOriginal;
        abrirBuscadorAvanzado();
    } else {
        Swal.fire({ title: 'No encontrado', text: 'El producto no existe o está inactivo', icon: 'error', timer: 1500, showConfirmButton: false });
    }
}

// ===== PROMOS: una sola cuenta para la pantalla, la venta y el remito =====
function fechaHoyARPos() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());
}

function esPesablePos(p) {
    return (p.unidad_medida || '').toLowerCase().includes('kg') || String(p.tipo_venta || '').toUpperCase() === 'PESO';
}

/** Centavos, half up. La misma cuenta que plata() en el servidor. */
function plataPos(n) {
    const x = Number(n);
    if (!Number.isFinite(x)) return 0;
    const signo = x < 0 ? -1 : 1;
    return signo * Math.round((Math.abs(x) + 1e-8) * 100) / 100;
}

/** Gramos: 3 decimales, half up. */
function pesoPos(n) {
    const x = Number(n);
    if (!Number.isFinite(x)) return 0;
    const signo = x < 0 ? -1 : 1;
    return signo * Math.round((Math.abs(x) + 1e-8) * 1000) / 1000;
}

function fmtCantPos(cantidad, pesable) {
    const n = pesoPos(cantidad);
    if (pesable) return n.toFixed(3);
    if (Math.abs(n - Math.round(n)) < 0.0005) return String(Math.round(n));
    return n.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

/** Reglas que valen hoy (Argentina). El catálogo offline trae también las que arrancan más adelante. */
function reglasVigentesPos(p) {
    const hoy = fechaHoyARPos();
    return (p.reglas_mayoristas || []).filter((r) =>
        (!r.fecha_desde || r.fecha_desde <= hoy) && (!r.fecha_hasta || r.fecha_hasta >= hoy)
    );
}

const redondearCent = plataPos;

/**
 * Devuelve los renglones que se cobran: [{cantidad, precio}] y una etiqueta para la pantalla.
 * Volumen: todas las unidades al precio de la regla. Pack: packs completos + sobrante a lista.
 * Si hay las dos, gana la más barata para el cliente. Precio manual: manda el manual.
 */
function lineasDePrecio(p) {
    const lista = Number(p.precio_venta_final) || 0;
    const cantRedonda = pesoPos(p.cantidad);
    const cantLinea = (!esPesablePos(p) && Math.abs(cantRedonda - Math.round(cantRedonda)) < 0.0005) ? Math.round(cantRedonda) : cantRedonda;
    const base = { lineas: [{ cantidad: cantLinea, precio: lista }], etiqueta: '', total: plataPos(lista * cantLinea) };
    if (p.importe_fijo != null && Number(p.importe_fijo) > 0 && !p.precio_modificado_manual) {
        const total = plataPos(p.importe_fijo);
        return { lineas: [{ cantidad: cantLinea, precio: lista, subtotal: total }], etiqueta: '', total };
    }
    if (p.precio_modificado_manual || cantLinea <= 0) return base;

    const reglas = reglasVigentesPos(p);
    let mejor = base;

    const volumen = reglas
        .filter((r) => (r.tipo || 'VOLUMEN') === 'VOLUMEN' && cantLinea >= Number(r.cantidad_minima))
        .sort((a, b) => b.cantidad_minima - a.cantidad_minima)[0];
    if (volumen) {
        const precio = Number(volumen.precio_oferta_unitario);
        const total = plataPos(precio * cantLinea);
        if (total < mejor.total) {
            const etiqueta = Number(volumen.cantidad_minima) <= 1 ? 'Oferta aplicada' : `Promo x${volumen.cantidad_minima} aplicada`;
            mejor = { lineas: [{ cantidad: cantLinea, precio }], etiqueta, total };
        }
    }

    if (!esPesablePos(p) && Number.isInteger(cantLinea)) {
        reglas.filter((r) => r.tipo === 'PACK' && Number(r.precio_pack) > 0).forEach((r) => {
            const n = Number(r.cantidad_minima);
            if (!Number.isInteger(n) || n < 2 || cantLinea < n) return;
            const packs = Math.floor(cantLinea / n);
            const sueltas = cantLinea - packs * n;
            // Para abajo: el pack nunca sale más caro que el cartel.
            const precioPackUnit = Math.floor((Number(r.precio_pack) / n) * 100) / 100;
            const lineas = [{ cantidad: packs * n, precio: precioPackUnit }];
            if (sueltas > 0) lineas.push({ cantidad: sueltas, precio: lista });
            const total = lineas.reduce((s, l) => plataPos(s + plataPos(l.precio * l.cantidad)), 0);
            if (total < mejor.total) {
                const nombrePack = Number(r.precio_pack) === redondearCent(lista * (n - 1)) ? `${n}x${n - 1}` : `${n} por $${Number(r.precio_pack).toFixed(2)}`;
                const etiqueta = `Pack ${nombrePack} ×${packs}` + (sueltas ? ` + ${sueltas} suelta${sueltas > 1 ? 's' : ''}` : '');
                mejor = { lineas, etiqueta, total };
            }
        });
    }
    return mejor;
}

function fmtDiaMesPos(iso) {
    const partes = String(iso || '').split('-');
    return partes.length >= 3 ? `${partes[2]}/${partes[1]}` : '';
}

function nombrePackPos(n, precioPack, lista) {
    if (lista > 0 && Math.abs(Number(precioPack) - redondearCent(lista * (n - 1))) < 0.005) return `${n}x${n - 1}`;
    return `${n} por $${Number(precioPack).toFixed(2)}`;
}

/**
 * Promos de hoy que el cajero todavía no está cobrando.
 * En el ticket dice cuánto falta. En la búsqueda lista la promo, sin cantidad.
 */
function avisosPromoPos(p, enTicket) {
    if (p.precio_modificado_manual) return [];
    const cant = enTicket ? (Number(p.cantidad) || 0) : 0;
    const lista = Number(p.precio_venta_final) || 0;
    const pesable = esPesablePos(p);
    const avisos = [];
    reglasVigentesPos(p).forEach((r) => {
        const hasta = r.fecha_hasta ? `, hasta el ${fmtDiaMesPos(r.fecha_hasta)}` : '';
        const tipo = r.tipo || 'VOLUMEN';
        if (tipo === 'VOLUMEN') {
            const n = Number(r.cantidad_minima);
            const precio = Number(r.precio_oferta_unitario);
            if (!(n > 0) || !(precio > 0)) return;
            if (n <= 1) {
                if (!enTicket) avisos.push(`Oferta $${precio.toFixed(2)}${hasta}`);
                return;
            }
            if (enTicket && cant >= n) return;
            const base = `Llevando ${n}: $${precio.toFixed(2)} c/u${hasta}`;
            if (!enTicket) {
                avisos.push(base);
                return;
            }
            const faltan = Math.round((n - cant) * 1000) / 1000;
            avisos.push(`${base}, ${faltan === 1 ? 'falta 1' : `faltan ${faltan}`}`);
            return;
        }
        if (tipo !== 'PACK' || pesable) return;
        const n = Number(r.cantidad_minima);
        if (!Number.isInteger(n) || n < 2 || !(Number(r.precio_pack) > 0)) return;
        if (enTicket && Number.isInteger(cant) && cant >= n) return;
        const nombre = `${nombrePackPos(n, r.precio_pack, lista)}${hasta}`;
        if (!enTicket) {
            avisos.push(nombre);
            return;
        }
        const faltan = n - Math.floor(cant);
        avisos.push(`${nombre}, ${faltan === 1 ? 'falta 1' : `faltan ${faltan}`}`);
    });
    return avisos;
}

function htmlAvisosPromo(p, enTicket) {
    const avisos = avisosPromoPos(p, enTicket);
    if (!avisos.length) return '';
    return `<div class="fw-normal text-muted" style="font-size:0.65rem;">${avisos.map(escHtmlPos).join(' · ')}</div>`;
}

function agregarAlCarrito(p) {
    // 1. Detectamos si el producto se vende por peso
    // (Ajustá 'PESO' o 'Kg' según cómo lo hayas escrito en tu base de datos)
    if (esPesablePos(p)) {
        const precioKg = Number(p.precio_venta_final) || 0;
        Swal.fire({
            title: '⚖️ Producto por Peso',
            html: `
                <h5 class="text-primary fw-bold">${escHtmlPos(p.nombre)}</h5>
                <p class="mb-3 text-muted">Precio por Kg: $${precioKg.toFixed(2)}</p>
                <div class="row g-2 text-start px-2">
                    <div class="col-6">
                        <label class="form-label fw-bold small text-secondary">Peso (KG)</label>
                        <input type="number" id="swal-peso" class="form-control border-primary form-control-lg text-center fw-bold" step="0.001" min="0" placeholder="Ej: 0.250" autocomplete="off">
                    </div>
                    <div class="col-6">
                        <label class="form-label fw-bold small text-success">Por Monto ($)</label>
                        <input type="number" id="swal-monto" class="form-control border-success form-control-lg text-center fw-bold" step="0.01" min="0" placeholder="Ej: 2000" autocomplete="off">
                    </div>
                </div>
            `,
            showCancelButton: true,
            confirmButtonColor: '#198754',
            confirmButtonText: '<i class="bi bi-check-lg"></i> Pesar (Enter)',
            cancelButtonText: 'Cancelar (Esc)',
            didOpen: () => {
                const inputPeso = document.getElementById('swal-peso');
                const inputMonto = document.getElementById('swal-monto');
                inputPeso.focus();
                inputPeso.dataset.origen = 'peso';
                mult = 1;

                inputPeso.addEventListener('input', () => {
                    inputPeso.dataset.origen = 'peso';
                    const kilos = parseFloat(inputPeso.value) || 0;
                    inputMonto.value = plataPos(kilos * precioKg).toFixed(2);
                });

                inputMonto.addEventListener('input', () => {
                    inputPeso.dataset.origen = 'monto';
                    const monto = parseFloat(inputMonto.value) || 0;
                    inputPeso.value = precioKg > 0 ? pesoPos(monto / precioKg).toFixed(3) : '';
                });

                inputPeso.addEventListener('keypress', (e) => { if (e.key === 'Enter') Swal.clickConfirm(); });
                inputMonto.addEventListener('keypress', (e) => { if (e.key === 'Enter') Swal.clickConfirm(); });
            },
            preConfirm: () => {
                const inputPeso = document.getElementById('swal-peso');
                const inputMonto = document.getElementById('swal-monto');
                if (inputPeso.dataset.origen === 'monto') {
                    const monto = plataPos(parseFloat(inputMonto.value));
                    if (!(monto > 0) || !(precioKg > 0)) {
                        Swal.showValidationMessage('Ingrese un monto mayor a 0');
                        return false;
                    }
                    return { kilos: pesoPos(monto / precioKg), importe: monto };
                }
                const kilos = pesoPos(parseFloat(inputPeso.value));
                if (!(kilos > 0)) {
                    Swal.showValidationMessage('Ingrese un peso o monto mayor a 0');
                    return false;
                }
                return { kilos, importe: null };
            }
        }).then((result) => {
            if (!result.isConfirmed || !result.value) {
                inputScan.focus();
                return;
            }
            const kilos = result.value.kilos;
            const importe = result.value.importe;
            const existe = carrito.find(x => x.id === p.id);
            if (existe) {
                if (!existe.precio_modificado_manual && (importe != null || existe.importe_fijo != null)) {
                    const previo = existe.importe_fijo != null
                        ? Number(existe.importe_fijo)
                        : plataPos(Number(existe.cantidad) * Number(existe.precio_venta_final));
                    const suma = importe != null ? importe : plataPos(kilos * Number(existe.precio_venta_final || precioKg));
                    existe.importe_fijo = plataPos(previo + suma);
                }
                existe.cantidad = pesoPos(Number(existe.cantidad) + kilos);
            } else {
                const fila = { ...p, cantidad: kilos };
                if (importe != null) fila.importe_fijo = importe;
                carrito.push(fila);
            }
            actualizarTabla();
        });

    } else {
        const existe = carrito.find(x => x.id === p.id);
        const suma = pesoPos(mult);
        if (existe) {
            delete existe.importe_fijo;
            existe.cantidad = pesoPos(Number(existe.cantidad) + suma);
        } else {
            carrito.push({ ...p, cantidad: suma });
        }
        mult = 1;
        actualizarTabla();
    }
}

// MOTOR PARA EDITAR PRECIOS EN MOSTRADOR
async function cambiarPrecioManual(index) {
    const prod = carrito[index];
    const { value: nuevoPrecioStr } = await Swal.fire({
        title: 'Modificar Precio',
        html: `Producto: <b>${prod.nombre}</b><br>Precio actual: $${prod.precio_venta_final.toFixed(2)}`,
        input: 'number',
        inputValue: prod.precio_venta_final,
        showCancelButton: true,
        confirmButtonText: '<i class="bi bi-check-circle"></i> Aplicar',
        confirmButtonColor: '#198754'
    });

    if (nuevoPrecioStr) {
        const nuevoPrecio = parseFloat(nuevoPrecioStr);
        if (nuevoPrecio >= 0 && nuevoPrecio !== prod.precio_venta_final) {
            const baja = nuevoPrecio < prod.precio_venta_final;
            const esJefe = empleadoLogueado && (empleadoLogueado.rol === 'ADMIN' || empleadoLogueado.rol === 'ENCARGADO');
            if (!baja || esJefe) {
                aplicarPrecioCambiado(index, nuevoPrecio);
            } else {
                const autorizadoPor = await solicitarAutorizacion(`Bajar el precio a $${nuevoPrecio.toFixed(2)}.`);
                if (autorizadoPor) aplicarPrecioCambiado(index, nuevoPrecio);
            }
        }
    }
}

function aplicarPrecioCambiado(index, nuevoPrecio) {
    carrito[index].precio_venta_final = plataPos(nuevoPrecio);
    delete carrito[index].importe_fijo;
    carrito[index].precio_modificado_manual = true; // El escudo anti-promos
    actualizarTabla();
    inputScan.focus();
}

function cambiarCantidad(i, delta) {
    const fila = carrito[i];
    delete fila.importe_fijo;
    const siguiente = pesoPos(Number(fila.cantidad) + delta);
    fila.cantidad = (!esPesablePos(fila) && Math.abs(siguiente - Math.round(siguiente)) < 0.0005) ? Math.round(siguiente) : siguiente;
    if (fila.cantidad <= 0) carrito.splice(i, 1);
    actualizarTabla(); inputScan.focus();
}

async function aplicarModificador(tipo) {
    if (carrito.length === 0) return Swal.fire('Ticket vacío', 'Cargue productos primero.', 'warning');

    let titulo = tipo === 'descuento' ? 'Aplicar Descuento Global (%)' : 'Aplicar Recargo Global (%)';
    let valorActual = tipo === 'descuento' ? porcentajeDescuento : porcentajeRecargo;

    const { value: val, isDenied } = await Swal.fire({
        title: titulo,
        input: 'number',
        inputValue: valorActual > 0 ? valorActual : '',
        inputPlaceholder: 'Ej: 10',
        showCancelButton: true,
        showDenyButton: valorActual > 0, // Solo aparece si ya hay un descuento/recargo activo
        denyButtonText: '<i class="bi bi-trash"></i> Eliminar',
        confirmButtonText: 'Aplicar',
        cancelButtonText: 'Cancelar',
        denyButtonColor: '#dc3545',
        didOpen: () => enterConfirmaSwal()
    });

    if (isDenied) {
        // El usuario tocó el botón rojo de Eliminar
        porcentajeDescuento = 0;
        porcentajeRecargo = 0;
        actualizarTabla();
    } else if (val !== undefined && val !== "") {
        let num = parseFloat(val);
        if (num < 0) num = 0;

        if (num === 0) {
            porcentajeDescuento = 0;
            porcentajeRecargo = 0;
        } else if (tipo === 'descuento') {
            porcentajeDescuento = num;
            porcentajeRecargo = 0;
        } else {
            porcentajeRecargo = num;
            porcentajeDescuento = 0;
        }
        actualizarTabla();
    }
    inputScan.focus();
}

function actualizarTabla() {
    // PARCHE: Si vaciaron el carrito, borramos los recargos/descuentos fantasmas
    if (carrito.length === 0) {
        porcentajeDescuento = 0;
        porcentajeRecargo = 0;
    }

    const tbody = document.getElementById("listaTicket");
    tbody.innerHTML = ""; subtotalVenta = 0;
    // Adentro de tu función que actualiza los totales:
    let cantidadTotalArticulos = carrito.reduce((acumulador, item) => {
            const esPesable = (item.unidad_medida || "un").toLowerCase().includes("kg") || item.tipo_venta === 'PESO';
            return acumulador + (esPesable ? 1 : parseFloat(item.cantidad));
        }, 0);
    document.getElementById('visorCantidadArticulos').innerText = `(${cantidadTotalArticulos} Artículos)`;

    carrito.forEach((p, i) => {
        const calc = lineasDePrecio(p);
        const precioF = calc.lineas.length === 1 ? calc.lineas[0].precio : Number(p.precio_venta_final) || 0;
        const badgePromo = calc.etiqueta
            ? `<br><span class="badge bg-warning text-dark mt-1" style="font-size:0.65rem;">${escHtmlPos(calc.etiqueta)}</span>`
            : '';

        const sub = calc.total; subtotalVenta = plataPos(subtotalVenta + sub);
        const unidad = esPesablePos(p) ? "Kg" : "un.";

        tbody.innerHTML += `
            <div class="ticket-item">
                <div class="d-flex align-items-center justify-content-center gap-1">
                    <button class="btn btn-sm btn-light border py-0 px-1 text-danger fw-bold" onclick="cambiarCantidad(${i}, -1)">-</button>
                    <span class="fw-bold px-1" style="font-size: 0.95rem;">${fmtCantPos(p.cantidad, esPesablePos(p))} <small class="text-muted">${unidad}</small></span>
                    <button class="btn btn-sm btn-light border py-0 px-1 text-success fw-bold" onclick="cambiarCantidad(${i}, 1)">+</button>
                </div>
                <div class="text-start fw-bold" style="line-height:1.1;">${escHtmlPos(p.nombre)}${badgePromo}${htmlAvisosPromo(p, true)}</div>
                <div class="text-primary text-decoration-underline" style="cursor:pointer;" ondblclick="cambiarPrecioManual(${i})" title="Doble clic para editar">$${precioF.toFixed(2)}</div>
                <div class="fw-bold">$${sub.toFixed(2)}</div>
                <button class="btn btn-outline-danger border-0 btn-sm" onclick="carrito.splice(${i},1); actualizarTabla();"><i class="bi bi-trash"></i></button>
            </div>`;
    });

    document.getElementById("visorSubtotal").innerText = `$ ${subtotalVenta.toFixed(2)}`;
    const cajaModificador = document.getElementById("visorModificador");
    totalVenta = subtotalVenta;

    if (porcentajeDescuento > 0 && subtotalVenta > 0) {
        let desc = plataPos(subtotalVenta * (porcentajeDescuento / 100)); totalVenta = plataPos(subtotalVenta - desc);
        cajaModificador.innerText = `Descuento ${porcentajeDescuento}% (-$${desc.toFixed(2)})`;
        cajaModificador.classList.remove("d-none", "text-danger"); cajaModificador.classList.add("text-success");
    } else if (porcentajeRecargo > 0 && subtotalVenta > 0) {
        let rec = plataPos(subtotalVenta * (porcentajeRecargo / 100)); totalVenta = plataPos(subtotalVenta + rec);
        cajaModificador.innerText = `Recargo ${porcentajeRecargo}% (+$${rec.toFixed(2)})`;
        cajaModificador.classList.remove("d-none", "text-success"); cajaModificador.classList.add("text-danger");
    } else {
        cajaModificador.classList.add("d-none");
        totalVenta = plataPos(subtotalVenta);
    }

    document.getElementById("visorTotal").innerText = `$ ${totalVenta.toFixed(2)}`;

    const containerTicket = document.querySelector('.ticket-body');
    if (containerTicket) containerTicket.scrollTop = containerTicket.scrollHeight;

    // MAGIA ANTI-F5: Guardamos el carrito acá al final de todo
    localStorage.setItem('carrito_pos_recupero', JSON.stringify(carrito));
}

// ===== FUNCIONES DE LIMPIEZA Y COBRO ======

let clienteSeleccionadoId = null; // Guardamos el ID real del cliente

function limpiarMostrador() {
    carrito = [];
    porcentajeDescuento = 0;
    porcentajeRecargo = 0;
    mult = 1;
    document.getElementById("nombreClienteTicket").innerText = "Consumidor Final";
    clienteSeleccionadoId = null;
    document.getElementById("visorModificador").classList.add("d-none");

    // MAGIA ANTI-F5: Destruimos la memoria del ticket anterior
    localStorage.removeItem('carrito_pos_recupero');

    actualizarTabla();
    inputScan.value = ""; inputScan.focus();
}

async function anularVentaConAviso() {
    if (carrito.length > 0) {
        const result = await Swal.fire({ title: '¿Anular venta?', text: "Se borrarán todos los artículos del ticket.", icon: 'warning', showCancelButton: true, confirmButtonColor: '#d33', cancelButtonColor: '#6c757d', confirmButtonText: 'Sí, anular' });
        if (result.isConfirmed) { limpiarMostrador(); } else { inputScan.focus(); }
    } else { inputScan.focus(); }
}

function prepararCobroEfectivo() {
    if (carrito.length === 0) return Swal.fire('Error', 'El ticket está vacío.', 'error');
    document.getElementById("cobroTotalEfectivo").innerText = `$ ${totalVenta.toFixed(2)}`;
    document.getElementById("inputPagaCon").value = "";
    document.getElementById("cobroVuelto").innerText = "$ 0.00";
    modalCobroEfectivo.show();
    setTimeout(() => document.getElementById("inputPagaCon").focus(), 500);
}


// =========================================================
// RESUMEN DETALLADO DE CUENTA CORRIENTE
// =========================================================
async function verResumenDetalladoFiado() {
    if (!clienteFiadoActual) return;

    Swal.fire({ title: 'Calculando deuda...', text: 'Consultando al servidor...', didOpen: () => Swal.showLoading() });

    try {
        // Le pegamos directo a nuestro nuevo misil en Python
        const res = await apiFetch(`${obtenerBaseUrl()}/clientes/resumen_pendientes/${clienteFiadoActual.id}`);
        const data = await res.json();

        if (data.error) throw new Error(data.error);
        if (!data.articulos || data.articulos.length === 0) {
            return Swal.fire('Cuenta al día', 'No se registran artículos impagos para este cliente.', 'info');
        }

        let html = `<div class="table-responsive border rounded shadow-sm" style="max-height: 40vh; overflow-y: auto;">
            <table class="table table-sm text-start align-middle table-hover mb-0">
            <thead class="table-light sticky-top"><tr><th>Cant.</th><th>Producto</th><th class="text-end">Subtotal</th></tr></thead><tbody>`;

        data.articulos.forEach(a => {
            let unidad = (a.unidad || 'un.').toLowerCase().includes('kg') ? 'Kg' : 'un.';
            html += `<tr>
                <td class="fw-bold text-primary">${a.cantidad} <span style="font-size:0.75rem" class="text-muted">${unidad}</span></td>
                <td class="small fw-bold">${a.nombre}</td>
                <td class="text-end fw-bold">$${a.subtotal.toFixed(2)}</td>
            </tr>`;
        });

        html += `</tbody></table></div>
                <div class="alert alert-warning mt-3 text-start small border-warning pb-2">
                    <i class="bi bi-info-circle-fill"></i> El saldo total adeudado del cliente es de <b>$${data.saldo_total.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</b>.
                </div>`;

        const result = await Swal.fire({
            title: `<div class="d-flex align-items-center justify-content-center gap-2"><i class="bi bi-list-check text-primary"></i> Resumen de Cuenta</div><span class="fs-6 text-muted">${escHtmlPos(clienteFiadoActual.nombre_completo)}</span>`,
            html: html,
            width: '600px',
            showCancelButton: true,
            confirmButtonColor: '#198754',
            cancelButtonColor: '#6c757d',
            confirmButtonText: '<i class="bi bi-printer"></i> Imprimir Reporte',
            cancelButtonText: 'Cerrar'
        });

        // La función imprimirResumenFiado() queda igual, esa estaba perfecta
        if (result.isConfirmed) {
            imprimirResumenFiado(clienteFiadoActual.nombre_completo, data.saldo_total, data.articulos);
        }

    } catch (e) {
        Swal.fire('Error', 'No se pudo generar el resumen. ¿Agregaste el endpoint en Python?', 'error');
        console.error(e);
    }
}

// MOTOR DE IMPRESIÓN DEL RESUMEN
function imprimirResumenFiado(cliente, deudaTotal, articulos) {
    const config = JSON.parse(localStorage.getItem('config_negocio')) || { nombre_negocio: "Mi Negocio", direccion: "" };
    let fechaActual = `${new Date().toLocaleDateString('es-AR')} ${new Date().toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })}`;

    let html = `
    <!DOCTYPE html><html><head><meta charset="UTF-8"><title>Resumen de Cuenta</title>
    <style>
        @page { margin: 0; }
        body { font-family: Arial, sans-serif; font-size: 11px; margin: 0; padding: 2mm 4mm; width: 72mm; color: #000; -webkit-font-smoothing: none; text-rendering: crispEdges;}
        .center { text-align: center; } .left { text-align: left; } .right { text-align: right; } .bold { font-weight: bold; }
        .divisor { border-top: 1px dashed #000; margin: 4px 0; }
        .divisor-doble { border-top: 2px solid #000; border-bottom: 2px solid #000; height: 2px; margin: 4px 0; }
        table { width: 100%; border-collapse: collapse; margin: 5px 0; }
        th, td { text-align: left; padding: 2px 0; vertical-align: top; }
    </style>
    </head><body>
        <div class="center bold" style="font-size: 15px;">${config.nombre_negocio.toUpperCase()}</div>
        <div class="center bold" style="font-size: 13px; margin-top: 4px;">RESUMEN DE ARTÍCULOS PENDIENTES</div>
        <div class="divisor"></div>
        <div class="left">Fecha: ${fechaActual}</div>
        <div class="left bold">Cliente: ${cliente}</div>
        <div class="divisor-doble"></div>
        <table>
            <tr><th style="width:15%">CANT</th><th>DETALLE</th><th class="right">SUBT</th></tr>
            <tr><td colspan="3"><div class="divisor"></div></td></tr>`;

    articulos.forEach(a => {
        html += `<tr>
            <td class="left">${a.cantidad} <span style="font-size:9px">${a.unidad}</span></td>
            <td class="left">${a.nombre}</td>
            <td class="right">$${a.subtotal.toFixed(2)}</td>
        </tr>`;
    });

    html += `
            <tr><td colspan="3"><div class="divisor-doble"></div></td></tr>
        </table>
        <div style="font-size: 14px; display: flex; justify-content: space-between;" class="bold">
            <span>SALDO TOTAL:</span>
            <span>$ ${deudaTotal.toFixed(2)}</span>
        </div>
        <div class="center" style="margin-top: 15px; font-size: 10px;">Documento informativo detallado.<br>No válido como factura.</div>
        <div style="margin-bottom: 25mm;"></div>
    </body></html>`;

    if (typeof imprimirHtmlTermico === 'function') {
        imprimirHtmlTermico(html);
        return;
    }
    let vent = window.open('', '_blank', 'width=300,height=500');
    vent.document.write(html); vent.document.close(); vent.focus();
    setTimeout(() => { vent.print(); vent.close(); }, 500);
}

function calcularVuelto() {
    let inputPaga = document.getElementById("inputPagaCon").value;
    let pagaCon = parseFloat(inputPaga);
    let visor = document.getElementById("cobroVuelto");

    if (!inputPaga || isNaN(pagaCon) || pagaCon === 0) {
        visor.innerText = `$ 0.00`; visor.classList.remove("text-danger"); visor.classList.add("text-success");
        return;
    }

    let vuelto = pagaCon - totalVenta;
    if (vuelto >= 0) { visor.innerText = `$ ${vuelto.toFixed(2)}`; visor.classList.remove("text-danger"); visor.classList.add("text-success"); }
    else { visor.innerText = "Falta dinero"; visor.classList.remove("text-success"); visor.classList.add("text-danger"); }
}

// ===== NUEVO MOTOR: ENVIAR VENTA A PYTHON =====
// 1. ADAPTAMOS EL MOTOR PRINCIPAL PARA RECIBIR LA LISTA MIXTA
async function procesarVentaBackend(metodoPago, montoEntregado, arrayPagosMixtos = null, autorizadoPor = null, extras = null) {
    const itemsVenta = carrito.flatMap(p => {
        let idLimpio = parseInt(p.id);
        if (isNaN(idLimpio) || idLimpio > 999999999) {
            idLimpio = 0;
        }

        // Un pack con sobrante viaja en dos renglones: el ticket muestra el pack aparte.
        return lineasDePrecio(p).lineas.map((l) => {
            const fila = {
                producto_id: idLimpio,
                cantidad: l.cantidad,
                precio_unitario: plataPos(l.precio),
                nombre_fantasma: p.nombre
            };
            if (l.subtotal != null) fila.subtotal = plataPos(l.subtotal);
            return fila;
        });
    });

    let descuentoRecargoTotal = 0;
    if (porcentajeDescuento > 0) descuentoRecargoTotal = -plataPos(subtotalVenta * (porcentajeDescuento / 100));
    else if (porcentajeRecargo > 0) descuentoRecargoTotal = plataPos(subtotalVenta * (porcentajeRecargo / 100));

    const payloadVenta = {
        metodo_pago: metodoPago,
        monto_entregado: montoEntregado,
        cliente_id: clienteSeleccionadoId,
        tipo_comprobante: "TICKET NO FISCAL",
        nombre_cliente_factura: document.getElementById("nombreClienteTicket").innerText.trim(),
        documento_cliente: "",
        condicion_iva_cliente: "Consumidor Final",
        descuento_recargo_global: descuentoRecargoTotal,
        facturar_afip: false,
        cajero_nombre: empleadoLogueado ? empleadoLogueado.nombre : "Caja Principal",
        items: itemsVenta,
        pagos_mixtos: arrayPagosMixtos,
        autorizado_por: autorizadoPor,
        override_mora_motivo: extras && extras.override_mora_motivo ? extras.override_mora_motivo : null,
        cobro_externo_id: extras && extras.cobro_externo_id ? extras.cobro_externo_id : null,
        recargo_cobrado: !!(extras && extras.recargo_cobrado),
        absorber_recargo: !!(extras && extras.absorber_recargo),
        turno_id: turnoActualId
    };

    try {
        if (!navigator.onLine) {
            throw new Error("OFFLINE");
        }

        const response = await apiFetch(`${obtenerBaseUrl()}/ventas/cobrar`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payloadVenta)
        });

        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Error en el servidor");
        if (data.error) throw new Error(data.detalle || data.error);

        return data;

    } catch (error) {
        if (error.message === "OFFLINE" || error.message === "Failed to apiFetch" || error.message.includes("NetworkError")) {
            if (extras && extras.sin_offline) {
                Swal.close();
                Swal.fire('Sin conexión', 'Este cobro no se guarda offline. Si el cliente ya pagó, tocá QR de nuevo con el mismo total para grabar el ticket.', 'error');
                return null;
            }

            Swal.close(); // Cerramos el "Procesando..."

            // Creamos un ticket temporal falso para que el cajero pueda imprimir el papel
            const ticketTemporalId = "OFF-" + Date.now().toString().slice(-6);

            // Guardamos la venta en la mochila (localStorage)
            let ventasPendientes = JSON.parse(localStorage.getItem('ventas_offline')) || [];

            // Le agregamos el ID temporal al payload para saber cuál es
            payloadVenta.ticket_temporal = ticketTemporalId;
            ventasPendientes.push(payloadVenta);

            localStorage.setItem('ventas_offline', JSON.stringify(ventasPendientes));

            // Le avisamos al cajero que se cobró pero en modo sin conexión
            Swal.fire({
                toast: true, position: 'top-end', icon: 'warning',
                title: 'Venta guardada (Sin Internet)', showConfirmButton: false, timer: 3000
            });

            // Devolvemos una respuesta simulada para que el código del POS siga su curso e imprima
            return {
                numero_ticket: ticketTemporalId,
                total_cobrado: montoEntregado,
                vuelto: montoEntregado - (subtotalVenta + descuentoRecargoTotal),
                ahorro_total: 0
            };
        }

        Swal.close();
        if (String(error.message || '').indexOf('MORA_VENCIDA') === 0) {
            return { mora_bloqueada: true, detalle: error.message };
        }
        Swal.fire('Venta Rechazada', String(error.message || '').replace(/^CUENTA_BLOQUEADA:\s*/, ''), 'error');
        return null;
    }
}

// --- MOTOR OFFLINE-FIRST: EL CARTERO ---
async function sincronizarVentasOffline() {
    let ventasPendientes = JSON.parse(localStorage.getItem('ventas_offline')) || [];

    if (ventasPendientes.length === 0) return; // No hay nada que subir

    console.log(`Subiendo ${ventasPendientes.length} ventas offline a la nube...`);

    let ventasAprobadas = [];

    for (let i = 0; i < ventasPendientes.length; i++) {
        let venta = ventasPendientes[i];
        try {
            // Intentamos mandar la venta al servidor
            const response = await apiFetch(`${obtenerBaseUrl()}/ventas/cobrar`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(venta)
            });

            if (response.ok) {
                // Si subió bien, la marcamos para borrarla de la memoria local
                ventasAprobadas.push(venta.ticket_temporal);
            }
        } catch (e) {
            console.warn("Fallo al sincronizar ticket:", venta.ticket_temporal);
            // Si falla, cortamos el bucle, internet sigue inestable. Se intentará en la próxima.
            break;
        }
    }

    // Limpiamos de la memoria solo las ventas que subieron con éxito
    if (ventasAprobadas.length > 0) {
        ventasPendientes = ventasPendientes.filter(v => !ventasAprobadas.includes(v.ticket_temporal));
        localStorage.setItem('ventas_offline', JSON.stringify(ventasPendientes));

        Swal.fire({
            toast: true, position: 'top-end', icon: 'success',
            title: `${ventasAprobadas.length} ventas offline subidas a la nube`,
            showConfirmButton: false, timer: 3000
        });
    }
}

// Disparadores automáticos:
// 1. Cuando el navegador detecta que volvió la red
window.addEventListener('online', sincronizarVentasOffline);

// 2. Cada 1 minuto revisa por las dudas si quedó algo trabado
setInterval(sincronizarVentasOffline, 60000);

// 3. Cuando se abre el POS por primera vez
document.addEventListener("DOMContentLoaded", () => {
    sincronizarVentasOffline();
});

function telefonoClienteTicketActual() {
    if (!clienteSeleccionadoId || !Array.isArray(clientesGlobalesPOS)) return '';
    const c = clientesGlobalesPOS.find((x) => x.id === clienteSeleccionadoId);
    return c && c.telefono_whatsapp ? String(c.telefono_whatsapp).trim() : '';
}

async function mandarTicketWhatsapp(ventaId) {
    if (!ventaId || String(ventaId).startsWith('OFF-')) {
        return Swal.fire('WhatsApp', 'Ese ticket no se puede mandar (es offline o no tiene número).', 'warning');
    }
    const res = await apiFetch(`${obtenerBaseUrl()}/ventas/ticket/${ventaId}/whatsapp`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
        return Swal.fire('WhatsApp', data.error || 'No se pudo pedir el envío.', 'error');
    }
    return Swal.fire('WhatsApp', data.mensaje || 'Pedido al WhatsApp del cliente.', 'success');
}

async function preguntarTicketDespuesDeVenta({ titulo, html, imprimir, ventaId, cuentaCorriente }) {
    const puedeWa = !!cuentaCorriente && ventaId && !String(ventaId).startsWith('OFF-');
    const r = await Swal.fire({
        title: titulo,
        html,
        icon: 'success',
        showCancelButton: true,
        showDenyButton: !!puedeWa,
        confirmButtonText: '<i class="bi bi-printer"></i> Imprimir',
        denyButtonText: '<i class="bi bi-whatsapp"></i> WhatsApp',
        cancelButtonText: 'Listo',
        confirmButtonColor: '#198754',
        denyButtonColor: '#25D366',
        cancelButtonColor: '#6c757d',
        reverseButtons: true,
        allowOutsideClick: false,
        focusConfirm: true
    });
    if (r.isConfirmed && typeof imprimir === 'function') {
        await imprimir();
    } else if (r.isDenied && ventaId) {
        await mandarTicketWhatsapp(ventaId);
    }
    limpiarMostrador();
}

// ===== BOTÓN COBRO EFECTIVO CONECTADO =====
async function confirmarCobroEfectivo() {
    let inputPaga = document.getElementById("inputPagaCon").value;
    let pagaCon = parseFloat(inputPaga);
    if (!inputPaga || isNaN(pagaCon) || pagaCon === 0) pagaCon = totalVenta;

    let vuelto = pagaCon - totalVenta;
    if (vuelto < 0) return Swal.fire('Falta dinero', 'El monto ingresado no cubre el total.', 'error');

    // 1. Cerramos el modal
    modalCobroEfectivo.hide();

    // 2. Ponemos a girar la rueda
    Swal.fire({ title: 'Procesando...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });

    // 3. Mandamos a cobrar
    const resultado = await procesarVentaBackend('EFECTIVO', pagaCon);

    // 4. Si todo salió bien, mostramos el cartel de Venta Exitosa
    if (resultado) {
        await preguntarTicketDespuesDeVenta({
            titulo: 'Venta exitosa',
            html: `Abonó con: $${pagaCon.toFixed(2)}<br><b>Entregar vuelto: $${resultado.vuelto.toFixed(2)}</b><br>Ticket N°: <b>${resultado.numero_ticket}</b>`,
            imprimir: () => imprimirTicket80mm(resultado.numero_ticket, pagaCon, resultado.vuelto, resultado.ahorro_total),
            ventaId: resultado.numero_ticket
        });
    }
}

// ===== COMISIÓN DEL MEDIO (la pone Configuración; el cajero no la tipea) =====
let comisionesMedio = null;

function codigoMedio(metodo) {
    const m = String(metodo || '').toUpperCase();
    if (m.includes('QR')) return 'QR';
    if (m.includes('DEBITO') || m.includes('DÉBITO')) return 'TARJETA_DEBITO';
    if (m.includes('TARJETA') || m.includes('CREDITO') || m.includes('CRÉDITO')) return 'TARJETA';
    if (m.includes('TRANSFERENCIA') || m.includes('BILLETERA')) return 'TRANSFERENCIA';
    if (m.includes('EFECTIVO')) return 'EFECTIVO';
    return '';
}

async function asegurarComisiones() {
    try {
        const res = await apiFetch(`${obtenerBaseUrl()}/config/comisiones`);
        const data = await res.json();
        if (Array.isArray(data)) comisionesMedio = data;
    } catch (e) { /* queda la copia de esta sesión */ }
    return comisionesMedio;
}

function reglaMedio(metodo) {
    const codigo = codigoMedio(metodo);
    const fila = (comisionesMedio || []).find((r) => r.codigo === codigo);
    return fila || { codigo, pct_costo: 0, recargo_activo: false };
}

function liquidarMedio(metodo, base, cobrarRecargo) {
    const regla = reglaMedio(metodo);
    const pct = Number(regla.pct_costo || 0);
    const baseR = plataPos(base);
    if (!(pct > 0) || pct >= 100) return { cobrado: baseR, recargo: 0, comision: 0 };
    const tasa = pct / 100;
    if (cobrarRecargo && regla.recargo_activo) {
        const cobrado = plataPos(baseR / (1 - tasa));
        const comision = plataPos(cobrado * tasa);
        return { cobrado, recargo: plataPos(cobrado - baseR), comision };
    }
    return { cobrado: baseR, recargo: 0, comision: plataPos(baseR * tasa) };
}

async function pedirAbsorberRecargo(mensaje) {
    const firma = await solicitarAutorizacion(mensaje);
    if (!firma) return null;
    return firma;
}

function debitoSinContrato(metodo) {
    return codigoMedio(metodo) === 'TARJETA_DEBITO' && !(Number(reglaMedio(metodo).pct_costo) > 0);
}

async function elegirTarjeta() {
    if (carrito.length === 0) return Swal.fire('Error', 'El ticket está vacío.', 'error');
    const eleccion = await Swal.fire({
        title: 'Tarjeta',
        html: '¿Débito o crédito?',
        showCancelButton: true,
        showDenyButton: true,
        confirmButtonText: 'Crédito',
        denyButtonText: 'Débito',
        cancelButtonText: 'Volver',
        confirmButtonColor: '#0d6efd',
        denyButtonColor: '#198754',
        cancelButtonColor: '#6c757d'
    });
    if (eleccion.isConfirmed) return cerrarVentaBasica('TARJETA CREDITO');
    if (eleccion.isDenied) return cerrarVentaBasica('TARJETA DEBITO');
    inputScan.focus();
}

// ===== BOTONES TARJETA / BILLETERA CONECTADOS =====
async function cerrarVentaBasica(metodo) {
    if (carrito.length === 0) return Swal.fire('Error', 'El ticket está vacío.', 'error');
    await asegurarComisiones();
    const codigo = codigoMedio(metodo);
    if (!comisionesMedio && (codigo === 'TARJETA' || codigo === 'TARJETA_DEBITO' || codigo === 'QR')) {
        inputScan.focus();
        return Swal.fire('Sin conexión', 'No se pudo leer la comisión. Reintentá o cobrá en efectivo.', 'warning');
    }
    if (debitoSinContrato(metodo)) {
        inputScan.focus();
        return Swal.fire('Falta el débito', 'Cargá el porcentaje de débito en Configuración. Sin ese número no se cobra, para no anotar una comisión en cero.', 'warning');
    }

    const conRecargo = liquidarMedio(metodo, totalVenta, true);
    const hayRecargo = conRecargo.recargo > 0.009;
    const htmlCobro = hayRecargo
        ? `Precio: $${totalVenta.toFixed(2)}<br>Recargo: $${conRecargo.recargo.toFixed(2)}<br><b>A cobrar: $${conRecargo.cobrado.toFixed(2)}</b>`
        : `Total a cobrar: $${totalVenta.toFixed(2)}`;

    const confirm = await Swal.fire({
        title: `¿Cobrar con ${metodo}?`,
        html: htmlCobro,
        icon: 'question',
        showCancelButton: true,
        showDenyButton: hayRecargo,
        confirmButtonColor: '#198754',
        cancelButtonColor: '#6c757d',
        denyButtonColor: '#6c757d',
        confirmButtonText: 'Sí, cobrar (Enter)',
        denyButtonText: 'Absorber recargo',
        cancelButtonText: 'Cancelar (Esc)'
    });

    let absorber = false;
    let firma = null;
    if (confirm.isDenied) {
        firma = await pedirAbsorberRecargo(`Absorber recargo de ${metodo}.`);
        if (!firma) {
            inputScan.focus();
            return;
        }
        absorber = true;
    } else if (!confirm.isConfirmed) {
        inputScan.focus();
        return;
    }

    const liq = liquidarMedio(metodo, totalVenta, !absorber);
    Swal.fire({ title: 'Procesando...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });

    const resultado = await procesarVentaBackend(metodo, liq.cobrado, null, firma, {
        recargo_cobrado: !absorber && liq.recargo > 0.009,
        absorber_recargo: absorber
    });

    if (resultado) {
        const cobrado = Number(resultado.total_cobrado != null ? resultado.total_cobrado : liq.cobrado);
        await preguntarTicketDespuesDeVenta({
            titulo: `Cobrado con ${metodo}`,
            html: `Total: <b>$${cobrado.toFixed(2)}</b><br>Ticket N°: <b>${resultado.numero_ticket}</b>`,
            imprimir: () => imprimirTicket80mm(resultado.numero_ticket, cobrado, 0, resultado.ahorro_total),
            ventaId: resultado.numero_ticket
        });
    }
}

// =========================================================
// GESTIÓN DE CLIENTES / FIADOS / HISTORIAL (BLOQUE UNIFICADO Y LIMPIO)
// =========================================================

let clientesGlobalesPOS = [];
let clienteFiadoActual = null;
let qrAcreditadoSinTicket = null;

async function esperarPagoQr(monto, { titulo = 'Cobrar con QR' } = {}) {
    if (!turnoActualId) {
        await Swal.fire('Sin turno', 'Abrí un turno de caja para poder cobrar.', 'error');
        return null;
    }
    if (!navigator.onLine) {
        await Swal.fire('Sin internet', 'El QR necesita conexión. Cobrá en efectivo o transferencia.', 'warning');
        return null;
    }
    if (monto < 15) {
        await Swal.fire('QR mínimo', 'Mercado Pago no acepta QR de menos de $15.', 'warning');
        return null;
    }
    if (qrAcreditadoSinTicket && Math.abs(qrAcreditadoSinTicket.monto - monto) > 0.05) {
        await Swal.fire({
            title: 'Ese QR ya se pagó',
            html: `El cliente pagó <b>${plataFiado(qrAcreditadoSinTicket.monto)}</b> y el ticket no se guardó.<br>Usá ese mismo monto. No cargues otro cobro.`,
            icon: 'warning'
        });
        return null;
    }
    if (qrAcreditadoSinTicket) return qrAcreditadoSinTicket.cobroId;

    const confirm = await Swal.fire({
        title: titulo,
        html: `<div style="font-size:2rem;font-weight:800;letter-spacing:-.03em">${plataFiado(monto)}</div>
            <div class="mt-2">Se carga este monto en el <b>QR impreso</b> de la caja.<br>El cliente no tiene que leer la pantalla.</div>`,
        icon: 'question',
        showCancelButton: true,
        confirmButtonColor: '#198754',
        cancelButtonColor: '#6c757d',
        confirmButtonText: 'Cargar monto al QR',
        cancelButtonText: 'Volver'
    });
    if (!confirm.isConfirmed) return null;

    Swal.fire({ title: 'Cargando el monto en el QR...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    const res = await apiFetch(`${obtenerBaseUrl()}/pagos/qr`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ monto, turno_id: turnoActualId })
    });
    const data = await res.json().catch(() => ({}));
    const detalle = data.error || (typeof data.detail === 'string' ? data.detail : '');
    if (!res.ok || detalle) throw new Error(detalle || ('No se pudo cargar el QR (HTTP ' + res.status + ').'));
    const cobroId = data.cobro_id;

    let cierre = 'esperando';
    const img = data.image
        ? `<img alt="QR de la caja" src="${escHtmlPos(data.image)}" style="width:180px;height:180px;object-fit:contain;background:#fff;padding:8px;border-radius:8px">`
        : '<div class="small text-danger">No hay imagen del QR. Usá el sticker impreso.</div>';
    await Swal.fire({
        title: 'Esperando el pago',
        html: `<div style="font-size:2.1rem;font-weight:800;letter-spacing:-.03em">${plataFiado(monto)}</div>
            <div class="mt-2 fw-semibold">Que pague con el QR impreso de la caja.</div>
            <div class="small text-muted mt-1">Esta pantalla es para vos. El cliente mira el sticker.<br>Si se arrepiente o se va, cancelá: si no, el siguiente paga este monto.</div>
            <details class="mt-3">
                <summary class="small text-muted">Mostrar el QR en pantalla (respaldo)</summary>
                <div class="mt-2">${img}</div>
            </details>`,
        allowOutsideClick: false,
        showConfirmButton: false,
        showCancelButton: true,
        cancelButtonText: 'Cancelar: no pagó',
        cancelButtonColor: '#dc3545',
        didOpen: () => {
            const timer = setInterval(async () => {
                if (!Swal.isVisible()) {
                    clearInterval(timer);
                    return;
                }
                try {
                    const stRes = await apiFetch(`${obtenerBaseUrl()}/pagos/qr/${cobroId}`);
                    const st = await stRes.json();
                    if (st.estado === 'aprobado') {
                        cierre = 'aprobado';
                        clearInterval(timer);
                        Swal.close();
                    } else if (st.estado && st.estado !== 'pendiente') {
                        cierre = st.estado;
                        clearInterval(timer);
                        Swal.close();
                    }
                } catch (e) { /* el próximo intento */ }
            }, 2000);
        }
    });
    if (cierre === 'esperando') cierre = 'cancelar';
    if (cierre !== 'aprobado') {
        await apiFetch(`${obtenerBaseUrl()}/pagos/qr/${cobroId}/cancelar`, { method: 'POST' });
        if (cierre === 'vencido') {
            await Swal.fire({
                title: 'Se venció el cobro',
                html: 'Pasaron 5 minutos y nadie pagó.<br>El QR quedó libre. Volvé a cargar el monto si el cliente todavía quiere pagar.',
                icon: 'warning'
            });
        } else {
            await Swal.fire({
                title: 'Cobro cancelado',
                html: 'Sacamos el monto del QR.<br>El próximo cliente <b>no</b> va a pagar este ticket.',
                icon: 'info'
            });
        }
        return null;
    }
    return cobroId;
}

async function cobrarConQrMp() {
    if (carrito.length === 0) return Swal.fire('Ticket vacío', 'Agregá productos antes de cobrar con QR.', 'error');
    await asegurarComisiones();
    if (!comisionesMedio) {
        return Swal.fire('Sin conexión', 'No se pudo leer la comisión del QR. Reintentá o cobrá en efectivo.', 'warning');
    }

    let absorber = false;
    let firma = null;
    const preview = liquidarMedio('QR Mercado Pago', totalVenta, true);
    if (preview.recargo > 0.009) {
        const confirm = await Swal.fire({
            title: '¿Cobrar con QR?',
            html: `Precio: $${totalVenta.toFixed(2)}<br>Recargo: $${preview.recargo.toFixed(2)}<br><b>A cobrar: $${preview.cobrado.toFixed(2)}</b>`,
            icon: 'question',
            showCancelButton: true,
            showDenyButton: true,
            confirmButtonText: 'Sí, cobrar',
            denyButtonText: 'Absorber recargo',
            cancelButtonText: 'Cancelar'
        });
        if (confirm.isDenied) {
            firma = await pedirAbsorberRecargo('Absorber recargo de QR.');
            if (!firma) return inputScan.focus();
            absorber = true;
        } else if (!confirm.isConfirmed) {
            inputScan.focus();
            return;
        }
    }

    const liq = liquidarMedio('QR Mercado Pago', totalVenta, !absorber);
    let cobroId;
    try {
        cobroId = await esperarPagoQr(liq.cobrado);
    } catch (e) {
        return Swal.fire('No se pudo cargar el QR', e.message || 'Reintentá o cobrá por otro medio.', 'error');
    }
    if (!cobroId) {
        inputScan.focus();
        return;
    }

    qrAcreditadoSinTicket = { cobroId, monto: liq.cobrado };
    Swal.fire({ title: 'Pagó. Guardando el ticket...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    const venta = await procesarVentaBackend('QR Mercado Pago', liq.cobrado, null, firma, {
        sin_offline: true,
        cobro_externo_id: cobroId,
        recargo_cobrado: !absorber && liq.recargo > 0.009,
        absorber_recargo: absorber
    });
    if (!venta) return;
    qrAcreditadoSinTicket = null;
    const cobrado = Number(venta.total_cobrado != null ? venta.total_cobrado : liq.cobrado);
    await preguntarTicketDespuesDeVenta({
        titulo: 'Cobrado con QR',
        html: `Pagó ${plataFiado(cobrado)} por Mercado Pago.<br>Ticket N°: <b>${venta.numero_ticket}</b>`,
        imprimir: () => imprimirTicket80mm(venta.numero_ticket, cobrado, 0, venta.ahorro_total),
        ventaId: venta.numero_ticket
    });
}


// --- 1. SECCIÓN: COBRAR DEUDA (BOTÓN AMARILLO Y MODAL) ---

function plataFiado(n) {
    return `$ ${Number(n || 0).toLocaleString('es-AR', { minimumFractionDigits: 2 })}`;
}

function fusionarDeudoresEnClientes(clientes, deudores) {
    const mapa = {};
    (deudores || []).forEach((d) => { mapa[d.id] = d; });
    return (clientes || []).map((c) => mapa[c.id] ? { ...c, ...mapa[c.id] } : c);
}

async function abrirModalCobroFiado() {
    document.getElementById("inputBuscarFiado").value = "";
    document.getElementById("cajaInfoFiado").classList.add("d-none");
    document.getElementById("dropdownFiado").classList.add("d-none");
    document.getElementById("tablaDetalleFiado").innerHTML = '<tr><td colspan="5" class="text-muted py-5 text-center">Busque un cliente para ver su historial.</td></tr>';

    modalDeuda.show();

    try {
        const [res, resDeu] = await Promise.all([
            apiFetch(`${obtenerBaseUrl()}/clientes/listado`),
            apiFetch(`${obtenerBaseUrl()}/clientes/deudores`).catch(() => null)
        ]);
        const data = await res.json();
        clientesGlobalesPOS = fusionarDeudoresEnClientes(data.clientes || data || [], (resDeu && resDeu.ok) ? ((await resDeu.json()).deudores || []) : []);
        setTimeout(() => document.getElementById("inputBuscarFiado").focus(), 500);
    } catch (e) {
        console.error("Error al cargar clientes", e);
    }
}

async function seleccionarClienteDeuda(id) {
    document.getElementById("dropdownFiado").classList.add("d-none");
    const cliente = clientesGlobalesPOS.find(c => c.id === id);
    if (!cliente) return;

    clienteFiadoActual = cliente;
    document.getElementById("inputBuscarFiado").value = cliente.nombre_completo;
    document.getElementById("cajaInfoFiado").classList.remove("d-none");
    document.getElementById("nombreClienteFiado").innerText = cliente.nombre_completo;
    document.getElementById("limiteClienteFiado").innerText = (cliente.limite_credito || 0).toLocaleString();
    await refrescarEstadoFiado();
    cargarHistorialTabla(cliente.id);
    setTimeout(() => document.getElementById("montoPagoFiado").focus(), 150);
}

async function refrescarEstadoFiado() {
    if (!clienteFiadoActual) return;
    const etqDia = document.getElementById("diaCobroClienteFiado");
    try {
        const res = await apiFetch(`${obtenerBaseUrl()}/clientes/estado_cuenta/${clienteFiadoActual.id}`);
        const est = await res.json();
        if (est.detail || est.error) throw new Error(est.detail || est.error);
        clienteFiadoActual.estado_cuenta = est;
        clienteFiadoActual.saldo_actual_deudor = est.saldo;
        if (etqDia) {
            etqDia.innerText = est.sin_pactar
                ? 'Sin día de cobro (no hay mora)'
                : `Cobra el día ${est.dia_vencimiento}` + (est.ultimo_cierre ? ` · cierre ${est.ultimo_cierre}` : '') + (est.convenio_desde ? ` · convenio ${est.convenio_desde}` : '');
        }
        const vencido = Number(est.vencido) || 0;
        const abierto = Number(est.abierto) || 0;
        const saldo = Number(est.saldo) || 0;
        document.getElementById("vencidoClienteFiado").innerText = plataFiado(vencido);
        document.getElementById("abiertoClienteFiado").innerText = plataFiado(abierto);
        const tot = document.getElementById("deudaClienteFiado");
        tot.innerText = saldo < 0 ? `A favor ${plataFiado(-saldo)}` : plataFiado(saldo);
        tot.className = saldo < 0 ? 'fw-bold text-success' : 'fw-bold';
        const btnV = document.getElementById("btnCobrarVencidoFiado");
        if (btnV) btnV.disabled = vencido <= 0;
        if (vencido > 0) document.getElementById("montoPagoFiado").value = vencido.toFixed(2);
        else if (saldo > 0) document.getElementById("montoPagoFiado").value = saldo.toFixed(2);
        else document.getElementById("montoPagoFiado").value = "";
    } catch (e) {
        if (etqDia) etqDia.innerText = textoDiaCobro(clienteFiadoActual.dia_vencimiento);
        document.getElementById("deudaClienteFiado").innerText = plataFiado(clienteFiadoActual.saldo_actual_deudor);
    }
}

function sugerirPagoFiado(cual) {
    if (!clienteFiadoActual) return;
    const est = clienteFiadoActual.estado_cuenta || {};
    const n = cual === 'vencido' ? Number(est.vencido) : Number(est.saldo);
    document.getElementById("montoPagoFiado").value = (n > 0 ? n : 0).toFixed(2);
    document.getElementById("montoPagoFiado").focus();
}

// Variables globales para controlar la paginación del historial
let movimientosHistorialGlobal = [];
let limiteMostrarHistorial = 15;

async function cargarHistorialTabla(clienteId) {
    const tbody = document.getElementById("tablaDetalleFiado");
    try {
        const res = await apiFetch(`${obtenerBaseUrl()}/clientes/historial/${clienteId}`);
        const data = await res.json();
        tbody.innerHTML = "";

        if (!data.movimientos || data.movimientos.length === 0) {
            tbody.innerHTML = `<tr><td colspan="5" class="py-4 text-success fw-bold">Cuenta al día.</td></tr>`;
            movimientosHistorialGlobal = [];
            return;
        }

        // Guardamos todos los movimientos en la memoria del navegador
        movimientosHistorialGlobal = data.movimientos;
        limiteMostrarHistorial = 15; // Reiniciamos el límite a 15 cada vez que buscamos un cliente

        dibujarFilasHistorial();

    } catch (e) {
        tbody.innerHTML = "<tr><td colspan='5'>Error al cargar historial.</td></tr>";
    }
}

function dibujarFilasHistorial() {
    const tbody = document.getElementById("tablaDetalleFiado");
    tbody.innerHTML = "";

    // Cortamos la lista para mostrar solo la cantidad permitida (los primeros 15)
    const listaVisible = movimientosHistorialGlobal.slice(0, limiteMostrarHistorial);

    tbody.innerHTML = listaVisible.map((m) => {
        const esPago = m.tipo_movimiento === 'PAGO' || m.tipo_movimiento === 'PAGO_ANULACION';
        const matchTicket = (m.detalle || '').match(/#(\d+)/);
        const numTicket = matchTicket ? matchTicket[1] : '-';
        let acciones = '';
        if (!esPago && numTicket !== '-') {
            acciones = `<div class="btn-group">
                    <button class="btn btn-sm btn-outline-info py-0" onclick="verDetalleTicketFiado(${parseInt(numTicket, 10)})" title="Ver Detalle"><i class="bi bi-eye"></i></button>
                    <button class="btn btn-sm btn-outline-secondary py-0" onclick="imprimirTicket80mm(${parseInt(numTicket, 10)})" title="Imprimir ticket"><i class="bi bi-printer"></i></button>
                </div>`;
        } else if (m.tipo_movimiento === 'PAGO' && m.id) {
            acciones = `<button class="btn btn-sm btn-success py-0 fw-bold" onclick="imprimirReciboPagoPorMovimiento(${m.id}, {preguntar:false})" title="Reimprimir recibo de este cobro"><i class="bi bi-printer"></i> Recibo</button>`;
        }
        return `<tr>
            <td class="text-muted small align-middle">${String(m.fecha_hora || '').split(' ')[0]}</td>
            <td class="align-middle"><span class="badge ${esPago ? 'bg-success' : 'bg-danger'}">${m.tipo_movimiento}</span></td>
            <td class="text-start small align-middle">${escHtmlPos(m.detalle)}${htmlLineaImputacionFiado(m.aplicaciones)}</td>
            <td class="fw-bold ${esPago ? 'text-success' : 'text-danger'} align-middle">${esPago ? '-' : ''}$${Number(m.monto || 0).toFixed(2)}</td>
            <td class="text-end align-middle">${acciones}</td>
        </tr>`;
    }).join('');

    if (movimientosHistorialGlobal.length > limiteMostrarHistorial) {
        tbody.innerHTML += `
        <tr>
            <td colspan="5" class="text-center py-2 bg-light border-0">
                <button class="btn btn-sm btn-outline-secondary fw-bold shadow-sm" onclick="mostrarMasHistorial()">
                    <i class="bi bi-arrow-down-circle"></i> Cargar más
                </button>
            </td>
        </tr>`;
    }
}

function mostrarMasHistorial() {
    limiteMostrarHistorial += 15; // Sumamos 15 registros más al límite
    dibujarFilasHistorial(); // Volvemos a dibujar la tabla instantáneamente
}

async function verDetalleTicketFiado(ventaId) {
    Swal.fire({ title: 'Cargando detalle...', didOpen: () => Swal.showLoading() });
    try {
        const res = await apiFetch(`${obtenerBaseUrl()}/ventas/ticket/${ventaId}`);
        const data = await res.json();

        if (data.error) throw new Error(data.error);

        let html = `<div class="table-responsive"><table class="table table-sm text-start align-middle">
            <thead class="table-light"><tr><th>Cant.</th><th>Producto</th><th class="text-end">Total</th></tr></thead><tbody>`;

        data.detalle_compra.forEach(d => {
            html += `<tr>
                <td class="fw-bold">${d.cantidad}</td>
                <td class="small">${d.nombre}</td>
                <td class="text-end">$${d.subtotal.toFixed(2)}</td>
            </tr>`;
        });

        html += `</tbody></table></div>
                 <div class="text-end fw-bold fs-5 mt-2 text-danger">Total Llevado: $${data.totales.total_a_pagar.toFixed(2)}</div>`;

        Swal.fire({
            title: `<i class="bi bi-receipt text-primary"></i> Detalle del Ticket #${ventaId}`,
            html: html, width: '500px', showCloseButton: true, confirmButtonText: 'Cerrar', confirmButtonColor: '#6c757d'
        });
    } catch (e) {
        Swal.fire('Error', 'No se pudo cargar el detalle del ticket.', 'error');
    }
}

function buscarClienteFiado() {
    const query = normalizarTexto(document.getElementById("inputBuscarFiado").value);
    const dropdown = document.getElementById("dropdownFiado");

    if (query.length < 2) {
        dropdown.classList.add("d-none");
        return;
    }

    const palabras = query.split(" ").filter(p => p !== "");
    const resultados = clientesGlobalesPOS.filter(c => {
        const fuente = normalizarTexto(`${c.nombre_completo} ${c.cuit || ''}`);
        return palabras.every(p => fuente.includes(p));
    }).sort((a, b) => (Number(b.vencido) || 0) - (Number(a.vencido) || 0));

    dropdown.innerHTML = resultados.length === 0
        ? '<div class="list-group-item text-muted">No se encontraron clientes</div>'
        : resultados.map((c) => {
            const deuda = Number(c.saldo_actual_deudor) || 0;
            const vencido = Number(c.vencido) || 0;
            const badge = vencido > 0
                ? `<span class="badge bg-danger">Venc. $${vencido.toFixed(0)}</span>`
                : (deuda > 0
                    ? `<span class="badge bg-warning text-dark">$${deuda.toFixed(0)}</span>`
                    : (deuda < 0 ? `<span class="badge bg-success">A favor</span>` : `<span class="badge bg-secondary">$0</span>`));
            return `<button type="button" class="list-group-item list-group-item-action d-flex justify-content-between align-items-center" onclick="seleccionarClienteDeuda(${c.id})">
                <span class="fw-bold span-nombre text-primary">${escHtmlPos(c.nombre_completo)}<br><small class="text-muted">${textoDiaCobro(c.dia_vencimiento)}</small></span>
                ${badge}
            </button>`;
        }).join('');
    dropdown.classList.remove("d-none");
}

let indiceDropdownFiado = -1;

function navegarDropdownFiado(e) {
    const dropdown = document.getElementById("dropdownFiado");
    const items = dropdown.querySelectorAll("button");

    if (items.length === 0 || dropdown.classList.contains("d-none")) return;

    if (e.key === "ArrowDown") {
        e.preventDefault();
        indiceDropdownFiado++;
        if (indiceDropdownFiado >= items.length) indiceDropdownFiado = 0;
    } else if (e.key === "ArrowUp") {
        e.preventDefault();
        indiceDropdownFiado--;
        if (indiceDropdownFiado < 0) indiceDropdownFiado = items.length - 1;
    } else if (e.key === "Enter") {
        e.preventDefault();
        if (indiceDropdownFiado >= 0 && indiceDropdownFiado < items.length) {
            items[indiceDropdownFiado].click();
        } else if (items.length > 0) {
            items[0].click();
        }
        return;
    } else {
        indiceDropdownFiado = -1;
        return;
    }

    // EL ARREGLO 2: Hacemos que el texto se vuelva blanco al seleccionarlo
    items.forEach(btn => {
        btn.classList.remove("active", "bg-primary");
        let span = btn.querySelector('.span-nombre');
        if (span) { span.classList.add("text-primary"); span.classList.remove("text-white"); }
    });

    if (indiceDropdownFiado >= 0) {
        let activeBtn = items[indiceDropdownFiado];
        activeBtn.classList.add("active", "bg-primary");
        let span = activeBtn.querySelector('.span-nombre');
        if (span) { span.classList.remove("text-primary"); span.classList.add("text-white"); }
        activeBtn.scrollIntoView({ block: "nearest" });
    }
}

function imprimirUltimoReciboFiado() {
    if (ultimoReciboPagoCtaCte && clienteFiadoActual && ultimoReciboPagoCtaCte.clienteId === clienteFiadoActual.id) {
        imprimirReciboPagoCtaCte(ultimoReciboPagoCtaCte);
        return;
    }
    const pagos = (movimientosHistorialGlobal || []).filter((m) => m.tipo_movimiento === 'PAGO' && m.id);
    if (!pagos.length) {
        return Swal.fire('Atención', 'Este cliente no tiene cobros para reimprimir.', 'info');
    }
    imprimirReciboPagoPorMovimiento(pagos[0].id, { preguntar: false });
}

async function registrarPagoFiado() {
    const pago = parseFloat(document.getElementById("montoPagoFiado").value);
    const metodo = document.getElementById("metodoPagoFiado").value; // <-- CAPTURAMOS EL MÉTODO ELEGIDO

    if (isNaN(pago) || pago <= 0) return Swal.fire('Error', 'Ingrese un monto válido.', 'error');

    if (pago > clienteFiadoActual.saldo_actual_deudor && clienteFiadoActual.saldo_actual_deudor > 0) {
        const confirm = await Swal.fire({ title: 'Pago Superior a la Deuda', text: 'El cliente está entregando más plata de la que debe. ¿Aceptar igual?', icon: 'warning', showCancelButton: true, confirmButtonText: 'Sí, cobrar' });
        if (!confirm.isConfirmed) return;
    }

    Swal.fire({ title: 'Acreditando pago...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });

    try {
        const res = await apiFetch(`${obtenerBaseUrl()}/clientes/pagar_deuda/${clienteFiadoActual.id}`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                monto_pago: pago,
                metodo_pago: metodo,
                usuario_id: empleadoLogueado ? empleadoLogueado.id : 1,
                afecta_caja: metodo === 'EFECTIVO',
                turno_id: turnoActualId
            })
        });

        const data = await res.json();
        if (data.error) throw new Error(data.error);

        await refrescarEstadoFiado();
        const est = clienteFiadoActual.estado_cuenta || {};
        const datosRecibo = {
            clienteId: clienteFiadoActual.id,
            cliente: clienteFiadoActual.nombre_completo,
            monto: pago,
            metodo: metodo,
            saldo: est.saldo,
            vencido: est.vencido,
            abierto: est.abierto,
            tituloSaldo: 'SALDO LUEGO DE ESTE COBRO',
            aplicaciones: data.aplicaciones || []
        };
        cargarHistorialTabla(clienteFiadoActual.id);
        await preguntarImprimirReciboPagoCtaCte(datosRecibo);
    } catch (e) {
        Swal.fire('Error', e.message, 'error');
    }
}

// --- 2. SECCIÓN: DAR FIADO (ASIGNAR CLIENTE Y BOTÓN NARANJA) ---

// VARIABLES GLOBALES AMPLIADAS PARA MEMORIA DE LA CAJA
let limiteClienteGlobal = 0;
let deudaClienteGlobal = 0;

async function abrirSeleccionCliente() {
    modalSeleccionCliente.show();
    document.getElementById('listaClientesAsignacion').innerHTML = '<div class="text-center p-3 text-muted">Cargando clientes...</div>';
    try {
        const [res, resDeu] = await Promise.all([
            apiFetch(`${obtenerBaseUrl()}/clientes/listado`),
            apiFetch(`${obtenerBaseUrl()}/clientes/deudores`).catch(() => null)
        ]);
        const data = await res.json();
        clientesGlobalesPOS = fusionarDeudoresEnClientes(data.clientes || data, (resDeu && resDeu.ok) ? ((await resDeu.json()).deudores || []) : []);
        filtrarClientesAsignacion();
        setTimeout(() => document.getElementById('inputBuscarAsignarCliente').focus(), 500);
    } catch (e) {
        document.getElementById('listaClientesAsignacion').innerHTML = '<div class="text-danger p-3">Error conectando con la base de datos.</div>';
    }
}

function filtrarClientesAsignacion() {
    const query = normalizarTexto(document.getElementById('inputBuscarAsignarCliente').value);
    const contenedor = document.getElementById('listaClientesAsignacion');
    const palabras = query.split(" ").filter(p => p !== "");
    const resultados = (Array.isArray(clientesGlobalesPOS) ? clientesGlobalesPOS : []).filter(c => {
        const nombreLimpio = normalizarTexto(c.nombre_completo);
        const cuitLimpio = normalizarTexto(c.cuit || '');
        return palabras.every(pal => nombreLimpio.includes(pal) || cuitLimpio.includes(pal));
    });

    const filas = [
        `<button type="button" class="list-group-item list-group-item-action fw-bold text-primary" data-id="" data-nombre="Consumidor Final" data-limite="0" data-deuda="0" data-vencido="0" onclick="asignarClienteAlTicket(this)"><i class="bi bi-person"></i> Consumidor Final (Quitar cliente)</button>`
    ];
    filas.push(...resultados.map((c) => {
        const deuda = Number(c.saldo_actual_deudor) || 0;
        const limite = Number(c.limite_credito) || 0;
        const vencido = Number(c.vencido) || 0;
        let badgeDeuda = `<span class="badge bg-secondary rounded-pill">$0.00</span>`;
        if (vencido > 0.05) badgeDeuda = `<span class="badge bg-danger rounded-pill">Venc. $${vencido.toFixed(0)}</span>`;
        else if (deuda > 0) badgeDeuda = `<span class="badge bg-warning text-dark rounded-pill">Debe: $${deuda.toFixed(0)}</span>`;
        else if (deuda < 0) badgeDeuda = `<span class="badge bg-success rounded-pill">A Favor: $${Math.abs(deuda).toFixed(0)}</span>`;
        if (Number(c.bloqueado)) badgeDeuda = `<span class="badge bg-dark rounded-pill me-1">BLOQUEADA</span>${badgeDeuda}`;
        return `<button type="button" class="list-group-item list-group-item-action d-flex justify-content-between align-items-center" data-id="${c.id}" data-nombre="${escHtmlPos(c.nombre_completo)}" data-limite="${limite}" data-deuda="${deuda}" data-vencido="${vencido}" onclick="asignarClienteAlTicket(this)">
            <span><i class="bi bi-person-check"></i> ${escHtmlPos(c.nombre_completo)}<br><small class="text-muted">${textoDiaCobro(c.dia_vencimiento)}</small></span>
            ${badgeDeuda}
        </button>`;
    }));
    contenedor.innerHTML = filas.join('');
}

function asignarClienteAlTicket(btn) {
    const idRaw = btn.getAttribute('data-id');
    const id = idRaw ? parseInt(idRaw, 10) : null;
    const nombre = btn.getAttribute('data-nombre') || 'Consumidor Final';
    const limite = parseFloat(btn.getAttribute('data-limite')) || 0;
    const deuda = parseFloat(btn.getAttribute('data-deuda')) || 0;
    const vencido = parseFloat(btn.getAttribute('data-vencido')) || 0;
    clienteSeleccionadoId = id;
    limiteClienteGlobal = limite;
    deudaClienteGlobal = deuda;

    let extra = "";
    if (id && vencido > 0.05) extra = ` <span class="badge bg-danger ms-1 px-1 py-0">Venc. $${vencido.toFixed(0)}</span>`;
    else if (id && deuda > 0) extra = ` <span class="badge bg-warning text-dark ms-1 px-1 py-0">Debe: $${deuda.toFixed(0)}</span>`;
    else if (id && deuda < 0) extra = ` <span class="badge bg-success ms-1 px-1 py-0">A favor: $${Math.abs(deuda).toFixed(0)}</span>`;

    document.getElementById("nombreClienteTicket").innerHTML = `${escHtmlPos(nombre)} ${extra}`;
    modalSeleccionCliente.hide();
    inputScan.focus();
}

async function pedirOverrideMoraFiado(nombre, vencido) {
    const plata = Number(vencido).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const esJefe = empleadoLogueado && (empleadoLogueado.rol === 'ADMIN' || empleadoLogueado.rol === 'ENCARGADO');
    let firma = null;
    if (!esJefe) {
        firma = await solicitarAutorizacion(
            `${nombre}: mora vencida $${plata}.`
        );
        if (!firma) return null;
    } else {
        firma = empleadoLogueado.nombre_completo || empleadoLogueado.usuario || empleadoLogueado.nombre || 'Administrador Autorizado';
    }
    const mot = await Swal.fire({
        title: 'Mora vencida: se puede autorizar',
        html: `<b>${escHtmlPos(nombre)}</b> debe <b>$ ${plata}</b> de períodos cerrados.<br>Un Encargado o Admin puede fiar igual. Escribí el motivo (no borres el día de cobro).`,
        input: 'text',
        inputPlaceholder: 'Motivo del override (obligatorio)',
        inputAttributes: { maxlength: 200 },
        icon: 'warning',
        showCancelButton: true,
        confirmButtonText: 'Autorizar fiado igual',
        cancelButtonText: 'Cancelar',
        confirmButtonColor: '#d33',
        inputValidator: (v) => {
            if (!v || v.trim().length < 5) return 'Escribí un motivo (mínimo 5 caracteres).';
            return undefined;
        }
    });
    if (!mot.isConfirmed) return null;
    return { firma, motivo: String(mot.value || '').trim() };
}

async function mandarACtaCte() {
    if (carrito.length === 0) return Swal.fire('Error', 'El ticket está vacío.', 'error');

    if (!clienteSeleccionadoId) {
        Swal.fire({ title: 'Cliente Requerido', text: "Seleccione un cliente para anotarle la cuenta.", icon: 'warning' }).then(() => { abrirSeleccionCliente(); });
        return;
    }

    let firmaAutorizacion = null;
    let motivoMora = null;

    try {
        const resEst = await apiFetch(`${obtenerBaseUrl()}/clientes/estado_cuenta/${clienteSeleccionadoId}`);
        const est = await resEst.json();
        if (!resEst.ok || est.error || est.detail) throw new Error(est.error || est.detail || 'No se pudo leer la cuenta.');
        if (est.bloqueado) {
            return Swal.fire({
                title: 'Cuenta bloqueada',
                html: `${escHtmlPos(est.nombre || 'Este cliente')} no puede fiar.`
                    + (est.bloqueo_motivo ? `<br><small class="text-muted">Motivo: ${escHtmlPos(est.bloqueo_motivo)}</small>` : '')
                    + '<br><small>Puede pagar o llevar con otro medio. Solo el Admin la desbloquea.</small>',
                icon: 'error'
            });
        }
        const vencido = Number(est.vencido) || 0;
        if (vencido > 0.05) {
            const ov = await pedirOverrideMoraFiado(est.nombre || 'Este cliente', vencido);
            if (!ov) return;
            firmaAutorizacion = ov.firma;
            motivoMora = ov.motivo;
        }
    } catch (e) {
        return Swal.fire('Error', e.message || 'No se pudo verificar la mora del cliente.', 'error');
    }

    const proximaDeuda = deudaClienteGlobal + totalVenta;
    if (proximaDeuda > limiteClienteGlobal) {
        if (firmaAutorizacion) {
            const confirmar = await Swal.fire({ title: 'Límite Excedido', text: `Además, la deuda llegará a $${proximaDeuda.toFixed(2)}, arriba del límite. ¿Avanzar igual?`, icon: 'warning', showCancelButton: true, confirmButtonText: 'Sí, forzar fiado' });
            if (!confirmar.isConfirmed) return;
        } else if (empleadoLogueado && (empleadoLogueado.rol === 'ADMIN' || empleadoLogueado.rol === 'ENCARGADO')) {
            const confirmar = await Swal.fire({ title: 'Límite Excedido', text: `La deuda llegará a $${proximaDeuda.toFixed(2)}. Como sos ${empleadoLogueado.rol}, podés autorizarlo. ¿Avanzar?`, icon: 'warning', showCancelButton: true, confirmButtonText: 'Sí, forzar fiado' });
            if (!confirmar.isConfirmed) return;

            firmaAutorizacion = empleadoLogueado.nombre_completo || empleadoLogueado.usuario || empleadoLogueado.nombre || "Administrador Autorizado";
        } else {
            const autorizadoPor = await solicitarAutorizacion(`Límite de cuenta superado. Deuda proyectada: $${proximaDeuda.toFixed(2)}.`);
            if (!autorizadoPor) return;

            firmaAutorizacion = autorizadoPor;
        }
    }

    Swal.fire({ title: 'Procesando Fiado...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });

    let resultado = await procesarVentaBackend('CUENTA CORRIENTE', totalVenta, null, firmaAutorizacion, { override_mora_motivo: motivoMora });
    if (resultado && resultado.mora_bloqueada && !motivoMora) {
        const ov = await pedirOverrideMoraFiado('Este cliente', deudaClienteGlobal);
        if (!ov) return;
        resultado = await procesarVentaBackend('CUENTA CORRIENTE', totalVenta, null, ov.firma, { override_mora_motivo: ov.motivo });
    }
    if (resultado && resultado.mora_bloqueada) {
        return Swal.fire('No se pudo fiar', resultado.detalle || 'Sigue habiendo mora vencida.', 'error');
    }

    if (resultado) {
        const nombreLimpio = document.getElementById("nombreClienteTicket").innerText.split(' Debe')[0].split(' A favor')[0].trim();
        const articulosRemito = [...carrito];
        const totalRemito = totalVenta;
        await preguntarTicketDespuesDeVenta({
            titulo: 'Cuenta corriente',
            html: `Se cargaron <b>$${totalRemito.toFixed(2)}</b> a ${escHtmlPos(nombreLimpio)}.`,
            imprimir: () => imprimirRemitoFiado(nombreLimpio, totalRemito, articulosRemito),
            ventaId: resultado.numero_ticket,
            cuentaCorriente: true
        });
    }
}

// --- 3. CREAR CLIENTE NUEVO DESDE EL POS ---
async function guardarNuevoCliente() {
    const dni = document.getElementById("nuevoClienteDni").value;
    const nombre = document.getElementById("nuevoClienteNombre").value;
    const telefono = (document.getElementById("nuevoClienteTel").value || "").trim();
    const pin = document.getElementById("pinAutorizacion").value;
    const limite = parseFloat(document.getElementById("nuevoClienteLimite").value) || 50000;
    const diaVencimiento = leerDiaCobro("nuevoClienteDiaVencimiento");

    if (!nombre || !dni) return Swal.fire('Error', 'El nombre y el DNI son obligatorios.', 'error');

    if (!sesionEsJefe()) {
        Swal.fire({ title: 'Autorizando...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
        try {
            const resAuth = await apiFetch(`${obtenerBaseUrl()}/usuarios/autorizar`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pin_secreto: pin, roles_permitidos: ['ENCARGADO', 'ADMIN'] })
            });
            if (!resAuth.ok) throw new Error("PIN Incorrecto");
        } catch (e) {
            return Swal.fire('Denegado', 'PIN de Encargado incorrecto o sin privilegios.', 'error');
        }
    }

    Swal.fire({ title: 'Guardando...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    try {
        const res = await apiFetch(`${obtenerBaseUrl()}/clientes/registrar`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                nombre_completo: nombre, cuit: dni, telefono_whatsapp: telefono, limite_credito: limite,
                dia_vencimiento: diaVencimiento, pin_autorizacion: sesionEsJefe() ? null : pin
            })
        });
        const data = await res.json();
        if (data.error) throw new Error(data.error);

        Swal.fire({ title: '¡Cliente Creado!', text: data.mensaje, icon: 'success', timer: 1500, showConfirmButton: false });

        document.getElementById("nuevoClienteDni").value = ""; document.getElementById("nuevoClienteNombre").value = "";
        document.getElementById("nuevoClienteTel").value = "";
        document.getElementById("pinAutorizacion").value = ""; document.getElementById("nuevoClienteLimite").value = "50000";
        armarSelectDiaCobro("nuevoClienteDiaVencimiento", "");
        modalNuevoCliente.hide(); abrirSeleccionCliente();
    } catch (e) { Swal.fire('Error', e.message, 'error'); }
}

function ponerEnEspera() {
    if (carrito.length === 0) return;

    ventasEnEspera.push({
        carro: [...carrito], dto: porcentajeDescuento, rec: porcentajeRecargo,
        cliente: document.getElementById("nombreClienteTicket").innerText,
        totalEstimado: totalVenta
    });

    // MAGIA: Guardamos la lista de espera en la mochila
    localStorage.setItem('ventas_espera_pos', JSON.stringify(ventasEnEspera));

    limpiarMostrador();
    document.getElementById('badgeEspera').innerText = `${ventasEnEspera.length} en espera`;
}

function recuperarVenta() {
    if (ventasEnEspera.length === 0) return Swal.fire('Aviso', 'No hay ventas en espera.', 'info');
    if (carrito.length > 0) return Swal.fire('Error', 'Deje el ticket actual en espera o anúlelo antes de recuperar otro.', 'warning');

    // Armamos una lista visual con los tickets en espera
    let opcionesHTML = '<div class="list-group text-start mt-3">';
    ventasEnEspera.forEach((v, index) => {
        let cantArticulos = v.carro.reduce((acc, curr) => acc + curr.cantidad, 0);
        opcionesHTML += `
            <button type="button" class="list-group-item list-group-item-action shadow-sm mb-2 border rounded" onclick="cargarVentaEspera(${index})">
                <div class="d-flex w-100 justify-content-between">
                    <h5 class="mb-1 fw-bold text-primary"><i class="bi bi-person-fill"></i> ${v.cliente}</h5>
                    <span class="fs-5 fw-bold text-success">$${v.totalEstimado.toFixed(2)}</span>
                </div>
                <small class="text-muted fw-bold">${cantArticulos} artículos guardados en el carrito.</small>
            </button>`;
    });
    opcionesHTML += '</div>';

    Swal.fire({
        title: '<i class="bi bi-pause-circle"></i> Ventas en Espera',
        html: opcionesHTML,
        showConfirmButton: false,
        showCancelButton: true,
        cancelButtonText: 'Cerrar ventana'
    });
}

// Función que el botón de la lista llama para cargar los datos a la caja
function cargarVentaEspera(index) {
    Swal.close();
    let recuperado = ventasEnEspera.splice(index, 1)[0];

    // MAGIA: Actualizamos la mochila (ahora tiene uno menos)
    localStorage.setItem('ventas_espera_pos', JSON.stringify(ventasEnEspera));

    carrito = recuperado.carro; porcentajeDescuento = recuperado.dto; porcentajeRecargo = recuperado.rec;
    document.getElementById("nombreClienteTicket").innerText = recuperado.cliente;
    document.getElementById('badgeEspera').innerText = `${ventasEnEspera.length} en espera`;
    actualizarTabla(); inputScan.focus();
}

// --- MÓDULO INGRESO Y RETIRO DE CAJA (F10) (SIN HARDCODEO) ---
// --- MÓDULO INGRESO Y RETIRO DE CAJA (F10) (DISEÑO OSCURO UNIFICADO) ---
async function registrarPagoProveedorDesdePOS() {
    const { value: formValues } = await Swal.fire({
        title: '<span style="color:#fff; font-weight:bold;">Pago a proveedor</span>',
        html: `
            <div class="campos-pos">
                <label class="campo-etiqueta" for="swal-monto">Monto</label>
                <input id="swal-monto" type="number" class="campo-pos" placeholder="0.00">
                <label class="campo-etiqueta" for="swal-motivo">Nota</label>
                <input id="swal-motivo" type="text" class="campo-pos" autocomplete="off" maxlength="160" placeholder="Ej: mercadería">
            </div>`,
        background: '#111C2A',
        color: '#fff',
        showCancelButton: true,
        confirmButtonText: 'Pagar',
        cancelButtonText: 'Cancelar',
        confirmButtonColor: '#1a3348',
        cancelButtonColor: '#475569',
        focusConfirm: false,
        didOpen: () => {
            enterConfirmaSwal();
            const monto = document.getElementById('swal-monto');
            if (monto) monto.focus();
        },
        preConfirm: () => {
            const monto = document.getElementById('swal-monto').value;
            const motivo = (document.getElementById('swal-motivo').value || '').trim();
            if (!monto || monto <= 0) { Swal.showValidationMessage('Ingrese un monto mayor a 0'); return false; }
            if (motivo.length < 3) { Swal.showValidationMessage('Escribí la nota'); return false; }
            return { monto: parseFloat(monto), motivo };
        }
    });

    if (!formValues) {
        inputScan.focus();
        return;
    }

    const okProveedor = await solicitarAutorizacion(`Pago de mostrador de $${Number(formValues.monto).toFixed(2)}. ${formValues.motivo}`);
    if (!okProveedor) {
        inputScan.focus();
        return;
    }

    try {
        Swal.fire({ title: 'Registrando...', background: '#111C2A', color: '#fff', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
        const response = await apiFetch(`${obtenerBaseUrl()}/caja/movimiento`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            body: JSON.stringify({
                tipo_movimiento: 'retiro',
                monto: formValues.monto,
                observaciones: formValues.motivo,
                turno_id: turnoActualId,
                caja_id: terminal_id,
                usuario_id: empleadoLogueado.id,
                es_sangria: false,
                es_pago_mostrador: true
            })
        });
        await exigirRespuestaOk(response, 'No se pudo registrar el pago.');
        Swal.fire({ title: 'Pago registrado', text: `$${formValues.monto} salieron del cajón. No entra a la caja fuerte ni baja una deuda.`, background: '#111C2A', color: '#fff', icon: 'success', timer: 2200, showConfirmButton: false });
    } catch (e) {
        Swal.fire({ title: 'Error', text: e.message, background: '#111C2A', color: '#fff', icon: 'error' });
    }
    setTimeout(() => inputScan.focus(), 2000);
}

// --- MÓDULO INGRESO Y RETIRO DE CAJA (F10) (SIN HARDCODEO) ---
// Los módulos viejos devuelven {"error"} con 200; FastAPI devuelve {detail} con 4xx.
async function exigirRespuestaOk(response, porDefecto) {
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.error) {
        const detalle = data.detail;
        const texto = typeof detalle === 'string' ? detalle
            : (Array.isArray(detalle) && detalle[0]?.msg) ? detalle[0].msg
            : (data.error || porDefecto);
        throw new Error(texto);
    }
    return data;
}

// --- MÓDULO INGRESO Y RETIRO DE CAJA (F10) (DISEÑO OSCURO UNIFICADO) ---
async function registrarMovimientoCaja(tipo) {
    modalGestion.hide();

    let esSangria = false;
    if (tipo === 'retiro') {
        let tipoRetiro = null;
        const eleccion = await Swal.fire({
            title: '<span style="color:#fff; font-weight:bold;">¿Qué tipo de retiro es?</span>',
            html: `<div class="d-grid gap-2">
                     <button type="button" class="btn btn-lg fw-bold" id="ret-proveedor"
                        style="background:#1a3348; color:#d5e4ef; border:1px solid #2c4a63; padding:14px 16px;">
                        Pago a proveedor
                     </button>
                     <button type="button" class="btn btn-lg fw-bold" id="ret-sangria"
                        style="background:#2c2820; color:#e4d7bc; border:1px solid #4a4336; padding:14px 16px;">
                        Sangría
                     </button>
                   </div>`,
            background: '#111C2A',
            color: '#fff',
            showConfirmButton: false,
            showCancelButton: true,
            cancelButtonText: 'Cancelar',
            cancelButtonColor: '#475569',
            didOpen: () => {
                const pick = (valor) => { tipoRetiro = valor; Swal.clickConfirm(); };
                document.getElementById('ret-proveedor').onclick = () => pick('proveedor');
                document.getElementById('ret-sangria').onclick = () => pick('sangria');
            },
            preConfirm: () => tipoRetiro
        });

        if (!eleccion.isConfirmed || !eleccion.value) {
            inputScan.focus();
            return;
        }
        if (eleccion.value === 'proveedor') {
            await registrarPagoProveedorDesdePOS();
            return;
        }
        esSangria = true;
    }

    const titulo = tipo === 'ingreso' ? 'Ingreso de Dinero' : 'Sangría';
    const colorBtn = tipo === 'ingreso' ? '#1a3348' : '#2c2820';
    const ayudaMotivo = 'Motivo';

    const inputsHtml = `
        <div class="campos-pos">
            <label class="campo-etiqueta" for="swal-monto">Monto</label>
            <input id="swal-monto" type="number" class="campo-pos" placeholder="0.00">
            <label class="campo-etiqueta" for="swal-motivo">${ayudaMotivo}</label>
            <input id="swal-motivo" type="text" class="campo-pos" autocomplete="off" maxlength="160" placeholder="Ej: detalle">
        </div>`;

    const { value: formValues } = await Swal.fire({
        title: `<span style="color: #fff; font-weight: bold;">${titulo}</span>`,
        html: inputsHtml,
        background: '#111C2A',
        color: '#fff',
        focusConfirm: false,
        showCancelButton: true,
        confirmButtonText: 'Registrar',
        cancelButtonText: 'Cancelar',
        confirmButtonColor: colorBtn,
        cancelButtonColor: '#475569',
        didOpen: () => {
            const popup = Swal.getPopup();
            const inputs = popup.querySelectorAll('input, select');
            inputs.forEach(input => {
                input.addEventListener('keypress', (e) => {
                    if (e.key === 'Enter') Swal.clickConfirm();
                });
            });
            setTimeout(() => document.getElementById('swal-monto').focus(), 300);
        },
        preConfirm: async () => {
            const monto = document.getElementById('swal-monto').value;
            const motivo = document.getElementById('swal-motivo').value;

            if (!monto || monto <= 0) { Swal.showValidationMessage('Ingrese un monto mayor a 0'); return false; }
            if (!motivo) { Swal.showValidationMessage('Completá el motivo'); return false; }

            return { monto: parseFloat(monto), motivo: motivo };
        }
    });

    if (formValues) {
        if (tipo === 'retiro') {
            const que = 'Sangría';
            const autorizado = await solicitarAutorizacion(`${que} de $${Number(formValues.monto).toFixed(2)}. ${formValues.motivo}`);
            if (!autorizado) {
                inputScan.focus();
                return;
            }
        }
        try {
            Swal.fire({ title: 'Registrando...', background: '#111C2A', color: '#fff', allowOutsideClick: false, didOpen: () => Swal.showLoading() });

            if (tipo === 'ingreso') {
                const payloadMovimiento = {
                    tipo_movimiento: tipo,
                    monto: formValues.monto,
                    observaciones: formValues.motivo,
                    turno_id: turnoActualId,
                    caja_id: terminal_id, 
                    usuario_id: empleadoLogueado.id 
                };

                const response = await apiFetch(`${obtenerBaseUrl()}/caja/movimiento`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                    body: JSON.stringify(payloadMovimiento)
                });
                await exigirRespuestaOk(response, "Fallo en el servidor al registrar ingreso");

            } else if (tipo === 'retiro' && esSangria) {
                // --- SANGRÍA / RETIRO FÍSICO: pega directo a Caja, NUNCA pasa por Gastos ---
                const payloadMovimiento = {
                    tipo_movimiento: 'retiro',
                    monto: formValues.monto,
                    observaciones: formValues.motivo,
                    turno_id: turnoActualId,
                    caja_id: terminal_id,
                    usuario_id: empleadoLogueado.id,
                    es_sangria: true
                };

                const response = await apiFetch(`${obtenerBaseUrl()}/caja/movimiento`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                    body: JSON.stringify(payloadMovimiento)
                });
                await exigirRespuestaOk(response, "Fallo en el servidor al registrar la sangría");
            }

            const etiquetaExito = tipo === 'ingreso' ? 'ingreso' : 'sangría';
            Swal.fire({ title: '✅ Registrado', text: `Se guardó un ${etiquetaExito} de $${formValues.monto} en el sistema.`, background: '#111C2A', color: '#fff', icon: 'success', timer: 2000, showConfirmButton: false });
        } catch (e) {
            Swal.fire({ title: 'Error', text: e.message, background: '#111C2A', color: '#fff', icon: 'error' });
        }
        setTimeout(() => inputScan.focus(), 2000);
    } else {
        inputScan.focus();
    }
}

// --- BÚSQUEDA AVANZADA (F3) CONECTADA AL BACKEND ---
function abrirBuscadorAvanzado() {
    modalBuscador.show();
    setTimeout(() => { document.getElementById('inputBusquedaAvanzada').focus(); filtrarAvanzado(); }, 500);
}

// Variable global para controlar en qué fila estamos parados con el teclado
let indexFilaF3 = -1;
let temporizadorF3 = null; // <-- LA MEMORIA DEL AMORTIGUADOR

async function filtrarAvanzado(event) {
    if (event && (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter')) return;

    const query = document.getElementById('inputBusquedaAvanzada').value.trim().toLowerCase();
    const tbody = document.getElementById('tablaResultadosF3');

    if (query.length < 2) {
        tbody.innerHTML = '';
        indexFilaF3 = -1;
        return;
    }

    clearTimeout(temporizadorF3);

    temporizadorF3 = setTimeout(async () => {
        tbody.innerHTML = '<tr><td colspan="4" class="text-center text-muted py-3"><div class="spinner-border spinner-border-sm text-primary" role="status"></div> Buscando...</td></tr>';

        let resultados = [];

        try {
            if (!navigator.onLine) throw new Error("OFFLINE");
            const response = await apiFetch(`${obtenerBaseUrl()}/productos/buscar?termino=${encodeURIComponent(query)}`);
            if (!response.ok) throw new Error("Fallo");

            const data = await response.json();
            resultados = data.productos;
        } catch (error) {
            // GUARDAVIDAS F3 OFFLINE
            if (error.message === "OFFLINE" || error.message === "Failed to apiFetch" || error.message.includes("NetworkError")) {
                let catalogoOffline = JSON.parse(localStorage.getItem('catalogo_productos_offline')) || [];
                let palabras = query.split(" ");

                resultados = catalogoOffline.filter(p => {
                    let textoProd = (p.nombre + " " + (p.codigo_barras || "")).toLowerCase();
                    return palabras.every(pal => textoProd.includes(pal));
                }).slice(0, 50); // Cortamos en 50 para que no se trabe la pantalla sin internet
            } else {
                tbody.innerHTML = `<tr><td colspan="4" class="text-center text-danger py-3">Error interno al cargar la lista</td></tr>`;
                return;
            }
        }

        // Renderizamos (Sea de Python o de la mochila)
        tbody.innerHTML = '';
        if (resultados && resultados.length > 0) {
            resultados.forEach((p) => {
                let categoriaTexto = p.categoria_id ? `Cat ID ${p.categoria_id}` : "Sin Rubro";
                let codigoMostrar = p.codigo_barras || p.id;
                const lista = Number(p.precio_venta_final) || 0;
                const precioUna = lineasDePrecio({ ...p, cantidad: 1, precio_modificado_manual: false }).lineas[0].precio;
                const precioHtml = precioUna < lista - 0.009
                    ? `<div class="small text-muted text-decoration-line-through">$${lista.toFixed(2)}</div>$${precioUna.toFixed(2)}`
                    : `$${precioUna.toFixed(2)}`;

                tbody.innerHTML += `
                    <tr class="fila-busqueda" onclick="agregarDesdeF3('${p.id}')">
                        <td class="text-muted fw-bold">${escHtmlPos(codigoMostrar)}</td>
                        <td class="fw-bold">${escHtmlPos(p.nombre)}${htmlAvisosPromo(p, false)}</td>
                        <td><span class="badge bg-secondary">${escHtmlPos(categoriaTexto)}</span></td>
                        <td class="text-end fw-bold text-success">${precioHtml}</td>
                    </tr>
                `;
            });
            indexFilaF3 = -1;
        } else {
            tbody.innerHTML = `<tr><td colspan="4" class="text-center text-muted py-3">No se encontraron resultados</td></tr>`;
        }
    }, 300);
}

// --- NAVEGACIÓN POR TECLADO EN BUSCADOR (F3) ---
document.getElementById('inputBusquedaAvanzada').addEventListener('keydown', function (e) {
    const filas = document.querySelectorAll('#tablaResultadosF3 tr.fila-busqueda');
    if (filas.length === 0) return;

    if (e.key === 'ArrowDown') {
        e.preventDefault();
        indexFilaF3++;
        if (indexFilaF3 >= filas.length) indexFilaF3 = 0;
        resaltarFilaF3(filas);
    } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        indexFilaF3--;
        if (indexFilaF3 < 0) indexFilaF3 = filas.length - 1;
        resaltarFilaF3(filas);
    } else if (e.key === 'Enter') {
        e.preventDefault();
        if (indexFilaF3 < 0) indexFilaF3 = 0;
        if (indexFilaF3 >= 0 && indexFilaF3 < filas.length) {
            filas[indexFilaF3].click();
        }
    }
});

function resaltarFilaF3(filas) {
    filas.forEach(f => f.classList.remove('table-primary'));
    if (indexFilaF3 >= 0) {
        const filaSeleccionada = filas[indexFilaF3];
        filaSeleccionada.classList.add('table-primary');
        // Mueve el scroll suavemente para que la fila siempre se vea
        filaSeleccionada.scrollIntoView({ behavior: "instant", block: "nearest" });
    }
}

async function agregarDesdeF3(id_producto) {
    modalBuscador.hide();
    try {
        if (!navigator.onLine) throw new Error("OFFLINE");

        const res = await apiFetch(`${obtenerBaseUrl()}/productos/codigo/${id_producto}`);
        const prod = await res.json();
        if (!prod.error) agregarAlCarrito(prod);

    } catch (e) {
        if (e.message === "OFFLINE" || e.message === "Failed to apiFetch" || e.message.includes("NetworkError")) {
            let catalogo = JSON.parse(localStorage.getItem('catalogo_productos_offline')) || [];
            let prod = catalogo.find(p => p.id.toString() === id_producto.toString());
            if (prod) agregarAlCarrito(prod);
        }
    }
    inputScan.focus();
}

// Atajos de teclado blindados contra modales abiertos
document.addEventListener('keydown', (e) => {
    if (!cajaAbierta) return;
    if (document.querySelector('.modal.show')) return;
    if (Swal.isVisible()) return;

    if (e.key === "F2") { e.preventDefault(); inputScan.focus(); }
    if (e.key === "F3") { e.preventDefault(); abrirBuscadorAvanzado(); }
    if (e.key === "F4") { e.preventDefault(); borrarUltimo(); }
    if (e.key === "F5") { e.preventDefault(); anularVentaConAviso(); }
    if (e.key === "F7") { 
        e.preventDefault(); 
        if (inputScan.value.trim() !== "") {
            setModo('PRECIO'); // Dispara tu modal si hay un número escrito
        }
    }    if (e.key === "F8") { e.preventDefault(); recuperarVenta(); }
    if (e.key === "F9") { e.preventDefault(); ponerEnEspera(); }
    if (e.key === "F10") { e.preventDefault(); modalGestion.show(); }
    if (e.key === "F12") { e.preventDefault(); prepararCobroEfectivo(); }
});


function imprimirTicketCaja(tipo, payload, montoDeclaradoManual = 0) {
    console.log("DATOS CAJA:", payload);
    const d = payload.resumen_parcial || payload.resumen || payload || {};

    const esCierreZ = (tipo === 'Z' || tipo === 'z');
    const tituloReporte = esCierreZ ? "CIERRE Z (FINAL)" : "ARQUEO X (PARCIAL)";

    const nombreCajero = (typeof empleadoLogueado !== 'undefined' && empleadoLogueado && empleadoLogueado.nombre)
        ? empleadoLogueado.nombre
        : (localStorage.getItem('usuario_nombre') || "Caja Principal");
    // Mapeo ampliado (agregamos más opciones para atrapar los fiados)
    const fondoIni = d.fondo_inicial ?? 0;
    const vEfectivo = d.ventas_en_efectivo ?? d.efectivo ?? 0;
    const vTransf = d.ventas_transferencia ?? 0;
    const vBilletera = d.ventas_virtual ?? 0;
    const vTarjetas = d.ventas_tarjeta ?? d.tarjetas ?? 0;
    const vQr = d.ventas_qr ?? 0;
    const comTar = d.comision_tarjeta ?? 0;
    const comQr = d.comision_qr ?? 0;
    const netoTar = d.neto_tarjeta ?? (vTarjetas - comTar);
    const netoQr = d.neto_qr ?? (vQr - comQr);
    const vFiados = d.ventas_fiados ?? d.fiados ?? d.ventas_cta_cte ?? d.cta_cte ?? 0;

    const vTotales = vEfectivo + vTransf + vBilletera + vTarjetas + vQr + vFiados;
    const ingresos = d.ingresos_extras ?? 0;
    const retiros = d.retiros_y_gastos ?? 0;

    const esperado = d.plata_que_deberia_haber_ahora ?? (fondoIni + vEfectivo + ingresos - retiros);

    // EL PARCHE DEL CERO: Si Python no lo manda, usamos el que el cajero tipeó recién
    const declarado = d.monto_final_declarado ?? montoDeclaradoManual;
    const diferencia = declarado - esperado;

    let html = `
<!DOCTYPE html><html><head><meta charset="UTF-8">
<style>
    @page { margin: 0; } 
    body { font-family: Arial, sans-serif; font-size: 12px; font-weight: 600; width: 76mm; padding: 2mm 6mm 2mm 0mm; margin: 0; color: #000; -webkit-font-smoothing: none; box-sizing: border-box; }
    .center { text-align: center; } .left { text-align: left; } .bold { font-weight: bold; }
    .divisor { border-top: 1px dashed #000; margin: 5px 0; }
    .divisor-doble { border-top: 2px solid #000; border-bottom: 2px solid #000; height: 2px; margin: 5px 0; }
    .fila { display: flex; justify-content: space-between; margin-bottom: 3px; }
    .fila span:last-child { text-align: right; padding-left: 5px; word-break: break-all; }
</style></head>
<body>
    <div class="center bold" style="font-size: 16px;">AUTOSERVICIO 20 DE JUNIO</div>
    <div class="center bold" style="font-size: 14px; margin-top: 5px;">${tituloReporte}</div>
    <div class="divisor"></div>
    <div class="fila"><span>Fecha:</span> <span>${new Date().toLocaleString('es-AR')}</span></div>
    <div class="fila"><span>Cajero:</span> <span>${nombreCajero}</span></div>
    <div class="divisor-doble"></div>

    <div class="center bold" style="margin-bottom: 6px;">--- VENTAS DEL TURNO ---</div>
    <div class="fila"><span>Efectivo:</span> <span>$${vEfectivo.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>
    <div class="fila"><span>Transferencia:</span> <span>$${vTransf.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>
    <div class="fila"><span>QR Mercado Pago:</span> <span>$${vQr.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>
    ${comQr > 0.009 ? `<div class="fila"><span>Comisión QR:</span> <span>$${comQr.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>
    <div class="fila"><span>Neto QR:</span> <span>$${netoQr.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>` : ''}
    <div class="fila"><span>Virtual / Billeteras:</span> <span>$${vBilletera.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>
    <div class="fila"><span>Tarjetas (POS):</span> <span>$${vTarjetas.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>
    ${comTar > 0.009 ? `<div class="fila"><span>Comisión tarjeta:</span> <span>$${comTar.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>
    <div class="fila"><span>Neto tarjeta:</span> <span>$${netoTar.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>` : ''}
    <div class="fila"><span>Fiados (Cta. Cte.):</span> <span>$${vFiados.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>
    <div class="divisor"></div>
    <div class="fila bold" style="font-size: 14px;"><span>TOTAL VENDIDO:</span> <span>$${vTotales.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>
`;

    if (esCierreZ) {
        html += `
    <div class="divisor-doble"></div>
    <div class="center bold" style="margin-bottom: 6px;">--- MOVIMIENTOS DE CAJA ---</div>
    <div class="fila"><span>Fondo Inicial:</span> <span>$${fondoIni.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>
    <div class="fila"><span>Ingresos Manuales:</span> <span>$${ingresos.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>
    <div class="fila"><span>Retiros / Gastos:</span> <span>-$${retiros.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>
    
    <div class="divisor"></div>
    <div class="fila bold"><span>SISTEMA ESPERABA:</span> <span>$${esperado.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>
    
    <div class="fila mt-2 bold" style="border: 1px solid #000; padding: 2px;">
        <span>CAJERO DECLARÓ:</span> <span>$${declarado.toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span>
    </div>
    
    <div class="fila bold mt-1">
        <span>${diferencia < 0 ? 'FALTANTE:' : 'SOBRANTE:'}</span> 
        <span>$${Math.abs(diferencia).toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span>
    </div>
    ${d.queda_de_cambio != null ? `
    <div class="divisor"></div>
    <div class="fila"><span>Queda de cambio:</span> <span>$${Number(d.queda_de_cambio).toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>
    <div class="fila bold"><span>A guardar:</span> <span>$${Number(d.a_guardar || 0).toLocaleString('es-AR', { minimumFractionDigits: 2 })}</span></div>` : ''}
`;
    } else {
        html += `<div class="center mt-2 small">Datos de fondo de caja ocultos por seguridad.</div>`;
    }

    html += `
    <div class="divisor"></div>
    <div class="center" style="margin-top: 10px;">${esCierreZ ? '*** FIN DE TURNO ***' : '*** FIN DEL ARQUEO ***'}</div>
    <div style="margin-bottom: 10mm;"></div>
</body></html>
`;

    if (typeof require !== 'undefined') {
        // MODO ESCRITORIO (NATIVO)
        const { ipcRenderer } = require('electron');
        ipcRenderer.send('imprimir-silencioso', html);
    } else {
        // MODO WEB (DE EMERGENCIA)
        const iframe = document.createElement('iframe');
        iframe.style.display = 'none';
        iframe.srcdoc = html;
        document.body.appendChild(iframe);
        iframe.onload = () => {
            iframe.contentWindow.print();
            setTimeout(() => { document.body.removeChild(iframe); }, 1000);
        };
    }
}

// ==============================================================
// 2. LA FUNCIÓN DEL ARQUEO X (REEMPLAZAR COMPLETA)
// ==============================================================
async function ejecutarArqueoX() {
    if (!turnoActualId) return Swal.fire('Error', 'No hay turno abierto.', 'error');
    modalGestion.hide();
    const res = await apiFetch(`${obtenerBaseUrl()}/caja/informe_x/${turnoActualId}`);
    const data = await res.json();
    if (data.error) return Swal.fire('Error', data.error, 'error');

    // Le pasamos la data entera para que nuestro nuevo blindaje la revise
    imprimirTicketCaja('X', data);
}

// ==============================================================
// 3. LA FUNCIÓN DEL CIERRE Z (REEMPLAZAR COMPLETA)
// ==============================================================
async function cierreZ() {
    if (carrito.length > 0) return Swal.fire('Error', 'Anule la venta en curso antes de cerrar la caja.', 'error');
    modalGestion.hide();

    const { value: conteoZ } = await Swal.fire({
        title: 'CIERRE Z (Finalizar Turno)',
        html: `
            <div class="campos-pos">
                <label class="campo-etiqueta" for="swal-z-total">Billetes que hay en el cajón ahora</label>
                <input id="swal-z-total" type="number" inputmode="decimal" min="0" class="campo-pos" placeholder="0.00">
                <label class="campo-etiqueta" for="swal-z-cambio">De eso, queda de cambio para el próximo turno</label>
                <input id="swal-z-cambio" type="number" inputmode="decimal" min="0" class="campo-pos" placeholder="0.00">
                <div id="swal-z-guardar" class="fw-bold mt-2"></div>
            </div>`,
        focusConfirm: false,
        showCancelButton: true,
        confirmButtonColor: '#d33',
        confirmButtonText: 'Cerrar Turno',
        didOpen: (popup) => {
            const total = document.getElementById('swal-z-total');
            const cambio = document.getElementById('swal-z-cambio');
            const guardar = document.getElementById('swal-z-guardar');
            const recalcular = () => {
                const t = parseFloat(total.value), c = parseFloat(cambio.value);
                guardar.textContent = (Number.isFinite(t) && Number.isFinite(c) && c <= t)
                    ? `A guardar: $${(t - c).toLocaleString('es-AR', { minimumFractionDigits: 2 })}` : '';
            };
            total.addEventListener('input', recalcular);
            cambio.addEventListener('input', recalcular);
            popup.querySelectorAll('input').forEach(el => el.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                if (el === total) cambio.focus(); else Swal.clickConfirm();
            }));
            setTimeout(() => total.focus(), 200);
        },
        preConfirm: () => {
            const totalTxt = document.getElementById('swal-z-total').value;
            const cambioTxt = document.getElementById('swal-z-cambio').value;
            const total = parseFloat(totalTxt), cambio = parseFloat(cambioTxt);
            if (totalTxt === '' || !Number.isFinite(total) || total < 0) { Swal.showValidationMessage('Cargá los billetes del cajón'); return false; }
            if (cambioTxt === '' || !Number.isFinite(cambio) || cambio < 0) { Swal.showValidationMessage('Cargá cuánto queda de cambio (0 si no queda nada)'); return false; }
            if (cambio > total) { Swal.showValidationMessage('El cambio no puede ser más de lo que hay en el cajón'); return false; }
            return { total, cambio };
        }
    });

    if (conteoZ !== undefined) {
        const montoDeclarado = conteoZ.total;
        Swal.fire({ title: 'Cerrando caja...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
        try {
            const res = await apiFetch(`${obtenerBaseUrl()}/caja/cerrar`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ turno_id: turnoActualId, monto_final_declarado: montoDeclarado, fondo_dejado: conteoZ.cambio })
            });

            const data = await res.json();

            if (!res.ok) {
                let msjError = "Fallo de comunicación con Python";
                if (data.detail && Array.isArray(data.detail)) msjError = "Datos incorrectos: " + data.detail[0].loc.join(" -> ");
                throw new Error(msjError);
            }
            if (data.error) throw new Error(data.detalle || data.error);

            imprimirTicketCaja('Z', data, montoDeclarado);

            cajaAbierta = false;
            turnoActualId = null;

            const resZ = data.resumen || {};
            const plata = (n) => `$${Number(n || 0).toLocaleString('es-AR', { minimumFractionDigits: 2 })}`;
            let textoGuardar = '';
            if (resZ.destino_guardado === 'POR_RECIBIR') {
                textoGuardar = `Guardá ${plata(resZ.a_guardar)} en la caja y dejá ${plata(resZ.queda_de_cambio)} de cambio. El dueño lo cuenta y confirma. `;
            } else if (resZ.destino_guardado === 'CAJA_FUERTE') {
                textoGuardar = `${plata(resZ.a_guardar)} entraron a la caja fuerte. Quedan ${plata(resZ.queda_de_cambio)} de cambio. `;
            }
            await Swal.fire({
                title: '¡Caja Cerrada!',
                text: textoGuardar + 'Esperá que termine de imprimir el comprobante antes de salir.',
                icon: 'success',
                confirmButtonText: '<i class="bi bi-box-arrow-right"></i> Salir del POS',
                allowOutsideClick: false
            });

            // Rescatamos el número de terminal antes de la explosión
            let terminalGuardada = localStorage.getItem('caja_fisica_id');

            localStorage.clear(); // Detona la sesión

            // Volvemos a guardar la terminal para que no pierda la memoria
            if (terminalGuardada) {
                localStorage.setItem('caja_fisica_id', terminalGuardada);
            }

            window.location.href = "index.html";

        } catch (e) {
            Swal.fire('Error al cerrar caja', e.message, 'error');
        }
    }
}

// --- MOTOR DE CIERRE DE EMERGENCIA REMOTO ---
async function forzarCierreRemoto(turnoId) {
    const confirm = await Swal.fire({
        title: '¿Forzar Cierre Remoto?',
        text: "Vas a cerrar este turno desde la oficina. Se declararán $0 de efectivo físico en el conteo manual (podrás ajustarlo en los reportes luego). Usar solo si la caja quedó trabada.",
        icon: 'warning',
        showCancelButton: true,
        confirmButtonColor: '#d33',
        cancelButtonText: 'Cancelar',
        confirmButtonText: 'Sí, forzar cierre'
    });

    if (confirm.isConfirmed) {
        Swal.fire({ title: 'Cerrando caja remotamente...', didOpen: () => Swal.showLoading() });
        try {
            const res = await apiFetch(`${obtenerBaseUrl()}/caja/cerrar`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    turno_id: turnoId,
                    monto_final_declarado: 0 // Declaramos 0 porque el cajero no hizo el conteo manual
                })
            });

            const data = await res.json();
            if (!res.ok || data.error) throw new Error(data.error || "Fallo al cerrar remotamente");

            Swal.fire('¡Cerrada!', 'La caja fue destrabada y cerrada exitosamente.', 'success');
            cargarDatosEnVivo(); // Refresca el monitor y desaparece la caja
        } catch (e) {
            Swal.fire('Error', e.message, 'error');
        }
    }
}

// ===== NUEVO MOTOR: IMPRESIÓN DE TICKET 80mm (Diseño Real) =====
// ===== NUEVO MOTOR: IMPRESIÓN DE TICKET 80mm (Blindado para Offline) =====
async function imprimirTicket80mm(ticketId, pagoReal = null, vueltoReal = null, ahorroReal = 0) {
    try {
        // 1. Configuracion siempre desde la mochila (es más rápido y no requiere internet)
        const config = JSON.parse(localStorage.getItem('config_negocio')) || { nombre_negocio: "Mi Negocio", direccion: "", cuit: "00-00000000-0", mensaje_ticket: "¡Gracias por su compra!" };
        // Adentro de tu función que actualiza los totales:
        let cantidadTotalArticulos = carrito.reduce((acumulador, item) => {
            const esPesable = (item.unidad_medida || "un").toLowerCase().includes("kg") || item.tipo_venta === 'PESO';
            return acumulador + (esPesable ? 1 : parseFloat(item.cantidad));
        }, 0);
        document.getElementById('visorCantidadArticulos').innerText = `(${cantidadTotalArticulos} Artículos)`;
        let ticket;

        // 2. ¿Es un ticket normal o un ticket del bote salvavidas (Offline)?
        if (ticketId.toString().startsWith('OFF-')) {
            // Modo Offline: Lo armamos a mano leyendo la mochila
            let ventasPendientes = JSON.parse(localStorage.getItem('ventas_offline')) || [];
            let ventaOffline = ventasPendientes.find(v => v.ticket_temporal === ticketId);

            if (!ventaOffline) return Swal.fire('Error', 'Ticket offline no encontrado en la memoria.', 'error');

            let subtotalArticulos = ventaOffline.items.reduce((acc, i) => acc + (i.subtotal != null ? Number(i.subtotal) : plataPos(i.cantidad * i.precio_unitario)), 0);
            subtotalArticulos = plataPos(subtotalArticulos);
            let totalCobrado = plataPos(subtotalArticulos + (ventaOffline.descuento_recargo_global || 0));

            // Fabricamos el "sobre" falso para que la impresora lo entienda
            ticket = {
                encabezado: {
                    numero_ticket: ticketId,
                    fecha: new Date().toLocaleDateString('es-AR') + ' ' + new Date().toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' }),
                    cliente: ventaOffline.nombre_cliente_factura
                },
                detalle_compra: ventaOffline.items.map(item => ({
                    cantidad: item.cantidad,
                    nombre: item.nombre_fantasma,
                    unidad_medida: item.unidad_medida || "un",
                    precio_unitario: item.precio_unitario,
                    subtotal: item.subtotal != null ? item.subtotal : plataPos(item.cantidad * item.precio_unitario)
                })),
                totales: {
                    subtotal_articulos: subtotalArticulos,
                    descuentos_o_recargos: ventaOffline.descuento_recargo_global || 0,
                    total_a_pagar: totalCobrado,
                    metodo_pago: ventaOffline.metodo_pago
                }
            };
        } else {
            // Modo Normal (Online): Le preguntamos a Python
            const res = await apiFetch(`${obtenerBaseUrl()}/ventas/ticket/${ticketId}`);
            ticket = await res.json();
            if (ticket.error) return Swal.fire('Error', ticket.error, 'error');
        }

        // --- LÓGICA DE DEUDA PENDIENTE ---
        let bloqueDeuda = "";
        if (ticket.encabezado.cliente && ticket.encabezado.cliente !== 'Consumidor Final') {
            let saldoActual = 0;
            if (typeof clienteSeleccionadoId !== 'undefined' && typeof clientesGlobalesPOS !== 'undefined') {
                const clienteObj = clientesGlobalesPOS.find(c => c.id === clienteSeleccionadoId);
                if (clienteObj) saldoActual = clienteObj.saldo_actual_deudor;
            }

            if (saldoActual > 0) {
                bloqueDeuda = `
                    <div class="divisor"></div>
                    <div style="display: flex; justify-content: space-between; font-size: 11px;">
                        <span>SALDO PENDIENTE ANTERIOR:</span>
                        <span class="bold text-danger">$ ${saldoActual.toFixed(2)}</span>
                    </div>
                `;
            }
        }

        let html = `
            <!DOCTYPE html>
            <html>
            <head>
                <meta charset="UTF-8">
                <title>Ticket ${ticket.encabezado.numero_ticket}</title>
                <style>
                    @page { margin: 0; }
                    body { font-family: Arial, Helvetica, sans-serif; font-size: 12px; font-weight: 600; color: #000; margin: 0; padding: 2mm 6mm 2mm 0mm; width: 76mm; box-sizing: border-box; -webkit-font-smoothing: none; text-rendering: crispEdges; }
                    .center { text-align: center; } .right { text-align: right; } .left { text-align: left; } .bold { font-weight: bold; }
                    .divisor { border-top: 1px dashed #000; margin: 4px 0; }
                    .divisor-doble { border-top: 2px solid #000; border-bottom: 2px solid #000; height: 2px; margin: 4px 0; }
                    table { width: 100%; border-collapse: collapse; font-size: 11px; margin: 5px 0; table-layout: fixed; }
                    th, td { text-align: left; padding: 2px 1px; vertical-align: top; word-wrap: break-word; }
                </style>
            </head>
            <body>
                <div class="center bold" style="font-size: 16px; margin-bottom: 4px; border-bottom: 0.5px solid #000;">${config.nombre_negocio.toUpperCase()}</div>
                <div class="center bold" style="font-size: 11px; margin-bottom: 8px; border: 1px solid #000; padding: 2px;">DOCUMENTO NO VÁLIDO COMO FACTURA</div>
                <div class="center small" style="margin-bottom: 8px;">${config.direccion} | CUIT: ${config.cuit}</div>
                <div class="divisor-doble"></div>
                
                <div class="left">Ticket N°: ${ticket.encabezado.numero_ticket}</div>
                <div class="left">Fecha: ${ticket.encabezado.fecha}</div>
                <div class="left">Cajero: ${typeof empleadoLogueado !== 'undefined' && empleadoLogueado ? empleadoLogueado.nombre : 'Caja Principal'}</div>
                <div class="left">Cliente: ${ticket.encabezado.cliente || 'Consumidor Final'}</div>
                <div class="divisor-doble"></div>
                
                <table>
                    <tr><th style="width: 15%;">CANT</th><th style="width: 45%;">DESC</th><th class="right" style="width: 20%;">P.UNI</th><th class="right" style="width: 20%;">TOT</th></tr>
                    <tr><td colspan="4"><div class="divisor"></div></td></tr>
        `;

        ticket.detalle_compra.forEach(item => {
            let unidad = (item.unidad_medida || "un").toLowerCase().includes("kg") ? "Kg" : "un.";
            html += `
                <tr>
                    <td class="left">${fmtCantPos(item.cantidad, String(item.unidad_medida || '').toLowerCase().includes('kg'))} <span style="font-size: 10px;">${unidad}</span></td>
                    <td>${item.nombre}</td>
                    <td class="right">$${item.precio_unitario.toFixed(2)}</td>
                    <td class="right">$${item.subtotal.toFixed(2)}</td>
                </tr>
            `;
        });

        html += `
                    <tr><td colspan="4"><div class="divisor"></div></td></tr>
                </table>
                <div style="display: flex; justify-content: space-between;"><span>SUBTOTAL (${cantidadTotalArticulos} art.):</span><span>$ ${(ticket.totales.subtotal_articulos).toFixed(2)}</span></div>
        `;

        let ahorro = 0;
        if (ticket.totales.descuentos_o_recargos < 0) {
            let descGlobal = Math.abs(ticket.totales.descuentos_o_recargos);
            html += `<div style="display: flex; justify-content: space-between;"><span>DESC. MANUAL:</span><span>-$ ${descGlobal.toFixed(2)}</span></div>`;
        }
        if (Number(ticket.totales.recargo_medio) > 0) {
            html += `<div style="display: flex; justify-content: space-between;"><span>RECARGO MEDIO:</span><span>$ ${Number(ticket.totales.recargo_medio).toFixed(2)}</span></div>`;
        }

        html += `
                <div class="divisor"></div>
                <div style="display: flex; justify-content: space-between; font-size: 14px;" class="bold"><span>TOTAL A PAGAR:</span><span>$ ${ticket.totales.total_a_pagar.toFixed(2)}</span></div>
                <div class="divisor-doble"></div>
                <div class="left">Forma de Pago: ${escHtmlPos(ticket.totales.metodo_pago)}</div>
                ${(ticket.totales.desglose_mixto || []).map((p) => {
                    const monto = Number(p.monto || 0);
                    const esVuelto = monto < -0.009 && String(p.metodo_pago || '').toUpperCase() === 'EFECTIVO';
                    const etiqueta = esVuelto ? 'Vuelto en efectivo' : p.metodo_pago;
                    return `<div style="display:flex; justify-content:space-between;"><span>${escHtmlPos(etiqueta)}</span><span>${esVuelto ? '-' : ''}$ ${Math.abs(monto).toFixed(2)}</span></div>`;
                }).join('')}
        `;

        const abonoCon = pagoReal !== null ? pagoReal : ticket.totales.total_a_pagar;
        const vuelto = vueltoReal !== null ? vueltoReal : 0;

        html += `
                <div style="display: flex; justify-content: space-between;"><span>Abonó con:</span><span>$ ${abonoCon.toFixed(2)}</span></div>
                <div style="display: flex; justify-content: space-between;"><span>Vuelto:</span><span>$ ${vuelto.toFixed(2)}</span></div>
        `;

        if (ahorroReal > 0) html += `<div class="center bold" style="margin-top: 10px; font-size: 14px;">*** TU AHORRO HOY FUE: $ ${ahorroReal.toFixed(2)} ***</div>`;

        html += bloqueDeuda;

        html += `
                <div class="divisor-doble"></div>
                <div class="center bold" style="margin-top: 10px; font-size: 11px; white-space: pre-wrap;">${config.mensaje_ticket || '¡Gracias por su compra!'}</div>
                <div class="center bold" style="font-size: 9px; margin-top: 15px; border-top: 1px dashed #000; padding-top: 5px;">SISTEMA DE GESTIÓN ERP - 20 DE JUNIO</div>
                <div style="margin-bottom: 25mm;"></div> 
            </body>
            </html>
        `;

        if (typeof require !== 'undefined') {
            const { ipcRenderer } = require('electron');
            // Disparo silencioso por Electron
            ipcRenderer.send('imprimir-silencioso', html);
        } else {
            // Plan B: Por si estás en Google Chrome normal
            let ventanaPrint = window.open('', '_blank', 'width=300,height=500');
            ventanaPrint.document.write(html);
            ventanaPrint.document.close();
            ventanaPrint.focus();
            setTimeout(() => { ventanaPrint.print(); ventanaPrint.close(); }, 500);
        }

    } catch (e) {
        console.error(e);
        Swal.fire('Error', 'No se pudo generar el ticket para imprimir.', 'error');
    }
}

function imprimirRemitoFiado(cliente, total, articulos) {
    let fechaActual = `${new Date().toLocaleDateString('es-AR')} ${new Date().toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })}`;
    const config = JSON.parse(localStorage.getItem('config_negocio')) || { nombre_negocio: "Mi Negocio", direccion: "Dirección", cuit: "00-00000000-0", mensaje_ticket: "¡Gracias por su compra!" };

    // Armamos un "molde" inteligente
    const generarCuerpo = (esCopia) => {
        let htmlCuerpo = `
                <div class="center bold" style="font-size: 16px; margin-bottom: 4px; border-bottom: 0.5px solid #ccc;">${config.nombre_negocio.toUpperCase()}</div>
                <div class="center small" style="margin-bottom: 0px;">${config.direccion} | CUIT: ${config.cuit}</div>
                
                <div class="center bold" style="font-size: 14px;">REMITO DE CTA. CTE.</div>
                ${esCopia ? '<div class="center bold" style="margin-top:4px; border: 1px solid #000; padding: 2px;">*** COPIA CLIENTE ***</div>' : '<div class="center bold" style="margin-top:0px; color: #fff;"></div>'}
                <div class="divisor"></div>
                <div class="left">Fecha: ${fechaActual}</div>
                <div class="left">Cajero: ${empleadoLogueado ? empleadoLogueado.nombre : 'Caja Principal'}</div>
                <div class="left">Cliente: ${cliente}</div>
                <div class="divisor"></div>
                <table>
                    <tr><th style="width:15%">CANT</th><th>DETALLE</th><th class="right">SUBT</th></tr>
                    <tr><td colspan="3"><div class="divisor"></div></td></tr>
            `;
        // Bucle de productos con la unidad (Kg / un.)
        articulos.forEach(p => {
            const calc = lineasDePrecio(p);

            let unidad = (p.unidad_medida || "un").toLowerCase().includes("kg") || p.tipo_venta === 'PESO' ? "Kg" : "un.";
            const detallePromo = calc.etiqueta ? `<br><span style="font-size:10px;">${escHtmlPos(calc.etiqueta)}</span>` : '';

            htmlCuerpo += `
                    <tr>
                        <td class="left">${fmtCantPos(p.cantidad, esPesablePos(p))} <span style="font-size:10px;">${unidad}</span></td>
                        <td class="left">${escHtmlPos(p.nombre)}${detallePromo}</td>
                        <td class="right">$${calc.total.toFixed(2)}</td>
                    </tr>`;
        });

        // El Total y la Leyenda Legal
        htmlCuerpo += `
                <tr><td colspan="3"><div class="divisor"></div></td></tr>
                </table>
                <div style="font-size: 14px; display: flex; justify-content: space-between;" class="bold">
                    <span>CARGO A CTA:</span>
                    <span>$ ${total.toFixed(2)}</span>
                </div>
                
                <div style="border: 1px solid #000; padding: 4px; text-align: center; font-size: 10px; margin-top: 10px; font-weight: bold;">
                    NOTA: Los precios detallados son referenciales. El saldo total de la deuda será actualizado a los precios vigentes en caja al momento de su cancelación efectiva.
                </div>
            `;

        // La firma SOLO va en el original, no en la copia del cliente
        if (!esCopia) {
            htmlCuerpo += `
                    <br><br><br><br>
                    <div class="center divisor" style="width: 80%; margin: 0 auto;"></div>
                    <div class="center">Firma del Cliente</div>
                    <br><br>
                    <div class="center divisor" style="width: 80%; margin: 0 auto;"></div>
                    <div class="center small">Aclaración y DNI</div>
                `;
        }

        htmlCuerpo += `
                <div class="center bold" style="font-size: 11px; margin-top: 15px;">
                    ${config.mensaje_ticket || ''}
                </div>
                <div class="center" style="font-size: 9px; color: #555; margin-top: 15px; border-top: 0.5px solid #ccc; padding-top: 5px;"">
                    DESARROLLO DE SOFTWARE ERP - 20 DE JUNIO
                </div>
            `;
        return htmlCuerpo;
    };

    let html = `
        <!DOCTYPE html><html><head><meta charset="UTF-8"><title>Remito Fiado</title>
        <style>
            @page { margin: 0; }
            body { font-family: Arial, Helvetica, sans-serif; font-size: 12px; font-weight: 600; color: #000; margin: 0; padding: 2mm 4mm; width: 72mm; -webkit-font-smoothing: none; text-rendering: crispEdges; }
            .center { text-align: center; } .right { text-align: right; } .left { text-align: left; } .bold { font-weight: bold; }
            .divisor { border-top: 1px dashed #000; margin: 4px 0; }
            table { width: 100%; border-collapse: collapse; font-size: 11px; margin: 5px 0; }
            th, td { text-align: left; padding: 2px 0; vertical-align: top; }
        </style>
        </head><body>
            ${generarCuerpo(false)}
            
            <div style="margin-top: 20px; margin-bottom: 20px; border-top: 2px dashed #000;"></div>
            
            ${generarCuerpo(true)}
            
            <div style="margin-bottom: 25mm;"></div>
        </body></html>
        `;

    if (typeof imprimirHtmlTermico === 'function') {
        imprimirHtmlTermico(html);
        return;
    }
    let vent = window.open('', '_blank', 'width=300,height=500');
    vent.document.write(html); vent.document.close(); vent.focus();
    setTimeout(() => { vent.print(); vent.close(); }, 500);
}

// ===== CARGAR CATEGORÍAS RÁPIDAS DESDE PYTHON =====
async function cargarCategoriasRapidas() {
    try {
        const res = await apiFetch(`${obtenerBaseUrl()}/productos/categorias_pos`);
        const data = await res.json();

        if (data.error) throw new Error(data.error);

        const contenedor = document.getElementById('contenedorCategoriasRapidas');
        contenedor.innerHTML = '';

        data.categorias.forEach(cat => {
            // Le inyectamos el color oscuro a la letra y un formato más ajustado
            contenedor.innerHTML += `
                <button class="btn-cat shadow-sm" 
                        style="background-color: ${cat.color_fondo}; color: #1e293b !important; border: 1px solid rgba(0,0,0,0.1);" 
                        onclick="buscarProducto('${cat.palabra_clave}')">
                    <i class="bi ${cat.icono} fs-3"></i>
                    <span class="mt-1 fw-bold lh-1" style="font-size: 0.85rem;">${cat.nombre}</span>
                </button>
            `;
        });
    } catch (error) {
        console.error("Error cargando categorías POS:", error);
    }
}

// =========================================================
// MOTOR DE PAGO MÚLTIPLE (MIXTO)
// =========================================================
const modalPagoMixto = new bootstrap.Modal(document.getElementById('modalPagoMixto'));
let mixtoTipoTarjeta = '';

function marcarMixtoTarjeta(tipo, boton) {
    mixtoTipoTarjeta = tipo;
    document.querySelectorAll('#mixtoTipoTarjeta .btn').forEach((b) => b.classList.remove('active'));
    if (boton) boton.classList.add('active');
}

function abrirPagoMixto() {
    if (carrito.length === 0) return Swal.fire('Error', 'El mostrador está vacío.', 'error');

    // Cargamos el total a cobrar
    document.getElementById('totalMixtoCobrar').innerText = `$${totalVenta.toLocaleString('es-AR', { minimumFractionDigits: 2 })}`;

    // Limpiamos las cajas
    document.getElementById('mixtoEfectivo').value = '';
    document.getElementById('mixtoTarjeta').value = '';
    document.getElementById('mixtoTransferencia').value = '';
    document.getElementById('mixtoQr').value = '';
    marcarMixtoTarjeta('', null);

    calcularMixto();
    modalPagoMixto.show();
    setTimeout(() => document.getElementById('mixtoEfectivo').focus(), 500);
}

function calcularMixto() {
    const ef = parseFloat(document.getElementById('mixtoEfectivo').value) || 0;
    const ta = parseFloat(document.getElementById('mixtoTarjeta').value) || 0;
    const tr = parseFloat(document.getElementById('mixtoTransferencia').value) || 0;
    const qr = parseFloat(document.getElementById('mixtoQr').value) || 0;

    const suma = ef + ta + tr + qr;
    const diferencia = totalVenta - suma;

    const estadoTexto = document.getElementById('estadoMixtoTexto');
    const btnConfirmar = document.getElementById('btnConfirmarMixto');

    if (diferencia > 0.01) { // Le damos un margen de centavos por si acaso
        estadoTexto.innerText = `Falta cobrar: $${diferencia.toFixed(2)}`;
        estadoTexto.className = "mb-0 text-danger fw-bold";
        btnConfirmar.disabled = true;
    } else if (diferencia < -0.01) {
        // Si sobra plata, asumimos que el cajero le da vuelto en efectivo
        estadoTexto.innerText = `Vuelto a entregar: $${Math.abs(diferencia).toFixed(2)}`;
        estadoTexto.className = "mb-0 text-success fw-bold";
        btnConfirmar.disabled = false;
    } else {
        estadoTexto.innerText = `¡Monto exacto!`;
        estadoTexto.className = "mb-0 text-primary fw-bold";
        btnConfirmar.disabled = false;
    }
}

async function procesarPagoMixto() {
    const efOriginal = parseFloat(document.getElementById('mixtoEfectivo').value) || 0;
    const ta = parseFloat(document.getElementById('mixtoTarjeta').value) || 0;
    const tr = parseFloat(document.getElementById('mixtoTransferencia').value) || 0;
    const qr = parseFloat(document.getElementById('mixtoQr').value) || 0;

    const suma = efOriginal + ta + tr + qr;
    if (suma < totalVenta) return Swal.fire('Falta dinero', 'La suma de los pagos no cubre el total de la venta.', 'warning');
    if (qr > 0.01 && qr < 15) return Swal.fire('QR mínimo', 'La pata QR tiene que ser de $15 o más.', 'warning');
    if (ta > 0 && mixtoTipoTarjeta !== 'TARJETA DEBITO' && mixtoTipoTarjeta !== 'TARJETA CREDITO') {
        return Swal.fire('Tarjeta', 'Elegí débito o crédito.', 'warning');
    }
    const metodoTarjeta = ta > 0 ? mixtoTipoTarjeta : '';

    const vuelto = suma > totalVenta ? (suma - totalVenta) : 0;
    const efectivoRealCaja = efOriginal - vuelto;

    await asegurarComisiones();
    if (!comisionesMedio && (ta > 0 || qr > 0.01)) {
        return Swal.fire('Sin conexión', 'No se pudo leer la comisión. Reintentá o sacá tarjeta y QR.', 'warning');
    }
    if (ta > 0 && debitoSinContrato(metodoTarjeta)) {
        return Swal.fire('Falta el débito', 'Cargá el porcentaje de débito en Configuración. Sin ese número no se cobra, para no anotar una comisión en cero.', 'warning');
    }

    const pataTarjeta = ta > 0 ? liquidarMedio(metodoTarjeta, ta, true) : null;
    const pataQr = qr > 0.01 ? liquidarMedio('QR Mercado Pago', qr, true) : null;
    let absorber = false;
    let firma = null;
    const avisos = [];
    if (pataTarjeta && pataTarjeta.recargo > 0.009) avisos.push(`Tarjeta en el posnet: $${pataTarjeta.cobrado.toFixed(2)}`);
    if (pataQr && pataQr.recargo > 0.009) avisos.push(`QR a cargar: $${pataQr.cobrado.toFixed(2)}`);
    if (avisos.length) {
        const confirm = await Swal.fire({
            title: 'Recargo del medio',
            html: avisos.join('<br>'),
            icon: 'question',
            showCancelButton: true,
            showDenyButton: true,
            confirmButtonText: 'Cobrar con recargo',
            denyButtonText: 'Absorber recargo',
            cancelButtonText: 'Volver'
        });
        if (confirm.isDenied) {
            firma = await pedirAbsorberRecargo('Absorber recargo de esta venta.');
            if (!firma) return;
            absorber = true;
        } else if (!confirm.isConfirmed) {
            return;
        }
    }

    const qrCobrado = pataQr ? liquidarMedio('QR Mercado Pago', qr, !absorber).cobrado : 0;
    const desglosePagos = [];
    const efectivoNeto = Math.round(efectivoRealCaja * 100) / 100;
    if (Math.abs(efectivoNeto) > 0.009) desglosePagos.push({ metodo: "EFECTIVO", monto: efectivoNeto });
    if (ta > 0) desglosePagos.push({ metodo: metodoTarjeta, monto: ta });
    if (tr > 0) desglosePagos.push({ metodo: "TRANSFERENCIA", monto: tr });
    if (qr > 0.01) desglosePagos.push({ metodo: "QR Mercado Pago", monto: qr });

    let cobroId = null;
    if (qr > 0.01) {
        modalPagoMixto.hide();
        try {
            cobroId = await esperarPagoQr(qrCobrado, { titulo: 'QR del pago dividido' });
        } catch (e) {
            modalPagoMixto.show();
            return Swal.fire('No se pudo cargar el QR', e.message || 'Reintentá o sacá la pata QR.', 'error');
        }
        if (!cobroId) {
            modalPagoMixto.show();
            return;
        }
        qrAcreditadoSinTicket = { cobroId, monto: qrCobrado };
    } else {
        modalPagoMixto.hide();
    }

    Swal.fire({ title: 'Procesando Venta Mixta...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    const extras = {
        recargo_cobrado: !absorber && avisos.length > 0,
        absorber_recargo: absorber
    };
    if (cobroId) {
        extras.sin_offline = true;
        extras.cobro_externo_id = cobroId;
    }
    const resultado = await procesarVentaBackend('MIXTO', suma, desglosePagos, firma, extras);

    if (resultado) {
        qrAcreditadoSinTicket = null;
        await preguntarTicketDespuesDeVenta({
            titulo: 'Venta exitosa',
            html: `Venta dividida cobrada.${qr > 0.01 ? `<br>QR Mercado Pago: ${plataFiado(qrCobrado)}` : ''}<br><b>Entregar vuelto en efectivo: $${vuelto.toFixed(2)}</b><br>Ticket N°: <b>${resultado.numero_ticket}</b>`,
            imprimir: () => imprimirTicket80mm(resultado.numero_ticket, suma, vuelto, resultado.ahorro_total),
            ventaId: resultado.numero_ticket
        });
    }
}

// --- COBRO DE PEDIDOS MAYORISTAS (CON SOPORTE MIXTO Y VUELTOS) ---
// El botón no está en la cara de venta hasta que el módulo de pedidos cierre. El cobro queda.
async function abrirCobroPedidoMayorista() {
    if (!turnoActualId) return Swal.fire('Error', 'No hay turno abierto.', 'error');
    const { value: pedidoId } = await Swal.fire({
        title: 'Cobrar Pedido de Oficina',
        input: 'number',
        inputLabel: 'Ingrese el N° de Pedido',
        inputPlaceholder: 'Ej: 52',
        showCancelButton: true,
        confirmButtonText: '<i class="bi bi-search"></i> Buscar',
        cancelButtonText: 'Cancelar'
    });

    if (!pedidoId) return;

    try {
        Swal.fire({ title: 'Buscando en depósito...', didOpen: () => Swal.showLoading() });
        const res = await apiFetch(`${obtenerBaseUrl()}/deposito/pendiente/${pedidoId}`);
        const data = await res.json();
        if (data.error) throw new Error(data.error);

        const { value: metodoPago } = await Swal.fire({
            title: `Pedido #${data.id}`,
            html: `
                <div class="text-muted mb-2">Cliente: <b>${data.cliente}</b></div>
                <div class="display-6 text-success fw-bold my-3">$${data.total_venta.toFixed(2)}</div>
            `,
            input: 'select',
            inputOptions: {
                'EFECTIVO': 'Efectivo Exacto',
                'TARJETA': 'Tarjeta (Débito/Crédito)',
                'TRANSFERENCIA': 'Transferencia Bancaria',
                'QR': 'QR Mercado Pago',
                'CTA_CTE': 'Fiado (Cuenta Corriente entera)',
                'MIXTO': 'Pago mixto'
            },
            inputPlaceholder: 'Seleccione Método de Pago',
            showCancelButton: true,
            confirmButtonText: 'Siguiente <i class="bi bi-arrow-right"></i>',
            confirmButtonColor: '#198754'
        });

        if (!metodoPago) return;

        let pagosMixtosData = [];
        let textoVuelto = '';

        // SI ELIGIÓ MIXTO, LE PEDIMOS EL DESGLOSE
        if (metodoPago === 'MIXTO') {
            const { value: resultadoMixto } = await Swal.fire({
                title: 'Dividir Pago',
                html: `
                    <div class="mb-3 text-start">
                        <label class="form-label fw-bold small text-success">Efectivo ($)</label>
                        <input id="mixEfe" type="number" class="form-control border-success" value="0" min="0" onfocus="this.select()">
                    </div>
                    <div class="mb-3 text-start">
                        <label class="form-label fw-bold small">Tarjeta ($)</label>
                        <input id="mixTar" type="number" class="form-control" value="0" min="0" onfocus="this.select()">
                    </div>
                    <div class="mb-3 text-start">
                        <label class="form-label fw-bold small">Transferencia ($)</label>
                        <input id="mixTra" type="number" class="form-control" value="0" min="0" onfocus="this.select()">
                    </div>
                    <div class="mb-3 text-start">
                        <label class="form-label fw-bold small">QR Mercado Pago ($)</label>
                        <input id="mixQr" type="number" class="form-control" value="0" min="0" onfocus="this.select()">
                    </div>
                    <div class="text-start mb-2">
                        <label class="form-label fw-bold small text-danger">Fiado / Cta Cte ($)</label>
                        <input id="mixCta" type="number" class="form-control border-danger" value="0" min="0" onfocus="this.select()">
                    </div>
                    <div class="mt-3 text-muted">Total a cubrir: <b class="fs-5">$${data.total_venta.toFixed(2)}</b></div>
                `,
                focusConfirm: false,
                showCancelButton: true,
                confirmButtonText: '<i class="bi bi-cash-coin"></i> Confirmar Pago',
                didOpen: () => {
                    enterConfirmaSwal();
                    const primero = document.getElementById('mixEfe');
                    if (primero) primero.focus();
                },
                preConfirm: () => {
                    let efe = parseFloat(document.getElementById('mixEfe').value) || 0;
                    const tar = parseFloat(document.getElementById('mixTar').value) || 0;
                    const tra = parseFloat(document.getElementById('mixTra').value) || 0;
                    const qr = parseFloat(document.getElementById('mixQr').value) || 0;
                    const cta = parseFloat(document.getElementById('mixCta').value) || 0;
                    const suma = efe + tar + tra + qr + cta;
                    if (qr > 0.009 && qr < 15) {
                        Swal.showValidationMessage('Mercado Pago no acepta QR de menos de $15.');
                        return false;
                    }

                    if (suma < data.total_venta) {
                        Swal.showValidationMessage(`Faltan $${(data.total_venta - suma).toFixed(2)} para cubrir el pedido.`);
                        return false;
                    }

                    let vuelto = 0;
                    if (suma > data.total_venta) {
                        vuelto = suma - data.total_venta;
                        efe = efe - vuelto; // El vuelto se descuenta de lo que entró en efectivo real a la caja
                        if (efe < 0) {
                            Swal.showValidationMessage(`Error: El vuelto a entregar supera el dinero físico entregado.`);
                            return false;
                        }
                    }

                    return {
                        pagos: [
                            { metodo: 'EFECTIVO', monto: efe },
                            { metodo: 'TARJETA', monto: tar },
                            { metodo: 'TRANSFERENCIA', monto: tra },
                            { metodo: 'QR', monto: qr },
                            { metodo: 'CTA_CTE', monto: cta }
                        ],
                        vuelto: vuelto
                    };
                }
            });

            if (!resultadoMixto) return;

            pagosMixtosData = resultadoMixto.pagos.filter(p => p.monto > 0);
            if (resultadoMixto.vuelto > 0) {
                textoVuelto = `<br><br><span class="text-success fs-5"><b>Entregar Vuelto: $${resultadoMixto.vuelto.toFixed(2)}</b></span>`;
            }
        }

        let cobroPedidoId = null;
        const pataQr = metodoPago === 'QR'
            ? data.total_venta
            : (pagosMixtosData.find(p => p.metodo === 'QR') || {}).monto || 0;
        if (pataQr > 0.009) {
            try {
                cobroPedidoId = await esperarPagoQr(pataQr, { titulo: 'QR del pedido' });
            } catch (e) {
                return Swal.fire('No se pudo cargar el QR', e.message || 'Reintentá o sacá la pata QR.', 'error');
            }
            if (!cobroPedidoId) return;
        }

        // PROCEDEMOS A GUARDAR EN LA BASE DE DATOS
        Swal.fire({ title: 'Guardando en caja...', didOpen: () => Swal.showLoading() });

        const resCobro = await apiFetch(`${obtenerBaseUrl()}/caja/cobrar_pedido`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                pedido_id: data.id,
                monto_total: data.total_venta,
                metodo_pago: metodoPago,
                pagos_mixtos: pagosMixtosData.length > 0 ? pagosMixtosData : null,
                turno_id: turnoActualId,
                cobro_externo_id: cobroPedidoId
            })
        });

        const dataCobro = await resCobro.json();

        if (!resCobro.ok) throw new Error('Error de conexión con el motor de caja.');
        if (dataCobro.error) throw new Error(dataCobro.error);

        Swal.fire({
            title: '¡Cobrado con Éxito!',
            html: `El pedido ya aparece en Logística para su entrega.${textoVuelto}`,
            icon: 'success'
        });

    } catch (e) {
        Swal.fire('Operación Cancelada', e.message, 'error');
    }
}

// =========================================================
// MOTOR NATIVO: LECTOR LÁSER GLOBAL
// =========================================================
let bufferCodigo = '';
let temporizadorLector = null;

document.addEventListener('keypress', (e) => {
    if (!cajaAbierta || document.querySelector('.modal.show') || Swal.isVisible()) return;
    if (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA') return;

    if (e.key === 'Enter') {
        e.preventDefault(); // <-- EL ESCUDO: Evita que el Enter presione botones sueltos
        if (bufferCodigo.length > 3) {
            buscarProducto(bufferCodigo);
            bufferCodigo = '';
        }
        return;
    }

    bufferCodigo += e.key;

    clearTimeout(temporizadorLector);
    temporizadorLector = setTimeout(() => {
        bufferCodigo = '';
    }, 50);
});

// --- MOTOR OFFLINE-FIRST: EL CATÁLOGO LOCAL ---
// --- MOTOR OFFLINE-FIRST: EL CATÁLOGO LOCAL ---
async function descargarCatalogoParaOffline() {
    try {
        // EL ARREGLO: Ahora le pega al misil liviano, no al listado pesado
        const response = await apiFetch(`${obtenerBaseUrl()}/productos/sincronizar_catalogo`);

        if (response.ok) {
            const data = await response.json();
            // Guardamos el catálogo en la "mochila" del navegador
            localStorage.setItem('catalogo_productos_offline', JSON.stringify(data.productos));
            console.log(`✅ Catálogo Offline actualizado: ${data.productos.length} productos listos para cortes de luz.`);
        }
    } catch (error) {
        console.warn("No se pudo actualizar el catálogo offline. Se usará la última versión guardada.");
    }
}

// Disparadores:
// 1. Que se descargue apenas el cajero abre la pantalla de la caja
document.addEventListener("DOMContentLoaded", () => {
    descargarCatalogoParaOffline();
    cablearEnterEnOrden(
        ['nuevoClienteDni', 'nuevoClienteNombre', 'nuevoClienteTel', 'nuevoClienteLimite', 'nuevoClienteDiaVencimiento', 'pinAutorizacion'],
        () => guardarNuevoCliente()
    );
    cablearEnterEnOrden(
        ['mixtoEfectivo', 'mixtoTarjeta', 'mixtoTransferencia', 'mixtoQr'],
        () => {
            const btn = document.getElementById('btnConfirmarMixto');
            if (btn && !btn.disabled) procesarPagoMixto();
        }
    );
    const buscarCliente = document.getElementById('inputBuscarAsignarCliente');
    if (buscarCliente) {
        buscarCliente.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            const item = document.querySelector('#listaClientesAsignacion .list-group-item');
            if (item) item.click();
        });
    }
});

// 2. Que se actualice solo cada 10 minutos por si vos cambiaste algún precio desde la oficina
setInterval(descargarCatalogoParaOffline, 600000);

// =========================================================
// =========================================================
// MOTOR VISUAL: EL LATIDO (PING REAL A PYTHON)
// =========================================================
let pythonVivo = true;

function actualizarEstadoRedVisual(estaOnline) {
    // Agarramos los botones para desactivarlos por seguridad si se corta la red
    const btnCajaF10 = document.querySelector('[onclick="modalGestion.show()"]');
    const btnFiados = document.querySelector('[onclick="abrirModalCobroFiado()"]');
    const btnMayorista = document.querySelector('[onclick="abrirCobroPedidoMayorista()"]');

    // Agarramos el nuevo indicador sutil del HTML
    const indicador = document.getElementById('indicadorRed');
    if (!indicador) return;

    if (estaOnline) {
        indicador.className = 'd-flex align-items-center gap-1 text-success fw-bold small me-2';
        indicador.innerHTML = '<i class="bi bi-circle-fill punto-conexion latido-activo"></i> En línea';

        if (btnCajaF10) btnCajaF10.style.pointerEvents = 'auto', btnCajaF10.style.opacity = '1';
        if (btnFiados) btnFiados.style.pointerEvents = 'auto', btnFiados.style.opacity = '1';
        if (btnMayorista) btnMayorista.style.pointerEvents = 'auto', btnMayorista.style.opacity = '1';
    } else {
        indicador.className = 'd-flex align-items-center gap-1 text-danger fw-bold small me-2';
        indicador.innerHTML = '<i class="bi bi-circle-fill punto-conexion"></i> Desconectado';

        if (btnCajaF10) btnCajaF10.style.pointerEvents = 'none', btnCajaF10.style.opacity = '0.5';
        if (btnFiados) btnFiados.style.pointerEvents = 'none', btnFiados.style.opacity = '0.5';
        if (btnMayorista) btnMayorista.style.pointerEvents = 'none', btnMayorista.style.opacity = '0.5';
    }
}

// ==========================================
// MÓDULO: REGISTRO DE FALTANTES / PEDIDOS
// ==========================================
const modalFaltantes = new bootstrap.Modal(document.getElementById('modalFaltantes'));

function abrirModalFaltantes() {
    document.getElementById('inputFaltanteNombre').value = '';
    document.getElementById('inputFaltanteCant').value = '1';
    document.getElementById('inputFaltanteObs').value = '';
    modalFaltantes.show();
    setTimeout(() => document.getElementById('inputFaltanteNombre').focus(), 500);
}

async function guardarFaltante() {
    const nombre = document.getElementById('inputFaltanteNombre').value.trim();
    const obs = document.getElementById('inputFaltanteObs').value.trim();
    const cantidad = parseFloat(document.getElementById('inputFaltanteCant').value);

    if (!nombre) return Swal.fire('Atención', 'Tenés que escribir el nombre del producto que falta.', 'warning');
    if (!Number.isFinite(cantidad) || cantidad <= 0) {
        return Swal.fire('Atención', 'La cantidad tiene que ser mayor a cero.', 'warning');
    }

    Swal.fire({ title: 'Anotando...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });

    try {
        // EL ARREGLO: Agregamos /reportes/ a la ruta para que Python lo atienda
        const res = await apiFetch(`${obtenerBaseUrl()}/reportes/registrar_faltante`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                descripcion: nombre,
                cantidad: cantidad,
                notas: obs,
                usuario_nombre: empleadoLogueado ? empleadoLogueado.nombre : "Caja Principal",
                origen: 'POS'
            })
        });

        if (!res.ok) throw new Error("No se pudo anotar el faltante.");

        modalFaltantes.hide();
        Swal.fire({ toast: true, position: 'top-end', icon: 'success', title: 'Anotado para pedir', showConfirmButton: false, timer: 1500 });

        // Devolvemos el foco al lector láser para no interrumpir el flujo de la caja
        setTimeout(() => document.getElementById('inputScan').focus(), 500);

    } catch (e) {
        // Plan B: Si realmente se corta internet, ahí sí lo guardamos offline
        let faltantesOffline = JSON.parse(localStorage.getItem('faltantes_offline')) || [];
        faltantesOffline.push({ nombre, obs, cantidad, fecha: new Date().toISOString() });
        localStorage.setItem('faltantes_offline', JSON.stringify(faltantesOffline));

        modalFaltantes.hide();
        Swal.fire({ toast: true, position: 'top-end', icon: 'info', title: 'Guardado offline', showConfirmButton: false, timer: 1500 });
        setTimeout(() => document.getElementById('inputScan').focus(), 500);
    }
}

// El Latido: Toca la puerta de Python cada 3 segundos
setInterval(async () => {
    try {
        // Le hacemos un llamado cortito a la raíz del servidor
        const res = await apiFetch(`${obtenerBaseUrl()}/`, { method: 'GET', cache: 'no-store' });
        if (res.ok) {
            if (!pythonVivo) {
                pythonVivo = true;
                actualizarEstadoRedVisual(true);
                sincronizarVentasOffline(); // Volvió Python, mandamos los tickets atrapados
            }
        } else {
            throw new Error("Servidor caído");
        }
    } catch (error) {
        if (pythonVivo) {
            pythonVivo = false;
            actualizarEstadoRedVisual(false);
        }
    }
}, 3000);

document.addEventListener("DOMContentLoaded", () => actualizarEstadoRedVisual(true));