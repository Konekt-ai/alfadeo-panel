#!/usr/bin/env node
/**
 * Detecta y limpia productos "fantasma": duplicados que la importación de
 * Aspel creó por una diferencia de formato en el nombre (p. ej. con guión
 * y sin guión) y que se quedaron sin ningún lote. El buscador del punto de
 * venta a veces engancha al fantasma en vez del producto real, y por eso
 * dice "0 piezas" aunque sí haya existencia.
 *
 * No borra nada. Sólo pone `activo = false` en los fantasmas (0 piezas en
 * TODAS las plazas) cuando hay exactamente un "hermano" del mismo nombre
 * que sí tiene existencia — ese caso es inequívoco. Todo lo demás (grupos
 * donde ninguno o más de uno tiene existencia) se deja para revisar a mano,
 * no se toca solo.
 *
 * Uso, parado en la raíz del proyecto (junto a package.json):
 *
 *   node scripts/limpiar-duplicados.js
 *       -> sólo reporta lo que encontró, no toca la base.
 *
 *   node scripts/limpiar-duplicados.js --aplicar
 *       -> desactiva los fantasmas confirmados.
 *
 *   node scripts/limpiar-duplicados.js --excel "C:\ruta\Inventario MAY 06.xlsx"
 *       -> agrega, junto a cada fantasma, si su código de barras SÍ aparece
 *          en el conteo físico del Excel (señal de alerta para revisar antes
 *          de desactivar, por si el Excel dice que debería tener piezas).
 *          Se puede combinar con --aplicar.
 */
const { Pool } = require('pg')
const path = require('path')
const fs = require('fs')

// Script suelto, no pasa por Next: carga .env.local a mano.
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

const APLICAR = process.argv.includes('--aplicar')
const iExcel = process.argv.indexOf('--excel')
const rutaExcel = iExcel !== -1 ? process.argv[iExcel + 1] : null

const normalizar = (nombre) => (nombre || '').toLowerCase().replace(/[^a-z0-9]/g, '')

async function leerExcel(ruta) {
  const mapa = new Map() // codigo_barras (texto) -> { marca, producto, piezas }
  const XLSX = require('xlsx')
  const wb = XLSX.readFile(ruta)
  const hoja = wb.Sheets['MEDICAMENTOS']
  if (!hoja) {
    console.log('Aviso: el Excel no tiene una hoja "MEDICAMENTOS"; se sigue sin ese cruce.\n')
    return mapa
  }
  // Filas 1-3 son título / vacía / encabezado; los datos empiezan en la 4.
  const filas = XLSX.utils.sheet_to_json(hoja, { header: 1, range: 3 })
  for (const f of filas) {
    const [codigo, marca, producto, , , , piezas] = f
    if (codigo === undefined || codigo === null || codigo === '') continue
    mapa.set(String(codigo).trim(), { marca, producto, piezas })
  }
  console.log(`Excel: ${mapa.size} códigos de barras leídos de "MEDICAMENTOS".\n`)
  return mapa
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('Falta DATABASE_URL. Corre este script desde la raíz del proyecto (donde está .env.local).')
    process.exit(1)
  }

  const barcodesExcel = rutaExcel ? await leerExcel(rutaExcel) : new Map()

  const pool = new Pool({ connectionString: process.env.DATABASE_URL })

  const { rows: productos } = await pool.query(`
    select p.id, p.nombre, p.codigo_barras,
           coalesce(sum(i.existencia), 0) as existencia_total,
           count(i.id) as lotes
      from productos p
      left join inventario i on i.producto_id = p.id
     where coalesce(p.activo, true)
     group by p.id, p.nombre, p.codigo_barras
  `)

  const grupos = new Map()
  for (const p of productos) {
    const clave = normalizar(p.nombre)
    if (!grupos.has(clave)) grupos.set(clave, [])
    grupos.get(clave).push(p)
  }

  const duplicados = [...grupos.values()].filter((g) => g.length > 1)
  const aDesactivar = []
  const revisarManual = []

  for (const miembros of duplicados) {
    const conInventario = miembros.filter((m) => Number(m.existencia_total) > 0)
    const sinInventario = miembros.filter((m) => Number(m.existencia_total) === 0)

    if (conInventario.length === 1 && sinInventario.length >= 1) {
      for (const m of sinInventario) {
        aDesactivar.push({
          ...m,
          motivo: `duplicado de "${conInventario[0].nombre}" (id ${conInventario[0].id}), que sí tiene ${conInventario[0].existencia_total} piezas`,
        })
      }
    } else {
      revisarManual.push(miembros)
    }
  }

  console.log(`Grupos con nombre duplicado: ${duplicados.length}`)
  console.log(`Fantasmas detectados (candidatos a desactivar): ${aDesactivar.length}`)
  console.log(`Grupos ambiguos que necesitan revisión manual: ${revisarManual.length}\n`)

  if (aDesactivar.length) {
    console.log('--- Candidatos a desactivar (0 piezas, tienen hermano con existencia) ---')
    for (const p of aDesactivar) {
      const enExcel = barcodesExcel.get(String(p.codigo_barras || '').trim())
      const alerta = enExcel
        ? `  [OJO: su código SÍ aparece en el Excel con ${enExcel.piezas} piezas — revisar antes de desactivar]`
        : ''
      console.log(`  ${p.id}  "${p.nombre}"  (${p.lotes} lotes, 0 piezas)  →  ${p.motivo}${alerta}`)
    }
    console.log('')
  }

  if (revisarManual.length) {
    console.log('--- Grupos ambiguos (NO se tocan; revísalos a mano) ---')
    for (const miembros of revisarManual) {
      console.log(`  "${miembros[0].nombre}":`)
      for (const m of miembros) {
        console.log(`    ${m.id}  existencia=${m.existencia_total}  lotes=${m.lotes}  codigo_barras=${m.codigo_barras ?? '—'}`)
      }
    }
    console.log('')
  }

  if (!APLICAR) {
    console.log(
      aDesactivar.length
        ? `Esto fue sólo un reporte, no se tocó la base. Para desactivar de verdad los ${aDesactivar.length} fantasmas confirmados, vuelve a correr:\n  node scripts/limpiar-duplicados.js --aplicar`
        : 'No hay fantasmas claros que desactivar por ahora.'
    )
    await pool.end()
    return
  }

  if (!aDesactivar.length) {
    console.log('Nada que aplicar.')
    await pool.end()
    return
  }

  const ids = aDesactivar.map((p) => p.id)
  const r = await pool.query(`update productos set activo = false where id = any($1::uuid[])`, [ids])
  console.log(`Listo: ${r.rowCount} productos fantasma desactivados.`)
  await pool.end()
}

main().catch((e) => {
  console.error('ERROR:', e.message)
  process.exit(1)
})
