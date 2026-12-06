import Link from 'next/link'
import { notFound } from 'next/navigation'
import { sql, uno, faltaMigracion } from '@/lib/db'
import { pesos, formatDia, formatDate, cobranzaLabel, cobranzaColor, formaPagoLabel } from '@/lib/utils'
import type { VentaCobranza, VentaItem, Pago, Lote } from '@/lib/types'
import { ArrowLeftIcon, ArrowDownTrayIcon, DocumentTextIcon, ExclamationTriangleIcon } from '@heroicons/react/20/solid'
import AccionesVenta from './AccionesVenta'
import { facturaParaAspel } from '../aspel'

export const dynamic = 'force-dynamic'

const EMISOR: Record<string, string> = {
  interno: 'Timbrada desde el sistema',
  aspel: 'Timbrada en Aspel',
  contalink: 'Timbrada en Contalink',
  otro: 'Timbrada en otro sistema',
}

const CANALES: Record<string, string> = {
  pos: 'Mostrador', panel: 'Panel', whatsapp: 'WhatsApp', web: 'Web',
}

export default async function VentaPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params

  const [ventaRes, itemsRes, pagosRes, facturaRes, aspelRes] = await Promise.all([
    uno<VentaCobranza>(`select * from v_ventas_cobranza where venta_id = $1::uuid`, [id]),
    sql<VentaItem>(`select * from venta_items where venta_id = $1::uuid order by posicion`, [id]),
    sql<Pago>(`select * from pagos where venta_id = $1::uuid order by fecha desc`, [id]),
    // Serie, folio y fecha de la factura se leen de la venta: la vista de
    // cobranza sólo trae el UUID.
    uno<{ factura_serie: string | null; factura_folio: string | null; facturado_en: string | null }>(
      `select factura_serie, factura_folio, facturado_en from ventas where id = $1::uuid`, [id]
    ),
    // Lo que va a la factura de Aspel ADM (punto 12).
    facturaParaAspel(id),
  ])
  const factura = facturaRes.data
  const aspel = aspelRes.data

  // Si la vista todavía no existe es que falta la migración; se distingue de
  // "la venta no existe" para no mandar un 404 engañoso.
  const errorEsquema = ventaRes.error && faltaMigracion(ventaRes.error.message)
  if (errorEsquema) {
    return (
      <div className="p-4 sm:p-6 lg:p-8">
        <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl p-4 text-base">
          {ventaRes.error?.message}
          <p className="mt-2 text-sm">
            Falta preparar la base. En esa computadora corre{' '}
              <code className="font-mono">instalacion\instalar-base.ps1</code>.
          </p>
        </div>
      </div>
    )
  }

  const venta = ventaRes.data
  if (!venta) notFound()

  const items = itemsRes.data
  const pagos = pagosRes.data

  const detalle = 'bg-white border border-gray-200 rounded-xl'
  const ligaAccion = 'inline-flex items-center justify-center text-center w-full sm:w-auto px-5 py-3 sm:p-0 bg-white sm:bg-transparent border border-gray-300 sm:border-0 rounded-lg text-base font-medium text-[#003366] hover:underline'
  const dato = (label: string, valor: React.ReactNode) => (
    <div className="min-w-0">
      <div className="text-sm font-semibold text-gray-500 uppercase tracking-wide">{label}</div>
      <div className="text-base text-gray-900 mt-0.5 break-words">{valor}</div>
    </div>
  )

  // Lo que comparten la tabla de partidas (escritorio) y los bloques (teléfono).
  // De qué lote salió: es la trazabilidad que exige farmacia (minuta 23).
  const lotesDe = (it: VentaItem) => {
    const lotes: Lote[] = Array.isArray(it.lotes) ? it.lotes : []
    return (
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 mt-1 text-sm text-gray-500">
        {lotes.length === 0 && <span>—</span>}
        {lotes.map((l, j) => (
          <span key={j} className="font-mono break-all">
            {l.lote ?? 's/l'} · {Number(l.cantidad ?? 0)} pz
            {l.caducidad && ` · cad. ${formatDia(l.caducidad)}`}
          </span>
        ))}
      </div>
    )
  }
  // La tasa quedó congelada al vender (minuta 3).
  const ivaTasa = (it: VentaItem) =>
    Number(it.tasa_iva) === 0
      ? <span className="text-emerald-700 font-medium text-sm">0%</span>
      : <span className="text-gray-700">{(Number(it.tasa_iva) * 100).toFixed(0)}%</span>

  return (
    <div className="p-4 sm:p-6 lg:p-8">
      <Link href="/ventas" className="inline-flex items-center gap-1.5 text-base text-gray-500 hover:text-gray-900 transition-colors mb-4">
        <ArrowLeftIcon className="w-4 h-4" />
        Ventas
      </Link>

      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between mb-6 sm:mb-8">
        <div className="min-w-0">
          <div className="flex items-center gap-x-3 gap-y-2 flex-wrap">
            <h1 className="text-2xl font-semibold text-gray-900 break-all">{venta.folio ?? 'Venta'}</h1>
            <span className={`text-sm font-medium px-2.5 py-1 rounded-md ${cobranzaColor(venta.estado_cobranza)}`}>
              {cobranzaLabel(venta.estado_cobranza)}
            </span>
            {venta.sucursal && (
              <span className={`text-sm font-semibold px-2.5 py-1 rounded-md ${
                venta.sucursal === 'GDL' ? 'bg-blue-50 text-blue-700' : 'bg-emerald-50 text-emerald-700'
              }`}>
                {venta.sucursal}
              </span>
            )}
          </div>
          <p className="text-base text-gray-500 mt-1">
            {formatDate(venta.fecha)} · {CANALES[venta.canal] ?? venta.canal}
            {venta.usuario && ` · ${venta.usuario}`}
          </p>
        </div>
        {/* En el teléfono el total va debajo del folio, alineado a la izquierda. */}
        <div className="sm:text-right shrink-0">
          <div className="text-2xl sm:text-3xl font-semibold text-gray-900">{pesos(venta.total)}</div>
          {Number(venta.saldo) > 0.005 && venta.estado !== 'cancelada' && (
            <div className="text-base text-red-600 font-medium mt-0.5">
              Saldo {pesos(venta.saldo)}
            </div>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_360px] gap-4 sm:gap-6 items-start">
        <div className="space-y-4 sm:space-y-6 min-w-0">
          {/* Datos de la venta */}
          <div className={`${detalle} p-4 sm:p-5 grid grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-5`}>
            {dato('Cliente', venta.cliente_id ? (
              <Link href={`/cobranza/${venta.cliente_id}`} className="text-[#003366] hover:underline font-medium">
                {venta.cliente_empresa ?? venta.cliente_nombre ?? 'Sin nombre'}
              </Link>
            ) : <span className="text-gray-400">Mostrador</span>)}
            {dato('Forma de pago', formaPagoLabel(venta.forma_pago) +
              (venta.dias_credito > 0 ? ` · ${venta.dias_credito} días` : ''))}
            {dato('Vence', venta.fecha_vencimiento
              ? <span className={venta.estado_cobranza === 'vencida' ? 'text-red-600 font-medium' : ''}>
                  {formatDia(venta.fecha_vencimiento)}
                  {venta.dias_vencida > 0 && ` · ${venta.dias_vencida} días de atraso`}
                </span>
              : <span className="text-gray-400">—</span>)}
            {/* Lo que se le prometió al cliente (minuta 5, 6). */}
            {dato('Entrega comprometida', venta.fecha_entrega
              ? formatDia(venta.fecha_entrega)
              : <span className="text-gray-400">—</span>)}
            {dato('Pagado', pesos(venta.pagado))}
            {dato('Saldo', <span className={Number(venta.saldo) > 0.005 ? 'font-semibold text-red-600' : ''}>
              {pesos(venta.saldo)}
            </span>)}
          </div>

          {/* Factura */}
          <div className={`${detalle} p-4 sm:p-5`}>
            <div className="flex items-center gap-2 mb-3">
              <DocumentTextIcon className="w-5 h-5 text-gray-400" />
              <h2 className="text-lg font-semibold text-gray-900">Factura</h2>
            </div>
            {venta.factura_uuid ? (
              <div className="grid sm:grid-cols-2 gap-5">
                {dato('Quién timbró', EMISOR[venta.factura_emisor ?? ''] ?? venta.factura_emisor)}
                {(factura?.factura_serie || factura?.factura_folio) &&
                  dato('Serie y folio', [factura.factura_serie, factura.factura_folio].filter(Boolean).join('-'))}
                {factura?.facturado_en && dato('Fecha de la factura', formatDate(factura.facturado_en))}
                {dato('Folio fiscal', <span className="font-mono text-sm break-all">{venta.factura_uuid}</span>)}
              </div>
            ) : (
              <>
                <p className="text-base text-gray-500">
                  Sin factura registrada.
                  {venta.requiere_factura && (
                    <span className="text-amber-700 font-medium"> El cliente la pidió.</span>
                  )}
                  {/* Grajes y otros facturan con su propio sistema (minuta 36). */}
                  {venta.factura_externa && (
                    <span className="block mt-1 text-sm text-gray-500">
                      Este cliente factura con {venta.factura_externa}.
                    </span>
                  )}
                </p>

                {/* Punto 12: lo que hay que poner en la factura de Aspel ADM,
                    para no recapturar. La referencia se guarda al subir el
                    XML timbrado (Registrar factura). */}
                {aspel && venta.estado !== 'cancelada' && (
                  <div className="mt-4 pt-4 border-t border-gray-100">
                    <h3 className="text-base font-semibold text-gray-900">Para facturar en Aspel</h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-3">
                      {dato('Cliente', <>
                        <span className="font-mono text-sm">{aspel.receptor_rfc || '—'}</span>
                        <span className="block">{aspel.receptor_razon || '—'}</span>
                      </>)}
                      {dato('Pago', <>
                        <span className="block">{aspel.forma_pago}</span>
                        <span className="block text-sm text-gray-600">{aspel.metodo_pago}</span>
                      </>)}
                    </div>
                    {aspel.publico_general && (
                      <p className="text-sm text-gray-500 mt-3">
                        Venta de mostrador: se factura a Público en general.
                      </p>
                    )}
                    {aspel.faltantes.length > 0 && (
                      <div className="mt-3 bg-amber-50 border border-amber-200 rounded-lg p-3 text-sm text-amber-800 space-y-1">
                        {aspel.faltantes.map(t => (
                          <p key={t} className="flex items-start gap-1.5">
                            <ExclamationTriangleIcon className="w-4 h-4 shrink-0 mt-0.5" /> {t}
                          </p>
                        ))}
                      </div>
                    )}
                    <a
                      href={`/ventas/${venta.venta_id}/aspel`}
                      className="mt-4 w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-3 border border-gray-300 text-gray-700 text-base font-medium rounded-lg hover:bg-gray-50 transition-colors"
                    >
                      <ArrowDownTrayIcon className="w-5 h-5 text-gray-400" />
                      Descargar Excel para Aspel
                    </a>
                    <p className="text-sm text-gray-500 mt-2">
                      Trae cliente, forma de pago y las partidas con lote y caducidad. Con eso se hace la factura en
                      Aspel ADM; luego sube aquí el XML timbrado en <strong>Registrar factura</strong> y la venta queda facturada.
                    </p>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Partidas */}
          <div className={`${detalle} overflow-hidden`}>
            <div className="px-4 sm:px-5 py-4 border-b border-gray-100">
              <h2 className="text-lg font-semibold text-gray-900">Partidas</h2>
            </div>

            {/* Teléfono y tablet: cada partida en un bloque; la tabla no cabe. */}
            <div className="lg:hidden divide-y divide-gray-100">
              {items.length === 0 && (
                <div className="text-center py-12 text-gray-400 text-base">Sin partidas.</div>
              )}
              {items.map(it => (
                <div key={it.id} className="px-4 sm:px-5 py-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 font-medium text-gray-900 break-words">{it.descripcion}</div>
                    <div className="shrink-0 font-semibold text-gray-900 whitespace-nowrap">{pesos(it.total)}</div>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-sm text-gray-600">
                    <span className="whitespace-nowrap">{Number(it.cantidad)} × {pesos(it.precio_unitario)}</span>
                    {Number(it.descuento_pct) > 0 && (
                      <span className="whitespace-nowrap">Desc. {Number(it.descuento_pct)}%</span>
                    )}
                    <span className="whitespace-nowrap">IVA {ivaTasa(it)}</span>
                  </div>
                  {lotesDe(it)}
                </div>
              ))}
            </div>

            <div className="hidden lg:block overflow-x-auto">
              <table className="w-full text-base min-w-[720px]">
                <thead>
                  <tr className="border-b border-gray-100 bg-gray-50/50">
                    <th className="text-left px-5 py-4 text-sm font-semibold text-gray-500 uppercase tracking-wide">Producto</th>
                    <th className="text-right px-5 py-4 text-sm font-semibold text-gray-500 uppercase tracking-wide">Cant.</th>
                    <th className="text-right px-5 py-4 text-sm font-semibold text-gray-500 uppercase tracking-wide">Precio</th>
                    <th className="text-right px-5 py-4 text-sm font-semibold text-gray-500 uppercase tracking-wide">Desc.</th>
                    <th className="text-right px-5 py-4 text-sm font-semibold text-gray-500 uppercase tracking-wide">IVA</th>
                    <th className="text-right px-5 py-4 text-sm font-semibold text-gray-500 uppercase tracking-wide">Importe</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-50">
                  {items.length === 0 && (
                    <tr><td colSpan={6} className="text-center py-20 text-gray-400 text-base">Sin partidas.</td></tr>
                  )}
                  {items.map(it => {
                    return (
                      <tr key={it.id}>
                        <td className="px-5 py-4">
                          <div className="font-medium text-gray-900">{it.descripcion}</div>
                          {lotesDe(it)}
                        </td>
                        <td className="px-5 py-4 text-right text-gray-700 whitespace-nowrap">{Number(it.cantidad)}</td>
                        <td className="px-5 py-4 text-right text-gray-700 whitespace-nowrap">{pesos(it.precio_unitario)}</td>
                        <td className="px-5 py-4 text-right text-gray-500 whitespace-nowrap">
                          {Number(it.descuento_pct) > 0 ? `${Number(it.descuento_pct)}%` : '—'}
                        </td>
                        <td className="px-5 py-4 text-right whitespace-nowrap">
                          {ivaTasa(it)}
                        </td>
                        <td className="px-5 py-4 text-right font-medium text-gray-900 whitespace-nowrap">
                          {pesos(it.total)}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <div className="px-4 sm:px-5 py-4 bg-gray-50 border-t border-gray-200">
              <div className="ml-auto max-w-xs space-y-1">
                <div className="flex justify-between text-base text-gray-600">
                  <span>Subtotal</span>
                  <span>{pesos(items.reduce((s, i) => s + Number(i.subtotal), 0))}</span>
                </div>
                <div className="flex justify-between text-base text-gray-600">
                  <span>IVA</span>
                  <span>{pesos(items.reduce((s, i) => s + Number(i.iva), 0))}</span>
                </div>
                <div className="flex justify-between text-xl font-semibold text-gray-900 pt-1">
                  <span>Total</span><span>{pesos(venta.total)}</span>
                </div>
              </div>
            </div>
          </div>

          {/* Pagos */}
          <div className={`${detalle} overflow-hidden`}>
            <div className="px-4 sm:px-5 py-4 border-b border-gray-100">
              <h2 className="text-lg font-semibold text-gray-900">Pagos</h2>
            </div>
            {pagos.length === 0 ? (
              <div className="py-12 text-center text-gray-400 text-base">Sin pagos registrados.</div>
            ) : (
              <div className="divide-y divide-gray-50">
                {pagos.map(p => (
                  <div key={p.id} className="px-4 sm:px-5 py-4 flex items-start sm:items-center justify-between gap-3 sm:gap-4">
                    <div className="min-w-0">
                      <div className="font-medium text-base text-gray-900">{pesos(p.monto)}</div>
                      <div className="text-sm text-gray-500 break-words">
                        {formatDia(p.fecha)} · {p.metodo}
                        {p.referencia && ` · ${p.referencia}`}
                        {p.usuario && ` · ${p.usuario}`}
                      </div>
                    </div>
                    {p.origen !== 'manual' && (
                      <span className="text-sm text-gray-400 shrink-0">vía {p.origen}</span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* En el teléfono son botones de ancho completo, fáciles de tocar;
              desde sm vuelven a ser ligas. */}
          <div className="flex flex-col sm:flex-row sm:flex-wrap gap-3 sm:gap-4">
            <Link
              href={`/movimientos?referencia=${venta.venta_id}`}
              className={ligaAccion}
            >
              Ver los movimientos de inventario de esta venta →
            </Link>
            {/* Reimprimir en la térmica del mostrador. */}
            <Link
              href={`/ventas/${venta.venta_id}/ticket`}
              target="_blank"
              className={ligaAccion}
            >
              Imprimir ticket →
            </Link>
          </div>
        </div>

        {/* Acciones */}
        <AccionesVenta
          ventaId={venta.venta_id}
          estado={venta.estado}
          saldo={Number(venta.saldo)}
          tieneFactura={Boolean(venta.factura_uuid)}
          tienePagos={pagos.length > 0}
          facturaExterna={venta.factura_externa}
        />
      </div>
    </div>
  )
}
