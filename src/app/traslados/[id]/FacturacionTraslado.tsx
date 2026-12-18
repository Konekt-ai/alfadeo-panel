'use client'

// Facturación del traslado en su detalle (punto 6): si la mercancía viaja
// facturada y la factura que la ampara. La condición se puede cambiar
// mientras no se reciba; la factura se puede ligar después, porque a veces
// llega cuando la mercancía ya está en camino.

import { useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { DocumentTextIcon } from '@heroicons/react/20/solid'
import { formatDia } from '@/lib/utils'
import type { EstadoTraslado } from '@/lib/types'
import { guardarFacturacionTraslado } from '../acciones'

export interface FacturaGuardada {
  uuid: string
  serie: string | null
  folio: string | null
  fecha: string | null
  emisor_rfc: string | null
  receptor_rfc: string | null
  total: number | null
}

const pesos = (n: number) => n.toLocaleString('es-MX', { style: 'currency', currency: 'MXN' })

export default function FacturacionTraslado({
  trasladoId,
  estado,
  facturado,
  factura,
  origen,
}: {
  trasladoId: string
  estado: EstadoTraslado
  facturado: boolean | null
  /** Clave de la plaza de origen: la mercancía va "facturada en GDL". */
  origen: string | null
  factura: FacturaGuardada | null
}) {
  const router = useRouter()
  const input = useRef<HTMLInputElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [guardando, startGuardar] = useTransition()

  const cancelado = estado === 'cancelado'
  // Al recibir, la mercancía entra al destino con la condición que traía.
  const puedeCambiarCondicion = estado === 'borrador' || estado === 'en_transito'

  const guardar = (datos: { facturado: boolean; xml?: string; quitarFactura?: boolean }) => {
    setError(null)
    startGuardar(async () => {
      let r = await guardarFacturacionTraslado({ trasladoId, ...datos })
      if (!r.ok && r.revisar && window.confirm(`${r.error}\n\nAceptar = ligarla de todos modos.`)) {
        r = await guardarFacturacionTraslado({ trasladoId, ...datos, aunqueNoCuadre: true })
      }
      if (!r.ok) { setError(r.error); return }
      router.refresh()
    })
  }

  const cambiarCondicion = (valor: boolean) => {
    if (valor === facturado) return
    if (!valor && factura && !window.confirm('Se va a quitar la factura ligada. ¿Continuar?')) return
    guardar({ facturado: valor })
  }

  const subir = async (archivo: File) => {
    const xml = await archivo.text()
    if (input.current) input.current.value = ''
    guardar({ facturado: true, xml })
  }

  const chip =
    facturado === true ? 'bg-emerald-100 text-emerald-800'
    : facturado === false ? 'bg-amber-100 text-amber-800'
    : 'bg-gray-100 text-gray-600'
  const textoChip = facturado === true
    ? `Facturada en ${origen ?? 'origen'}`
    : facturado === false ? 'Viaja sin facturar' : 'Sin indicar'

  return (
    <div className="bg-white border border-gray-200 rounded-xl p-4 sm:p-6 mb-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="flex items-center gap-3 flex-wrap">
          <h2 className="text-base font-semibold text-gray-900">Facturación</h2>
          <span className={`text-sm font-semibold px-2.5 py-1 rounded-md ${chip}`}>{textoChip}</span>
        </div>
        {puedeCambiarCondicion && (
          <div className="grid grid-cols-2 gap-2 sm:w-auto">
            {([true, false] as const).map(valor => (
              <button
                key={String(valor)}
                type="button"
                disabled={guardando}
                onClick={() => cambiarCondicion(valor)}
                aria-pressed={facturado === valor}
                className={`px-3 py-2 text-sm font-medium rounded-lg border transition-colors disabled:opacity-50 ${
                  facturado === valor
                    ? valor
                      ? 'bg-emerald-50 border-emerald-400 text-emerald-800'
                      : 'bg-amber-50 border-amber-400 text-amber-800'
                    : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'
                }`}
              >
                {valor ? `Facturada en ${origen ?? 'origen'}` : 'Sin facturar'}
              </button>
            ))}
          </div>
        )}
      </div>

      {facturado === null && (
        <p className="text-sm text-gray-500 mt-3">
          Este traslado se capturó antes de que se pidiera indicarlo.
          {puedeCambiarCondicion ? ' Elige arriba cómo viaja.' : ''}
        </p>
      )}

      {facturado && (
        <div className="mt-4">
          <input
            ref={input}
            type="file"
            accept=".xml"
            className="hidden"
            onChange={e => {
              const f = e.target.files?.[0]
              if (f) void subir(f)
            }}
          />
          {factura ? (
            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 bg-emerald-50/60 border border-emerald-100 rounded-lg p-4">
              <div className="flex items-start gap-3 min-w-0">
                <DocumentTextIcon className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5" />
                <div className="min-w-0 text-base text-gray-700">
                  <div className="font-semibold text-gray-900">
                    Factura {[factura.serie, factura.folio].filter(Boolean).join('-') || '—'}
                  </div>
                  <div className="text-sm text-gray-600 mt-0.5 break-words">
                    {[
                      factura.fecha && formatDia(factura.fecha.slice(0, 10)),
                      factura.total !== null && pesos(Number(factura.total)),
                      factura.emisor_rfc && factura.receptor_rfc && `${factura.emisor_rfc} → ${factura.receptor_rfc}`,
                    ].filter(Boolean).join(' · ')}
                  </div>
                  <div className="text-xs text-gray-500 mt-0.5 font-mono break-all">{factura.uuid}</div>
                </div>
              </div>
              {!cancelado && (
                <div className="flex gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={guardando}
                    onClick={() => input.current?.click()}
                    className="px-3 py-2 text-sm font-medium text-gray-700 border border-gray-300 rounded-lg hover:bg-white disabled:opacity-50"
                  >
                    Cambiar XML
                  </button>
                  <button
                    type="button"
                    disabled={guardando}
                    onClick={() => {
                      if (window.confirm('¿Quitar la factura de este traslado?')) guardar({ facturado: true, quitarFactura: true })
                    }}
                    className="px-3 py-2 text-sm font-medium text-gray-500 rounded-lg hover:text-red-600 disabled:opacity-50"
                  >
                    Quitar
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3">
              <span className="text-base text-amber-800">Sin factura ligada.</span>
              {!cancelado && (
                <button
                  type="button"
                  disabled={guardando}
                  onClick={() => input.current?.click()}
                  className="shrink-0 whitespace-nowrap inline-flex items-center justify-center px-4 py-2.5 bg-[#003366] text-white text-base font-medium rounded-lg hover:bg-[#002244] disabled:opacity-50"
                >
                  {guardando ? 'Guardando…' : 'Subir XML de la factura'}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {error && <p className="mt-3 text-sm text-red-600 break-words">{error}</p>}
    </div>
  )
}
