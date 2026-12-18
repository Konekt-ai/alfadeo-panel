'use client'

// Alta de cliente desde la pantalla de Clientes, sin estar vendiendo. Es la
// misma forma del cobro (AltaRapidaCliente): avisa si ya está registrado
// por RFC, teléfono, correo o nombre, para no duplicarlo.

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { CheckCircleIcon, UserPlusIcon } from '@heroicons/react/20/solid'
import AltaRapidaCliente from '../pos/AltaRapidaCliente'

export default function NuevoCliente({ sucursalId }: { sucursalId: string | null }) {
  const router = useRouter()
  const [abierto, setAbierto] = useState(false)
  const [aviso, setAviso] = useState<string | null>(null)

  if (!abierto) {
    return (
      <div className="space-y-3">
        <button
          type="button"
          onClick={() => { setAbierto(true); setAviso(null) }}
          className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-[#003366] text-white text-base font-medium rounded-lg hover:bg-[#002244] transition-colors"
        >
          <UserPlusIcon className="w-5 h-5" />
          Nuevo cliente
        </button>
        {aviso && (
          <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl p-3 text-base flex items-start gap-2">
            <CheckCircleIcon className="w-5 h-5 shrink-0 mt-0.5" />
            {aviso}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="max-w-3xl">
      <AltaRapidaCliente
        nombreInicial=""
        sucursalId={sucursalId}
        textoGuardar="Guardar cliente"
        textoUsarExistente="Es el mismo, no crear otro"
        alCancelar={() => setAbierto(false)}
        alGuardar={(c, yaExistia) => {
          setAbierto(false)
          const nombre = c.empresa ?? c.nombre ?? 'El cliente'
          setAviso(yaExistia ? `${nombre} ya estaba registrado: no se creó otro.` : `${nombre} quedó registrado.`)
          router.refresh()
        }}
      />
    </div>
  )
}
