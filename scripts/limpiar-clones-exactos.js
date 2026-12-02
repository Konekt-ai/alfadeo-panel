#!/usr/bin/env node
/**
 * Limpia CLONES EXACTOS: productos que quedaron duplicados con el MISMO
 * nombre y el MISMO código de barras (dos filas, dos ids distintos, para
 * lo que en realidad es un solo producto). Esto es distinto de
 * limpiar-duplicados.js: ese script resuelve el caso "un hermano sí tiene
 * existencia, el otro es un fantasma con 0" — pero cuando AMBOS clones
 * tienen 0 piezas (como pasó con "SITAGLIPTINA/METFORMINA TAB 50/850 MG
 * C/56", minuta de escaneo), ese script los deja en el grupo "revisar a
 * mano" porque no puede saber cuál es el bueno.
 *
 * Aquí sí se puede decidir solo, porque no es ambigüedad de nombre — es
 * el mismo producto literal repetido. La regla:
 *
 *   1. Sólo se agrupa por (nombre normalizado, codigo_barras) IGUALES.
 *      Si el código de barras difiere entre "duplicados", este script no
 *      los toca — eso es una decisión de negocio, no de limpieza.
 *   2. Dentro del grupo, se busca cuál id tiene HISTORIA (aparece en
 *      inventario, movimientos_inventario, venta_items, cotizacion_items
 *      o solicitud_items). Ese se queda vivo; los demás se desactivan.
 *   3. Si dos o más ids tienen historia (no debería pasar, pero por si
 *      acaso), el grupo se deja para revisión manual — no se decide solo.
 *   4. Si NINGUNO tiene historia (como el caso real: 0 piezas, 0 lotes,
 *      nunca se ha vendido), se desactivan todos menos el de id menor
 *      (orden determinista) y se avisa que ese producto no tiene ninguna
 *      pieza registrada en la base todavía — desactivar el clone NO
 *      resuelve por sí solo que en el mostrador aparezca con existencia;
 *      si de verdad hay piezas físicas, hay que darlas de alta con un
 *      movimiento de entrada.
 *
 * No borra nada: sólo `activo = false`, igual que limpiar-duplicados.js.
 *
 * Uso, parado en la raíz del proyecto (junto a package.json):
 *
 *   node scripts/limpiar-clones-exactos.js
 *       -> sólo reporta, no toca la base.
 *
 *   node scripts/limpiar-clones-exactos.js --aplicar
 *       -> desactiva los clones sobrantes.
 */
const path = require('path')
const fs = require('fs')
const { Pool } = require('pg')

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
const normalizar = (nombre) => (nombre || '').toLowerCase().trim().replace(/\s+/g, ' ')

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('Falta DATABASE_URL. Corre este script desde la raíz del proyecto (donde está .env.local).')
    process.exit(1)
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL })

  const { rows: productos } = await pool.query(`
    select p.id, p.nombre, p.codigo_barras,
           coalesce(sum(i.existencia), 0) as existencia_total,
           count(i.id) as lotes
      from productos p
      left join inventario i on i.producto_id = p.id
     where coalesce(p.activo, true)
       and p.codigo_barras is not null and p.codigo_barras <> ''
     group by p.id, p.nombre, p.codigo_barras
  `)

  const grupos = new Map()
  for (const p of productos) {
    const clave = `${normalizar(p.nombre)}|${p.codigo_barras}`
    if (!grupos.has(clave)) grupos.set(clave, [])
    grupos.get(clave).push(p)
  }

  const clones = [...grupos.values()].filter((g) => g.length > 1)
  if (!clones.length) {
    console.log('No hay clones exactos (mismo nombre y mismo código de barras). Nada que hacer.')
    await pool.end()
    return
  }

  // Historia: en qué tablas aparece cada producto_id, para decidir cuál
  // conservar cuando hay más de un id repetido.
  const idsTodos = clones.flat().map((p) => p.id)
  const { rows: historia } = await pool.query(
    `select producto_id, 'inventario' as tabla from inventario where producto_id = any($1::uuid[]) and existencia > 0
     union all
     select producto_id, 'movimientos_inventario' from movimientos_inventario where producto_id = any($1::uuid[])
     union all
     select producto_id, 'venta_items' from venta_items where producto_id = any($1::uuid[])
     union all
     select producto_id, 'cotizacion_items' from cotizacion_items where producto_id = any($1::uuid[])
     union all
     select producto_id, 'solicitud_items' from solicitud_items where producto_id = any($1::uuid[])`,
    [idsTodos]
  )
  const conHistoria = new Map() // id -> Set(tablas)
  for (const h of historia) {
    if (!conHistoria.has(h.producto_id)) conHistoria.set(h.producto_id, new Set())
    conHistoria.get(h.producto_id).add(h.tabla)
  }

  const aDesactivar = []
  const revisarManual = []

  for (const miembros of clones) {
    const conVida = miembros.filter((m) => conHistoria.has(m.id))
    if (conVida.length > 1) {
      revisarManual.push({ miembros, razon: 'más de un id del grupo tiene historia (ventas, movimientos, etc.)' })
      continue
    }
    const sobrevive = conVida.length === 1
      ? conVida[0]
      : [...miembros].sort((a, b) => (a.id < b.id ? -1 : 1))[0] // ninguno tiene historia: id menor, arbitrario pero fijo

    for (const m of miembros) {
      if (m.id === sobrevive.id) continue
      aDesactivar.push({
        ...m,
        sobrevive_id: sobrevive.id,
        sinHistoriaEnNinguno: conVida.length === 0,
      })
    }
  }

  console.log(`Grupos de clones exactos (mismo nombre + mismo código): ${clones.length}`)
  console.log(`Clones sobrantes a desactivar: ${aDesactivar.length}`)
  console.log(`Grupos que necesitan revisión manual: ${revisarManual.length}\n`)

  if (aDesactivar.length) {
    console.log('--- Candidatos a desactivar (se queda vivo el id indicado) ---')
    for (const p of aDesactivar) {
      const aviso = p.sinHistoriaEnNinguno
        ? '  [ninguno de los clones tiene historia — si hay piezas físicas, hay que darlas de alta después con un movimiento de entrada]'
        : ''
      console.log(`  ${p.id}  "${p.nombre}"  codigo_barras=${p.codigo_barras}  →  se queda ${p.sobrevive_id}${aviso}`)
    }
    console.log('')
  }

  if (revisarManual.length) {
    console.log('--- Grupos ambiguos (NO se tocan; revísalos a mano) ---')
    for (const { miembros, razon } of revisarManual) {
      console.log(`  "${miembros[0].nombre}"  codigo_barras=${miembros[0].codigo_barras}  (${razon}):`)
      for (const m of miembros) {
        console.log(`    ${m.id}  existencia=${m.existencia_total}  lotes=${m.lotes}${conHistoria.has(m.id) ? '  [tiene historia: ' + [...conHistoria.get(m.id)].join(', ') + ']' : ''}`)
      }
    }
    console.log('')
  }

  if (!APLICAR) {
    console.log(
      aDesactivar.length
        ? `Esto fue sólo un reporte, no se tocó la base. Para desactivar de verdad los ${aDesactivar.length} clones sobrantes, vuelve a correr:\n  node scripts/limpiar-clones-exactos.js --aplicar`
        : 'No hay clones que se puedan resolver solos por ahora.'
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
  console.log(`Listo: ${r.rowCount} productos clon desactivados.`)
  await pool.end()
}

main().catch((e) => {
  console.error('ERROR:', e.message)
  process.exit(1)
})
