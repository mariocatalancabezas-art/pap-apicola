import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizarRutApicultor, conflictoIdentidadApicultor, planificarEnvioApicultor } from './apicultoresSyncPolicy.js'

const original = { uuid: 'original', rut: '12.345.678-9', nombre_completo: 'María Pérez', updated_at: '2026-10-20T12:00:00Z', deleted_at: null }

test('normaliza RUT con puntos, guion y dígito K', () => {
  assert.equal(normalizarRutApicultor('12.345.678-9'), '123456789')
  assert.equal(normalizarRutApicultor('10.000.000-k'), '10000000K')
})

test('bloquea una réplica con otro UUID aunque diga que fue creada manualmente', () => {
  const replica = { ...original, uuid: 'replica', rut: '123456789', creado_manual: true }
  assert.throws(() => planificarEnvioApicultor(replica, [original]), /mismo RUT o nombre/)
  assert.equal(original.uuid, 'original')
})

test('detecta nombres iguales con tildes y espacios distintos sin fusionar personas', () => {
  assert.equal(conflictoIdentidadApicultor({ uuid: 'otra', nombre_completo: '  MARIA   PEREZ  ' }, [original]), original)
})

test('no reinserta una ficha antigua que ya no existe en el servidor', () => {
  assert.throws(() => planificarEnvioApicultor(original, []), /creación manual/)
})

test('acepta una persona nueva solo con creación manual explícita', () => {
  const nueva = { uuid: 'nueva', nombre_completo: 'Otra Persona', rut: '9.000.000-K', creado_manual: true }
  assert.equal(planificarEnvioApicultor(nueva, [original]), 'crear')
})

test('actualiza solo el UUID existente', () => {
  assert.equal(planificarEnvioApicultor({ ...original, updated_at: '2026-10-21T12:00:00Z' }, [original]), 'actualizar')
})

test('conserva la copia pendiente si el servidor contiene una versión más reciente', () => {
  const antigua = { ...original, updated_at: '2026-10-19T12:00:00Z' }
  assert.throws(() => planificarEnvioApicultor(antigua, [original]), /más reciente/)
  assert.equal(antigua.updated_at, '2026-10-19T12:00:00Z')
})

test('no reactiva una ficha eliminada desde una copia local activa', () => {
  assert.throws(() => planificarEnvioApicultor(original, [{ ...original, deleted_at: '2026-12-03T00:00:00Z' }]), /no se reactivará/)
})

test('no convierte una ficha existente en una identidad repetida al editar el RUT', () => {
  const otra = { ...original, uuid: 'otra', rut: '9.000.000-K', nombre_completo: 'Otra Persona' }
  assert.throws(() => planificarEnvioApicultor({ ...original, rut: otra.rut }, [original, otra]), /coincide con otra ficha/)
})

test('permite conservar fichas históricas repetidas sin fusionarlas al editar campos no identificatorios', () => {
  const repetida = { ...original, uuid: 'repetida' }
  assert.equal(planificarEnvioApicultor({ ...original, telefono: '123' }, [original, repetida]), 'actualizar')
})

test('no recrea con otro UUID a una persona previamente eliminada', () => {
  assert.throws(() => planificarEnvioApicultor({ ...original, uuid: 'nueva', creado_manual: true }, [{ ...original, deleted_at: '2026-12-03T00:00:00Z' }]), /mismo RUT o nombre/)
})
