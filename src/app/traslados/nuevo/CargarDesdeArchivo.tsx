'use client'

// Carga de partidas del traslado desde un Excel o el XML de una factura
// (punto 7). Es la alternativa a buscar producto por producto.
//
// Lee el archivo con el mismo lector del importador de movimientos e
// identifica cada renglón con la misma regla del conteo: primero el código
// de barras, luego el nombre. Lo que se reconoce sin duda entra directo como
// partida; lo dudoso o lo que no está en el catálogo se queda abajo para que
// alguien lo elija o lo busque a mano. Nada se guarda hasta "Guardar".
//
// El lote no se toma del archivo: en un traslado lo decide el FEFO al
// enviar, igual que en la captura a mano.

import { useRef, useState } from 'react'
import { ArrowUpTrayIcon, XMarkIcon } from '@heroicons/react/20/solid'
import { nombreProducto } from '@/lib/utils'
import type { Lote } from '@/lib/types'
import { leerArchivoMov, type DatosCfdi, type FilaMov } from '../../movimientos/importar/leerArchivo'
import { evaluarProductos, type Candidato } from '../../inventario/cargar-existencias/acciones'
import { productosParaTraslado } from '../acciones'

export interface PartidaArchivo {
  producto_id: string
  descripcion: string
  cantidad: number
  existencia: number
  lotes: Lote[]
}

interface Pendiente {
  renglon: number
  hoja: string
  descripcion: string
  cantidad: number
  candidatos: Candidato[]
  nota: string | null
}

interface Resumen {
  archivo: string
  agregadas: number
  piezas: number
  conError: { renglon: number; hoja: string; error: string }[]
  repetidos: number
  conLote: boolean
  cfdi: DatosCfdi | null
}

export default function CargarDesdeArchivo({
  origenId,
  alAgregar,
  alLeerFactura,
}: {
  origenId: string
  alAgregar: (partidas: PartidaArchivo[]) => void
  /** El archivo era el XML de una factura: sus datos y el XML tal cual. */
  alLeerFactura: (cfdi: DatosCfdi, xml: string) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const [leyendo, setLeyendo] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [resumen, setResumen] = useState<Resumen | null>(null)
  const [pendientes, setPendientes] = useState<Pendiente[]>([])

  // Trae existencia y lotes en origen y los convierte en partidas. Si el
  // mismo producto viene en varios renglones, se suma.
  const comoPartidas = async (pedidos: { producto_id: string; cantidad: number }[]) => {
    const r = await productosParaTraslado(pedidos.map(p => p.producto_id), origenId)
    if (r.error) throw new Error(r.error)
    const porId = new Map(r.productos.map(p => [p.producto_id, p]))
    const suma = new Map<string, number>()
    for (const p of pedidos) suma.set(p.producto_id, (suma.get(p.producto_id) ?? 0) + p.cantidad)
    const partidas: PartidaArchivo[] = []
    suma.forEach((cantidad, id) => {
      const p = porId.get(id)
      if (!p) return
      partidas.push({
        producto_id: id,
        descripcion: nombreProducto(p),
        cantidad: Math.round(cantidad * 1000) / 1000,
        existencia: Number(p.existencia ?? 0),
        lotes: p.lotes ?? [],
      })
    })
    return partidas
  }

  const leer = async (archivo: File) => {
    setError(null)
    setResumen(null)
    setPendientes([])
    if (!origenId) {
      setError('Elige primero la plaza que envía.')
      return
    }
    setLeyendo(true)
    try {
      const leido = await leerArchivoMov(archivo, [])
      const todas = leido.hojas.flatMap(h => h.filas.map(f => ({ ...f, hoja: h.nombre })))
      if (todas.length === 0) {
        throw new Error(
          leido.tipo === 'xml'
            ? 'La factura no trae conceptos.'
            : 'No se encontró la tabla de productos. El Excel necesita al menos las columnas CANTIDAD y PRODUCTO o CODIGO DE BARRAS.',
        )
      }

      const conError = todas.filter(f => f.error).map(f => ({ renglon: f.renglon, hoja: f.hoja, error: f.error! }))
      const repetidos = todas.filter(f => !f.error && f.repetido_de !== null).length
      const validas: (FilaMov & { hoja: string })[] = todas.filter(f => !f.error && f.repetido_de === null)

      const ev = await evaluarProductos(
        validas.map((f, i) => ({ indice: i, codigo_barras: f.codigo_barras, marca: f.marca, nombre: f.nombre })),
      )
      if (ev.error) throw new Error(ev.error)

      const pedidos: { producto_id: string; cantidad: number }[] = []
      const dudosos: Pendiente[] = []
      for (const e of ev.evaluados) {
        const f = validas[e.indice]
        if (e.producto_id) {
          pedidos.push({ producto_id: e.producto_id, cantidad: f.cantidad! })
        } else {
          dudosos.push({
            renglon: f.renglon,
            hoja: f.hoja,
            descripcion: [f.marca, f.nombre].filter(Boolean).join(' ') || f.codigo_barras || '—',
            cantidad: f.cantidad!,
            candidatos: e.candidatos,
            nota: e.nota,
          })
        }
      }

      const partidas = await comoPartidas(pedidos)
      if (partidas.length) alAgregar(partidas)
      if (leido.cfdi) alLeerFactura(leido.cfdi, await archivo.text())

      setPendientes(dudosos)
      setResumen({
        archivo: archivo.name,
        agregadas: partidas.length,
        piezas: pedidos.reduce((s, p) => s + p.cantidad, 0),
        conError,
        repetidos,
        conLote: validas.some(f => f.lote),
        cfdi: leido.cfdi,
      })
    } catch (e) {
      setError((e as Error).message || 'No se pudo leer el archivo.')
    } finally {
      setLeyendo(false)
      if (input.current) input.current.value = ''
    }
  }

  const elegir = async (p: Pendiente, productoId: string) => {
    setError(null)
    try {
      const partidas = await comoPartidas([{ producto_id: productoId, cantidad: p.cantidad }])
      alAgregar(partidas)
      setPendientes(prev => prev.filter(x => x !== p))
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const descartar = (p: Pendiente) => setPendientes(prev => prev.filter(x => x !== p))

  return (
    <div className="mt-4 space-y-3">
      <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3">
        <input
          ref={input}
          type="file"
          accept=".xlsx,.xls,.csv,.xml"
          className="hidden"
          onChange={e => {
            const f = e.target.files?.[0]
            if (f) void leer(f)
          }}
        />
        <button
          type="button"
          onClick={() => input.current?.click()}
          disabled={leyendo}
          className="shrink-0 whitespace-nowrap inline-flex items-center justify-center gap-2 px-4 py-2.5 border border-gray-300 text-gray-700 text-base font-medium rounded-lg hover:bg-gray-50 transition-colors disabled:opacity-50"
        >
          <ArrowUpTrayIcon className="w-5 h-5" />
          {leyendo ? 'Leyendo…' : 'Cargar desde Excel o XML'}
        </button>
        <span className="text-sm text-gray-500">
          Un Excel con CODIGO DE BARRAS o PRODUCTO y CANTIDAD, o el XML de la factura.
        </span>
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 text-red-700 rounded-lg p-3 text-base break-words">
          {error}
        </div>
      )}

      {resumen && (
        <div className="bg-blue-50/60 border border-blue-100 rounded-lg p-4 text-base text-gray-700 space-y-1.5">
          <p>
            <strong>{resumen.archivo}</strong>: {resumen.agregadas}{' '}
            {resumen.agregadas === 1 ? 'producto agregado' : 'productos agregados'} ·{' '}
            {resumen.piezas.toLocaleString('es-MX')} piezas.
          </p>
          {resumen.cfdi && (
            <p className="text-sm text-gray-600 break-words">
              Factura {[resumen.cfdi.serie, resumen.cfdi.folio].filter(Boolean).join('-') || '—'}
              {resumen.cfdi.emisor_nombre && ` de ${resumen.cfdi.emisor_nombre}`}
              {resumen.cfdi.uuid && <> · UUID <span className="font-mono">{resumen.cfdi.uuid}</span></>}
            </p>
          )}
          {pendientes.length > 0 && (
            <p className="text-sm text-amber-800">
              {pendientes.length} {pendientes.length === 1 ? 'renglón necesita' : 'renglones necesitan'} que elijas el producto (abajo).
            </p>
          )}
          {resumen.repetidos > 0 && (
            <p className="text-sm text-gray-600">
              {resumen.repetidos} {resumen.repetidos === 1 ? 'renglón repetido se tomó' : 'renglones repetidos se tomaron'} una sola vez.
            </p>
          )}
          {resumen.conLote && (
            <p className="text-sm text-gray-600">
              El archivo trae lotes, pero en un traslado el lote lo decide el sistema al enviar: sale primero lo que caduca antes.
            </p>
          )}
          {resumen.conError.length > 0 && (
            <div className="text-sm text-red-700">
              <p>{resumen.conError.length} {resumen.conError.length === 1 ? 'renglón no se cargó' : 'renglones no se cargaron'}:</p>
              <ul className="mt-1 space-y-0.5">
                {resumen.conError.slice(0, 10).map(e => (
                  <li key={`${e.hoja}-${e.renglon}`}>Renglón {e.renglon}: {e.error}</li>
                ))}
                {resumen.conError.length > 10 && <li>… y {resumen.conError.length - 10} más.</li>}
              </ul>
            </div>
          )}
        </div>
      )}

      {pendientes.length > 0 && (
        <ul className="border border-amber-200 rounded-lg divide-y divide-amber-100 overflow-hidden">
          {pendientes.map(p => (
            <li key={`${p.hoja}-${p.renglon}`} className="px-4 py-3 bg-amber-50/50">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-semibold text-gray-900 break-words">
                    Renglón {p.renglon}: {p.descripcion}
                  </div>
                  <div className="text-sm text-gray-600 mt-0.5">
                    {p.cantidad.toLocaleString('es-MX')} {p.cantidad === 1 ? 'pieza' : 'piezas'}
                    {p.nota ? ` · ${p.nota}` : p.candidatos.length === 0 ? ' · No está en el catálogo: búscalo arriba o dalo de alta en Inventario.' : ''}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => descartar(p)}
                  className="shrink-0 inline-flex items-center gap-1 text-sm font-medium text-gray-400 hover:text-gray-600"
                >
                  <XMarkIcon className="w-4 h-4" /> Quitar
                </button>
              </div>
              {p.candidatos.length > 0 && (
                <div className="flex flex-wrap gap-2 mt-2">
                  {p.candidatos.map(c => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => void elegir(p, c.id)}
                      className="px-3 py-2 text-sm font-medium text-[#003366] bg-white border border-[#003366]/30 rounded-lg hover:bg-[#003366]/5 text-left break-words"
                    >
                      Es {c.nombre}
                      {c.score !== null ? ` (${Math.round(c.score * 100)}%)` : ''}
                      {c.codigo_barras ? ` · ${c.codigo_barras}` : ''}
                    </button>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
