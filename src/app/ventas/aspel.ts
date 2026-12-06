// Datos para facturar una venta en Aspel ADM (punto 12).
//
// El panel no timbra: la factura se hace en Aspel ADM, que ya tiene a los
// clientes con su RFC, régimen y código postal, y a los productos con su
// clave SAT. ADM no tiene API ni un formato publicado para importar
// facturas, así que el puente es este: el panel arma lo que hay que poner en
// la factura (a quién, cómo se paga, qué partidas con qué lote) para no
// recapturar, y cuando ADM entrega el XML timbrado se sube en la venta y
// queda la referencia (Registrar factura → Subir XML timbrado).
//
// Sólo servidor: lo usan la página de la venta y la descarga del Excel.

import * as XLSX from 'xlsx'
import { sql, uno } from '@/lib/db'
import type { FormaPago, Lote } from '@/lib/types'

// Público en general, como lo pide el SAT para una venta sin cliente.
const PUBLICO_GENERAL = { rfc: 'XAXX010101000', razon: 'PUBLICO EN GENERAL', regimen: '616', uso: 'S01' }

// Forma de pago del catálogo del SAT. Lo que se vende a crédito se factura
// "por definir" con método PPD; lo demás ya se cobró (PUE).
const FORMA_SAT: Record<FormaPago, string> = {
  efectivo: '01 Efectivo',
  cheque: '02 Cheque nominativo',
  transferencia: '03 Transferencia electrónica',
  tarjeta: '04 Tarjeta de crédito / 28 Tarjeta de débito',
  credito: '99 Por definir',
}

export interface PartidaAspel {
  cantidad: number
  codigo_barras: string | null
  descripcion: string
  lotes: string
  caducidades: string
  precio_unitario: number
  descuento_pct: number
  tasa_iva: number
  subtotal: number
  iva: number
  total: number
}

export interface FacturaAspel {
  venta_id: string
  folio: string | null
  fecha: string
  cancelada: boolean
  factura_uuid: string | null
  plaza: string | null
  emisor_razon: string | null
  emisor_rfc: string | null
  receptor_rfc: string
  receptor_razon: string
  receptor_regimen: string | null
  receptor_cp: string | null
  uso_cfdi: string | null
  correo: string | null
  forma_pago: string
  metodo_pago: string
  publico_general: boolean
  partidas: PartidaAspel[]
  subtotal: number
  iva: number
  total: number
  /** Lo que falta para que la factura salga bien. Vacío = lista. */
  faltantes: string[]
}

const fechaCorta = (s: string | null | undefined) => (s ? s.slice(0, 10) : '')

export async function facturaParaAspel(ventaId: string): Promise<{ data: FacturaAspel | null; error: string | null }> {
  const { data: v, error } = await uno<{
    id: string; folio: string | null; fecha: string; estado: string; forma_pago: FormaPago
    factura_uuid: string | null; total: number
    plaza: string | null; emisor_razon: string | null; emisor_rfc: string | null
    cliente_id: string | null; rfc: string | null; razon_social: string | null; empresa: string | null; nombre: string | null
    regimen_fiscal: string | null; uso_cfdi: string | null; cp_fiscal: string | null; correo_facturacion: string | null
  }>(
    `select v.id, v.folio, v.fecha::text, v.estado, v.forma_pago, v.factura_uuid::text, v.total::float8 as total,
            s.clave as plaza, s.razon_social as emisor_razon, s.rfc as emisor_rfc,
            v.cliente_id, c.rfc, c.razon_social, c.empresa, c.nombre,
            c.regimen_fiscal, c.uso_cfdi, c.cp_fiscal, c.correo_facturacion
       from ventas v
       left join sucursales s on s.id = v.sucursal_id
       left join clientes   c on c.id = v.cliente_id
      where v.id = $1::uuid`,
    [ventaId]
  )
  if (error) return { data: null, error: error.message }
  if (!v) return { data: null, error: null }

  const { data: items, error: errItems } = await sql<{
    descripcion: string; cantidad: number; precio_unitario: number; descuento_pct: number
    tasa_iva: number; subtotal: number; iva: number; total: number; lotes: Lote[] | null; codigo_barras: string | null
  }>(
    `select vi.descripcion, vi.cantidad::float8 as cantidad, vi.precio_unitario::float8 as precio_unitario,
            coalesce(vi.descuento_pct, 0)::float8 as descuento_pct, coalesce(vi.tasa_iva, 0)::float8 as tasa_iva,
            vi.subtotal::float8 as subtotal, vi.iva::float8 as iva, vi.total::float8 as total,
            vi.lotes, p.codigo_barras
       from venta_items vi
       left join productos p on p.id = vi.producto_id
      where vi.venta_id = $1::uuid
      order by vi.posicion`,
    [ventaId]
  )
  if (errItems) return { data: null, error: errItems.message }

  const partidas: PartidaAspel[] = items.map(it => {
    const lotes = Array.isArray(it.lotes) ? it.lotes : []
    return {
      cantidad: Number(it.cantidad),
      codigo_barras: it.codigo_barras,
      descripcion: it.descripcion,
      // Con cuántas piezas de cada lote, si salió de más de uno.
      lotes: lotes
        .map(l => (lotes.length > 1 ? `${l.lote ?? 's/l'} (${Number(l.cantidad ?? 0)})` : l.lote ?? ''))
        .filter(Boolean).join(', '),
      caducidades: Array.from(new Set(lotes.map(l => fechaCorta(l.caducidad)).filter(Boolean))).join(', '),
      precio_unitario: Number(it.precio_unitario),
      descuento_pct: Number(it.descuento_pct),
      tasa_iva: Number(it.tasa_iva),
      subtotal: Number(it.subtotal),
      iva: Number(it.iva),
      total: Number(it.total),
    }
  })

  const publico = !v.cliente_id
  const faltantes: string[] = []
  if (!publico && !v.rfc) faltantes.push('El cliente no tiene RFC. Captúralo en el cliente o en el punto de venta.')
  if (!publico && !v.razon_social) faltantes.push('El cliente no tiene razón social (como viene en su constancia fiscal).')
  if (partidas.length === 0) faltantes.push('La venta no tiene partidas.')

  return {
    error: null,
    data: {
      venta_id: v.id,
      folio: v.folio,
      fecha: v.fecha,
      cancelada: v.estado === 'cancelada',
      factura_uuid: v.factura_uuid,
      plaza: v.plaza,
      emisor_razon: v.emisor_razon,
      emisor_rfc: v.emisor_rfc,
      receptor_rfc: publico ? PUBLICO_GENERAL.rfc : (v.rfc ?? '').toUpperCase(),
      receptor_razon: publico ? PUBLICO_GENERAL.razon : (v.razon_social ?? v.empresa ?? v.nombre ?? ''),
      receptor_regimen: publico ? PUBLICO_GENERAL.regimen : v.regimen_fiscal,
      receptor_cp: v.cp_fiscal,
      uso_cfdi: publico ? PUBLICO_GENERAL.uso : v.uso_cfdi,
      correo: v.correo_facturacion,
      forma_pago: FORMA_SAT[v.forma_pago] ?? v.forma_pago,
      metodo_pago: v.forma_pago === 'credito' ? 'PPD Pago en parcialidades o diferido' : 'PUE Pago en una sola exhibición',
      publico_general: publico,
      partidas,
      subtotal: partidas.reduce((s, p) => s + p.subtotal, 0),
      iva: partidas.reduce((s, p) => s + p.iva, 0),
      total: Number(v.total),
      faltantes,
    },
  }
}

/**
 * El Excel: arriba los datos de la factura (uno por renglón, etiqueta y
 * valor) y abajo las partidas en tabla. Lo vacío lo completa ADM con lo que
 * ya tiene del cliente o del producto.
 */
export function excelParaAspel(f: FacturaAspel): Buffer {
  const vacio = '(lo toma Aspel del cliente)'
  const encabezado: (string | number)[][] = [
    ['DATOS PARA FACTURAR EN ASPEL ADM'],
    [],
    ['Venta', f.folio ?? ''],
    ['Fecha de la venta', fechaCorta(f.fecha)],
    ['Plaza que factura', [f.plaza, f.emisor_razon].filter(Boolean).join(' · ')],
    ['RFC emisor', f.emisor_rfc ?? ''],
    [],
    ['RFC del cliente', f.receptor_rfc],
    ['Razón social', f.receptor_razon],
    ['Régimen fiscal', f.receptor_regimen ?? vacio],
    // Público en general lleva el código postal de donde se factura.
    ['Código postal fiscal', f.receptor_cp ?? (f.publico_general ? '(el de la plaza que factura)' : vacio)],
    ['Uso del CFDI', f.uso_cfdi ?? vacio],
    ['Correo de facturación', f.correo ?? ''],
    [],
    ['Forma de pago', f.forma_pago],
    ['Método de pago', f.metodo_pago],
    ['Moneda', 'MXN'],
    [],
  ]
  const tabla: (string | number)[][] = [
    ['CANTIDAD', 'UNIDAD', 'CODIGO DE BARRAS', 'DESCRIPCION', 'LOTE', 'CADUCIDAD',
      'PRECIO UNITARIO', 'DESCUENTO %', 'IVA %', 'SUBTOTAL', 'IVA', 'TOTAL'],
    ...f.partidas.map(p => [
      p.cantidad, 'H87 Pieza', p.codigo_barras ?? '', p.descripcion, p.lotes, p.caducidades,
      p.precio_unitario, p.descuento_pct, Math.round(p.tasa_iva * 100), p.subtotal, p.iva, p.total,
    ]),
    [],
    ['', '', '', '', '', '', '', '', 'Totales', f.subtotal, f.iva, f.total],
  ]
  const hoja = XLSX.utils.aoa_to_sheet([...encabezado, ...tabla])
  hoja['!cols'] = [
    { wch: 22 }, { wch: 12 }, { wch: 16 }, { wch: 48 }, { wch: 18 }, { wch: 14 },
    { wch: 15 }, { wch: 12 }, { wch: 8 }, { wch: 12 }, { wch: 10 }, { wch: 12 },
  ]
  const libro = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(libro, hoja, 'Factura')
  return XLSX.write(libro, { type: 'buffer', bookType: 'xlsx' }) as Buffer
}
