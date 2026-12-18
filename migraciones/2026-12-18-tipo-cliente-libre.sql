-- Tipo de cliente: ademas de las opciones del menu (hospital, clinica,
-- farmacia...), se puede escribir otro. La columna deja de ser una lista
-- cerrada (enum) y pasa a texto. Los valores que ya hay se quedan igual.
--
-- v_estado_cuenta_cliente lee clientes.tipo: se quita y se vuelve a crear
-- igual, porque Postgres no deja cambiar el tipo de una columna que una
-- vista esta usando.

set client_encoding = 'UTF8';

drop view if exists v_estado_cuenta_cliente;

alter table clientes alter column tipo drop default;
alter table clientes alter column tipo type text using tipo::text;
alter table clientes alter column tipo set default 'otro';

-- Los margenes por tipo de cliente tienen que poder apuntar a un tipo nuevo.
alter table margenes alter column tipo_cliente type text using tipo_cliente::text;

create view v_estado_cuenta_cliente as
 select c.id as cliente_id,
    c.nombre,
    c.empresa,
    c.tipo,
    c.telefono_wa,
    c.correo,
    c.dias_credito,
    c.limite_credito,
    c.portal_pagos_url,
    c.factura_externa,
    count(*) filter (where vc.estado = 'cerrada'::text) as ventas,
    coalesce(sum(vc.total) filter (where vc.estado = 'cerrada'::text), 0::numeric) as facturado,
    coalesce(sum(vc.pagado) filter (where vc.estado = 'cerrada'::text), 0::numeric) as pagado,
    coalesce(sum(vc.saldo) filter (where vc.estado = 'cerrada'::text), 0::numeric) as saldo,
    coalesce(sum(vc.saldo) filter (where vc.estado_cobranza = 'vencida'::text), 0::numeric) as saldo_vencido,
    count(*) filter (where vc.estado_cobranza = 'vencida'::text) as facturas_vencidas,
    max(vc.dias_vencida) filter (where vc.estado_cobranza = 'vencida'::text) as dias_mas_atrasado,
    max(vc.ultimo_pago) as ultimo_pago,
    max(vc.fecha) as ultima_venta
   from clientes c
     left join v_ventas_cobranza vc on vc.cliente_id = c.id
  group by c.id;

comment on view v_estado_cuenta_cliente is
  'Adeudos, pagos realizados y pendientes por cliente (minuta 30).';
