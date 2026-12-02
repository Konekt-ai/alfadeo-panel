#!/usr/bin/env node
/**
 * Diagnóstico rápido para "el POS dice 0 piezas pero en inventario sí hay".
 *
 * Corre dos cosas contra la base:
 *   1. Lo mismo que llama el punto de venta (`buscar_productos_pos`), para
 *      ver EXACTO qué le contesta a la caja cuando se escribe/escanea algo.
 *   2. Una búsqueda cruda en `productos` (activos e inactivos) por nombre o
 *      código de barras, con su existencia total, para comparar contra lo
 *      que devolvió el punto de venta y ver si hay más de un producto
 *      pareciendo el mismo.
 *
 * Uso, parado en la raíz del proyecto (junto a package.json):
 *
 *   node scripts/diagnosticar-producto.js "sitagliptina" --sucursal GDL
 *   node scripts/diagnosticar-producto.js "7501234567890" --sucursal GDL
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

const argv = process.argv.slice(2)
const texto = argv.find((a) => !a.startsWith('--'))
const iSucursal = argv.indexOf('--sucursal')
const claveSucursal = iSucursal !== -1 ? argv[iSucursal + 1] : null

async function main() {
  if (!texto) {
    console.error('Uso: node scripts/diagnosticar-producto.js "texto o código" --sucursal GDL')
    process.exit(1)
  }
  if (!process.env.DATABASE_URL) {
    console.error('Falta DATABASE_URL. Corre este script desde la raíz del proyecto (donde está .env.local).')
    process.exit(1)
  }

  const pool = new Pool({ connectionString: process.env.DATABASE_URL })

  let sucursalId = null
  if (claveSucursal) {
    const { rows } = await pool.query(`select id, clave, nombre from sucursales where lower(clave) = lower($1)`, [claveSucursal])
    if (!rows.length) {
      console.error(`No existe la plaza "${claveSucursal}".`)
      await pool.end()
      process.exit(1)
    }
    sucursalId = rows[0].id
    console.log(`Plaza: ${rows[0].clave} — ${rows[0].nombre}\n`)
  }

  // ---- 1. lo que el POS realmente contesta -----------------------------
  console.log(`=== Lo que devuelve buscar_productos_pos('${texto}') ===`)
  try {
    const { rows } = await pool.query(
      `select * from buscar_productos_pos($1, $2::uuid, $3)`,
      [texto, sucursalId, 20]
    )
    if (!rows.length) {
      console.log('  (nada)')
    } else {
      for (const r of rows) {
        console.log(
          `  id=${r.producto_id}  "${r.nombre}"  codigo_barras=${r.codigo_barras ?? '—'}  ` +
          `existencia=${r.existencia}  score=${r.score ?? '—'}`
        )
      }
    }
  } catch (e) {
    console.log(`  ERROR llamando a buscar_productos_pos: ${e.message}`)
  }
  console.log('')

  // ---- 2. búsqueda cruda, activos e inactivos ---------------------------
  console.log(`=== Todos los productos (activos e inactivos) que matchean "${texto}" ===`)
  const { rows: crudos } = await pool.query(
    `select p.id, p.nombre, p.codigo_barras, p.activo,
            coalesce(sum(i.existencia) filter (where $2::uuid is null or i.sucursal_id = $2::uuid), 0) as existencia,
            count(i.id) filter (where $2::uuid is null or i.sucursal_id = $2::uuid) as lotes
       from productos p
       left join inventario i on i.producto_id = p.id
      where p.nombre ilike '%' || $1 || '%' or p.codigo_barras ilike '%' || $1 || '%'
      group by p.id, p.nombre, p.codigo_barras, p.activo
      order by p.nombre`,
    [texto, sucursalId]
  )
  if (!crudos.length) {
    console.log('  (nada)')
  } else {
    for (const p of crudos) {
      const estado = p.activo === false ? 'INACTIVO' : 'activo'
      console.log(
        `  id=${p.id}  [${estado}]  "${p.nombre}"  codigo_barras=${p.codigo_barras ?? '—'}  ` +
        `existencia=${p.existencia}  lotes=${p.lotes}`
      )
    }
  }
  console.log('')

  await pool.end()
}

main().catch((e) => {
  console.error('ERROR:', e.message)
  process.exit(1)
})
