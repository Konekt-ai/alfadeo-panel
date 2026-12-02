#!/usr/bin/env node
/**
 * Corrige el desempate de `buscar_productos_pos`.
 *
 * EL BUG: cuando dos o más productos DISTINTOS (no duplicados, productos de
 * verdad diferentes) empatan en score de similitud con lo que se escribió
 * o escaneó, el orden se desempataba alfabéticamente por nombre — sin
 * importar si el producto tiene existencia o no. Así, "sitagliptina"
 * podía traer primero a un producto con 0 piezas y dejar más abajo al que
 * sí tenía, y como el panel agrega "el primero" al dar Enter, se colaba
 * al carrito el que no había.
 *
 * EL CAMBIO: es EXACTAMENTE la misma función que ya está en la base (se
 * verificó línea por línea contra `pg_get_functiondef`), con un solo
 * cambio: antes de desempatar por nombre, se prefiere primero el que sí
 * tiene existencia, y entre los que sí tienen, el de mayor cantidad.
 *
 *   ANTES:   order by score desc, nombre_comercial asc, nombre asc
 *   AHORA:   order by score desc, (existencia > 0) desc, existencia desc,
 *            nombre_comercial asc, nombre asc
 *
 * No toca ninguna tabla, ni borra nada: es un CREATE OR REPLACE FUNCTION,
 * aditivo e idempotente, se puede correr varias veces sin problema.
 *
 * Uso, parado en la raíz del proyecto (junto a package.json):
 *
 *   node scripts/arreglar-buscador-pos.js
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

const SQL = `
create or replace function buscar_productos_pos(
  q           text,
  p_sucursal  uuid default null,
  limite      int  default 20
)
returns table (
  producto_id        uuid,
  nombre             text,
  nombre_comercial   text,
  nombre_generico    text,
  concentracion      text,
  forma_farmaceutica text,
  presentacion       text,
  laboratorio        text,
  codigo_barras      text,
  precio_base        numeric,
  tasa_iva           numeric,
  controlado         boolean,
  existencia         numeric,
  existencia_otras   numeric,
  score              real,
  lotes              jsonb
)
language sql
stable
set search_path = public, extensions, pg_catalog
as $$
  with entrada as (
    select f_unaccent(lower(btrim(coalesce(q, '')))) as t,
           btrim(coalesce(q, ''))                    as raw
  ),
  puntuado as (
    select p.*, e.raw,
      greatest(
        case when p.codigo_barras is not null and p.codigo_barras = e.raw then 2.00::real else 0::real end,
        case when f_unaccent(lower(coalesce(p.nombre_comercial, ''))) like '%' || e.t || '%' then 1.00::real else 0::real end,
        (similarity(f_unaccent(lower(coalesce(p.nombre_comercial, ''))), e.t) * 0.95)::real,
        case when f_unaccent(lower(coalesce(p.nombre_generico, ''))) like '%' || e.t || '%' then 0.90::real else 0::real end,
        (similarity(f_unaccent(lower(coalesce(p.nombre_generico, ''))), e.t) * 0.85)::real,
        case when f_unaccent(lower(coalesce(p.nombre, ''))) like '%' || e.t || '%' then 0.80::real else 0::real end,
        (similarity(f_unaccent(lower(coalesce(p.nombre, ''))), e.t) * 0.70)::real
      ) as score
    from productos p
    cross join entrada e
    where coalesce(p.activo, true) = true
      and (length(e.t) >= 2 or p.codigo_barras = e.raw)
  ),
  -- NUEVO: se calcula la existencia AQUÍ, antes del select final, para
  -- poder usarla como desempate en el order by de abajo.
  con_existencia as (
    select b.*,
      coalesce((select sum(i.existencia) from inventario i
                 where i.producto_id = b.id
                   and (p_sucursal is null or i.sucursal_id = p_sucursal)), 0) as existencia_calc
    from puntuado b
  )
  select
    b.id, b.nombre, b.nombre_comercial, b.nombre_generico, b.concentracion,
    b.forma_farmaceutica, b.presentacion, b.laboratorio, b.codigo_barras,
    b.precio_base, coalesce(b.tasa_iva, 0), coalesce(b.controlado, false),
    b.existencia_calc as existencia,
    coalesce((select sum(i.existencia) from inventario i
               where i.producto_id = b.id
                 and p_sucursal is not null
                 and i.sucursal_id is distinct from p_sucursal), 0)          as existencia_otras,
    b.score,
    coalesce((
      select jsonb_agg(jsonb_build_object(
               'lote',       i.lote,
               'caducidad',  i.caducidad,
               'ubicacion',  i.ubicacion,
               'existencia', i.existencia,
               'sucursal',   s.clave
             ) order by i.caducidad asc nulls last)
        from inventario i
        left join sucursales s on s.id = i.sucursal_id
       where i.producto_id = b.id
         and coalesce(i.existencia, 0) > 0
         and (p_sucursal is null or i.sucursal_id = p_sucursal)
    ), '[]'::jsonb) as lotes
  from con_existencia b
  where b.score >= 0.25
  order by b.score desc, (b.existencia_calc > 0) desc, b.existencia_calc desc,
           b.nombre_comercial asc nulls last, b.nombre asc
  limit greatest(coalesce(limite, 20), 1);
$$;

comment on function buscar_productos_pos is
  'Buscador del punto de venta (minuta 20, 22). Empata por score de similitud; entre empatados, prefiere el que tiene existencia.';
`

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('Falta DATABASE_URL. Corre este script desde la raíz del proyecto (donde está .env.local).')
    process.exit(1)
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL })
  console.log('Aplicando el CREATE OR REPLACE FUNCTION...')
  await pool.query(SQL)
  console.log('Listo: buscar_productos_pos actualizada.\n')

  console.log('Prueba rápida con "sitagliptina":')
  const { rows } = await pool.query(`select * from buscar_productos_pos($1, null, 10)`, ['sitagliptina'])
  for (const r of rows) {
    console.log(`  "${r.nombre}"  existencia=${r.existencia}  score=${r.score}`)
  }
  await pool.end()
}

main().catch((e) => {
  console.error('ERROR:', e.message)
  process.exit(1)
})
