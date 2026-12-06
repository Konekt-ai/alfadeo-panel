-- Punto 6: si la mercancia de un traslado viaja facturada, y su factura.
--
-- facturado: null = no se indico (traslados de antes de este cambio),
-- true = viaja facturada, false = viaja sin facturar.
-- La factura se liga con su XML (CFDI): se guardan los datos que se
-- muestran y el UUID, que no se puede repetir entre traslados.

alter table traslados
  add column if not exists facturado            boolean,
  add column if not exists factura_uuid         text,
  add column if not exists factura_serie        text,
  add column if not exists factura_folio        text,
  add column if not exists factura_fecha        timestamptz,
  add column if not exists factura_emisor_rfc   text,
  add column if not exists factura_receptor_rfc text,
  add column if not exists factura_total        numeric(14,2);

create unique index if not exists uq_traslados_factura_uuid
  on traslados (upper(factura_uuid)) where factura_uuid is not null;
