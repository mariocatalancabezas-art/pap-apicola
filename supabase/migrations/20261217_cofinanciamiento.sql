ALTER TABLE public.apicultores
  ADD COLUMN IF NOT EXISTS cofinanciamiento TEXT DEFAULT NULL
  CONSTRAINT apicultores_cofinanciamiento_estado
  CHECK (cofinanciamiento IN ('pagado', 'no_pagado'));
