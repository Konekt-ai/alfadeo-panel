'use client'

// Tipo de cliente: el menú de siempre (hospital, clínica, farmacia...), más
// los que ya se han escrito a mano, más "Escribir otro tipo" para uno nuevo.
// Así no se queda nadie fuera por no caber en la lista, y lo que ya se
// escribió una vez se elige en lugar de volver a teclearlo distinto.

import { useEffect, useState } from 'react'
import { TIPOS_CLIENTE } from '@/lib/types'
import { tipoClienteLabel } from '@/lib/utils'
import { tiposClienteEscritos } from '../pos/acciones'

const ESCRIBIR = '__escribir__'

export default function CampoTipoCliente({
  valor,
  alCambiar,
  className,
}: {
  valor: string
  alCambiar: (tipo: string) => void
  className: string
}) {
  const [escritos, setEscritos] = useState<string[]>([])
  // Se abre el campo de texto al elegir "Escribir otro tipo", aunque todavía
  // no se haya tecleado nada.
  const [escribiendo, setEscribiendo] = useState(false)

  useEffect(() => {
    let vivo = true
    tiposClienteEscritos().then(t => { if (vivo) setEscritos(t) }).catch(() => {})
    return () => { vivo = false }
  }, [])

  const enMenu = (TIPOS_CLIENTE as readonly string[]).includes(valor) || escritos.includes(valor)
  const mostrarTexto = escribiendo || !enMenu

  return (
    <div className="space-y-2">
      <select
        value={mostrarTexto ? ESCRIBIR : valor}
        onChange={e => {
          if (e.target.value === ESCRIBIR) {
            setEscribiendo(true)
            alCambiar('')
          } else {
            setEscribiendo(false)
            alCambiar(e.target.value)
          }
        }}
        className={className + ' bg-white'}
      >
        {TIPOS_CLIENTE.map(t => <option key={t} value={t}>{tipoClienteLabel(t)}</option>)}
        {escritos.length > 0 && (
          <optgroup label="Escritos antes">
            {escritos.map(t => <option key={t} value={t}>{t}</option>)}
          </optgroup>
        )}
        <option value={ESCRIBIR}>Escribir otro tipo…</option>
      </select>
      {mostrarTexto && (
        <input
          value={valor}
          onChange={e => alCambiar(e.target.value)}
          autoFocus
          autoComplete="off"
          maxLength={40}
          placeholder="Ej. Aseguradora, Veterinaria…"
          aria-label="Tipo de cliente"
          className={className}
        />
      )}
    </div>
  )
}
