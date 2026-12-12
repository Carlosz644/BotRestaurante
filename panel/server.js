import express from 'express'
import { readFileSync, writeFileSync, existsSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname } from 'path'
import { randomBytes, createHash, timingSafeEqual } from 'crypto'
import { todasLasCitas, todosPedidos, cancelarCita, actualizarEstadoPedido, todosLosContactos, bloquearHorario, limpiarCitas, limpiarPedidos, limpiarContactos } from '../src/database.js'
import { leerEstado } from '../src/estado.js'
import { verificarLicencia, activarLicencia } from '../src/licencias.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const app = express()

// ─── ACCESO AL PANEL (usuario: admin, contrasena en clave_panel.txt) ───
const ARCHIVO_CLAVE = './clave_panel.txt'

function leerClave() {
    let clave = existsSync(ARCHIVO_CLAVE) ? readFileSync(ARCHIVO_CLAVE, 'utf-8').trim() : ''
    if (!clave) {
        clave = randomBytes(6).toString('hex')
        writeFileSync(ARCHIVO_CLAVE, clave, 'utf-8')
        console.log('=====================================================')
        console.log(' Se creo la contrasena del panel')
        console.log(' Usuario:     admin')
        console.log(' Contrasena:  ' + clave)
        console.log(' Para cambiarla edita el archivo clave_panel.txt')
        console.log('=====================================================')
    }
    return clave
}

function iguales(a, b) {
    const x = createHash('sha256').update(String(a)).digest()
    const y = createHash('sha256').update(String(b)).digest()
    return timingSafeEqual(x, y)
}

const ARCHIVO_ACCESO = './acceso_panel.json'

// Por defecto la contrasena esta ACTIVADA; solo se apaga si se desactiva en la pestana Seguridad
function accesoActivo() {
    try { return JSON.parse(readFileSync(ARCHIVO_ACCESO, 'utf-8')).requerirClave !== false } catch { return true }
}

const hayClaveGuardada = () => existsSync(ARCHIVO_CLAVE) && readFileSync(ARCHIVO_CLAVE, 'utf-8').trim() !== ''

const intentos = new Map() // ip -> { n, hasta }
const MAX_INTENTOS = 5
const BLOQUEO_MS = 15 * 60 * 1000

app.use((req, res, next) => {
    if (!accesoActivo()) return next()
    const ip = req.ip
    const reg = intentos.get(ip)
    if (reg && reg.hasta > Date.now()) {
        return res.status(429).send('Demasiados intentos fallidos. Espera unos minutos e intenta de nuevo.')
    }
    const cabecera = req.headers.authorization || ''
    if (cabecera.startsWith('Basic ')) {
        const decodificado = Buffer.from(cabecera.slice(6), 'base64').toString('utf-8')
        const i = decodificado.indexOf(':')
        if (i >= 0) {
            const usuario = decodificado.slice(0, i)
            const clave = decodificado.slice(i + 1)
            if (iguales(usuario, 'admin') && iguales(clave, leerClave())) {
                intentos.delete(ip)
                return next()
            }
        }
        const r = intentos.get(ip) || { n: 0, hasta: 0 }
        r.n += 1
        if (r.n >= MAX_INTENTOS) { r.hasta = Date.now() + BLOQUEO_MS; r.n = 0 }
        intentos.set(ip, r)
    }
    res.set('WWW-Authenticate', 'Basic realm="Panel del bot", charset="UTF-8"')
    res.status(401).send('Acceso restringido')
})

app.use(express.json())
app.use(express.static(__dirname))

// ─── SEGURIDAD: activar/desactivar y cambiar la contrasena ───
app.get('/api/seguridad', (req, res) => {
    res.json({ requerirClave: accesoActivo() })
})

app.post('/api/seguridad', (req, res) => {
    try {
        const { requerirClave, claveActual, claveNueva } = req.body
        // Si la contrasena esta activa, para cambiar algo hay que confirmar la actual
        if (accesoActivo() && !iguales(claveActual || '', leerClave())) {
            return res.status(403).json({ ok: false, mensaje: 'La contrasena actual no es correcta' })
        }
        if (claveNueva) {
            if (String(claveNueva).length < 6) {
                return res.status(400).json({ ok: false, mensaje: 'La nueva contrasena debe tener al menos 6 caracteres' })
            }
            writeFileSync(ARCHIVO_CLAVE, String(claveNueva), 'utf-8')
        }
        if (requerirClave && !hayClaveGuardada()) {
            return res.status(400).json({ ok: false, mensaje: 'Escribe una contrasena nueva para poder activarla' })
        }
        writeFileSync(ARCHIVO_ACCESO, JSON.stringify({ requerirClave: !!requerirClave }), 'utf-8')
        intentos.clear()
        const mensaje = requerirClave
            ? (claveNueva ? 'Contrasena guardada. El navegador te la pedira de nuevo.' : 'Contrasena activada')
            : 'Contrasena desactivada: el panel abre sin pedirla'
        res.json({ ok: true, mensaje })
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: 'Error al guardar' })
    }
})

app.get('/api/config', (req, res) => {
    const config = JSON.parse(readFileSync('./config.json', 'utf-8'))
    res.json(config)
})

// Guarda la config conservando las claves que el panel no conoce (ej. "pedidos")
app.post('/api/config', (req, res) => {
    try {
        const actual = JSON.parse(readFileSync('./config.json', 'utf-8'))
        const cuerpo = { ...req.body }
        // El bot descuenta stock mientras el panel esta abierto: si no editaste la cantidad de un producto, se conserva la actual
        if (Array.isArray(cuerpo.catalogo)) {
            const stockActual = new Map((actual.catalogo || []).map(p => [p.uid || p.nombre, p.stock]))
            cuerpo.catalogo = cuerpo.catalogo.map(p => {
                const { stockEditado, ...resto } = p
                const clave = resto.uid || resto.nombre
                if (!stockEditado && stockActual.has(clave)) resto.stock = stockActual.get(clave)
                return resto
            })
        }
        const nuevo = { ...actual, ...cuerpo }
        writeFileSync('./config.json', JSON.stringify(nuevo, null, 2), 'utf-8')
        res.json({ ok: true, mensaje: 'Configuracion guardada correctamente' })
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: 'Error al guardar' })
    }
})

// Configuracion de pedidos y envios (solo la clave "pedidos")
app.get('/api/pedidos-config', (req, res) => {
    const config = JSON.parse(readFileSync('./config.json', 'utf-8'))
    res.json(config.pedidos || {})
})

app.post('/api/pedidos-config', (req, res) => {
    try {
        const config = JSON.parse(readFileSync('./config.json', 'utf-8'))
        config.pedidos = { ...(config.pedidos || {}), ...req.body }
        writeFileSync('./config.json', JSON.stringify(config, null, 2), 'utf-8')
        res.json({ ok: true, mensaje: 'Configuracion de pedidos guardada' })
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: 'Error al guardar' })
    }
})

app.get('/api/bot/estado', (req, res) => {
    res.json(leerEstado())
})

app.post('/api/bot/reiniciar', (req, res) => {
    try {
        writeFileSync('./bot_comando.json', JSON.stringify({ accion: 'reiniciar', pendiente: true }), 'utf-8')
        res.json({ ok: true, mensaje: 'Bot reiniciando...' })
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: 'Error al reiniciar' })
    }
})

app.post('/api/bot/desvincular', (req, res) => {
    try {
        writeFileSync('./bot_comando.json', JSON.stringify({ accion: 'desvincular', pendiente: true }), 'utf-8')
        res.json({ ok: true, mensaje: 'Desvinculando numero. El QR aparecera en unos segundos.' })
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: 'Error al desvincular' })
    }
})

// Citas
app.get('/api/citas', (req, res) => { res.json(todasLasCitas()) })

app.post('/api/citas/cancelar/:id', (req, res) => {
    cancelarCita(req.params.id)
    res.json({ ok: true, mensaje: 'Cita cancelada' })
})

app.post('/api/citas/bloquear', (req, res) => {
    try {
        const { dia, hora, motivo } = req.body
        if (!dia || !hora) return res.status(400).json({ ok: false, mensaje: 'Dia y hora requeridos' })
        bloquearHorario(dia, hora, motivo)
        res.json({ ok: true, mensaje: 'Horario bloqueado correctamente' })
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: 'Error al bloquear: ' + e.message })
    }
})

app.post('/api/citas/limpiar', (req, res) => {
    try {
        limpiarCitas()
        res.json({ ok: true, mensaje: 'Todas las citas eliminadas' })
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: 'Error al limpiar: ' + e.message })
    }
})

// Pedidos
app.get('/api/pedidos', (req, res) => { res.json(todosPedidos()) })

app.post('/api/pedidos/estado/:id', (req, res) => {
    try {
        actualizarEstadoPedido(req.params.id, req.body.estado)
        res.json({ ok: true, mensaje: 'Estado actualizado' })
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: 'Error al actualizar' })
    }
})

app.post('/api/pedidos/limpiar', (req, res) => {
    try {
        limpiarPedidos()
        res.json({ ok: true, mensaje: 'Todos los pedidos eliminados' })
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: 'Error al limpiar: ' + e.message })
    }
})

// Contactos
app.get('/api/contactos', (req, res) => { res.json(todosLosContactos()) })

app.post('/api/contactos/limpiar', (req, res) => {
    try {
        limpiarContactos()
        res.json({ ok: true, mensaje: 'Todos los contactos eliminados' })
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: 'Error al limpiar: ' + e.message })
    }
})

// Envio masivo
app.post('/api/envio-masivo', (req, res) => {
    try {
        const { mensaje, contactos } = req.body
        if (!mensaje) return res.status(400).json({ ok: false, mensaje: 'El mensaje no puede estar vacio' })
        writeFileSync('./envio_masivo.json', JSON.stringify({
            mensaje, pendiente: true,
            contactosSeleccionados: contactos || null,
            fecha: new Date().toISOString()
        }), 'utf-8')
        res.json({ ok: true, mensaje: 'Envio programado correctamente' })
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: 'Error al programar envio' })
    }
})

// Activar licencia
app.post('/api/licencia/activar', async (req, res) => {
    try {
        const { codigo } = req.body
        if (!codigo) return res.status(400).json({ ok: false, mensaje: 'Codigo requerido' })
        const estado = leerEstado()
        const numeroWhatsapp = estado.numero || null
        if (!numeroWhatsapp) {
            return res.json({ ok: false, mensaje: 'Primero vincula tu numero de WhatsApp en la pestana WhatsApp, luego activa la licencia.' })
        }
        const resultado = await activarLicencia(codigo, numeroWhatsapp)
        if (!resultado.valida) return res.json({ ok: false, mensaje: resultado.motivo })
        writeFileSync('./src/licencia.json', JSON.stringify({ codigo }), 'utf-8')
        writeFileSync('./bot_comando.json', JSON.stringify({ accion: 'reiniciar', pendiente: true }), 'utf-8')
        res.json({ ok: true, mensaje: 'Licencia activada y vinculada al numero +' + numeroWhatsapp + '!' })
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: 'Error al activar licencia' })
    }
})

app.listen(3001, () => {
    if (accesoActivo()) leerClave() // crea la contrasena la primera vez y la muestra aqui
    else console.log('AVISO: el panel esta SIN contrasena (puedes activarla en la pestana Seguridad).')
    console.log('Panel web disponible en http://localhost:3001')
})