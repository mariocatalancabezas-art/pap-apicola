import test, { after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'vite'

const servidor = await createServer({ server: { middlewareMode: true, hmr: false }, optimizeDeps: { noDiscovery: true, include: [] } })
const { supabase } = await servidor.ssrLoadModule('/src/lib/supabase.js')
const { db } = await servidor.ssrLoadModule('/src/lib/db.js')
const originalFrom = supabase.from
const api = await servidor.ssrLoadModule('/src/lib/apicultoresPadron.js')
let llamadas = []
let responder

for (const operacion of ['add', 'bulkAdd', 'update', 'clear', 'delete', 'bulkDelete', 'toArray']) {
  db.apicultores[operacion] = () => { throw new Error('El padrón no debe utilizar ni modificar una base local alternativa') }
}

supabase.from = tabla => {
  const consulta = { tabla, operacion: 'select', filtros: [] }
  llamadas.push(consulta)
  const builder = {
    select(columnas) { consulta.columnas = columnas; return builder },
    order() { return builder },
    range(desde, hasta) { consulta.rango = [desde, hasta]; return builder },
    limit(cantidad) { consulta.limite = cantidad; return builder },
    gt(campo, valor) { consulta.cursor = [campo, valor]; return builder },
    eq(campo, valor) { consulta.filtros.push([campo, valor]); return builder },
    is(campo, valor) { consulta.filtros.push([campo, valor]); return builder },
    insert(datos) { consulta.operacion = 'insert'; consulta.datos = datos; return builder },
    update(datos) { consulta.operacion = 'update'; consulta.datos = datos; return builder },
    single() { return Promise.resolve(responder(consulta)) },
    maybeSingle() { return Promise.resolve(responder(consulta)) },
    then(resolve, reject) { return Promise.resolve(responder(consulta)).then(resolve, reject) },
  }
  return builder
}

beforeEach(() => { llamadas = [] })
after(async () => { supabase.from = originalFrom; await servidor.close() })

const principal = { uuid: 'principal', nombre_completo: 'Persona Uno', updated_at: '2026-12-17T12:00:00Z', cofinanciamiento: null, cofinanciamiento_efectivo: 'pagado' }

test('ambos listados consultan un único padrón, sin reconstrucciones locales', async () => {
  const filas = Array.from({ length: 55 }, (_, i) => ({ uuid: `persona-${i}`, nombre_completo: `Persona ${i}` }))
  responder = () => ({ data: filas, error: null })
  const listado = await api.listarApicultoresPadron()
  const cofinanciamiento = await api.listarApicultoresPadron('uuid,nombre_completo,cofinanciamiento_efectivo')
  assert.equal(listado.length, 55)
  assert.deepEqual(listado.map(f => f.uuid), cofinanciamiento.map(f => f.uuid))
  assert.ok(llamadas.every(c => c.tabla === 'apicultores_padron'))
  filas.push(...Array.from({ length: 10 }, (_, i) => ({ uuid: `nueva-${i}`, nombre_completo: `Nueva ${i}` })))
  assert.equal((await api.listarApicultoresPadron()).length, 65)
})

test('pagina por identificador sin repetir filas si otra persona se agrega durante la consulta', async () => {
  const filas = Array.from({ length: 650 }, (_, i) => ({ uuid: `persona-${String(i).padStart(4, '0')}`, nombre_completo: `Persona ${i}` }))
  let pagina = 0
  responder = consulta => {
    if (pagina++ === 1) filas.unshift({ uuid: 'anterior-al-cursor', nombre_completo: 'Alta concurrente' })
    const cursor = consulta.cursor?.[1]
    return { data: filas.filter(f => !cursor || f.uuid > cursor).slice(0, consulta.limite), error: null }
  }
  const listado = await api.listarApicultoresPadron()
  assert.equal(listado.length, 650)
  assert.equal(new Set(listado.map(f => f.uuid)).size, 650)
  assert.equal(llamadas.length, 2)
})

test('conserva el pago efectivo procedente de una ficha histórica sin copiarlo ni borrarlo', () => {
  const fila = api.filaDelPadron(principal)
  assert.equal(fila.cofinanciamiento, 'pagado')
  assert.equal(fila.id, principal.uuid)
  assert.equal(principal.cofinanciamiento, null)
})

test('las altas son explícitas y no envían metadatos locales ni estados derivados', async () => {
  responder = () => ({ data: { uuid: 'nueva' }, error: null })
  await api.crearApicultorPadron({ nombre_completo: 'Nueva Persona', rut: '9.000.000-K', sync_status: 'pending', id: 99, creado_manual: true })
  assert.equal(llamadas[0].tabla, 'apicultores')
  assert.deepEqual(llamadas[0].datos, { nombre_completo: 'Nueva Persona', rut: '9.000.000-K', alta_confirmada: true })
})

test('una edición modifica únicamente el UUID principal y exige la versión mostrada', async () => {
  responder = consulta => ({ data: consulta.tabla === 'apicultores_padron' ? principal : { uuid: principal.uuid, updated_at: 'nueva-version' }, error: null })
  await api.editarApicultorPadron(principal.uuid, { telefono: '123', duplicado_de: 'otra', sync_status: 'pending' }, principal.updated_at)
  const escritura = llamadas.find(c => c.operacion === 'update')
  assert.deepEqual(escritura.filtros, [['uuid', principal.uuid], ['duplicado_de', null], ['deleted_at', null], ['updated_at', principal.updated_at]])
  assert.equal(escritura.datos.telefono, '123')
  assert.equal(escritura.datos.duplicado_de, undefined)
  assert.equal(escritura.datos.sync_status, undefined)
})

test('si otro dispositivo cambió la ficha, no informa un guardado exitoso', async () => {
  responder = consulta => consulta.tabla === 'apicultores_padron'
    ? { data: principal, error: null }
    : { data: null, error: { code: 'PGRST116', message: 'conflicto' } }
  await assert.rejects(api.editarApicultorPadron(principal.uuid, { cofinanciamiento: 'no_pagado' }, principal.updated_at), /otro dispositivo/)
})

test('la baja explícita afecta solo la ficha elegida y no toca diagnósticos', async () => {
  responder = consulta => ({ data: consulta.tabla === 'apicultores_padron' ? principal : { uuid: principal.uuid }, error: null })
  await api.eliminarApicultorPadron(principal.uuid, principal.updated_at)
  const escritura = llamadas.find(c => c.operacion === 'update')
  assert.equal(escritura.datos.baja_confirmada, true)
  assert.ok(escritura.datos.deleted_at)
  assert.ok(llamadas.every(c => ['apicultores', 'apicultores_padron'].includes(c.tabla)))
  assert.ok(escritura.filtros.some(([campo, valor]) => campo === 'uuid' && valor === principal.uuid))
})

test('las referencias antiguas a una ficha histórica se resuelven al mismo UUID principal sin crear personas', async () => {
  responder = consulta => {
    const uuid = consulta.filtros.find(([campo]) => campo === 'uuid')?.[1]
    return { data: consulta.tabla === 'apicultores_padron'
      ? (uuid === principal.uuid ? principal : null) : { duplicado_de: principal.uuid }, error: null }
  }
  assert.equal((await api.obtenerApicultorPadron('historica')).uuid, principal.uuid)
  assert.ok(llamadas.every(c => c.operacion === 'select'))
})

test('una baja manual no reaparece en el padrón ni se reconstruye desde diagnósticos', async () => {
  responder = consulta => ({ data: consulta.tabla === 'apicultores_padron' ? null : { duplicado_de: null }, error: null })
  assert.equal(await api.obtenerApicultorPadron('baja-confirmada'), null)
  assert.ok(llamadas.every(c => c.operacion === 'select'))
  assert.ok(llamadas.every(c => c.tabla !== 'visitas'))
})

test('si falta la migración, falla explícitamente y no usa otro padrón como alternativa', async () => {
  responder = () => ({ data: null, error: { code: 'PGRST205', message: 'vista ausente' } })
  await assert.rejects(api.listarApicultoresPadron(), /No se utilizará una lista local alternativa/)
  assert.deepEqual(llamadas.map(c => c.tabla), ['apicultores_padron'])
})
