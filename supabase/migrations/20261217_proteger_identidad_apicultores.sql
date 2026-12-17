BEGIN;

LOCK TABLE public.apicultores IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE IF NOT EXISTS public.respaldo_apicultores_padron_20261217 AS TABLE public.apicultores;
ALTER TABLE public.respaldo_apicultores_padron_20261217 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.respaldo_apicultores_padron_20261217 FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
  tipo_identificador text;
BEGIN
  SELECT format_type(atttypid, atttypmod) INTO tipo_identificador
  FROM pg_attribute
  WHERE attrelid = 'public.apicultores'::regclass AND attname = 'uuid' AND NOT attisdropped;
  IF tipo_identificador NOT IN ('uuid', 'text') AND tipo_identificador NOT LIKE 'character varying%' THEN
    RAISE EXCEPTION 'Tipo de identificador no compatible: %', tipo_identificador;
  END IF;
  EXECUTE format('ALTER TABLE public.apicultores ADD COLUMN IF NOT EXISTS duplicado_de %s REFERENCES public.apicultores(uuid)', tipo_identificador);
  IF tipo_identificador = 'uuid' THEN
    ALTER TABLE public.apicultores ALTER COLUMN uuid SET DEFAULT gen_random_uuid();
  ELSE
    ALTER TABLE public.apicultores ALTER COLUMN uuid SET DEFAULT gen_random_uuid()::text;
  END IF;
END;
$$;

ALTER TABLE public.apicultores
  ADD COLUMN IF NOT EXISTS alta_confirmada boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS baja_confirmada boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS edicion_confirmada boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.apicultores
    WHERE coalesce(regexp_replace(rut, '[^0-9kK]', '', 'g'), '') <> ''
    GROUP BY upper(regexp_replace(rut, '[^0-9kK]', '', 'g'))
    HAVING count(DISTINCT cofinanciamiento) > 1
  ) THEN
    RAISE EXCEPTION 'Existen estados de cofinanciamiento contradictorios para un mismo RUT. Se cancela la migración sin modificar datos; requieren revisión explícita.';
  END IF;
END;
$$;

WITH identidades AS (
  SELECT uuid,
    first_value(uuid) OVER (
      PARTITION BY upper(regexp_replace(rut, '[^0-9kK]', '', 'g'))
      ORDER BY created_at NULLS LAST, uuid
    ) AS principal
  FROM public.apicultores
  WHERE coalesce(regexp_replace(rut, '[^0-9kK]', '', 'g'), '') <> ''
)
UPDATE public.apicultores a
SET duplicado_de = i.principal
FROM identidades i
WHERE a.uuid = i.uuid AND i.uuid <> i.principal AND a.duplicado_de IS NULL;

UPDATE public.apicultores SET alta_confirmada = true WHERE alta_confirmada = false;

CREATE UNIQUE INDEX IF NOT EXISTS apicultores_padron_rut_unico
ON public.apicultores ((upper(regexp_replace(rut, '[^0-9kK]', '', 'g'))))
WHERE duplicado_de IS NULL AND deleted_at IS NULL
  AND coalesce(regexp_replace(rut, '[^0-9kK]', '', 'g'), '') <> '';

CREATE OR REPLACE VIEW public.apicultores_padron WITH (security_invoker = true) AS
SELECT p.*,
  coalesce(p.cofinanciamiento, (
    SELECT CASE WHEN count(DISTINCT h.cofinanciamiento) = 1 THEN min(h.cofinanciamiento) END
    FROM public.apicultores h
    WHERE h.duplicado_de = p.uuid AND h.cofinanciamiento IS NOT NULL
  )) AS cofinanciamiento_efectivo,
  (SELECT count(*) FROM public.apicultores h WHERE h.duplicado_de = p.uuid) AS fichas_historicas
FROM public.apicultores p
WHERE p.duplicado_de IS NULL AND p.deleted_at IS NULL;

GRANT SELECT ON public.apicultores_padron TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.proteger_identidad_apicultor()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  existente public.apicultores%ROWTYPE;
  clave_rut text;
  clave_nombre text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'El borrado físico está bloqueado. Use una baja manual confirmada, conservando la ficha original.' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.uuid IS DISTINCT FROM OLD.uuid THEN
    RAISE EXCEPTION 'El identificador de una ficha existente no puede reemplazarse.' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO existente FROM public.apicultores WHERE uuid = NEW.uuid;
  IF FOUND THEN
    IF NEW.edicion_confirmada IS NOT TRUE AND NEW.baja_confirmada IS NOT TRUE THEN
      RAISE EXCEPTION 'Los cambios requieren una acción explícita desde el padrón maestro; las réplicas automáticas no pueden modificar fichas.' USING ERRCODE = '23514';
    END IF;
    NEW.edicion_confirmada := false;
    IF existente.duplicado_de IS NOT NULL THEN
      RAISE EXCEPTION 'Ficha histórica conservada; los cambios deben realizarse únicamente en la ficha principal.' USING ERRCODE = '23514';
    END IF;
    NEW.duplicado_de := existente.duplicado_de;
    NEW.alta_confirmada := existente.alta_confirmada;
    IF existente.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND NEW.baja_confirmada IS NOT TRUE THEN
      RAISE EXCEPTION 'La baja requiere confirmación explícita desde el padrón.' USING ERRCODE = '23514';
    END IF;
    NEW.baja_confirmada := false;
    IF existente.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN
      RAISE EXCEPTION 'No se permite reactivar una ficha eliminada desde una copia local; requiere revisión explícita.' USING ERRCODE = '23514';
    END IF;
    IF NEW.updated_at < existente.updated_at THEN
      RAISE EXCEPTION 'La copia enviada es anterior a la ficha del servidor; conserve los cambios para revisión.' USING ERRCODE = '40001';
    END IF;
    IF NEW.rut IS NOT DISTINCT FROM existente.rut
       AND NEW.nombre_completo IS NOT DISTINCT FROM existente.nombre_completo THEN
      RETURN NEW;
    END IF;
  ELSE
    IF NEW.alta_confirmada IS NOT TRUE THEN
      RAISE EXCEPTION 'El alta debe realizarse explícitamente desde el padrón, no desde una réplica local.' USING ERRCODE = '23514';
    END IF;
    NEW.duplicado_de := NULL;
  END IF;

  clave_rut := upper(regexp_replace(coalesce(NEW.rut, ''), '[^0-9kK]', '', 'g'));
  clave_nombre := translate(upper(regexp_replace(btrim(coalesce(NEW.nombre_completo, '')), '\s+', ' ', 'g')), 'ÁÉÍÓÚÜÑ', 'AEIOUUN');
  IF clave_rut <> '' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('apicultor-rut:' || clave_rut, 0));
  END IF;
  IF clave_nombre <> '' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('apicultor-nombre:' || clave_nombre, 0));
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.apicultores a
    WHERE a.uuid IS DISTINCT FROM NEW.uuid AND a.duplicado_de IS NULL
      AND (
        (clave_rut <> '' AND upper(regexp_replace(coalesce(a.rut, ''), '[^0-9kK]', '', 'g')) = clave_rut)
        OR (clave_nombre <> ''
          AND translate(upper(regexp_replace(btrim(coalesce(a.nombre_completo, '')), '\s+', ' ', 'g')), 'ÁÉÍÓÚÜÑ', 'AEIOUUN') = clave_nombre
          AND (clave_rut = '' OR regexp_replace(coalesce(a.rut, ''), '[^0-9kK]', '', 'g') = ''))
      )
  ) THEN
    RAISE EXCEPTION 'Ya existe una ficha con ese RUT o nombre. No se insertará ni fusionará otra ficha automáticamente.' USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER proteger_identidad_apicultor
BEFORE INSERT OR UPDATE OR DELETE ON public.apicultores
FOR EACH ROW EXECUTE FUNCTION public.proteger_identidad_apicultor();

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.respaldo_apicultores_padron_20261217 b
    LEFT JOIN public.apicultores a ON a.uuid = b.uuid
    WHERE a.uuid IS NULL
       OR (to_jsonb(a) - ARRAY['duplicado_de', 'alta_confirmada', 'baja_confirmada', 'edicion_confirmada', 'updated_at'])
          IS DISTINCT FROM
          (to_jsonb(b) - ARRAY['duplicado_de', 'alta_confirmada', 'baja_confirmada', 'edicion_confirmada', 'updated_at'])
  ) THEN
    RAISE EXCEPTION 'La verificación detectó cambios en datos originales. Se cancela toda la migración.';
  END IF;
END;
$$;

COMMIT;

SELECT
  (SELECT count(*) FROM public.apicultores_padron) AS apicultores_activos,
  (SELECT count(*) FROM public.apicultores WHERE duplicado_de IS NOT NULL) AS fichas_historicas_conservadas,
  (SELECT count(*) FROM public.apicultores WHERE duplicado_de IS NULL AND deleted_at IS NOT NULL) AS bajas_conservadas,
  (SELECT count(*) FROM public.respaldo_apicultores_padron_20261217) AS fichas_respaldadas;
