#!/usr/bin/env node
/**
 * Imprime el CREATE OR REPLACE FUNCTION tal cual está HOY en la base, para
 * poder leerlo o mandarlo sin pelear con las comillas de PowerShell.
 *
 * Uso: node scripts/ver-funcion.js buscar_productos_pos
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

const nombre = process.argv[2]

async function main() {
  if (!nombre) {
    console.error('Uso: node scripts/ver-funcion.js nombre_de_la_funcion')
    process.exit(1)
  }
  if (!process.env.DATABASE_URL) {
    console.error('Falta DATABASE_URL.')
    process.exit(1)
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL })
  const { rows } = await pool.query(
    `select pg_get_functiondef(oid) as def
       from pg_proc
      where proname = $1`,
    [nombre]
  )
  if (!rows.length) {
    console.error(`No existe ninguna función "${nombre}".`)
  } else {
    for (const r of rows) {
      console.log(r.def)
      console.log('\n----------------------------------------\n')
    }
    const salida = path.join(__dirname, '..', `${nombre}.sql`)
    fs.writeFileSync(salida, rows.map((r) => r.def).join('\n\n'))
    console.log(`(también se guardó en ${salida})`)
  }
  await pool.end()
}

main().catch((e) => {
  console.error('ERROR:', e.message)
  process.exit(1)
})
