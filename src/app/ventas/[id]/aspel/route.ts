// Descarga el Excel con los datos para facturar la venta en Aspel ADM
// (punto 12). Ver ../../aspel.ts.

import { NextResponse } from 'next/server'
import { facturaParaAspel, excelParaAspel } from '../../aspel'

export const dynamic = 'force-dynamic'

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> | { id: string } }) {
  const { id } = await params
  if (!/^[0-9a-f-]{36}$/i.test(id)) return new NextResponse('Venta no válida.', { status: 400 })

  const { data, error } = await facturaParaAspel(id)
  if (error) return new NextResponse(`No se pudo leer la venta: ${error}`, { status: 500 })
  if (!data) return new NextResponse('La venta no existe.', { status: 404 })
  if (data.cancelada) return new NextResponse('La venta está cancelada: no se factura.', { status: 409 })

  const nombre = `factura-aspel-${(data.folio ?? 'venta').replace(/[^A-Za-z0-9_-]/g, '')}.xlsx`
  return new NextResponse(new Uint8Array(excelParaAspel(data)), {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${nombre}"`,
      'Cache-Control': 'no-store',
    },
  })
}
