#!/usr/bin/env node
/**
 * REEMPLAZADO: para cargar el conteo usa el panel, Inventario → Cargar
 * existencias (/inventario/cargar-existencias). Este script queda como
 * referencia de cómo se sincronizó en agosto de 2026.
 *
 * Toma el Excel de conteo físico (hoja "MEDICAMENTOS") como LA VERDAD y
 * ajusta el inventario de la base para que quede igual — pero sin pisar
 * nada a lo bruto: cada diferencia se manda por `registrar_movimiento()`,
 * el mismo camino que usa el panel, así que cada cambio queda firmado en
 * el kardex (minuta 8, 10) igual que si un operador lo hubiera tecleado
 * a mano. Nunca se hace UPDATE directo a `inventario`.
 *
 * QUÉ CUENTA COMO DIFERENCIA
 * --------------------------
 *   1. Un producto+lote que el Excel cuenta con más o menos piezas que el
 *      sistema  → un ajuste con la diferencia.
 *   2. Un producto+lote que el Excel trae y el sistema no tiene           → alta
 *      de lote nuevo (ajuste con cantidad = lo contado).
 *   3. Un lote que el sistema tiene con existencia, pero el producto SÍ
 *      aparece en el Excel y ese lote en particular NO                    → se pone en
 *      cero (el conteo físico no lo encontró).
 *
 * QUÉ NO SE TOCA (a propósito, para no arriesgar de más)
 * -------------------------------------------------------
 *   - Productos que el Excel no menciona para nada (ni por código de
 *     barras) no se tocan: puede que ese renglón se haya saltado en el
 *     conteo por error, no asumimos que están en cero.
 *   - Renglones del Excel sin código de barras, o cuyo código no matchea
 *     ningún producto activo en la base: se listan aparte para revisar a
 *     mano (puede ser producto nuevo que falta dar de alta, o un typo).
 *   - La hoja "PNC" (caducados / no conformes) no entra: es otra cosa,
 *     no inventario vendible.
 *
 * COLUMNAS: se detectan por NOMBRE de encabezado, no por posición. Así
 * sirve aunque el Excel del mes que viene traiga las columnas en otro
 * orden. Encabezados esperados (no importan mayúsculas/acentos):
 *   CODIGO DE BARRAS, MARCA, PRODUCTO, LABORATORIO, LOTE, CADUCIDAD,
 *   PIEZAS, UBICACION
 *
 * USO, parado en la raíz del proyecto (junto a package.json):
 *
 *   node scripts/sincronizar-con-excel.js --excel "C:\ruta\Inventario MAY 06.xlsx" --sucursal GDL
 *       -> sólo reporta qué ajustes haría, no toca la base.
 *
 *   node scripts/sincronizar-con-excel.js --excel "...xlsx" --sucursal GDL --aplicar
 *       -> registra de verdad los ajustes, uno por uno, cada uno con su
 *          movimiento en el kardex.
 *
 * --sucursal es obligatorio: el Excel es el conteo de UNA plaza a la vez
 * (GDL o MTY), y no hay forma de adivinar cuál nada más viendo el archivo.
 */
const { Pool } = require('pg')
const path = require('path')
const fs = require('fs')

;(function cargarEnvLocal() {
  const envPath = path.join(__dirname, '..', '.env.local')
  if (!fs.existsSync(envPath)) return
  for (const linea of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = linea.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/)
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
    }
  }
})()

// ------------------------------------------------------------- argv -----
function leerArgs(argv) {
  const args = { aplicar: false, excel: null, sucursal: null, hoja: 'MEDICAMENTOS', usuario: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--aplicar') args.aplicar = true
    else if (a === '--excel') args.excel = argv[++i]
    else if (a === '--sucursal') args.sucursal = argv[++i]
    else if (a === '--hoja') args.hoja = argv[++i]
    else if (a === '--usuario') args.usuario = argv[++i]
  }
  return args
}

// ------------------------------------------------------ utilidades -----
const tresDecimales = (n) => Math.round(n * 1000) / 1000
const quitarAcentos = (s) => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
const normEncabezado = (s) => quitarAcentos(String(s || '')).toUpperCase().trim()

// Encabezado -> campo. Se busca por "contiene", no exacto, para tolerar
// variaciones como "CODIGO DE BARRAS " o "CÓDIGO BARRAS".
const PATRONES_ENCABEZADO = [
  { campo: 'codigo_barras', prueba: (h) => h.includes('CODIGO') && h.includes('BARRA') },
  { campo: 'marca', prueba: (h) => h === 'MARCA' },
  { campo: 'producto', prueba: (h) => h === 'PRODUCTO' },
  { campo: 'laboratorio', prueba: (h) => h.includes('LABORATORIO') },
  { campo: 'lote', prueba: (h) => h === 'LOTE' },
  { campo: 'caducidad', prueba: (h) => h.includes('CADUCIDAD') },
  { campo: 'piezas', prueba: (h) => h.includes('PIEZA') },
  { campo: 'ubicacion', prueba: (h) => h.includes('UBICACION') },
]

function detectarColumnas(filas) {
  // Busca, entre las primeras filas, la que tenga pinta de encabezado real
  // (trae "CODIGO...BARRA" Y "PIEZA" en algún lado).
  for (let f = 0; f < Math.min(filas.length, 10); f++) {
    const fila = filas[f] || []
    const normalizadas = fila.map(normEncabezado)
    const tieneCodigo = normalizadas.some((h) => h.includes('CODIGO') && h.includes('BARRA'))
    const tienePiezas = normalizadas.some((h) => h.includes('PIEZA'))
    if (!tieneCodigo || !tienePiezas) continue

    const columnas = {}
    normalizadas.forEach((h, i) => {
      if (!h) return
      const match = PATRONES_ENCABEZADO.find((p) => p.prueba(h))
      if (match && !(match.campo in columnas)) columnas[match.campo] = i
    })
    return { filaEncabezado: f, columnas }
  }
  return null
}

function formatearFecha(valor) {
  if (valor === undefined || valor === null || valor === '') return null
  if (valor instanceof Date) {
    // Las fechas de Excel llegan sin zona horaria; usar los getters UTC
    // evita que se recorra un día, el mismo cuidado que ya se toma en
    // src/lib/db.ts con las columnas `date`.
    const y = valor.getUTCFullYear()
    const m = String(valor.getUTCMonth() + 1).padStart(2, '0')
    const d = String(valor.getUTCDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }
  const texto = String(valor).trim()
  return texto || null
}

function leerExcel(ruta, nombreHoja) {
  const XLSX = require('xlsx')
  const wb = XLSX.readFile(ruta, { cellDates: true })
  const hoja = wb.Sheets[nombreHoja]
  if (!hoja) {
    const disponibles = wb.SheetNames.join(', ')
    throw new Error(`El Excel no tiene una hoja "${nombreHoja}". Hojas disponibles: ${disponibles}`)
  }

  const filas = XLSX.utils.sheet_to_json(hoja, { header: 1 })
  const deteccion = detectarColumnas(filas)
  if (!deteccion) {
    throw new Error(
      `No se encontró un encabezado con columnas de "código de barras" y "piezas" en las primeras ` +
      `10 filas de "${nombreHoja}". Revisa que el Excel no haya cambiado de formato.`
    )
  }
  const { filaEncabezado, columnas } = deteccion
  const faltantes = ['codigo_barras', 'piezas'].filter((c) => !(c in columnas))
  if (faltantes.length) {
    throw new Error(`No se pudieron ubicar estas columnas en el encabezado: ${faltantes.join(', ')}`)
  }

  console.log(`Encabezado detectado en la fila ${filaEncabezado + 1}. Columnas:`)
  for (const [campo, idx] of Object.entries(columnas)) {
    console.log(`  ${campo.padEnd(14)} -> columna ${idx + 1}`)
  }
  console.log('')

  const registros = []
  for (let f = filaEncabezado + 1; f < filas.length; f++) {
    const fila = filas[f]
    if (!fila || fila.every((c) => c === undefined || c === null || c === '')) continue

    const codigo = columnas.codigo_barras !== undefined ? fila[columnas.codigo_barras] : undefined
    const piezasCrudo = columnas.piezas !== undefined ? fila[columnas.piezas] : undefined
    if (codigo === undefined || codigo === null || codigo === '') continue // renglón sin código: no cuenta

    const piezas = Number(piezasCrudo)
    registros.push({
      filaExcel: f + 1,
      codigo_barras: String(codigo).trim(),
      marca: columnas.marca !== undefined ? fila[columnas.marca] : null,
      producto: columnas.producto !== undefined ? fila[columnas.producto] : null,
      laboratorio: columnas.laboratorio !== undefined ? fila[columnas.laboratorio] : null,
      lote: columnas.lote !== undefined ? (fila[columnas.lote] ?? '').toString().trim() || null : null,
      caducidad: columnas.caducidad !== undefined ? formatearFecha(fila[columnas.caducidad]) : null,
      piezas: Number.isFinite(piezas) ? tresDecimales(piezas) : null,
      ubicacion: columnas.ubicacion !== undefined ? (fila[columnas.ubicacion] ?? '').toString().trim() || null : null,
    })
  }
  return registros
}

// --------------------------------------------------------------- main ---
async function main() {
  const args = leerArgs(process.argv.slice(2))

  if (!args.excel) {
    console.error('Falta --excel "ruta al archivo .xlsx"')
    process.exit(1)
  }
  if (!args.sucursal) {
    console.error('Falta --sucursal (por ejemplo: GDL o MTY). El Excel es el conteo de UNA plaza a la vez.')
    process.exit(1)
  }
  if (!process.env.DATABASE_URL) {
    console.error('Falta DATABASE_URL. Corre este script desde la raíz del proyecto (donde está .env.local).')
    process.exit(1)
  }

  console.log(`Leyendo "${args.excel}" (hoja "${args.hoja}")...\n`)
  const registros = leerExcel(args.excel, args.hoja)
  console.log(`Renglones con código de barras leídos: ${registros.length}\n`)

  const pool = new Pool({ connectionString: process.env.DATABASE_URL })

  // ---- sucursal --------------------------------------------------------
  const { rows: sucursales } = await pool.query(
    `select id, clave, nombre from sucursales where coalesce(activo, true)`
  )
  const sucursal = sucursales.find((s) => s.clave.toLowerCase() === args.sucursal.toLowerCase())
  if (!sucursal) {
    console.error(
      `No existe la plaza "${args.sucursal}". Plazas disponibles: ${sucursales.map((s) => s.clave).join(', ')}`
    )
    await pool.end()
    process.exit(1)
  }
  console.log(`Plaza: ${sucursal.clave} — ${sucursal.nombre}\n`)

  // ---- catálogo de productos activos, por código de barras -------------
  const { rows: productos } = await pool.query(
    `select id, nombre, codigo_barras from productos where coalesce(activo, true) and codigo_barras is not null and codigo_barras <> ''`
  )
  const porCodigo = new Map()
  for (const p of productos) {
    const clave = String(p.codigo_barras).trim()
    // Si dos productos activos comparten código de barras, es justo el tipo
    // de duplicado que ve `limpiar-duplicados.js` — se avisa y no se elige
    // ninguno, para no adivinar cuál es el bueno.
    if (porCodigo.has(clave)) {
      porCodigo.get(clave).push(p)
    } else {
      porCodigo.set(clave, [p])
    }
  }

  // ---- inventario actual de esa plaza, agrupado por producto -----------
  const { rows: lotesActuales } = await pool.query(
    `select i.id, i.producto_id, i.lote, i.ubicacion, i.caducidad, i.existencia
       from inventario i
       join productos p on p.id = i.producto_id
      where i.sucursal_id = $1::uuid and coalesce(p.activo, true)`,
    [sucursal.id]
  )
  const lotesPorProducto = new Map()
  for (const l of lotesActuales) {
    if (!lotesPorProducto.has(l.producto_id)) lotesPorProducto.set(l.producto_id, [])
    lotesPorProducto.get(l.producto_id).push(l)
  }

  // ------------------------------------------------------------ cruce ---
  const ajustes = []
  const sinMatch = []
  const conflictoCodigo = []
  const vistos = new Set() // ids de fila `inventario` que el Excel sí contó
  const productosEnExcel = new Set() // producto_id que aparecieron, aunque sea un lote

  for (const r of registros) {
    if (r.piezas === null) {
      sinMatch.push({ ...r, razon: 'la columna de piezas no es un número' })
      continue
    }
    const candidatos = porCodigo.get(r.codigo_barras)
    if (!candidatos) {
      sinMatch.push({ ...r, razon: 'código de barras no existe en productos activos' })
      continue
    }
    if (candidatos.length > 1) {
      conflictoCodigo.push({ ...r, candidatos })
      continue
    }
    const producto = candidatos[0]
    productosEnExcel.add(producto.id)

    const lotesDelProducto = lotesPorProducto.get(producto.id) || []
    const existente = lotesDelProducto.find((l) => (l.lote || '') === (r.lote || ''))
    const existenciaActual = existente ? Number(existente.existencia || 0) : 0
    const diferencia = tresDecimales(r.piezas - existenciaActual)

    if (existente) vistos.add(existente.id)

    if (diferencia !== 0) {
      ajustes.push({
        producto_id: producto.id,
        producto_nombre: producto.nombre,
        lote: r.lote,
        ubicacion: r.ubicacion,
        caducidad: r.caducidad,
        existencia_actual: existenciaActual,
        contado: r.piezas,
        diferencia,
        motivo: `Sincronización con Excel (fila ${r.filaExcel}): contadas ${r.piezas} pza`,
      })
    }
  }

  // Lotes que el sistema tiene, del mismo producto que SÍ aparece en el
  // Excel, pero ese lote puntual no se contó -> el conteo dice que ya no
  // hay, se pone en 0.
  for (const productoId of productosEnExcel) {
    const lotesDelProducto = lotesPorProducto.get(productoId) || []
    for (const l of lotesDelProducto) {
      if (vistos.has(l.id)) continue
      const existenciaActual = Number(l.existencia || 0)
      if (existenciaActual === 0) continue
      ajustes.push({
        producto_id: productoId,
        producto_nombre: (productos.find((p) => p.id === productoId) || {}).nombre || productoId,
        inventario_id: l.id,
        lote: l.lote,
        ubicacion: l.ubicacion,
        caducidad: l.caducidad,
        existencia_actual: existenciaActual,
        contado: 0,
        diferencia: tresDecimales(0 - existenciaActual),
        motivo: `Sincronización con Excel: el lote "${l.lote || 'sin lote'}" no apareció en el conteo físico`,
      })
    }
  }

  // ------------------------------------------------------------ reporte -
  console.log(`Ajustes a realizar: ${ajustes.length}`)
  console.log(`Renglones del Excel sin match en la base: ${sinMatch.length}`)
  console.log(`Códigos de barras con más de un producto activo (ambiguos, no se tocan): ${conflictoCodigo.length}\n`)

  if (ajustes.length) {
    console.log('--- Ajustes ---')
    for (const a of ajustes) {
      const signo = a.diferencia > 0 ? '+' : ''
      console.log(
        `  ${a.producto_nombre}  lote=${a.lote || 'sin lote'}  ` +
        `sistema=${a.existencia_actual} → excel=${a.contado}  (${signo}${a.diferencia})`
      )
    }
    console.log('')
  }

  if (sinMatch.length) {
    console.log('--- Sin match en la base (revisar a mano) ---')
    for (const r of sinMatch.slice(0, 50)) {
      console.log(`  fila ${r.filaExcel}: código=${r.codigo_barras}  "${r.producto || ''}"  — ${r.razon}`)
    }
    if (sinMatch.length > 50) console.log(`  ... y ${sinMatch.length - 50} más.`)
    console.log('')
  }

  if (conflictoCodigo.length) {
    console.log('--- Código de barras repetido en dos o más productos activos (revisar a mano) ---')
    for (const r of conflictoCodigo) {
      console.log(`  código=${r.codigo_barras}: ${r.candidatos.map((c) => `${c.id} "${c.nombre}"`).join('  /  ')}`)
    }
    console.log('')
  }

  if (!args.aplicar) {
    console.log(
      ajustes.length
        ? `Esto fue sólo un reporte, no se tocó la base. Para aplicar de verdad estos ${ajustes.length} ajustes:\n` +
          `  node scripts/sincronizar-con-excel.js --excel "${args.excel}" --sucursal ${sucursal.clave} --aplicar`
        : 'No hay diferencias que ajustar: la base ya coincide con el Excel.'
    )
    await pool.end()
    return
  }

  if (!ajustes.length) {
    console.log('Nada que aplicar.')
    await pool.end()
    return
  }

  console.log(`Aplicando ${ajustes.length} ajustes, uno por uno (cada uno queda en el kardex)...\n`)
  const usuario = args.usuario || `Sincronización Excel ${path.basename(args.excel)}`
  let ok = 0
  let fallidos = 0
  for (const a of ajustes) {
    try {
      await pool.query(
        `select registrar_movimiento(
                  p_producto_id     => $1::uuid,
                  p_sucursal_id     => $2::uuid,
                  p_cantidad        => $3,
                  p_tipo            => 'ajuste',
                  p_lote            => $4,
                  p_ubicacion       => $5,
                  p_caducidad       => $6::date,
                  p_motivo          => $7,
                  p_referencia_tipo => 'importacion',
                  p_usuario         => $8)`,
        [a.producto_id, sucursal.id, a.diferencia, a.lote, a.ubicacion, a.caducidad, a.motivo, usuario]
      )
      ok++
    } catch (e) {
      fallidos++
      console.error(`  FALLÓ  ${a.producto_nombre} (lote ${a.lote || 'sin lote'}): ${e.message}`)
    }
  }
  console.log(`\nListo: ${ok} ajustes aplicados, ${fallidos} fallidos.`)
  await pool.end()
}

main().catch((e) => {
  console.error('ERROR:', e.message)
  process.exit(1)
})
