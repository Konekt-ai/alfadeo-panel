// La factura del documento que originó un movimiento (punto 5): la venta
// para las salidas por venta, la compra para las entradas de proveedor y el
// traslado para la salida y la entrada entre plazas (puntos 6 y 8).
// Se lee del documento, así que en cuanto se liga la factura, todos sus
// movimientos aparecen como facturados.
//
// Lo usan Movimientos y el historial de la ficha del producto: la misma
// consulta y el mismo pintado en los dos lados.

import { formatDia } from '@/lib/utils'
import type { Movimiento } from '@/lib/types'

export interface Facturacion {
  /**
   * De dónde viene la factura. 'xml' = se importó una factura en
   * Movimientos → Importar (su UUID quedó en el motivo). null = el
   * movimiento no viene de ningún documento (ajuste, merma, captura a mano).
   */
  fact_doc: 'venta' | 'compra' | 'traslado' | 'xml' | null
  fact_doc_id: string | null
  fact_doc_folio: string | null
  fact_uuid: string | null
  fact_serie: string | null
  fact_folio: string | null
  fact_fecha: string | null
  fact_contraparte: string | null
  fact_emisor: string | null
  /** true facturado, false no facturado, null sin indicar (traslados viejos). */
  fact_facturado: boolean | null
  /** De dónde salió y a dónde llegó la mercancía (punto 8). null = no se sabe. */
  mov_origen: string | null
  mov_destino: string | null
  /**
   * La condición que quedó registrada en el propio movimiento (puntos 8 y
   * 13): sirve para lo capturado a mano, que no tiene documento.
   */
  facturado: boolean | null
  /** Piezas facturadas que entraron (+) o salieron (-) del lote. */
  cantidad_facturada: number | null
}

export type MovimientoConFactura = Movimiento & Facturacion

/**
 * Columnas y joins para pegarle su factura a una consulta de v_movimientos
 * con alias `m`. `referencia_id` es el id del documento que originó el
 * movimiento; los uuid no se repiten entre tablas, así que no hace falta
 * fiarse del texto de `referencia_tipo`.
 */
/**
 * Si el movimiento está facturado. En venta y compra lo dice la factura
 * ligada; en un traslado, la condición con la que viajó (aunque su XML
 * todavía no se ligue). Sirve también para el filtro Facturado / No.
 */
export const CONDICION_FACTURA = `
  case when v.id  is not null then v.factura_uuid is not null
       when c.id  is not null then c.factura_uuid is not null
       when tr.id is not null then tr.facturado
       when imp.uuid is not null then true
       when m.facturado is not null then m.facturado end`

const CLIENTE = `coalesce(cl.razon_social, cl.empresa, cl.nombre, 'Público en general')`
const PROVEEDOR = `coalesce(pr.nombre, c.emisor_nombre)`

export const COLUMNAS_FACTURA = `
  case when v.id  is not null then 'venta'
       when c.id  is not null then 'compra'
       when tr.id is not null then 'traslado'
       when imp.uuid is not null then 'xml' end          as fact_doc,
  coalesce(v.id, c.id, tr.id)                            as fact_doc_id,
  coalesce(v.folio, c.folio, tr.folio)                   as fact_doc_folio,
  coalesce(v.factura_uuid::text, c.factura_uuid::text, tr.factura_uuid, imp.uuid) as fact_uuid,
  coalesce(v.factura_serie, c.factura_serie, tr.factura_serie) as fact_serie,
  coalesce(v.factura_folio, c.factura_folio, tr.factura_folio) as fact_folio,
  case when v.id is not null then v.facturado_en::text
       when c.id is not null then c.fecha::text
       else tr.factura_fecha::text end                   as fact_fecha,
  case when v.id is not null then ${CLIENTE}
       when c.id is not null then ${PROVEEDOR}
       when tr.id is not null then so.clave || ' → ' || sd.clave end as fact_contraparte,
  v.factura_emisor                                       as fact_emisor,
  ${CONDICION_FACTURA}                                   as fact_facturado,
  case when tr.id is not null then so.clave
       when m.cantidad > 0 and c.id is not null then ${PROVEEDOR}
       when m.cantidad > 0 and v.id is not null then ${CLIENTE}
       when m.cantidad < 0 then m.sucursal end           as mov_origen,
  case when tr.id is not null then sd.clave
       when m.cantidad < 0 and v.id is not null then ${CLIENTE}
       when m.cantidad < 0 and c.id is not null then ${PROVEEDOR}
       when m.cantidad > 0 then m.sucursal end           as mov_destino`

// La importación deja el UUID de la factura entre corchetes en el motivo
// (es su huella, ver ./importar). Un Excel deja otra huella, sin guiones.
export const JOINS_FACTURA = `
  left join ventas      v  on v.id  = m.referencia_id
  left join compras     c  on c.id  = m.referencia_id
  left join traslados   tr on tr.id = m.referencia_id
  left join clientes    cl on cl.id = v.cliente_id
  left join proveedores pr on pr.id = c.proveedor_id
  left join sucursales  so on so.id = tr.origen_id
  left join sucursales  sd on sd.id = tr.destino_id
  left join lateral (
    select upper(substring(m.motivo from '\\[([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})\\]')) as uuid
  ) imp on m.referencia_id is null`

/** "GDL → Hospital Ángeles": de dónde salió y a dónde llegó (punto 8). */
export const rutaMovimiento = (m: MovimientoConFactura) => {
  if (!m.mov_origen && !m.mov_destino) return <span className="text-sm text-gray-300">—</span>
  return (
    <span className="text-sm text-gray-700 break-words">
      {m.mov_origen ?? <span className="text-gray-400">—</span>}
      <span className="mx-1.5 text-gray-300">→</span>
      {m.mov_destino ?? <span className="text-gray-400">—</span>}
    </span>
  )
}

const EMISOR_FACTURA: Record<string, string> = {
  aspel: 'Aspel', interno: 'este sistema', contalink: 'Contalink', otro: 'otro sistema',
}

const fmt = (n: number) =>
  Number.isInteger(n) ? n.toLocaleString('es-MX') : n.toLocaleString('es-MX', { maximumFractionDigits: 3 })

/**
 * Cuántas de las piezas del movimiento eran facturadas (punto 13), cuando no
 * se ve ya en la etiqueta: una venta de 15 que se llevó 8 facturadas y 7
 * sin facturar, o el cambio de condición de un lote (cantidad 0).
 */
const piezasFacturadas = (m: MovimientoConFactura, etiquetaFacturado: boolean) => {
  const cf = Math.abs(Number(m.cantidad_facturada ?? 0))
  const q = Math.abs(Number(m.cantidad ?? 0))
  if (q === 0 && cf > 0) {
    return (
      <div className="text-gray-700 mt-1">
        {Number(m.cantidad_facturada) > 0 ? '+' : '−'}{fmt(cf)} pz facturadas
      </div>
    )
  }
  if (cf === 0 || (cf === q && etiquetaFacturado)) return null
  return (
    <div className="text-gray-700 mt-1">
      {cf === q
        ? `${q === 1 ? 'La pieza era facturada' : `Las ${fmt(q)} pz eran facturadas`}`
        : `${fmt(cf)} de ${fmt(q)} pz eran facturadas`}
    </div>
  )
}

// Un traslado facturado se factura en la plaza de origen: "Facturado en GDL".
const textoSi = (m: MovimientoConFactura) =>
  m.fact_doc === 'traslado' && m.mov_origen ? `Facturado en ${m.mov_origen}` : 'Facturado'

const ETIQUETA_SI = 'inline-block font-semibold px-2.5 py-1 rounded-md whitespace-nowrap bg-emerald-100 text-emerald-800'
const ETIQUETA_NO = 'inline-block font-semibold px-2.5 py-1 rounded-md whitespace-nowrap bg-amber-100 text-amber-800'

export const facturacion = (m: MovimientoConFactura) => {
  // Captura a mano, ajuste o cambio de condición: no hay documento, pero
  // la condición quedó registrada en el movimiento.
  if (!m.fact_doc) {
    const condicion = Math.abs(Number(m.cantidad ?? 0)) === 0
    if (m.facturado === null && !condicion) return <span className="text-sm text-gray-300">—</span>
    return (
      <div className="text-sm">
        {condicion ? (
          <span className="text-gray-600 font-medium">Cambio de condición</span>
        ) : (
          <span className={m.facturado ? ETIQUETA_SI : ETIQUETA_NO}>
            {m.facturado ? 'Facturado' : 'No facturado'}
          </span>
        )}
        {piezasFacturadas(m, !!m.facturado)}
        {!condicion && <div className="text-gray-500 mt-1">Captura manual</div>}
      </div>
    )
  }

  const RUTA: Record<string, string> = { venta: 'ventas', compra: 'compras', traslado: 'traslados' }
  const NOMBRE: Record<string, string> = { venta: 'Venta', compra: 'Compra', traslado: 'Traslado' }
  // Una factura importada no tiene documento propio en el panel.
  const documento = m.fact_doc === 'xml' ? (
    <span>Importada de XML</span>
  ) : (
    <a href={`/${RUTA[m.fact_doc]}/${m.fact_doc_id}`}
      className="text-[#003366] hover:underline">
      {NOMBRE[m.fact_doc]} {m.fact_doc_folio ?? ''}
    </a>
  )

  // Traslado de antes de que se pidiera indicar si viajaba facturado.
  if (m.fact_facturado === null) {
    return (
      <div className="text-sm">
        <span className="text-gray-400">Sin indicar</span>
        {piezasFacturadas(m, false)}
        <div className="text-gray-500 mt-1">{documento}</div>
      </div>
    )
  }

  // Traslado que viaja facturado, pero su XML todavía no se liga.
  if (m.fact_facturado && !m.fact_uuid) {
    return (
      <div className="text-sm">
        <span className={ETIQUETA_SI}>
          {textoSi(m)}
        </span>
        {piezasFacturadas(m, true)}
        <div className="text-gray-500 mt-1">Falta ligar la factura</div>
        <div className="text-gray-500">{documento}</div>
      </div>
    )
  }

  if (!m.fact_uuid) {
    return (
      <div className="text-sm">
        <span className={ETIQUETA_NO}>
          No facturado
        </span>
        {piezasFacturadas(m, false)}
        <div className="text-gray-500 mt-1">{documento}</div>
      </div>
    )
  }

  const folio = [m.fact_serie, m.fact_folio].filter(Boolean).join('-')
  return (
    <div className="text-sm">
      <span className={ETIQUETA_SI}>
        {textoSi(m)}
      </span>
      {piezasFacturadas(m, true)}
      <div className="text-gray-700 mt-1 break-words">
        Factura {folio || <span className="font-mono">{m.fact_uuid.slice(0, 8)}…</span>}
        {m.fact_emisor && EMISOR_FACTURA[m.fact_emisor] && (
          <span className="text-gray-500"> · {EMISOR_FACTURA[m.fact_emisor]}</span>
        )}
      </div>
      <div className="text-gray-500 break-words">
        {[m.fact_contraparte, m.fact_fecha && formatDia(m.fact_fecha.slice(0, 10))].filter(Boolean).join(' · ')}
      </div>
      <div className="text-gray-500">{documento}</div>
    </div>
  )
}
