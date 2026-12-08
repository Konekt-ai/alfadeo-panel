-- Puntos 8, 11 y 13: cuantas piezas de cada lote estan facturadas.
--
-- Cada lote (renglon de inventario) guarda cuantas de sus piezas son
-- facturadas: existencia_facturada. Las demas son sin facturar. Ese numero
-- no se captura a mano: lo mueve registrar_movimiento con la condicion de
-- cada movimiento, que queda guardada en movimientos_inventario.
--
--   - Entra facturado: una compra con factura, un traslado que viaja
--     facturado, una entrada importada de XML o una entrada manual marcada
--     como facturada.
--   - Sale: una venta que pide factura (o un traslado facturado) se lleva
--     primero las piezas facturadas; una sin factura se lleva primero las
--     sin facturar. Dentro de cada grupo, el lote que caduca antes.
--     Ej.: llegan 20 facturadas, salen 12 con factura -> quedan 8.
--   - Una cancelacion regresa al lote las mismas facturadas que salieron.
--
-- Lo que ya habia antes de este cambio no tiene condicion registrada y
-- cuenta como sin facturar. Se corrige por lote con marcar_facturadas(),
-- que deja su propio movimiento (cantidad 0, solo cambia la condicion).

-- Los mensajes llevan acentos: el archivo es UTF-8.
set client_encoding = 'UTF8';

alter table inventario
  add column if not exists existencia_facturada numeric(14,3) not null default 0;

comment on column inventario.existencia_facturada is
  'Piezas del lote que estan facturadas (puntos 11 y 13). Las demas son sin facturar.';

-- facturado: la condicion del movimiento (null = no se indico).
-- cantidad_facturada: cuantas piezas facturadas entraron (+) o salieron (-).
alter table movimientos_inventario
  add column if not exists facturado          boolean,
  add column if not exists cantidad_facturada numeric(14,3) not null default 0;

comment on column movimientos_inventario.cantidad_facturada is
  'Piezas facturadas que entraron (+) o salieron (-) del lote con este movimiento.';

-- Un cambio de condicion no mueve piezas: cantidad 0, cantidad_facturada no.
alter table movimientos_inventario drop constraint if exists movimientos_inventario_cantidad_check;
alter table movimientos_inventario add constraint movimientos_inventario_cantidad_check
  check (cantidad <> 0 or cantidad_facturada <> 0);

-- Nunca mas facturadas que piezas, ni negativas: aplica tambien a lo que
-- toque inventario fuera de registrar_movimiento (fusion de duplicados,
-- existencias en cero).
create or replace function inventario_tope_facturada() returns trigger
  language plpgsql
  set search_path to 'public', 'pg_catalog'
as $$
begin
  new.existencia_facturada := least(greatest(coalesce(new.existencia_facturada, 0), 0),
                                    greatest(coalesce(new.existencia, 0), 0));
  return new;
end $$;

drop trigger if exists inventario_tope_facturada on inventario;
create trigger inventario_tope_facturada
  before insert or update on inventario
  for each row execute function inventario_tope_facturada();

-- La condicion que dice el documento del movimiento:
--   venta    -> si pide factura
--   compra   -> si trae factura
--   traslado -> si viaja facturado
create or replace function facturado_de_referencia(p_referencia_tipo text, p_referencia_id uuid)
  returns boolean
  language sql stable
  set search_path to 'public', 'pg_catalog'
as $$
  select case p_referencia_tipo
           when 'venta'    then (select requiere_factura from ventas where id = p_referencia_id)
           when 'compra'   then (select factura_uuid is not null or factura_folio is not null
                                   from compras where id = p_referencia_id)
           when 'traslado' then (select facturado from traslados where id = p_referencia_id)
         end
$$;

-- --------------------------------------------------- registrar_movimiento --
-- Igual que antes, mas dos parametros al final:
--   p_facturado          la condicion; si no se manda, la del documento.
--   p_cantidad_facturada cuantas de las piezas son facturadas (lo usa
--                        descontar_fefo, que ya hizo el reparto).
drop function if exists registrar_movimiento(uuid, uuid, numeric, text, text, text, date, numeric, text, text, uuid, text, boolean, uuid);
drop function if exists registrar_movimiento(uuid, uuid, numeric, text, text, text, date, numeric, text, text, uuid, text, boolean, uuid, boolean, numeric);

create function registrar_movimiento(
  p_producto_id uuid, p_sucursal_id uuid, p_cantidad numeric, p_tipo text,
  p_lote text default null, p_ubicacion text default null, p_caducidad date default null,
  p_costo_unitario numeric default null, p_motivo text default null,
  p_referencia_tipo text default null, p_referencia_id uuid default null,
  p_usuario text default null, p_permitir_negativo boolean default false,
  p_inventario_id uuid default null,
  p_facturado boolean default null, p_cantidad_facturada numeric default null
) returns uuid
  language plpgsql
  set search_path to 'public', 'pg_catalog'
as $$
declare
  v_inv     inventario%rowtype;
  v_antes   numeric(14,3);
  v_despues numeric(14,3);
  v_mov_id  uuid;
  v_user_id uuid;
  -- El lote se normaliza IGUAL que como se guarda, si no la busqueda
  -- falla y se crea un renglon duplicado del mismo lote.
  v_lote    text := nullif(upper(btrim(coalesce(p_lote, ''))), '');
  v_ubic    text := nullif(btrim(coalesce(p_ubicacion, '')), '');
  v_fact    boolean := coalesce(p_facturado, facturado_de_referencia(p_referencia_tipo, p_referencia_id));
  v_f_antes numeric(14,3);
  v_sin     numeric(14,3);
  v_cf      numeric(14,3);
  v_sale    numeric(14,3);
begin
  if p_cantidad is null or p_cantidad = 0 then
    raise exception 'La cantidad del movimiento no puede ser cero.';
  end if;
  if p_sucursal_id is null then
    raise exception 'Todo movimiento tiene que decir en qué plaza ocurre.';
  end if;

  select id into v_user_id from usuarios_panel
   where lower(nombre) = lower(coalesce(p_usuario, '')) limit 1;

  if p_inventario_id is not null then
    select * into v_inv from inventario where id = p_inventario_id for update;
  else
    select * into v_inv
      from inventario
     where producto_id = p_producto_id
       and sucursal_id = p_sucursal_id
       and coalesce(lote, '') = coalesce(v_lote, '')
       and coalesce(ubicacion, '') = coalesce(v_ubic, coalesce(ubicacion, ''))
     order by coalesce(ubicacion, '')
     limit 1
       for update;
  end if;

  if not found then
    if p_cantidad < 0 and not p_permitir_negativo then
      raise exception 'No hay existencia del lote % para descontar (producto %, plaza %).',
        coalesce(v_lote, 'sin lote'), p_producto_id, p_sucursal_id;
    end if;

    insert into inventario (producto_id, sucursal_id, lote, caducidad, ubicacion, existencia, costo_unitario)
    values (p_producto_id, p_sucursal_id, v_lote, p_caducidad, v_ubic, 0, p_costo_unitario)
    returning * into v_inv;
  end if;

  v_antes   := coalesce(v_inv.existencia, 0);
  v_despues := v_antes + p_cantidad;

  if v_despues < 0 and not p_permitir_negativo then
    raise exception 'Existencia insuficiente: hay % y se intentan sacar %.', v_antes, abs(p_cantidad);
  end if;

  -- Cuantas de estas piezas son facturadas (puntos 8 y 13).
  v_f_antes := least(greatest(coalesce(v_inv.existencia_facturada, 0), 0), greatest(v_antes, 0));
  if p_cantidad > 0 then
    if p_cantidad_facturada is not null then
      v_cf := least(greatest(p_cantidad_facturada, 0), p_cantidad);
    elsif p_tipo = 'devolucion' and p_referencia_id is not null then
      -- Regresan las mismas facturadas que salieron de este lote con ese
      -- documento (y que no hayan regresado ya).
      select least(greatest(-coalesce(sum(m.cantidad_facturada), 0), 0), p_cantidad)
        into v_cf
        from movimientos_inventario m
       where m.referencia_id = p_referencia_id
         and m.inventario_id = v_inv.id;
    elsif v_fact then
      v_cf := p_cantidad;
    else
      v_cf := 0;
    end if;
  else
    v_sale := -p_cantidad;
    if p_cantidad_facturada is not null then
      v_cf := -least(greatest(abs(p_cantidad_facturada), 0), v_f_antes, v_sale);
    elsif v_fact then
      -- Con factura: primero las facturadas.
      v_cf := -least(v_sale, v_f_antes);
    else
      -- Sin factura (o sin indicar): primero las sin facturar.
      v_sin := greatest(v_antes - v_f_antes, 0);
      v_cf  := -least(greatest(v_sale - v_sin, 0), v_f_antes);
    end if;
  end if;

  update inventario
     set existencia           = v_despues,
         existencia_facturada = v_f_antes + v_cf,
         caducidad            = coalesce(caducidad, p_caducidad),
         costo_unitario       = case when p_cantidad > 0 then coalesce(p_costo_unitario, costo_unitario)
                                     else costo_unitario end
   where id = v_inv.id;

  insert into movimientos_inventario (
    tipo, producto_id, inventario_id, sucursal_id, lote, caducidad, ubicacion,
    cantidad, existencia_antes, existencia_despues, costo_unitario, motivo,
    referencia_tipo, referencia_id, usuario, usuario_id,
    facturado, cantidad_facturada
  ) values (
    p_tipo, p_producto_id, v_inv.id, p_sucursal_id, v_inv.lote,
    coalesce(v_inv.caducidad, p_caducidad), v_inv.ubicacion,
    p_cantidad, v_antes, v_despues, coalesce(p_costo_unitario, v_inv.costo_unitario), p_motivo,
    p_referencia_tipo, p_referencia_id, p_usuario, v_user_id,
    v_fact, v_cf
  ) returning id into v_mov_id;

  return v_mov_id;
end $$;

comment on function registrar_movimiento(uuid, uuid, numeric, text, text, text, date, numeric, text, text, uuid, text, boolean, uuid, boolean, numeric) is
  'Única puerta al inventario. Normaliza el lote antes de buscarlo, para que capturarlo en minúsculas no cree un renglón aparte. Lleva la cuenta de las piezas facturadas del lote.';

-- --------------------------------------------------------- descontar_fefo --
-- Reparte una salida entre lotes. Con factura se lleva primero las piezas
-- facturadas de todos los lotes y luego las sin facturar; sin factura, al
-- reves. Dentro de cada grupo, el que caduca antes (FEFO). Un lote puede
-- aportar de los dos grupos: sale en UN solo movimiento.
drop function if exists descontar_fefo(uuid, uuid, numeric, text, text, text, uuid, text);
drop function if exists descontar_fefo(uuid, uuid, numeric, text, text, text, uuid, text, boolean);

create function descontar_fefo(
  p_producto_id uuid, p_sucursal_id uuid, p_cantidad numeric,
  p_tipo text default 'venta', p_motivo text default null,
  p_referencia_tipo text default null, p_referencia_id uuid default null,
  p_usuario text default null, p_facturado boolean default null
) returns jsonb
  language plpgsql
  set search_path to 'public', 'pg_catalog'
as $$
declare
  v_fact    boolean := coalesce(p_facturado, facturado_de_referencia(p_referencia_tipo, p_referencia_id));
  v_falta   numeric := p_cantidad;
  v_lotes   jsonb := '[]'::jsonb;
  v_disp    numeric;
  v_plan_f  jsonb := '{}'::jsonb;   -- inventario_id -> facturadas que salen
  v_plan_n  jsonb := '{}'::jsonb;   -- inventario_id -> sin facturar que salen
  v_pasada  int;
  v_grupo_f boolean;
  v_hay     numeric;
  v_toma    numeric;
  v_f       numeric;
  v_n       numeric;
  r         record;
begin
  if p_cantidad is null or p_cantidad <= 0 then
    raise exception 'La cantidad a descontar tiene que ser positiva.';
  end if;

  -- Se bloquean los lotes antes de repartir.
  perform 1 from inventario
    where producto_id = p_producto_id
      and sucursal_id = p_sucursal_id
      and coalesce(existencia, 0) > 0
      for update;

  select coalesce(sum(existencia), 0) into v_disp
    from inventario
   where producto_id = p_producto_id
     and sucursal_id = p_sucursal_id
     and coalesce(existencia, 0) > 0;

  if v_disp < p_cantidad then
    raise exception 'Existencia insuficiente en esta plaza: hay % y se piden %.', v_disp, p_cantidad;
  end if;

  -- Pasada 1: el grupo que va primero. Pasada 2: el otro.
  for v_pasada in 1..2 loop
    v_grupo_f := case when v_pasada = 1 then coalesce(v_fact, false) else not coalesce(v_fact, false) end;
    for r in
      select id, existencia,
             least(greatest(coalesce(existencia_facturada, 0), 0), existencia) as facturadas
        from inventario
       where producto_id = p_producto_id
         and sucursal_id = p_sucursal_id
         and coalesce(existencia, 0) > 0
       order by caducidad asc nulls last, existencia asc
    loop
      exit when v_falta <= 0;
      v_hay := case when v_grupo_f then r.facturadas else r.existencia - r.facturadas end;
      v_toma := least(v_hay, v_falta);
      continue when v_toma <= 0;
      if v_grupo_f then
        v_plan_f := v_plan_f || jsonb_build_object(r.id::text, v_toma);
      else
        v_plan_n := v_plan_n || jsonb_build_object(r.id::text, v_toma);
      end if;
      v_falta := v_falta - v_toma;
    end loop;
  end loop;

  if v_falta > 0 then
    raise exception 'No se pudo completar la salida: faltaron % piezas.', v_falta;
  end if;

  -- Un movimiento por lote, en orden FEFO.
  for r in
    select id, lote, caducidad, ubicacion, costo_unitario
      from inventario
     where producto_id = p_producto_id
       and sucursal_id = p_sucursal_id
       and coalesce(existencia, 0) > 0
     order by caducidad asc nulls last, existencia asc
  loop
    v_f := coalesce((v_plan_f->>r.id::text)::numeric, 0);
    v_n := coalesce((v_plan_n->>r.id::text)::numeric, 0);
    continue when v_f + v_n <= 0;

    perform registrar_movimiento(
      p_producto_id        => p_producto_id,
      p_sucursal_id        => p_sucursal_id,
      p_cantidad           => -(v_f + v_n),
      p_tipo               => p_tipo,
      p_lote               => r.lote,
      p_ubicacion          => r.ubicacion,
      p_caducidad          => r.caducidad,
      p_costo_unitario     => r.costo_unitario,
      p_motivo             => p_motivo,
      p_referencia_tipo    => p_referencia_tipo,
      p_referencia_id      => p_referencia_id,
      p_usuario            => p_usuario,
      p_inventario_id      => r.id,
      p_facturado          => v_fact,
      p_cantidad_facturada => v_f
    );

    v_lotes := v_lotes || jsonb_build_object(
      'lote',       r.lote,
      'caducidad',  r.caducidad,
      'ubicacion',  r.ubicacion,
      'cantidad',   v_f + v_n,
      'facturado',  v_f,
      'costo',      r.costo_unitario
    );
  end loop;

  return v_lotes;
end $$;

comment on function descontar_fefo(uuid, uuid, numeric, text, text, text, uuid, text, boolean) is
  'Descuenta una cantidad repartiéndola entre lotes, el que caduca antes primero (minuta 11, 23). Con factura salen primero las piezas facturadas; sin factura, las sin facturar (punto 13).';

-- ------------------------------------------------------ marcar_facturadas --
-- Para el inventario que ya estaba: dice cuantas piezas del lote son
-- facturadas. Deja un movimiento con cantidad 0 que solo cambia la
-- condicion, para que el kardex explique de donde salio el numero.
create or replace function marcar_facturadas(
  p_inventario_id uuid, p_facturadas numeric, p_usuario text default null
) returns uuid
  language plpgsql
  set search_path to 'public', 'pg_catalog'
as $$
declare
  v_inv     inventario%rowtype;
  v_antes   numeric(14,3);
  v_nueva   numeric(14,3);
  v_delta   numeric(14,3);
  v_user_id uuid;
  v_mov_id  uuid;
begin
  select * into v_inv from inventario where id = p_inventario_id for update;
  if not found then raise exception 'El lote no existe.'; end if;
  if p_facturadas is null or p_facturadas < 0 then
    raise exception 'Las piezas facturadas no pueden ser negativas.';
  end if;
  if p_facturadas > coalesce(v_inv.existencia, 0) then
    raise exception 'El lote tiene % piezas: no puede tener % facturadas.',
      coalesce(v_inv.existencia, 0), p_facturadas;
  end if;

  v_antes := least(greatest(coalesce(v_inv.existencia_facturada, 0), 0), greatest(coalesce(v_inv.existencia, 0), 0));
  v_nueva := p_facturadas;
  v_delta := v_nueva - v_antes;
  if v_delta = 0 then return null; end if;

  select id into v_user_id from usuarios_panel
   where lower(nombre) = lower(coalesce(p_usuario, '')) limit 1;

  update inventario set existencia_facturada = v_nueva where id = v_inv.id;

  insert into movimientos_inventario (
    tipo, producto_id, inventario_id, sucursal_id, lote, caducidad, ubicacion,
    cantidad, existencia_antes, existencia_despues, costo_unitario, motivo,
    referencia_tipo, usuario, usuario_id, facturado, cantidad_facturada
  ) values (
    'ajuste', v_inv.producto_id, v_inv.id, v_inv.sucursal_id, v_inv.lote, v_inv.caducidad, v_inv.ubicacion,
    0, coalesce(v_inv.existencia, 0), coalesce(v_inv.existencia, 0), v_inv.costo_unitario,
    'Condición de facturación: ' || trim_scale(v_nueva)::text || ' de ' ||
      trim_scale(coalesce(v_inv.existencia, 0))::text || ' piezas facturadas',
    'manual', p_usuario, v_user_id, v_delta > 0, v_delta
  ) returning id into v_mov_id;

  return v_mov_id;
end $$;

comment on function marcar_facturadas(uuid, numeric, text) is
  'Corrige cuántas piezas de un lote están facturadas (inventario anterior al punto 11). Deja su movimiento en el kardex.';

-- ------------------------------------------------------------ v_movimientos --
-- La misma vista, con la condicion de facturacion al final.
create or replace view v_movimientos as
 select m.id,
    m.created_at,
    m.tipo,
    m.cantidad,
    m.existencia_antes,
    m.existencia_despues,
    m.lote,
    m.caducidad,
    m.ubicacion,
    m.motivo,
    m.referencia_tipo,
    m.referencia_id,
    m.usuario,
    m.producto_id,
    coalesce(p.nombre_comercial, p.nombre_generico, p.nombre) as producto,
    p.nombre_generico,
    p.concentracion,
    p.presentacion,
    m.sucursal_id,
    s.clave as sucursal,
    s.nombre as sucursal_nombre,
    m.facturado,
    m.cantidad_facturada
   from movimientos_inventario m
     join productos p on p.id = m.producto_id
     left join sucursales s on s.id = m.sucursal_id;
