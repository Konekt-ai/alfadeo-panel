'use server'

// Traslados entre plazas (minuta 9 y 37).
//
// Guadalajara y Monterrey son empresas independientes del mismo dueño y
// MTY se surte de GDL. Hoy mover mercancía se captura dos veces: la
// salida en una plaza y la entrada en la otra.
//
// Aquí un traslado es UN documento que produce DOS movimientos: la
// salida en origen (FEFO, al enviar) y la entrada en destino con el
// MISMO lote y la misma caducidad (al recibir). Toda la lógica de
// inventario vive en los RPC `enviar_traslado` y `recibir_traslado`;
// este archivo sólo arma el documento y devuelve los errores de
// Postgres tal cual para pintarlos en pantalla.

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { sql, qx, uno, enTransaccion } from '@/lib/db'
import { usuarioActual } from '@/lib/usuario'
import type { Lote, ProductoPOS } from '@/lib/types'
import { parsearCFDI } from '../compras/cfdi'

// Los tipos van sin `export` a propósito: un archivo 'use server' sólo
// puede exportar funciones async. Se usan en las firmas de abajo, así que
// el cliente los infiere solo al llamar a la acción.

// Una línea del traslado antes de guardarla. El lote NO se elige a mano:
// lo decide `descontar_fefo` al enviar, y se guarda en traslado_items.lotes.
interface PartidaTraslado {
  producto_id: string
  cantidad: number
}

interface DatosTraslado {
  origen_id: string
  destino_id: string
  paqueteria: string
  guia: string
  fecha_estimada: string // 'YYYY-MM-DD'
  notas: string
  enviar_ahora: boolean
  partidas: PartidaTraslado[]
  /** Punto 6: ¿la mercancía viaja facturada? */
  facturado: boolean
  /** El XML de la factura, si viaja facturada y ya se tiene. */
  factura_xml?: string | null
  /** La persona confirmó una factura que no cuadra con las plazas. */
  aunque_no_cuadre?: boolean
}

type ResultadoTraslado =
  // `aviso` = el traslado sí se creó, pero el envío inmediato falló
  // (por ejemplo, existencia insuficiente). Queda en borrador.
  | { ok: true; id: string; folio: string | null; aviso?: string }
  // `revisar` = la factura no cuadra con las plazas; se puede confirmar.
  | { ok: false; error: string; revisar?: boolean }

// ------------------------------------------------------------ factura ---

const UUID_CFDI = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface FacturaTraslado {
  uuid: string
  serie: string | null
  folio: string | null
  fecha: string | null
  emisor_rfc: string | null
  receptor_rfc: string | null
  total: number
}

/**
 * Lee y valida la factura de un traslado (puntos 6 y 9). Rechaza lo que no
 * se puede ligar (sin timbre, UUID ya usado en otro documento) y pide
 * confirmar lo que se ve raro: que no la haya emitido la plaza que envía o
 * que no vaya a nombre de la que recibe.
 */
async function leerFacturaTraslado(input: {
  xml: string
  trasladoId: string | null
  origenId: string
  destinoId: string
  aunque?: boolean
}): Promise<{ factura: FacturaTraslado } | { error: string; revisar?: boolean }> {
  let cfdi
  try {
    cfdi = parsearCFDI(input.xml)
  } catch (e) {
    return { error: (e as Error).message }
  }
  if (!cfdi.uuid || !UUID_CFDI.test(cfdi.uuid)) {
    return { error: 'El XML no trae timbre fiscal: es una factura sin timbrar o un borrador. Sube el XML ya timbrado.' }
  }

  // Un UUID es una sola factura: si ya movió inventario por otro lado,
  // ligarla aquí lo contaría dos veces.
  const { data: dup, error } = await uno<{ donde: string; folio: string | null }>(
    `select 'traslado' as donde, folio from traslados
      where upper(factura_uuid) = upper($1) and ($2::uuid is null or id <> $2::uuid)
     union all
     select 'venta', folio from ventas where upper(factura_uuid::text) = upper($1)
     union all
     select 'compra', folio from compras where upper(factura_uuid::text) = upper($1)
     union all
     (select 'importacion', null from movimientos_inventario
       where motivo like '%[' || upper($1) || ']%' limit 1)
     limit 1`,
    [cfdi.uuid, input.trasladoId]
  )
  if (error) return { error: error.message }
  if (dup) {
    const donde: Record<string, string> = {
      traslado: `ya está ligada al traslado ${dup.folio ?? ''}`,
      venta: `es la factura de la venta ${dup.folio ?? ''}`,
      compra: `ya entró por la compra ${dup.folio ?? ''}`,
      importacion: 'ya se cargó en Movimientos > Importar',
    }
    return { error: `Esa factura ${donde[dup.donde] ?? 'ya se usó'}. Una factura no se liga dos veces.` }
  }

  if (!input.aunque) {
    const { data: plazas } = await sql<{ id: string; nombre: string; rfc: string | null }>(
      `select id, nombre, rfc from sucursales where id = any($1::uuid[])`,
      [[input.origenId, input.destinoId]]
    )
    const origen = plazas.find(p => p.id === input.origenId)
    const destino = plazas.find(p => p.id === input.destinoId)
    const emisor = (cfdi.emisor_rfc ?? '').toUpperCase()
    const receptor = (cfdi.receptor_rfc ?? '').toUpperCase()
    const raro: string[] = []
    if (origen?.rfc && emisor && emisor !== origen.rfc.trim().toUpperCase()) {
      raro.push(`la emitió ${cfdi.emisor_nombre ?? emisor} (RFC ${emisor}), no ${origen.nombre} (RFC ${origen.rfc})`)
    }
    if (destino?.rfc && receptor && receptor !== destino.rfc.trim().toUpperCase()) {
      raro.push(`va a nombre de ${cfdi.receptor_nombre ?? receptor} (RFC ${receptor}), no de ${destino.nombre} (RFC ${destino.rfc})`)
    }
    if (raro.length) {
      return { error: `La factura ${raro.join(' y ')}. ¿Es la factura correcta?`, revisar: true }
    }
  }

  return {
    factura: {
      uuid: cfdi.uuid.toUpperCase(),
      serie: cfdi.serie,
      folio: cfdi.folio,
      fecha: cfdi.fecha,
      emisor_rfc: cfdi.emisor_rfc,
      receptor_rfc: cfdi.receptor_rfc,
      total: Number(cfdi.total) || 0,
    },
  }
}

// La fecha del CFDI viene sin zona, en hora local (GDL y MTY, misma zona
// que CDMX).
const SET_FACTURA = `
  factura_uuid = $2, factura_serie = $3, factura_folio = $4,
  factura_fecha = coalesce($5::timestamp at time zone 'America/Mexico_City', now()),
  factura_emisor_rfc = $6, factura_receptor_rfc = $7, factura_total = $8`

const parametrosFactura = (f: FacturaTraslado) =>
  [f.uuid, f.serie, f.folio, f.fecha, f.emisor_rfc, f.receptor_rfc, f.total]

/**
 * Buscador de producto del alta. Usa el mismo RPC que el punto de venta,
 * pero amarrado a la PLAZA DE ORIGEN: la existencia y los lotes que
 * devuelve son los de la plaza que envía, que es lo único que se puede
 * trasladar (minuta 28).
 */
export async function buscarProductosTraslado(
  q: string,
  origenId: string,
): Promise<{ productos: ProductoPOS[]; error?: string }> {
  const texto = (q ?? '').trim()
  if (!origenId || texto.length < 2) return { productos: [] }

  const { data, error } = await sql<ProductoPOS>(
    `select * from buscar_productos_pos($1, $2::uuid, $3)`,
    [texto, origenId, 12]
  )

  if (error) return { productos: [], error: error.message }
  return { productos: data }
}

// Lo que el alta necesita de cada producto para pintarlo como partida.
interface ProductoEnOrigen {
  producto_id: string
  nombre: string | null
  nombre_comercial: string | null
  nombre_generico: string | null
  existencia: number
  lotes: Lote[]
}

/**
 * Para la carga desde Excel/XML (punto 7): los productos ya identificados,
 * con su existencia y sus lotes EN LA PLAZA DE ORIGEN, igual que los
 * devuelve el buscador.
 */
export async function productosParaTraslado(
  ids: string[],
  origenId: string,
): Promise<{ productos: ProductoEnOrigen[]; error?: string }> {
  const unicos = Array.from(new Set((ids ?? []).filter(Boolean)))
  if (!origenId || unicos.length === 0) return { productos: [] }

  const { data, error } = await sql<ProductoEnOrigen>(
    `select p.id as producto_id, p.nombre, p.nombre_comercial, p.nombre_generico,
            coalesce((select sum(i.existencia) from inventario i
                       where i.producto_id = p.id and i.sucursal_id = $2::uuid), 0)::float8 as existencia,
            coalesce((select jsonb_agg(jsonb_build_object(
                               'lote', i.lote, 'caducidad', i.caducidad,
                               'ubicacion', i.ubicacion, 'existencia', i.existencia)
                             order by i.caducidad asc nulls last)
                        from inventario i
                       where i.producto_id = p.id and i.sucursal_id = $2::uuid
                         and coalesce(i.existencia, 0) > 0), '[]'::jsonb) as lotes
       from productos p
      where p.id = any($1::uuid[])`,
    [unicos, origenId]
  )
  if (error) return { productos: [], error: error.message }
  return { productos: data }
}

/**
 * Alta del traslado: folio por plaza de origen, encabezado y partidas.
 * Nace en 'borrador' —todavía no mueve inventario— y sólo se descuenta
 * si el usuario pide enviarlo ya.
 */
export async function crearTraslado(datos: DatosTraslado): Promise<ResultadoTraslado> {
  const usuario = usuarioActual()

  if (!datos.origen_id || !datos.destino_id) {
    return { ok: false, error: 'Elige la plaza que envía y la que recibe.' }
  }
  // El RPC y el CHECK de la tabla también lo rechazan; se avisa antes
  // para no gastar un folio en un documento imposible.
  if (datos.origen_id === datos.destino_id) {
    return { ok: false, error: 'El origen y el destino tienen que ser plazas distintas.' }
  }

  const partidas = (datos.partidas ?? []).filter(
    p => p.producto_id && Number(p.cantidad) > 0,
  )
  if (partidas.length === 0) {
    return { ok: false, error: 'Agrega al menos una partida con cantidad mayor a cero.' }
  }
  if (typeof datos.facturado !== 'boolean') {
    return { ok: false, error: 'Indica si la mercancía viaja facturada o sin facturar.' }
  }

  let factura: FacturaTraslado | null = null
  if (datos.facturado && datos.factura_xml) {
    const r = await leerFacturaTraslado({
      xml: datos.factura_xml,
      trasladoId: null,
      origenId: datos.origen_id,
      destinoId: datos.destino_id,
      aunque: datos.aunque_no_cuadre,
    })
    if ('error' in r) return { ok: false, error: r.error, revisar: r.revisar }
    factura = r.factura
  }

  // Folio, encabezado y partidas en UNA transacción: si algo truena no
  // queda un traslado vacío con folio consumido. Antes había que borrar el
  // encabezado a mano cuando fallaban las partidas.
  let trasladoId: string
  let folioNuevo: string | null
  try {
    const r = await enTransaccion(async ejecutar => {
      // Folio consecutivo de la plaza que envía: cada empresa lleva su
      // propia serie (minuta 9).
      const [{ folio }] = await ejecutar<{ folio: string | null }>(
        `select siguiente_folio('traslado', $1::uuid) as folio`,
        [datos.origen_id]
      )

      const [cab] = await ejecutar<{ id: string; folio: string | null }>(
        `insert into traslados (folio, origen_id, destino_id, estado,
                                paqueteria, guia, fecha_estimada, usuario, notas, facturado)
         values ($1, $2::uuid, $3::uuid, 'borrador', $4, $5, $6::date, $7, $8, $9)
         returning id, folio`,
        [
          folio,
          datos.origen_id,
          datos.destino_id,
          datos.paqueteria || null,
          datos.guia?.trim() || null,
          datos.fecha_estimada || null,
          usuario,
          datos.notas?.trim() || null,
          datos.facturado,
        ]
      )

      if (factura) {
        await ejecutar(
          `update traslados set ${SET_FACTURA} where id = $1::uuid`,
          [cab.id, ...parametrosFactura(factura)]
        )
      }

      // unnest en vez de un insert por partida: un solo viaje a la base.
      await ejecutar(
        `insert into traslado_items (traslado_id, producto_id, cantidad, posicion)
         select $1::uuid, u.producto_id::uuid, u.cantidad, u.posicion
           from unnest($2::text[], $3::numeric[], $4::int[])
                as u(producto_id, cantidad, posicion)`,
        [
          cab.id,
          partidas.map(p => p.producto_id),
          partidas.map(p => Number(p.cantidad)),
          partidas.map((_, i) => i),
        ]
      )

      return cab
    })
    trasladoId = r.id
    folioNuevo = r.folio
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }

  let aviso: string | undefined
  if (datos.enviar_ahora) {
    try {
      await qx(`select enviar_traslado($1::uuid, $2)`, [trasladoId, usuario])
    } catch (e) {
      // El documento ya existe: si el envío falla se queda en borrador y
      // se puede reintentar desde el detalle.
      aviso = (e as Error).message
    }
  }

  revalidatePath('/traslados')
  revalidatePath('/inventario')

  return {
    ok: true,
    id: trasladoId,
    folio: folioNuevo,
    aviso,
  }
}

/**
 * Desde el detalle (punto 6): cambiar si viaja facturado, ligar o cambiar
 * su factura, o quitarla. Si viaja facturado o no sólo se puede cambiar
 * antes de recibirlo: al recibir, la mercancía entra al destino con esa
 * condición. La factura se puede ligar después, porque a veces llega tarde.
 */
export async function guardarFacturacionTraslado(input: {
  trasladoId: string
  facturado: boolean
  xml?: string | null
  quitarFactura?: boolean
  aunqueNoCuadre?: boolean
}): Promise<{ ok: true } | { ok: false; error: string; revisar?: boolean }> {
  const { data: t, error } = await uno<{
    estado: string
    facturado: boolean | null
    origen_id: string
    destino_id: string
  }>(
    `select estado, facturado, origen_id, destino_id from traslados where id = $1::uuid`,
    [input.trasladoId]
  )
  if (error) return { ok: false, error: error.message }
  if (!t) return { ok: false, error: 'Ese traslado ya no existe.' }
  if (t.estado === 'cancelado') return { ok: false, error: 'El traslado está cancelado.' }
  if (typeof input.facturado !== 'boolean') {
    return { ok: false, error: 'Indica si la mercancía viaja facturada o sin facturar.' }
  }
  if (t.facturado !== input.facturado && t.estado === 'recibido') {
    return {
      ok: false,
      error: 'El traslado ya se recibió: la mercancía entró con la condición que tenía. Ya no se puede cambiar.',
    }
  }

  let factura: FacturaTraslado | null = null
  if (input.facturado && input.xml) {
    const r = await leerFacturaTraslado({
      xml: input.xml,
      trasladoId: input.trasladoId,
      origenId: t.origen_id,
      destinoId: t.destino_id,
      aunque: input.aunqueNoCuadre,
    })
    if ('error' in r) return { ok: false, error: r.error, revisar: r.revisar }
    factura = r.factura
  }

  // Sin facturar no lleva factura: se limpia. Igual si se pidió quitarla.
  const limpiar = !input.facturado || input.quitarFactura
  try {
    if (factura) {
      await qx(
        `update traslados set facturado = true, ${SET_FACTURA} where id = $1::uuid`,
        [input.trasladoId, ...parametrosFactura(factura)]
      )
    } else {
      await qx(
        `update traslados
            set facturado = $2,
                factura_uuid = case when $3 then null else factura_uuid end,
                factura_serie = case when $3 then null else factura_serie end,
                factura_folio = case when $3 then null else factura_folio end,
                factura_fecha = case when $3 then null else factura_fecha end,
                factura_emisor_rfc = case when $3 then null else factura_emisor_rfc end,
                factura_receptor_rfc = case when $3 then null else factura_receptor_rfc end,
                factura_total = case when $3 then null else factura_total end
          where id = $1::uuid`,
        [input.trasladoId, input.facturado, !!limpiar]
      )
    }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }

  revalidatePath('/traslados')
  revalidatePath(`/traslados/${input.trasladoId}`)
  revalidatePath('/movimientos')
  return { ok: true }
}

/**
 * Envío: descuenta en la plaza de origen por FEFO y deja el traslado en
 * tránsito. Los lotes de los que salió quedan guardados en cada partida.
 */
export async function enviarTrasladoAccion(form: FormData): Promise<void> {
  const id = String(form.get('traslado_id') ?? '')
  if (!id) redirect('/traslados')

  let error: { message: string } | null = null
  try {
    await qx(`select enviar_traslado($1::uuid, $2)`, [id, usuarioActual()])
  } catch (e) {
    error = { message: (e as Error).message }
  }

  revalidatePath('/traslados')
  revalidatePath(`/traslados/${id}`)
  revalidatePath('/inventario')

  // El error del RPC viaja en la URL para pintarlo tal cual en el detalle.
  redirect(`/traslados/${id}${error ? `?error=${encodeURIComponent(error.message)}` : ''}`)
}

/**
 * Recepción: da entrada en la plaza de destino con el MISMO lote y la
 * misma caducidad con que salió. Éste es el punto entero de la minuta 37:
 * un solo documento, dos movimientos, sin recapturar nada.
 */
export async function recibirTrasladoAccion(form: FormData): Promise<void> {
  const id = String(form.get('traslado_id') ?? '')
  const ubicacion = String(form.get('ubicacion') ?? '').trim()
  if (!id) redirect('/traslados')

  if (!ubicacion) {
    redirect(
      `/traslados/${id}?error=${encodeURIComponent(
        'Elige en qué ubicación de destino se guarda la mercancía.',
      )}`,
    )
  }

  let error: { message: string } | null = null
  try {
    await qx(`select recibir_traslado($1::uuid, $2, $3)`, [id, usuarioActual(), ubicacion])
  } catch (e) {
    error = { message: (e as Error).message }
  }

  revalidatePath('/traslados')
  revalidatePath(`/traslados/${id}`)
  revalidatePath('/inventario')

  redirect(`/traslados/${id}${error ? `?error=${encodeURIComponent(error.message)}` : ''}`)
}

/**
 * Cancelar sólo tiene sentido en borrador: en ese estado no se ha movido
 * ni una pieza. Ya en tránsito la mercancía está fuera del almacén y el
 * ajuste tiene que hacerse a mano en el kardex.
 */
export async function cancelarTrasladoAccion(form: FormData): Promise<void> {
  const id = String(form.get('traslado_id') ?? '')
  if (!id) redirect('/traslados')

  let mensaje: string | null = null
  try {
    const filas = await qx<{ id: string }>(
      `update traslados set estado = 'cancelado'
        where id = $1::uuid and estado = 'borrador'
        returning id`,
      [id]
    )
    if (filas.length === 0) mensaje = 'Sólo se puede cancelar un traslado en borrador.'
  } catch (e) {
    mensaje = (e as Error).message
  }

  revalidatePath('/traslados')
  revalidatePath(`/traslados/${id}`)

  redirect(`/traslados/${id}${mensaje ? `?error=${encodeURIComponent(mensaje)}` : ''}`)
}
